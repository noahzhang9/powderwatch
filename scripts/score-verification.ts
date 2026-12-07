/**
 * Forecast-verification report: scores the archived forecasts (scripts/verification.ts: cycle records and
 * Previous Runs backfill records) against what the stations measured, and writes a Markdown report.
 *
 *   npm run score:verification -- --archive ../powderwatch-verification --obs public/data/obs
 *   npm run score:verification -- --archive ../powderwatch-verification --archive .cache/verification-backfill \
 *     --obs public/data/obs --coop .cache/verification-obs --from 2026-10-01 --out verification.md
 *
 * `--archive` is repeatable; each directory holds `cycles/YYYY-MM/*.json` and/or `backfill/YYYY-MM/*.json`
 * (the data/verification branch), or flat backfill files. When two archives hold the same forecast (station,
 * run, day, lead), the first one given wins. `--from`/`--to` filter on the forecast's local day.
 *
 * What is scored, for the forecast's local day D (aligned as in src/lib/recent.ts):
 *  - New snow at boards (cm): SLF HN_1D reported on D+1, MeteoSwiss hns000d0 and JMA 降雪 dated D, NOAA co-op
 *    (GHCN-Daily SNOW) reported on D+1; against each model's snowfall.
 *  - Gauge precipitation (mm): the station file's daily `precipMm` reported on D+1 (SNOTEL/BC: the gauge's
 *    catch in the 24 h ending at the reading that opens D+1; co-op: PRCP for the 24 h ending at the
 *    observation time on D+1); against each model's precipitation.
 *  - SWE gain (mm) on cold days with a pack: sweMm[D+1] − sweMm[D], clipped at 0, only where sweMm[D] ≥ 25 mm
 *    and the day's mean temperature is ≤ 0 °C (a station without a temperature series: the blend's rain
 *    < 1 mm), after QC; against precipitation minus rain.
 * A station point's `rep` (report-window totals, record v 2) is used instead of its local-day fields when present.
 * The blend is the family-balanced mean of the archived station models, as forecast.ts weights them.
 * NOAA NBM (record v 3 backfill `nbm`, US points only) is a benchmark: never in the blend or the model tables, scored
 * in its own section against the blend on the same pairs.
 *
 * Pure functions are exported (scripts/score-verification.test.ts); I/O happens only in main().
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MODELS, NBM } from '../src/config/models';
import { familyWeights, quantile, weightedMean } from '../src/lib/stats';
import { addDays, daysBetween } from '../src/lib/time';

type Num = number | null;
export type Quantity = 'snow' | 'precip' | 'swe';
export type Dataset = 'cycles' | 'backfill';

export interface ModelDay {
  snow: Num;
  precip: Num;
  rain: Num;
}

export interface Quant {
  p10: number;
  p50: number;
  p90: number;
}

/** One forecast for one station and local day, from one cycle (or one backfill pseudo-run). */
export interface ForecastDay {
  dataset: Dataset;
  station: string;
  /** Cycle name, or the backfill pseudo-run's issue date (valid date − lead). */
  run: string;
  /** The local day D the forecast is for. */
  date: string;
  /** 1 = day 1. */
  lead: number;
  /** The point has report-window totals (`rep`); `windowFor` says which quantities use them. */
  rep: boolean;
  /** Local-day totals. */
  models: Record<string, ModelDay>;
  ens?: { snow: Quant | null; precip: Quant | null; pge: Num[] | null };
  /** Report-window totals (`rep`), where the point has them. */
  repModels?: Record<string, ModelDay>;
  /** Benchmarks (NOAA NBM) by id: local-day and report-window totals. Never in the blend. */
  bench?: Record<string, ModelDay>;
  repBench?: Record<string, ModelDay>;
  repEns?: { snow: Quant | null; precip: Quant | null; pge: Num[] | null };
  /** The record's chance thresholds (cm), which `ens.pge` follows. */
  thresholdsCm: number[];
}

export interface LoadResult {
  days: ForecastDay[];
  /** Distinct cycles read. */
  cycles: number;
  /** Distinct backfill dates read. */
  backfills: number;
  midPoints: number;
  badRecords: number;
  badPoints: number;
  /** Copies left out: whole cycle records, and backfill station-days (date and point). */
  duplicates: { cycles: number; backfillPoints: number };
}

/** A station or co-op file's daily series, by date from `start`. */
export interface SeriesFile {
  start: string;
  series: Partial<Record<SeriesKey, Num[]>>;
}

const SERIES_KEYS = ['depthCm', 'sweMm', 'newSnowCm', 'tavgC', 'precipMm', 'snowCm'] as const;
type SeriesKey = (typeof SERIES_KEYS)[number];

export const BLEND = 'blend';
/** The baseline that always forecasts nothing. */
export const ZERO = 'zero';
export const DEFAULT_THRESHOLDS_CM = [2.54, 10.16, 20.32, 30.48, 50.8];
/** A SWE day counts only on an existing pack (mm). */
export const PACK_MIN_MM = 25;
/** QC: a pack denser than this after the day is a sensor problem, not new snow. */
export const QC_MAX_DENSITY = 0.6;
/** QC: a SWE jump above this (mm) with a depth gain under QC_JUMP_DEPTH_CM is a sensor problem. */
export const QC_JUMP_MM = 60;
export const QC_JUMP_DEPTH_CM = 10;

export const QUANTITIES: Record<Quantity, { title: string; unit: string; wet: number; big: number; thresholds: number[]; obs: string }> = {
  snow: {
    title: 'New snow at boards', unit: 'cm', wet: 1, big: 5, thresholds: DEFAULT_THRESHOLDS_CM.slice(0, 3),
    obs: 'SLF HN_1D, MeteoSwiss hns000d0, JMA 降雪, NOAA co-op SNOW',
  },
  precip: { title: 'Gauge precipitation', unit: 'mm', wet: 1, big: 5, thresholds: [5, 10, 25], obs: 'SNOTEL/BC gauge catch, NOAA co-op PRCP' },
  swe: {
    title: 'SWE gain on cold days with a pack', unit: 'mm', wet: 1, big: 5, thresholds: [5, 10, 25],
    obs: `SNOTEL/BC SWE change; pack ≥ ${PACK_MIN_MM} mm, mean temperature ≤ 0 °C (or blend rain < 1 mm), after QC`,
  },
};

export const LEAD_GROUPS: [string, number[]][] = [
  ['d1', [1]], ['d2', [2]], ['d3', [3]], ['d4–5', [4, 5]], ['d6–7', [6, 7]], ['d8–10', [8, 9, 10]],
];
const ENS_LEAD_GROUPS: [string, number[]][] = [['d1–3', [1, 2, 3]], ['d4–7', [4, 5, 6, 7]], ['d8–10', [8, 9, 10]]];
export const WINDOW_SPANS = [{ span: 2, wet: 2, big: 10 }, { span: 3, wet: 2, big: 15 }];

// ---------------------------------------------------------------- reading records

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const num = (x: unknown): Num => (typeof x === 'number' && Number.isFinite(x) ? x : null);
const at = (x: unknown, i: number): Num => (Array.isArray(x) ? num(x[i]) : null);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (x: unknown): x is string => typeof x === 'string' && DATE.test(x);
/** Station ids name files; anything else is refused. */
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function modelsAt(src: unknown, i: number): Record<string, ModelDay> {
  const out: Record<string, ModelDay> = {};
  if (!isObj(src)) return out;
  for (const [id, f] of Object.entries(src)) {
    if (!isObj(f)) continue;
    const day = { snow: at(f.snow, i), precip: at(f.precip, i), rain: at(f.rain, i) };
    if (day.snow != null || day.precip != null) out[id] = day;
  }
  return out;
}

function quantAt(x: unknown, i: number): Quant | null {
  if (!isObj(x)) return null;
  const [p10, p50, p90] = [at(x.p10, i), at(x.p50, i), at(x.p90, i)];
  return p10 == null || p50 == null || p90 == null ? null : { p10, p50, p90 };
}

function ensAt(x: unknown, i: number): ForecastDay['ens'] {
  if (!isObj(x)) return undefined;
  const row = Array.isArray(x.pge) ? x.pge[i] : undefined;
  return { snow: quantAt(x.snow, i), precip: quantAt(x.precip, i), pge: Array.isArray(row) ? row.map(num) : null };
}

/** Of two copies, is `a` the one to keep? The higher record version, then the later `generatedAt`; ties keep the first. */
function preferred(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const va = num(a.v) ?? 0;
  const vb = num(b.v) ?? 0;
  if (va !== vb) return va > vb;
  return String(a.generatedAt ?? '') > String(b.generatedAt ?? '');
}

const thresholdsOf = (rec: Record<string, unknown>) => {
  const th = rec.thresholdsCm;
  return Array.isArray(th) && th.length && th.every((t) => num(t) != null) ? (th as number[]) : DEFAULT_THRESHOLDS_CM;
};

/**
 * Flattens cycle and backfill records (v 1 and v 2) into one forecast per station, run, day and lead. Archives
 * overlap (the data/verification branch and local backfills cover the same dates), so a cycle is read from one
 * record, and a backfill station-day from one point: the higher `v`, then the later `generatedAt`. Mid-band
 * points are counted but not kept (nothing measures there). Unknown keys are ignored; a malformed record or
 * point is counted and skipped.
 */
export function loadRecords(records: unknown[]): LoadResult {
  const res: LoadResult = {
    days: [], cycles: 0, backfills: 0, midPoints: 0, badRecords: 0, badPoints: 0, duplicates: { cycles: 0, backfillPoints: 0 },
  };
  const cycles = new Map<string, Record<string, unknown>>();
  const backfill = new Map<string, { rec: Record<string, unknown>; point: Record<string, unknown> }>();
  for (const rec of records) {
    if (!isObj(rec) || !Array.isArray(rec.points)) {
      res.badRecords++;
    } else if (rec.kind === 'cycle' && typeof rec.cycle === 'string') {
      const prev = cycles.get(rec.cycle);
      if (prev) res.duplicates.cycles++;
      if (!prev || preferred(rec, prev)) cycles.set(rec.cycle, rec);
    } else if (rec.kind === 'backfill' && isDate(rec.date) && Array.isArray(rec.leads)) {
      for (const p of rec.points) {
        if (!isObj(p) || typeof p.id !== 'string' || !ID.test(p.id)) {
          res.badPoints++;
          continue;
        }
        const key = `${rec.date}|${p.id}`;
        const prev = backfill.get(key);
        if (prev) res.duplicates.backfillPoints++;
        if (!prev || preferred(rec, prev.rec)) backfill.set(key, { rec, point: p });
      }
    } else {
      res.badRecords++;
    }
  }

  const seen = new Set<string>();
  const push = (d: ForecastDay) => {
    if (!Object.keys(d.models).length && !Object.keys(d.repModels ?? {}).length) return;
    const key = [d.dataset, d.station, d.run, d.date, d.lead].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    res.days.push(d);
  };
  res.cycles = cycles.size;
  for (const [run, rec] of cycles) {
    const thresholdsCm = thresholdsOf(rec);
    for (const p of rec.points as unknown[]) {
      if (isObj(p) && p.kind === 'mid') {
        res.midPoints++;
        continue;
      }
      if (!isObj(p) || p.kind !== 'station' || typeof p.id !== 'string' || !ID.test(p.id) || !Array.isArray(p.days)) {
        res.badPoints++;
        continue;
      }
      const station = p.id;
      const rep = isObj(p.rep) && isObj(p.rep.models) ? p.rep : null;
      p.days.forEach((date, i) => {
        if (!isDate(date)) return;
        push({
          dataset: 'cycles', station, run, date, lead: i + 1, rep: !!rep, models: modelsAt(p.models, i), ens: ensAt(p.ens, i), thresholdsCm,
          ...(rep ? { repModels: modelsAt(rep.models, i), repEns: ensAt(rep.ens, i) } : {}),
        });
      });
    }
  }
  res.backfills = new Set([...backfill.values()].map(({ rec }) => rec.date)).size;
  for (const { rec, point: p } of backfill.values()) {
    const date = rec.date as string;
    const station = p.id as string;
    const thresholdsCm = thresholdsOf(rec);
    const rep = isObj(p.rep) && isObj(p.rep.models) ? p.rep : null;
    const nbm = isObj(p.nbm) ? { [NBM.id]: p.nbm } : null;
    const repNbm = rep && isObj(rep.nbm) ? { [NBM.id]: rep.nbm } : null;
    (rec.leads as unknown[]).map(num).forEach((lead, i) => {
      if (lead == null || !Number.isInteger(lead) || lead < 1) return;
      push({
        dataset: 'backfill', station, run: addDays(date, -lead), date, lead, rep: !!rep, models: modelsAt(p.models, i), thresholdsCm,
        ...(rep ? { repModels: modelsAt(rep.models, i) } : {}),
        ...(nbm ? { bench: modelsAt(nbm, i) } : {}),
        ...(repNbm ? { repBench: modelsAt(repNbm, i) } : {}),
      });
    });
  }
  return res;
}

export function parseSeriesFile(x: unknown): SeriesFile | null {
  if (!isObj(x) || !isDate(x.start)) return null;
  const series: SeriesFile['series'] = {};
  for (const k of SERIES_KEYS) {
    const v = x[k];
    if (Array.isArray(v)) series[k] = v.map(num);
  }
  return { start: x.start, series };
}

export function valueAt(f: SeriesFile | null, key: SeriesKey, date: string): Num {
  const arr = f?.series[key];
  if (!f || !arr) return null;
  const i = daysBetween(f.start, date);
  return i >= 0 && i < arr.length ? arr[i] : null;
}

// ---------------------------------------------------------------- observations

export const sourceOf = (id: string) => id.split('-')[0];

/** What each source's files can verify. ECCC files hold depth only, so ECCC stations are not scored. */
export function quantitiesFor(id: string): Quantity[] {
  switch (sourceOf(id)) {
    case 'slf':
    case 'ms':
    case 'jma':
      return ['snow'];
    case 'ghcn':
      return ['snow', 'precip'];
    case 'snotel':
    case 'bc':
      return ['precip', 'swe'];
    default:
      return [];
  }
}

/** An observed amount for local day `date`, null when there is none, 'qc' when QC rejected the day. */
export type Observation = number | null | 'qc';

/**
 * The observation matching a forecast for local day `date` (report date = the next day). `blendRain` (mm) is
 * the blend's rain that day: the cold-day test for SWE at stations without a temperature series.
 */
export function observe(id: string, date: string, q: Quantity, f: SeriesFile | null, blendRain: Num): Observation {
  if (!f) return null;
  const next = addDays(date, 1);
  const src = sourceOf(id);
  if (q === 'snow') {
    if (src === 'slf') return valueAt(f, 'newSnowCm', next);
    if (src === 'ms' || src === 'jma') return valueAt(f, 'newSnowCm', date);
    if (src === 'ghcn') return valueAt(f, 'snowCm', next);
    return null;
  }
  if (q === 'precip') {
    if (src !== 'ghcn' && src !== 'snotel' && src !== 'bc') return null;
    const p = valueAt(f, 'precipMm', next);
    return p == null || p < 0 ? null : p;
  }
  if (src !== 'snotel' && src !== 'bc') return null;
  const a = valueAt(f, 'sweMm', date);
  const b = valueAt(f, 'sweMm', next);
  if (a == null || b == null || a < PACK_MIN_MM) return null;
  if (f.series.tavgC) {
    const t = valueAt(f, 'tavgC', date);
    if (t == null || t > 0) return null;
  } else if (blendRain == null || blendRain >= 1) {
    return null;
  }
  const h0 = valueAt(f, 'depthCm', date);
  const h1 = valueAt(f, 'depthCm', next);
  if (h1 != null && h1 > 0 && b / (h1 * 10) > QC_MAX_DENSITY) return 'qc';
  if (b - a > QC_JUMP_MM && h0 != null && h1 != null && h1 - h0 < QC_JUMP_DEPTH_CM) return 'qc';
  return Math.max(0, b - a);
}

// ---------------------------------------------------------------- pairs

/**
 * Which forecast totals match a quantity's observation: the report window where the point has one, except BC's
 * gauge, whose steps are taken at 00:00 PST (the local day); BC's report window follows its daily SWE medians.
 */
export function windowFor(id: string, q: Quantity): 'rep' | 'day' {
  return sourceOf(id) === 'bc' && q === 'precip' ? 'day' : 'rep';
}

/**
 * The models (and ensemble, and benchmarks) a quantity is scored with, and whether they are report-window totals.
 * A benchmark is scored only over the same window as the models.
 */
export function forecastFor(d: ForecastDay, q: Quantity): {
  models: Record<string, ModelDay>; ens: ForecastDay['ens']; rep: boolean; bench?: Record<string, ModelDay>;
} {
  if (d.repModels && windowFor(d.station, q) === 'rep') {
    // Without a report-window ensemble, the local-day one (a few hours off) stands in.
    return { models: d.repModels, ens: d.repEns ?? d.ens, rep: true, bench: d.repBench };
  }
  return { models: d.models, ens: d.ens, rep: false, bench: d.bench };
}

export function forecastValue(q: Quantity, m: ModelDay): Num {
  if (q === 'snow') return m.snow;
  if (q === 'precip') return m.precip;
  return m.precip == null || m.rain == null ? null : Math.max(0, m.precip - m.rain);
}

/** Family-balanced mean of the models given (each family weighs the same, split among its models). */
export function stationBlend(values: Record<string, number>): Num {
  const ids = Object.keys(values);
  if (!ids.length) return null;
  const w = familyWeights(ids.map((id) => MODELS[id]?.family ?? id), ids.map(() => true));
  return weightedMean(ids.map((id) => values[id]), w);
}

/** Each model's forecast of `q`, the blend and the zero baseline; null when no model has a value. */
function forecasts(q: Quantity, models: Record<string, ModelDay>): Record<string, number> | null {
  const v: Record<string, number> = {};
  for (const [id, m] of Object.entries(models)) {
    const x = forecastValue(q, m);
    if (x != null) v[id] = x;
  }
  const b = stationBlend(v);
  return b == null ? null : { ...v, [BLEND]: b, [ZERO]: 0 };
}

function blendOf(models: Record<string, ModelDay>, k: keyof ModelDay): Num {
  const v: Record<string, number> = {};
  for (const [id, m] of Object.entries(models)) if (m[k] != null) v[id] = m[k];
  return stationBlend(v);
}

export interface Pair {
  dataset: Dataset;
  quantity: Quantity;
  station: string;
  run: string;
  /** Local day D (the first day, for multi-day totals). */
  date: string;
  lead: number;
  /** Days summed: 1 for daily pairs. */
  span: number;
  obs: number;
  /** By model id, plus BLEND and ZERO. */
  fc: Record<string, number>;
  /** Benchmarks (NOAA NBM) by id, where the record holds them; snow and precipitation only (no rain field). */
  bench?: Record<string, number>;
}

export interface EnsPair {
  quantity: 'snow' | 'precip';
  station: string;
  date: string;
  lead: number;
  obs: number;
  q: Quant | null;
  pge: Num[] | null;
  thresholdsCm: number[];
}

export interface PairResult {
  pairs: Pair[];
  ens: EnsPair[];
  /** SWE days QC rejected: station → dates. */
  qc: Record<string, string[]>;
  /** Stations whose source holds nothing this report scores (ECCC). */
  unscored: string[];
  /** Stations with no file in --obs/--coop. */
  noFile: string[];
  /** Daily forecasts read from report windows (`rep`), by dataset. */
  repDays: Record<Dataset, number>;
}

export function buildPairs(days: ForecastDay[], file: (id: string) => SeriesFile | null): PairResult {
  const pairs: Pair[] = [];
  const ens: EnsPair[] = [];
  const qc = new Map<string, Set<string>>();
  const unscored = new Set<string>();
  const noFile = new Set<string>();
  const repDays: Record<Dataset, number> = { cycles: 0, backfill: 0 };
  for (const d of days) {
    const qs = quantitiesFor(d.station);
    if (!qs.length) {
      unscored.add(d.station);
      continue;
    }
    const f = file(d.station);
    if (!f) {
      noFile.add(d.station);
      continue;
    }
    let usedRep = false;
    for (const q of qs) {
      const use = forecastFor(d, q);
      const o = observe(d.station, d.date, q, f, blendOf(use.models, 'rain'));
      if (o === 'qc') {
        if (!qc.has(d.station)) qc.set(d.station, new Set());
        qc.get(d.station)!.add(d.date);
        continue;
      }
      if (o == null) continue;
      const fc = forecasts(q, use.models);
      if (fc) {
        const bench: Record<string, number> = {};
        for (const [id, m] of Object.entries(use.bench ?? {})) {
          const x = q === 'swe' ? null : forecastValue(q, m);
          if (x != null) bench[id] = x;
        }
        pairs.push({
          dataset: d.dataset, quantity: q, station: d.station, run: d.run, date: d.date, lead: d.lead, span: 1, obs: o, fc,
          ...(Object.keys(bench).length ? { bench } : {}),
        });
        usedRep ||= use.rep;
      }
      if (d.dataset === 'cycles' && use.ens && q !== 'swe') {
        const quant = q === 'snow' ? use.ens.snow : use.ens.precip;
        const pge = q === 'snow' ? use.ens.pge : null;
        if (quant || pge) ens.push({ quantity: q, station: d.station, date: d.date, lead: d.lead, obs: o, q: quant, pge, thresholdsCm: d.thresholdsCm });
      }
    }
    if (usedRep) repDays[d.dataset]++;
  }
  return {
    pairs, ens,
    qc: Object.fromEntries([...qc].map(([s, ds]) => [s, [...ds].sort()])),
    unscored: [...unscored].sort(), noFile: [...noFile].sort(), repDays,
  };
}

/**
 * Totals over the first `span` days of each run (snow and precipitation): a cycle's days 1…span, or a backfill
 * pseudo-run's day 1 at lead 1, day 2 at lead 2, … Only models present on every day count; every day needs an
 * observation.
 */
export function windowPairs(days: ForecastDay[], file: (id: string) => SeriesFile | null, span: number): Pair[] {
  const runs = new Map<string, Map<number, ForecastDay>>();
  for (const d of days) {
    const key = [d.dataset, d.station, d.run].join('|');
    if (!runs.has(key)) runs.set(key, new Map());
    runs.get(key)!.set(d.lead, d);
  }
  const out: Pair[] = [];
  for (const byLead of runs.values()) {
    const ds = Array.from({ length: span }, (_, k) => byLead.get(k + 1));
    if (ds.some((x) => !x)) continue;
    const run = ds as ForecastDay[];
    if (run.some((x, k) => x.date !== addDays(run[0].date, k))) continue;
    const { station, dataset } = run[0];
    const f = file(station);
    if (!f) continue;
    for (const q of quantitiesFor(station).filter((x) => x !== 'swe')) {
      const obs = run.map((x) => observe(station, x.date, q, f, null));
      if (obs.some((o) => typeof o !== 'number')) continue;
      const per = run.map((x) => forecasts(q, forecastFor(x, q).models));
      if (per.some((p) => !p)) continue;
      const ids = Object.keys(per[0]!).filter((id) => id !== BLEND && id !== ZERO && per.every((p) => id in p!));
      if (!ids.length) continue;
      const sums = Object.fromEntries(ids.map((id) => [id, per.reduce((s, p) => s + p![id], 0)]));
      out.push({
        dataset, quantity: q, station, run: run[0].run, date: run[0].date, lead: 1, span,
        obs: (obs as number[]).reduce((s, o) => s + o, 0), fc: { ...sums, [BLEND]: stationBlend(sums)!, [ZERO]: 0 },
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- snow ratio and phase at boards that melt their snow

/** A snow day for the ratio check: at least this much new snow (cm) and melted water (mm) on the board. */
export const RATIO_MIN_SNOW_CM = 5;
export const RATIO_MIN_WATER_MM = 2.5;
/** A rain day: at least this much water (mm) and no new snow. */
export const RAIN_DAY_MIN_MM = 5;
/** On a rain day, forecast snow at or above this (cm) is a false snow call. */
export const FALSE_SNOW_CM = 2.54;

export interface RatioPhase {
  dataset: Dataset;
  station: string;
  snowDays: number;
  /** Medians of new snow (cm) × 10 ÷ water (mm): observed, and the blend's snow ÷ its solid water (precip − rain). */
  obsRatio: Num;
  fcRatio: Num;
  obsSnow: number;
  fcSnow: number;
  obsWater: number;
  fcWater: number;
  /** The blend's rain as a share of its precipitation on snow days. */
  fcRainShare: Num;
  rainDays: number;
  /** Rain days on which the blend forecast at least FALSE_SNOW_CM of snow. */
  falseSnow: number;
}

const median = (xs: number[]): Num => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/**
 * Where a board reports both new snow and its melted water (NOAA co-op), the snow ratio and the rain/snow
 * split can be checked apart from the amount of water: per station and dataset, the blend at days 1–3.
 */
export function ratioPhase(days: ForecastDay[], file: (id: string) => SeriesFile | null): RatioPhase[] {
  const acc = new Map<string, RatioPhase & { obsR: number[]; fcR: number[]; fcRain: number }>();
  for (const d of days) {
    if (d.lead > 3) continue;
    const f = file(d.station);
    if (!f?.series.snowCm || !f.series.precipMm) continue;
    const next = addDays(d.date, 1);
    const os = valueAt(f, 'snowCm', next);
    const ow = valueAt(f, 'precipMm', next);
    const { models } = forecastFor(d, 'snow');
    const sn = blendOf(models, 'snow');
    const pr = blendOf(models, 'precip');
    const ra = blendOf(models, 'rain');
    if (os == null || ow == null || sn == null || pr == null || ra == null) continue;
    const key = `${d.dataset}|${d.station}`;
    if (!acc.has(key)) {
      acc.set(key, {
        dataset: d.dataset, station: d.station, snowDays: 0, obsRatio: null, fcRatio: null, obsSnow: 0, fcSnow: 0, obsWater: 0, fcWater: 0,
        fcRainShare: null, rainDays: 0, falseSnow: 0, obsR: [], fcR: [], fcRain: 0,
      });
    }
    const a = acc.get(key)!;
    if (os >= RATIO_MIN_SNOW_CM && ow >= RATIO_MIN_WATER_MM) {
      a.snowDays++;
      a.obsSnow += os;
      a.fcSnow += sn;
      a.obsWater += ow;
      a.fcWater += pr;
      a.fcRain += ra;
      a.obsR.push((10 * os) / ow);
      if (pr - ra >= 1) a.fcR.push((10 * sn) / (pr - ra));
    } else if (os === 0 && ow >= RAIN_DAY_MIN_MM) {
      a.rainDays++;
      if (sn >= FALSE_SNOW_CM) a.falseSnow++;
    }
  }
  return [...acc.values()].map(({ obsR, fcR, fcRain, ...r }) => ({
    ...r, obsRatio: median(obsR), fcRatio: median(fcR), fcRainShare: r.fcWater > 0 ? fcRain / r.fcWater : null,
  })).sort((x, y) => (x.dataset + x.station).localeCompare(y.dataset + y.station));
}

// ---------------------------------------------------------------- metrics

export interface Row {
  fc: number;
  obs: number;
}

/** A wet pair: observed or forecast (by any model or the blend) at least `t`. The same set for every model. */
export const isWet = (p: Pair, t: number) => p.obs >= t || Object.entries(p.fc).some(([id, v]) => id !== ZERO && v >= t);

export const rowsFor = (pairs: Pair[], model: string): Row[] => pairs.filter((p) => model in p.fc).map((p) => ({ fc: p.fc[model], obs: p.obs }));

export interface Continuous {
  n: number;
  /** Σ forecast / Σ observed. */
  ratio: Num;
  mae: Num;
  medAbs: Num;
  /** Rows observed at least `big`, and their forecast/observed ratios. */
  nBig: number;
  medRatio: Num;
  q25: Num;
  q75: Num;
  /** Share of big rows forecast within a factor of 1.5. */
  within: Num;
}

export function continuous(rows: Row[], big: number): Continuous {
  const n = rows.length;
  const so = rows.reduce((s, r) => s + r.obs, 0);
  const sf = rows.reduce((s, r) => s + r.fc, 0);
  const abs = rows.map((r) => Math.abs(r.fc - r.obs));
  const ratios = rows.filter((r) => r.obs >= big && r.obs > 0).map((r) => r.fc / r.obs);
  return {
    n,
    ratio: so > 0 ? sf / so : null,
    mae: n ? abs.reduce((s, x) => s + x, 0) / n : null,
    medAbs: quantile(abs, 0.5),
    nBig: ratios.length,
    medRatio: quantile(ratios, 0.5),
    q25: quantile(ratios, 0.25),
    q75: quantile(ratios, 0.75),
    within: ratios.length ? ratios.filter((x) => x >= 1 / 1.5 && x <= 1.5).length / ratios.length : null,
  };
}

export interface Categorical {
  hits: number;
  misses: number;
  falseAlarms: number;
  pod: Num;
  far: Num;
  csi: Num;
}

/** Hits, misses and false alarms of "at least `t`". */
export function categorical(rows: Row[], t: number): Categorical {
  let hits = 0;
  let misses = 0;
  let falseAlarms = 0;
  for (const r of rows) {
    const f = r.fc >= t;
    const o = r.obs >= t;
    if (f && o) hits++;
    else if (o) misses++;
    else if (f) falseAlarms++;
  }
  const ratio = (a: number, b: number) => (b > 0 ? a / b : null);
  return { hits, misses, falseAlarms, pod: ratio(hits, hits + misses), far: ratio(falseAlarms, hits + falseAlarms), csi: ratio(hits, hits + misses + falseAlarms) };
}

export interface Brier {
  n: number;
  events: number;
  /** The sample's own event frequency (the climatology baseline). */
  base: Num;
  bs: Num;
  bsClim: Num;
  /** 1 − bs / bsClim. */
  skill: Num;
}

export function brier(rows: { p: number; o: boolean }[]): Brier {
  const n = rows.length;
  const events = rows.filter((r) => r.o).length;
  if (!n) return { n, events, base: null, bs: null, bsClim: null, skill: null };
  const base = events / n;
  const bs = rows.reduce((s, r) => s + (r.p - (r.o ? 1 : 0)) ** 2, 0) / n;
  const bsClim = base * (1 - base);
  return { n, events, base, bs, bsClim, skill: bsClim > 0 ? 1 - bs / bsClim : null };
}

/** Reliability bins of width `width` (the last bin includes 1): mean forecast chance vs observed frequency. */
export function reliability(rows: { p: number; o: boolean }[], width = 0.1) {
  const nBins = Math.round(1 / width);
  const bins = Array.from({ length: nBins }, (_, i) => ({ lo: i * width, hi: (i + 1) * width, n: 0, sumP: 0, events: 0 }));
  for (const r of rows) {
    const b = bins[Math.min(nBins - 1, Math.max(0, Math.floor(r.p / width + 1e-9)))];
    b.n++;
    b.sumP += r.p;
    if (r.o) b.events++;
  }
  return bins.filter((b) => b.n).map((b) => ({ lo: b.lo, hi: b.hi, n: b.n, meanP: b.sumP / b.n, freq: b.events / b.n }));
}

/** Share of observations inside the ensemble's 10–90% range, below it and above it. */
export function coverage(rows: { obs: number; p10: number; p90: number }[]) {
  const n = rows.length;
  const below = rows.filter((r) => r.obs < r.p10).length;
  const above = rows.filter((r) => r.obs > r.p90).length;
  return { n, inside: n ? (n - below - above) / n : null, below: n ? below / n : null, above: n ? above / n : null };
}

export interface Phase4 {
  n: number;
  models: string[];
  blend: Num;
  /** Median of the single models' MAEs. */
  median: Num;
  best: { id: string; mae: number } | null;
  /** 1 − blend / median. */
  improvement: Num;
  pass: boolean | null;
}

/** docs/proposal.md Phase 4: blend MAE at least 10% below the median single model's (on the same wet pairs). */
export const PHASE4_MIN_IMPROVEMENT = 0.1;

/**
 * The Phase 4 check on wet pairs. The single models are those present in at least 90% of the wet pairs; only
 * pairs that hold all of them count, so every model is scored on the same days.
 */
export function phase4(pairs: Pair[], wet: number): Phase4 {
  const wp = pairs.filter((p) => isWet(p, wet));
  const counts = new Map<string, number>();
  for (const p of wp) for (const id of Object.keys(p.fc)) if (id !== BLEND && id !== ZERO) counts.set(id, (counts.get(id) ?? 0) + 1);
  const models = orderModels([...counts].filter(([, c]) => c >= 0.9 * wp.length).map(([id]) => id)).filter((id) => id !== BLEND && id !== ZERO);
  const rows = wp.filter((p) => models.every((m) => m in p.fc));
  const mae = (id: string) => (rows.length ? rows.reduce((s, p) => s + Math.abs(p.fc[id] - p.obs), 0) / rows.length : null);
  const blend = mae(BLEND);
  const maes = models.map((id) => ({ id, mae: mae(id)! })).filter((m) => m.mae != null);
  const median = quantile(maes.map((m) => m.mae), 0.5);
  const best = maes.length ? maes.reduce((a, b) => (b.mae < a.mae ? b : a)) : null;
  const improvement = blend != null && median != null && median > 0 ? 1 - blend / median : null;
  return { n: rows.length, models, blend, median, best, improvement, pass: improvement == null ? null : improvement >= PHASE4_MIN_IMPROVEMENT };
}

// ---------------------------------------------------------------- report

/** Blend first, then the catalogue's order, then anything else, then the zero baseline. */
export function orderModels(ids: Iterable<string>): string[] {
  const set = new Set(ids);
  const cat = Object.keys(MODELS).filter((id) => set.has(id));
  const rest = [...set].filter((id) => id !== BLEND && id !== ZERO && !MODELS[id]).sort();
  return [...(set.has(BLEND) ? [BLEND] : []), ...cat, ...rest, ...(set.has(ZERO) ? [ZERO] : [])];
}

const label = (id: string) => (id === BLEND ? 'Blend' : id === ZERO ? 'None (baseline)' : id === NBM.id ? 'NOAA NBM (benchmark)' : MODELS[id]?.label ?? id);

/**
 * The pairs a benchmark has, each holding only the blend, the benchmark and the zero baseline, so wet pairs
 * (`isWet`) count days either forecast or the observation reached the threshold.
 */
export function benchPairs(pairs: Pair[], id: string): Pair[] {
  return pairs.flatMap((p) => (p.bench?.[id] == null || p.fc[BLEND] == null ? [] : [{ ...p, fc: { [BLEND]: p.fc[BLEND], [id]: p.bench[id], [ZERO]: 0 } }]));
}
const fx = (v: Num | undefined, d = 1) => (v == null || !Number.isFinite(v) ? '–' : v.toFixed(d));
const pct = (v: Num | undefined) => (v == null || !Number.isFinite(v) ? '–' : `${Math.round(v * 100)}%`);
const thr = (t: number, unit: string) => `≥ ${Number.isInteger(t) ? t : t.toFixed(1)} ${unit}`;

/** A Markdown table; `left` is the number of leading text columns, or one 'l'/'r' per column. */
function table(head: string[], rows: string[][], left: number | string = 1): string {
  const align = head.map((_, i) => ((typeof left === 'number' ? i < left : left[i] === 'l') ? ':--' : '--:'));
  return [`| ${head.join(' | ')} |`, `| ${align.join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
}

function scoreRows(pairs: Pair[], q: Quantity, wet: number, big: number, tag: string): string[][] {
  const { thresholds } = QUANTITIES[q];
  const wp = pairs.filter((p) => isWet(p, wet));
  const ids = orderModels(new Set(pairs.flatMap((p) => Object.keys(p.fc))));
  return ids.flatMap((id) => {
    const c = continuous(rowsFor(wp, id), big);
    if (!c.n) return [];
    const cats = thresholds.map((t) => {
      const k = categorical(rowsFor(pairs, id), t);
      return id === ZERO ? '–' : `${fx(k.pod, 2)} / ${fx(k.far, 2)} / ${fx(k.csi, 2)}`;
    });
    return [[tag, label(id), String(c.n), fx(c.ratio, 2), fx(c.mae), fx(c.medAbs), String(c.nBig), fx(c.medRatio, 2),
      c.q25 == null ? '–' : `${fx(c.q25, 2)}–${fx(c.q75, 2)}`, pct(c.within), ...cats]];
  });
}

const scoreHead = (q: Quantity, first: string) => {
  const { unit, thresholds } = QUANTITIES[q];
  return [first, 'Model', 'n wet', 'Σfc/Σobs', `MAE (${unit})`, `Median abs err (${unit})`, 'n big', 'Median fc/obs', 'IQR fc/obs', 'Within ×1.5',
    ...thresholds.map((t) => `${thr(t, unit)} POD / FAR / CSI`)];
};

export interface ReportInput {
  loaded: LoadResult;
  /** The forecasts to score (after any date filter). */
  days: ForecastDay[];
  file: (id: string) => SeriesFile | null;
  generatedAt: string;
  unreadable?: number;
  sources?: string[];
}

export function renderReport(input: ReportInput): string {
  const { loaded, days, file } = input;
  const pr = buildPairs(days, file);
  const windows = WINDOW_SPANS.map((w) => ({ ...w, pairs: windowPairs(days, file, w.span) }));
  const out: string[] = [];
  const datasets: Dataset[] = ['cycles', 'backfill'];
  const qs: Quantity[] = ['snow', 'precip', 'swe'];
  const sel = (q: Quantity, ds: Dataset, leads?: number[]) =>
    pr.pairs.filter((p) => p.quantity === q && p.dataset === ds && (!leads || leads.includes(p.lead)));
  const dates = pr.pairs.map((p) => p.date).sort();

  out.push('# PowderWatch forecast verification', '');
  out.push(`Generated ${input.generatedAt}${input.sources?.length ? ` from ${input.sources.join(', ')}` : ''}.`, '');
  out.push('Definitions: **wet** pairs are days observed or forecast (by any model or the blend) at or above 1 cm / 1 mm, the same pairs for ' +
    'every model; **big** days are observed at or above 5 cm / 5 mm. Σfc/Σobs is the total forecast over the total observed on wet pairs. ' +
    '**None (baseline)** always forecasts nothing: a model that does no better than it has no skill at amounts. The **blend** is the ' +
    'family-balanced mean of the station models in the archive. POD / FAR / CSI: hits ÷ (hits + misses), false alarms ÷ (hits + false ' +
    'alarms), hits ÷ (hits + misses + false alarms), over all pairs.', '');

  // 1. Coverage
  out.push('## 1. Coverage', '');
  out.push(`- Records: ${loaded.cycles} cycles, ${loaded.backfills} backfill dates` +
    `${loaded.badRecords || input.unreadable ? `; ${loaded.badRecords + (input.unreadable ?? 0)} files skipped (not a record or unreadable)` : ''}` +
    `${loaded.badPoints ? `; ${loaded.badPoints} malformed points skipped` : ''}.`);
  const { cycles: dupC, backfillPoints: dupB } = loaded.duplicates;
  out.push(`- Duplicates dropped (the archives overlap; the higher record version, then the later generatedAt, was kept): ` +
    `${dupC} cycle record${dupC === 1 ? '' : 's'}, ${dupB} backfill station-day${dupB === 1 ? '' : 's'}.`);
  for (const ds of datasets) {
    const ds_ = days.filter((d) => d.dataset === ds);
    if (!ds_.length) continue;
    const runs = [...new Set(ds_.map((d) => d.run))].sort();
    out.push(`- ${ds === 'cycles' ? 'Cycles' : 'Backfill'}: ${runs.length} ` +
      `${ds === 'cycles' ? `cycles with station forecasts (${runs[0]} to ${runs.at(-1)})` : 'pseudo-runs'}, ` +
      `${ds_.length} station-day forecasts, ${pr.repDays[ds]} of them scored over report windows.`);
  }
  out.push(dates.length ? `- Days scored: ${dates[0]} to ${dates.at(-1)} (local forecast days).` : '- No forecast has a matching observation.');
  out.push(`- Mid-band points: ${loaded.midPoints} (not scored: no station measures at the mid band).`);
  if (pr.unscored.length) out.push(`- Not scored (the files hold depth only): ${pr.unscored.join(', ')}.`);
  if (pr.noFile.length) out.push(`- No observation file: ${pr.noFile.join(', ')}.`);
  const qcList = Object.entries(pr.qc);
  out.push(qcList.length
    ? `- SWE QC rejected ${qcList.reduce((s, [, d]) => s + d.length, 0)} station-days (density after the day > ${QC_MAX_DENSITY}, or a jump > ${QC_JUMP_MM} mm with < ${QC_JUMP_DEPTH_CM} cm more depth): ` +
      qcList.map(([s, d]) => `${s} (${d.length > 6 ? `${d.slice(0, 6).join(', ')} …` : d.join(', ')})`).join('; ') + '.'
    : '- SWE QC rejected no days.');
  out.push('');
  const covRows = qs.flatMap((q) => datasets.map((ds) => {
    const ps = sel(q, ds);
    if (!ps.length) return null;
    const by = new Map<string, number>();
    for (const p of ps) by.set(p.station, (by.get(p.station) ?? 0) + 1);
    return [QUANTITIES[q].title, ds, String(ps.length), [...by].sort().map(([s, n]) => `${s} (${n})`).join(', ')];
  })).filter((r): r is string[] => r != null);
  if (covRows.length) out.push(table(['Quantity', 'Dataset', 'Pairs', 'Stations (pairs)'], covRows, 'llrl'), '');

  // 2. Daily scores
  out.push('## 2. Daily scores by lead', '');
  for (const q of qs) {
    const { title, unit, wet, big, obs } = QUANTITIES[q];
    for (const ds of datasets) {
      const rows = LEAD_GROUPS.flatMap(([g, leads]) => scoreRows(sel(q, ds, leads), q, wet, big, g));
      if (!rows.length) continue;
      out.push(`### ${title} (${unit}), ${ds}`, '', `Observed: ${obs}.`, '', table(scoreHead(q, 'Lead'), rows, 2), '');
    }
  }

  // 3. Multi-day totals
  out.push('## 3. Totals over the first days of each run', '');
  out.push('Day 1 onward from each cycle; for the backfill, a pseudo-run is day 1 at lead 1, day 2 at lead 2, and so on. ' +
    `Wet = at least ${WINDOW_SPANS[0].wet} cm / mm in total; big = at least ${WINDOW_SPANS.map((w) => `${w.big} (${w.span} days)`).join(' / ')}.`, '');
  for (const q of ['snow', 'precip'] as const) {
    const { title, unit } = QUANTITIES[q];
    for (const ds of datasets) {
      const rows = windows.flatMap((w) => scoreRows(w.pairs.filter((p) => p.quantity === q && p.dataset === ds), q, w.wet, w.big, `${w.span} days`));
      if (!rows.length) continue;
      out.push(`### ${title} (${unit}), ${ds}`, '', table(scoreHead(q, 'Window'), rows, 2), '');
    }
  }

  // 4. Phase 4 criterion
  out.push('## 4. Phase 4 criterion: blend vs the median single model, days 1–3', '');
  out.push(`Pass: the blend's MAE is at least ${PHASE4_MIN_IMPROVEMENT * 100}% below the median single model's, on the same wet pairs ` +
    '(models present in at least 90% of them; pairs missing one are left out).', '');
  const p4 = qs.flatMap((q) => datasets.flatMap((ds) => ([['d1', [1]], ['d2', [2]], ['d3', [3]], ['d1–3', [1, 2, 3]]] as [string, number[]][]).map(([g, leads]) => {
    const r = phase4(sel(q, ds, leads), QUANTITIES[q].wet);
    if (!r.n) return null;
    return [QUANTITIES[q].title, ds, g, String(r.n), String(r.models.length), fx(r.blend), fx(r.median),
      r.improvement == null ? '–' : `${r.improvement >= 0 ? '' : '−'}${Math.abs(Math.round(r.improvement * 100))}%`,
      r.best ? `${label(r.best.id)} (${fx(r.best.mae)})` : '–', r.pass == null ? '–' : r.pass ? 'pass' : 'fail'];
  }))).filter((r): r is string[] => r != null);
  out.push(p4.length ? table(['Quantity', 'Dataset', 'Lead', 'n', 'Models', 'Blend MAE', 'Median model MAE', 'Improvement', 'Best single model (MAE)', 'Result'], p4, 'lllrrrrrll')
    : 'No wet pairs at days 1–3.', '');

  // 5. Ensembles
  out.push('## 5. Ensembles (cycle records)', '');
  const covEns = (['snow', 'precip'] as const).flatMap((q) => ENS_LEAD_GROUPS.map(([g, leads]) => {
    const rows = pr.ens.filter((e) => e.quantity === q && e.q && leads.includes(e.lead)).map((e) => ({ obs: e.obs, p10: e.q!.p10, p90: e.q!.p90 }));
    const c = coverage(rows);
    return c.n ? [q === 'snow' ? 'Snow vs board new snow' : 'Precipitation vs gauge', g, String(c.n), pct(c.inside), pct(c.below), pct(c.above)] : null;
  })).filter((r): r is string[] => r != null);
  if (covEns.length) {
    out.push('Share of observations inside the 10–90% range (about 80% if the spread is right):', '',
      table(['Quantity', 'Lead', 'n', 'Inside', 'Below p10', 'Above p90'], covEns, 2), '');
  } else out.push('No ensemble forecasts with matching observations.', '');
  const snowEns = pr.ens.filter((e) => e.quantity === 'snow' && e.pge);
  const thresholds = [...new Set(snowEns.flatMap((e) => e.thresholdsCm))].sort((a, b) => a - b);
  const chanceRows = (t: number, leads?: number[]) => snowEns.flatMap((e) => {
    const i = e.thresholdsCm.indexOf(t);
    const p = i >= 0 ? e.pge![i] : null;
    return p != null && (!leads || leads.includes(e.lead)) ? [{ p, o: e.obs >= t }] : [];
  });
  const brierRows = thresholds.flatMap((t) => ENS_LEAD_GROUPS.map(([g, leads]) => {
    const b = brier(chanceRows(t, leads));
    return b.n ? [thr(t, 'cm'), g, String(b.n), String(b.events), fx(b.base, 2), fx(b.bs, 3), fx(b.bsClim, 3), fx(b.skill, 2)] : null;
  })).filter((r): r is string[] => r != null);
  if (brierRows.length) {
    out.push('"Chance of snow totals" per day against board new snow. Skill = 1 − Brier / Brier of always forecasting the sample\'s own ' +
      'event frequency (in-sample climatology; > 0 is better than it):', '',
      table(['Threshold', 'Lead', 'n', 'Events', 'Base rate', 'Brier', 'Brier (climatology)', 'Skill'], brierRows, 2), '');
    const relRows = thresholds.flatMap((t) => reliability(chanceRows(t)).map((b) =>
      [thr(t, 'cm'), `${b.lo.toFixed(1)}–${b.hi.toFixed(1)}`, String(b.n), fx(b.meanP, 2), fx(b.freq, 2)]));
    out.push('Reliability, all leads (a reliable chance has observed frequency ≈ mean forecast):', '',
      table(['Threshold', 'Forecast chance', 'n', 'Mean forecast', 'Observed frequency'], relRows, 2), '');
  }

  // 6. Per station
  out.push('## 6. By station: blend, days 1–3', '');
  const stRows = qs.flatMap((q) => datasets.flatMap((ds) => {
    const ps = sel(q, ds, [1, 2, 3]).filter((p) => isWet(p, QUANTITIES[q].wet));
    return [...new Set(ps.map((p) => p.station))].sort().map((s) => {
      const sp = ps.filter((p) => p.station === s);
      const b = continuous(rowsFor(sp, BLEND), QUANTITIES[q].big);
      const z = continuous(rowsFor(sp, ZERO), QUANTITIES[q].big);
      return [QUANTITIES[q].title, ds, s, String(b.n), fx(b.ratio, 2), fx(b.mae), fx(z.mae)];
    });
  }));
  out.push(stRows.length ? table(['Quantity', 'Dataset', 'Station', 'n wet', 'Σfc/Σobs', 'Blend MAE', 'MAE of none'], stRows, 3) : 'Nothing to show.', '');

  // 7. Snow ratio and phase
  out.push('## 7. Snow ratio and rain/snow split at boards that melt their snow (blend, days 1–3)', '',
    `NOAA co-op observers report each day's new snow and its melted water, so the snow ratio and the phase can be checked apart from ` +
    `the amount. Snow days: at least ${RATIO_MIN_SNOW_CM} cm of new snow and ${RATIO_MIN_WATER_MM} mm of water. Ratio: new snow (cm) × 10 ÷ ` +
    `water (mm), observed, against the blend's snow over its solid water (precipitation − rain). Rain days: at least ${RAIN_DAY_MIN_MM} mm ` +
    `of water and no new snow; a false snow call is a blend forecast of at least ${FALSE_SNOW_CM} cm.`, '');
  const rp = ratioPhase(days, file);
  out.push(rp.length ? table(
    ['Dataset', 'Station', 'Snow days', 'Ratio obs', 'Ratio fc', 'Snow obs / fc (cm)', 'Water obs / fc (mm)', 'Fc rain share', 'Rain days', 'False snow calls'],
    rp.map((r) => [
      r.dataset, r.station, String(r.snowDays), fx(r.obsRatio), fx(r.fcRatio), `${fx(r.obsSnow, 0)} / ${fx(r.fcSnow, 0)}`,
      `${fx(r.obsWater, 0)} / ${fx(r.fcWater, 0)}`, r.fcRainShare == null ? '–' : `${Math.round(r.fcRainShare * 100)}%`,
      String(r.rainDays), String(r.falseSnow),
    ]), 2) : 'No board reports melted water.', '');

  // Limits
  const nSnow = sel('snow', 'cycles').length + sel('snow', 'backfill').length;
  // 8. NOAA NBM against the blend
  out.push('## 8. NOAA NBM (benchmark) against the blend, on the same pairs', '',
    'NBM\'s own snowfall and precipitation as published, at the points whose records hold it (the US stations and co-op boards, ' +
    'record version 3 backfills). Each row set uses only those pairs; wet pairs include days NBM forecast at or above the threshold.', '');
  let benchRows = 0;
  for (const q of ['snow', 'precip'] as const) {
    const { title, unit, wet, big } = QUANTITIES[q];
    for (const ds of datasets) {
      const rows = LEAD_GROUPS.flatMap(([g, leads]) => scoreRows(benchPairs(sel(q, ds, leads), NBM.id), q, wet, big, g));
      if (!rows.length) continue;
      benchRows += rows.length;
      out.push(`### ${title} (${unit}), ${ds}`, '', table(scoreHead(q, 'Lead'), rows, 2), '');
    }
  }
  if (!benchRows) out.push('No record holds NBM at a scored point.', '');

  out.push('## Limits', '');
  out.push(
    `- **Sample size.** ${pr.pairs.length} daily pairs (${nSnow} for new snow) from ${dates.length ? `${dates[0]} to ${dates.at(-1)}` : 'no dates'}. ` +
      'Days within one storm are not independent: the effective sample is closer to the number of storms. Phase 4 asks for a full season.',
    '- **Backfill records mix runs.** The Previous Runs API gives each hour as forecast 24 h × lead earlier, so one day blends several runs, ' +
      'and it has no ensembles.',
    `- **Alignment.** Local forecast days are compared with reports for the 24 h ending on the next morning (SLF, NOAA co-op) or on the same ` +
      `date (MeteoSwiss 06 UTC, JMA's JST day, SNOTEL midnight PST); a few hours apart except where report windows (\`rep\`) were archived ` +
      `(${pr.repDays.cycles + pr.repDays.backfill} station-day forecasts here). BC's SWE is a daily median, scored over a noon-to-noon (PST) ` +
      'window; its gauge steps are taken at 00:00 PST.',
    '- **Gauges miss snow in wind** (undercatch, often 10–30% or more), which makes forecasts look too wet against gauge precipitation.',
    `- **SWE gain is not snowfall.** It counts only the water the pack kept, in 0.1 in (2.5 mm) steps at SNOTEL, so it is scored only on ` +
      `cold days with a pack of at least ${PACK_MIN_MM} mm, after QC.`,
    '- **The blend here is not the site\'s headline blend.** It is the family-balanced mean of the global models archived at each station; ' +
      'the site\'s mid-band blend also uses regional models, and nothing measures at the mid band.',
    '- **New snow at boards** is measured at four sites outside the US and at NOAA co-op sites where `--coop` files are given; their ' +
      'elevations differ from the resorts\' bands.',
    '- **NBM is taken at each point\'s coordinates on its 2.5 km grid**; its snowfall is not adjusted to the point\'s elevation.',
    '',
  );
  return out.join('\n');
}

// ---------------------------------------------------------------- CLI

function jsonFiles(dir: string): string[] {
  const out: string[] = [];
  for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
    if (!rel.endsWith('.json') || rel.split(/[\\/]/).some((s) => s.startsWith('.'))) continue;
    const p = join(dir, rel);
    if (statSync(p).isFile()) out.push(p);
  }
  return out.sort();
}

function main() {
  const args = process.argv.slice(2);
  const archives: string[] = [];
  const opt: Record<string, string | undefined> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const v = args[i + 1];
    if (!['--archive', '--obs', '--coop', '--out', '--from', '--to'].includes(a) || v == null) throw new Error(`unknown or incomplete argument: ${a}`);
    if (a === '--archive') archives.push(v);
    else opt[a.slice(2)] = v;
    i++;
  }
  if (!archives.length || !opt.obs) {
    throw new Error('usage: score-verification --archive <dir> [--archive <dir>…] --obs <dir> [--coop <dir>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--out file.md]');
  }
  for (const k of ['from', 'to'] as const) if (opt[k] && !isDate(opt[k])) throw new Error(`--${k} must be YYYY-MM-DD`);

  const records: unknown[] = [];
  let unreadable = 0;
  for (const dir of archives) {
    for (const p of jsonFiles(dir)) {
      try {
        records.push(JSON.parse(readFileSync(p, 'utf-8')));
      } catch {
        unreadable++;
      }
    }
  }
  const loaded = loadRecords(records);
  const days = loaded.days.filter((d) => (!opt.from || d.date >= opt.from) && (!opt.to || d.date <= opt.to));
  const cache = new Map<string, SeriesFile | null>();
  const file = (id: string): SeriesFile | null => {
    if (!cache.has(id)) {
      const dir = sourceOf(id) === 'ghcn' ? opt.coop : opt.obs;
      let f: SeriesFile | null = null;
      if (dir && ID.test(id)) {
        try {
          f = parseSeriesFile(JSON.parse(readFileSync(join(dir, `${id}.json`), 'utf-8')));
        } catch {
          f = null;
        }
      }
      cache.set(id, f);
    }
    return cache.get(id)!;
  };
  const report = renderReport({
    loaded, days, file, unreadable, generatedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    sources: [...archives.map((a) => `archive ${a}`), `obs ${opt.obs}`, ...(opt.coop ? [`co-op ${opt.coop}`] : [])],
  });
  if (opt.out) {
    writeFileSync(opt.out, report);
    console.error(`wrote ${opt.out} (${loaded.cycles} cycle + ${loaded.backfills} backfill records)`);
  } else {
    process.stdout.write(report);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`score-verification failed: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
