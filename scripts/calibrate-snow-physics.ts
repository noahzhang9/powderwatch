/**
 * Calibration harness for the snow physics (src/lib/physics.ts). Replays the day-1 hourly forecast inputs
 * (Open-Meteo Previous Runs: temperature, humidity, precipitation) at the snow boards through candidate
 * settings, scores each day's new snow against the boards, and fits on one season while testing on the other.
 * "current" is the site's physics, regional corrections included (`physicsAt`); every other candidate changes
 * it, and "without regional corrections" drops them.
 * It also compares the forecast's daily mean temperature with SNOTEL's. It changes nothing in the repository:
 * it prints a Markdown report.
 *
 *   npx tsx scripts/calibrate-snow-physics.ts --dry-run          # points, seasons and estimated cost only
 *   npx tsx scripts/calibrate-snow-physics.ts [--obs DIR] [--coop DIR] [--out FILE]
 *
 * Inputs are fetched once into .cache/calibration/ (about 20 weighted calls per point and season) and reused.
 * Boards: the NOAA co-op boards (VERIFY_POINTS) and the stations that measure new snow (SLF, MeteoSwiss, JMA).
 * Days pair with observations as in scripts/score-verification.ts, over each point's report window.
 *
 * Env: CALIBRATE_MAX_COST (default 800), PW_CONTACT (URL added to the User-Agent).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESORTS } from '../src/config/resorts';
import { STATIONS, VERIFY_POINTS, type ReportEnd } from '../src/config/stations';
import { parsePreviousRuns, previousRunVar, type OmResponse } from '../src/lib/openmeteo';
import { PHASE_TW_HALF_WIDTH, PHASE_TW_MID, physicsAt, snowToLiquidRatio, wetBulb } from '../src/lib/physics';
import { SCENARIO_MODELS, hasData } from '../src/lib/requests';
import { isNum } from '../src/lib/stats';
import { addDays, daysBetween, localMidnightUnix } from '../src/lib/time';
import { observe, parseSeriesFile, stationBlend, valueAt, type SeriesFile } from './score-verification';
import { estimateCost } from './snapshot-plan';
import { reportWindow } from './verification';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, '.cache/calibration');
const MAX_COST = Number(process.env.CALIBRATE_MAX_COST ?? 800);
const CONTACT = process.env.PW_CONTACT;
const UA = `PowderWatch/0.2 (personal snow dashboard; physics calibration${CONTACT ? `; +${CONTACT}` : ''})`;
const VARS = ['temperature_2m', 'relative_humidity_2m', 'precipitation'];

export const SEASONS = [
  { name: '2024-25', from: '2024-11-01', to: '2025-04-30' },
  { name: '2025-26', from: '2025-11-01', to: '2026-04-30' },
];
const BOARD_STATIONS = ['slf-ATT2', 'slf-NEN3', 'ms-FIO', 'jma-16217'];

export interface CalPoint {
  id: string;
  name: string;
  lat: number;
  lon: number;
  elevation: number;
  tz: string;
  reportEnd?: ReportEnd;
  /** 'board': scored on new snow; 'temperature': SNOTEL, for the temperature check. */
  role: 'board' | 'temperature';
}

const tzOf = (resortId: string) => RESORTS.find((r) => r.id === resortId)!.tz;

export const CAL_POINTS: CalPoint[] = [
  ...VERIFY_POINTS.map((p): CalPoint => ({ id: p.id, name: p.name, lat: p.lat, lon: p.lon, elevation: p.elevation, tz: tzOf(p.resortId), reportEnd: p.reportEnd, role: 'board' })),
  ...STATIONS.filter((s) => BOARD_STATIONS.includes(s.id)).map((s): CalPoint => ({
    id: s.id, name: s.name, lat: s.lat, lon: s.lon, elevation: s.elevation, tz: tzOf(s.resortId), reportEnd: s.reportEnd, role: 'board',
  })),
  ...STATIONS.filter((s) => s.source === 'SNOTEL').map((s): CalPoint => ({
    id: s.id, name: s.name, lat: s.lat, lon: s.lon, elevation: s.elevation, tz: tzOf(s.resortId), role: 'temperature',
  })),
];

/** Day-1 inputs only: what each model forecast for each hour, one day ahead. */
export const calibrationUrl = (p: CalPoint, from: string, to: string) =>
  'https://previous-runs-api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: String(p.lat), longitude: String(p.lon), elevation: String(p.elevation),
    hourly: VARS.map((v) => previousRunVar(v, 1)).join(','), models: SCENARIO_MODELS.join(','),
    start_date: from, end_date: to, timezone: p.tz, timeformat: 'unixtime',
  }).toString();

// ---------------------------------------------------------------- candidate physics

export interface Candidate {
  name: string;
  /** °C added to the forecast temperature before the split, by point elevation (m). Humidity is held. */
  tOffset: (elevationM: number) => number;
  twMid: number;
  twHalf: number;
  /** Multiplies the snow-to-liquid ratio. */
  slrScale: number;
  /** Caps the snow-to-liquid ratio (a floor on fresh-snow density); none if unset. */
  slrCap?: number;
  /** Drops the point's regional correction (temperature and ratio cap). */
  raw?: boolean;
}

/** A point's regional correction, as the inputs carry it (physics.ts `PointPhysics`). */
export interface SitePhysics {
  tOffsetC: number;
  slrCap: number | null;
}
const NONE: SitePhysics = { tOffsetC: 0, slrCap: null };

export const CURRENT: Candidate = { name: 'current', tOffset: () => 0, twMid: PHASE_TW_MID, twHalf: PHASE_TW_HALF_WIDTH, slrScale: 1 };

/**
 * splitPrecip (src/lib/physics.ts) with a candidate's settings; CURRENT reproduces it exactly. `tC` already carries
 * the site's correction `site.tOffsetC` (as parsed), which `raw` candidates take back out.
 */
export function splitWith(
  precipMm: number, tC: number, rhPct: number, c: Candidate, elevationM: number, site: SitePhysics = NONE,
): { snowCm: number; rainMm: number } {
  if (!(precipMm > 0)) return { snowCm: 0, rainMm: 0 };
  const t = tC - (c.raw ? site.tOffsetC : 0) + c.tOffset(elevationM);
  const tw = wetBulb(t, rhPct);
  const lo = c.twMid - c.twHalf;
  const hi = c.twMid + c.twHalf;
  const frac = tw <= lo ? 1 : tw >= hi ? 0 : (hi - tw) / (hi - lo);
  const snowWater = precipMm * frac;
  const slr = Math.min(snowToLiquidRatio(t) * c.slrScale, c.slrCap ?? Infinity, (c.raw ? null : site.slrCap) ?? Infinity);
  return { snowCm: (snowWater * slr) / 10, rainMm: precipMm - snowWater };
}

/** An elevation ramp: `perKm` °C for each km above `fromM`. */
export const ramp = (perKm: number, fromM: number) => (z: number) => (perKm * Math.max(0, z - fromM)) / 1000;

export function candidates(): Candidate[] {
  const out: Candidate[] = [CURRENT];
  const base = { ...CURRENT };
  out.push({ ...base, name: 'without regional corrections', raw: true });
  for (const c of [-1, -0.5, 0.5, 1, 1.5, 2]) out.push({ ...base, name: `T ${c > 0 ? '+' : ''}${c} °C`, tOffset: () => c });
  for (const from of [800, 1000, 1200]) {
    for (const k of [0.5, 1, 1.5, 2, 2.5, 3]) out.push({ ...base, name: `T +${k} °C/km above ${from} m`, tOffset: ramp(k, from) });
  }
  for (const mid of [0.5, 0.75, 1.25, 1.5, 1.75, 2]) {
    for (const half of [0.5, 1, 1.5]) out.push({ ...base, name: `phase Tw ${mid} ± ${half}`, twMid: mid, twHalf: half });
  }
  for (const s of [0.75, 0.8, 0.85, 0.9, 0.95, 1.05]) out.push({ ...base, name: `ratio ×${s}`, slrScale: s });
  for (const cap of [8, 8.5, 9, 9.5, 10, 10.5, 11, 12]) out.push({ ...base, name: `ratio capped at ${cap}`, slrCap: cap });
  for (const k of [0.5, 1, 1.5, 2]) {
    for (const s of [0.85, 0.9, 0.95]) {
      for (const mid of [0.75, 1, 1.25]) {
        out.push({ ...base, name: `T +${k} °C/km above 1000 m, ratio ×${s}, phase Tw ${mid}`, tOffset: ramp(k, 1000), slrScale: s, twMid: mid });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- replay and scores

/** One model's day-1 hourly inputs at a point. */
export interface Hourly {
  modelId: string;
  time: number[];
  tC: (number | null)[];
  rh: (number | null)[];
  precip: (number | null)[];
  /** The point's regional correction; `tC` already includes `tOffsetC`. */
  site?: SitePhysics;
}

/** Sum of a candidate's snow (and rain) over (from, to]; null unless every hour has inputs. */
export function windowSnow(h: Hourly, from: number, to: number, c: Candidate, elevationM: number): { snowCm: number; rainMm: number; precipMm: number } | null {
  let snowCm = 0;
  let rainMm = 0;
  let precipMm = 0;
  let n = 0;
  for (let i = 0; i < h.time.length; i++) {
    if (h.time[i] <= from || h.time[i] > to) continue;
    const p = h.precip[i];
    const t = h.tC[i];
    if (!isNum(p) || !isNum(t)) return null;
    const s = splitWith(Math.max(0, p), t, h.rh[i] ?? 90, c, elevationM, h.site);
    snowCm += s.snowCm;
    rainMm += s.rainMm;
    precipMm += Math.max(0, p);
    n++;
  }
  return n === Math.round((to - from) / 3600) ? { snowCm, rainMm, precipMm } : null;
}

export const dayWindow = (p: Pick<CalPoint, 'tz' | 'reportEnd'>, day: string): [number, number] =>
  p.reportEnd ? reportWindow(day, p.reportEnd) : [localMidnightUnix(day, p.tz), localMidnightUnix(addDays(day, 1), p.tz)];

/** A big day for the categorical score (4 in, a "Chance of snow totals" threshold). */
export const BIG_DAY_CM = 10.16;

export interface BoardDay {
  date: string;
  obsSnow: number;
  /** Melted water on the board, where it reports it (co-op). */
  obsWater: number | null;
  windowS: [number, number];
}

export interface StationScore {
  id: string;
  n: number;
  mae: number;
  maeZero: number;
  /** Σ forecast ÷ Σ observed on days either is at least 1 cm. */
  ratio: number | null;
  /** Critical success index for days of at least BIG_DAY_CM: hits ÷ (hits + misses + false alarms). */
  csi?: number | null;
  /** Co-op only: median snow ratios on snow days, and false snow calls on rain days. */
  obsSlr?: number | null;
  fcSlr?: number | null;
  rainDays?: number;
  falseSnow?: number;
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
};

/** The blend's daily new snow at a board under a candidate, scored against the board. */
export function scoreBoard(p: CalPoint, models: Hourly[], days: BoardDay[], c: Candidate): StationScore {
  let n = 0;
  let ae = 0;
  let aeZero = 0;
  let wetFc = 0;
  let wetObs = 0;
  const obsSlr: number[] = [];
  const fcSlr: number[] = [];
  let rainDays = 0;
  let falseSnow = 0;
  let hits = 0;
  let misses = 0;
  let falseAlarms = 0;
  for (const d of days) {
    const per: Record<string, number> = {};
    const rain: Record<string, number> = {};
    const prec: Record<string, number> = {};
    for (const m of models) {
      const w = windowSnow(m, d.windowS[0], d.windowS[1], c, p.elevation);
      if (!w) continue;
      per[m.modelId] = w.snowCm;
      rain[m.modelId] = w.rainMm;
      prec[m.modelId] = w.precipMm;
    }
    const fc = stationBlend(per);
    if (fc == null) continue;
    n++;
    ae += Math.abs(fc - d.obsSnow);
    aeZero += d.obsSnow;
    if (fc >= 1 || d.obsSnow >= 1) {
      wetFc += fc;
      wetObs += d.obsSnow;
    }
    if (fc >= BIG_DAY_CM && d.obsSnow >= BIG_DAY_CM) hits++;
    else if (d.obsSnow >= BIG_DAY_CM) misses++;
    else if (fc >= BIG_DAY_CM) falseAlarms++;
    if (d.obsWater != null) {
      const pr = stationBlend(prec)!;
      const ra = stationBlend(rain)!;
      if (d.obsSnow >= 5 && d.obsWater >= 2.5) {
        obsSlr.push((10 * d.obsSnow) / d.obsWater);
        if (pr - ra >= 1) fcSlr.push((10 * fc) / (pr - ra));
      } else if (d.obsSnow === 0 && d.obsWater >= 5) {
        rainDays++;
        if (fc >= 2.54) falseSnow++;
      }
    }
  }
  const out: StationScore = {
    id: p.id, n, mae: n ? ae / n : NaN, maeZero: n ? aeZero / n : NaN, ratio: wetObs > 0 ? wetFc / wetObs : null,
    csi: hits + misses + falseAlarms ? hits / (hits + misses + falseAlarms) : null,
  };
  if (days.some((d) => d.obsWater != null)) Object.assign(out, { obsSlr: median(obsSlr), fcSlr: median(fcSlr), rainDays, falseSnow });
  return out;
}

/** The objective: the mean over boards of MAE ÷ the MAE of forecasting no snow (lower is better). */
export const objective = (scores: StationScore[]) => {
  const xs = scores.filter((s) => s.n && s.maeZero > 0).map((s) => s.mae / s.maeZero);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
};

/** Mean over boards of |ln(Σfc ÷ Σobs)|: how far totals are off either way (0 = unbiased; ln 1.5 ≈ 0.41). */
export const biasObjective = (scores: StationScore[]) => {
  const xs = scores.filter((s) => s.ratio != null && s.ratio > 0).map((s) => Math.abs(Math.log(s.ratio!)));
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
};

/** Mean over boards of the big-day CSI (higher is better). */
export const csiObjective = (scores: StationScore[]) => {
  const xs = scores.filter((s) => s.csi != null).map((s) => s.csi!);
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
};

/**
 * SWE gain at a SNOTEL station under a candidate: the blend's solid water (precipitation − rain) over each
 * local day against the observed gain on cold days with a pack (scripts/score-verification.ts `observe`).
 * `nearFreezing` keeps only days with a mean temperature from −3 to 0 °C, where the phase matters most.
 */
export function scoreSwe(p: CalPoint, models: Hourly[], f: SeriesFile | null, from: string, to: string, c: Candidate, nearFreezing = false) {
  let n = 0;
  let ae = 0;
  let sumFc = 0;
  let sumObs = 0;
  for (let i = 0; i <= daysBetween(from, to); i++) {
    const date = addDays(from, i);
    if (nearFreezing) {
      const t = valueAt(f, 'tavgC', date);
      if (t == null || t < -3 || t > 0) continue;
    }
    const [a, b] = dayWindow(p, date);
    const solid: Record<string, number> = {};
    const rain: Record<string, number> = {};
    for (const m of models) {
      const w = windowSnow(m, a, b, c, p.elevation);
      if (!w) continue;
      solid[m.modelId] = w.precipMm - w.rainMm;
      rain[m.modelId] = w.rainMm;
    }
    const fc = stationBlend(solid);
    if (fc == null) continue;
    const o = observe(p.id, date, 'swe', f, stationBlend(rain));
    if (typeof o !== 'number') continue;
    n++;
    ae += Math.abs(fc - o);
    sumFc += fc;
    sumObs += o;
  }
  return { n, absErr: ae, sumFc, sumObs };
}

// ---------------------------------------------------------------- I/O

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

async function fetchJson(url: string): Promise<OmResponse> {
  let wait = 5000;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(120_000) });
    const text = await res.text();
    if (res.ok) return JSON.parse(text) as OmResponse;
    if (attempt >= 3 || (res.status !== 429 && res.status < 500)) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    await sleep(wait);
    wait *= 3;
  }
}

async function inputs(p: CalPoint, season: (typeof SEASONS)[number], dryRun: boolean): Promise<{ hourly: Hourly[] | null; cost: number }> {
  // A day either side, so report windows that cross midnight are whole.
  const url = calibrationUrl(p, addDays(season.from, -1), addDays(season.to, 1));
  const path = join(CACHE, `${p.id}-${season.name}.json`);
  const cached = await readFile(path, 'utf-8').then((t) => JSON.parse(t) as OmResponse).catch(() => null);
  const cost = cached ? 0 : estimateCost(url);
  if (dryRun) return { hourly: null, cost };
  const json = cached ?? await fetchJson(url);
  if (!cached) {
    await mkdir(CACHE, { recursive: true });
    await writeFile(path, JSON.stringify(json));
    await sleep(Math.ceil((estimateCost(url) / 300) * 60_000)); // under 300 weighted calls a minute
  }
  const physics = physicsAt(p.lat, p.lon, p.elevation);
  const site = { tOffsetC: physics.tOffsetC, slrCap: physics.slrCap };
  const hourly = parsePreviousRuns(json, SCENARIO_MODELS, 1, physics).filter(hasData)
    .map((s) => ({ modelId: s.modelId, time: s.time, tC: s.tC, rh: s.rh, precip: s.precip, site }));
  return { hourly, cost };
}

const loadFile = async (dir: string, id: string): Promise<SeriesFile | null> =>
  readFile(join(dir, `${id}.json`), 'utf-8').then((t) => parseSeriesFile(JSON.parse(t))).catch(() => null);

const fx = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(d));
const table = (head: string[], rows: string[][]) =>
  [`| ${head.join(' | ')} |`, `| ${head.map((_, i) => (i ? '--:' : ':--')).join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const obsDir = resolve(arg('--obs') ?? join(ROOT, 'public/data/obs'));
  const coopDir = resolve(arg('--coop') ?? join(ROOT, '.cache/verification-obs'));
  let cost = 0;
  const data = new Map<string, Hourly[]>();
  for (const p of CAL_POINTS) {
    for (const s of SEASONS) {
      const r = await inputs(p, s, true);
      cost += r.cost;
    }
  }
  console.error(`${CAL_POINTS.length} points × ${SEASONS.length} seasons; estimated cost of what isn't cached: ${cost.toFixed(1)} weighted calls`);
  if (dryRun) return;
  if (cost > MAX_COST) throw new Error(`estimated cost ${cost.toFixed(0)} is over CALIBRATE_MAX_COST (${MAX_COST})`);
  for (const p of CAL_POINTS) {
    for (const s of SEASONS) data.set(`${p.id}|${s.name}`, (await inputs(p, s, false)).hourly!);
  }

  const files = new Map<string, SeriesFile | null>();
  for (const p of CAL_POINTS) files.set(p.id, await loadFile(p.id.startsWith('ghcn-') ? coopDir : obsDir, p.id));
  const boards = CAL_POINTS.filter((p) => p.role === 'board');
  const boardDays = new Map<string, BoardDay[]>();
  for (const p of boards) {
    for (const s of SEASONS) {
      const f = files.get(p.id) ?? null;
      const days: BoardDay[] = [];
      for (let i = 0; i <= daysBetween(s.from, s.to); i++) {
        const date = addDays(s.from, i);
        const o = observe(p.id, date, 'snow', f, null);
        if (typeof o !== 'number') continue;
        const water = p.id.startsWith('ghcn-') ? valueAt(f, 'precipMm', addDays(date, 1)) : null;
        days.push({ date, obsSnow: o, obsWater: water, windowS: dayWindow(p, date) });
      }
      boardDays.set(`${p.id}|${s.name}`, days);
    }
  }

  const scoreAll = (c: Candidate, season: string) =>
    boards.map((p) => scoreBoard(p, data.get(`${p.id}|${season}`) ?? [], boardDays.get(`${p.id}|${season}`) ?? [], c));
  const cands = candidates();
  const results = cands.map((c) => ({ c, by: Object.fromEntries(SEASONS.map((s) => [s.name, scoreAll(c, s.name)])) as Record<string, StationScore[]> }));
  const obj = (r: (typeof results)[number], season: string, ids?: string[]) => objective(r.by[season].filter((x) => !ids || ids.includes(x.id)));
  const coop = VERIFY_POINTS.map((p) => p.id);
  const others = boards.map((p) => p.id).filter((id) => !coop.includes(id));
  const current = results[0];

  const out: string[] = ['# Snow physics calibration', ''];
  out.push(`Day-1 Previous Runs inputs at ${boards.length} boards, seasons ${SEASONS.map((s) => `${s.from} to ${s.to}`).join(' and ')}. ` +
    'Objective: the mean over boards of the blend\'s daily new-snow MAE ÷ the MAE of forecasting none (lower is better; 1 = no skill).', '');
  out.push('## Boards under the current physics', '');
  out.push(table(['Board', 'Elev.', 'Season', 'Days', 'MAE (cm)', 'MAE of none', 'Σfc/Σobs', 'Ratio obs', 'Ratio fc', 'Rain days', 'False snow'],
    SEASONS.flatMap((s) => current.by[s.name].map((x) => [
      x.id, `${CAL_POINTS.find((p) => p.id === x.id)!.elevation} m`, s.name, String(x.n), fx(x.mae), fx(x.maeZero), fx(x.ratio), fx(x.obsSlr, 1), fx(x.fcSlr, 1),
      x.rainDays == null ? '' : String(x.rainDays), x.falseSnow == null ? '' : String(x.falseSnow),
    ]))), '');

  for (const [fit, test] of [[SEASONS[0].name, SEASONS[1].name], [SEASONS[1].name, SEASONS[0].name]]) {
    const ranked = [...results].sort((a, b) => obj(a, fit) - obj(b, fit));
    out.push(`## Fit on ${fit}, test on ${test}`, '');
    const rows = [current, ...ranked.slice(0, 8).filter((r) => r !== current)].map((r) => [
      r.c.name, fx(obj(r, fit), 3), fx(obj(r, test), 3), fx(obj(r, test, coop), 3), fx(obj(r, test, others), 3),
      ...coop.map((id) => { const x = r.by[test].find((s) => s.id === id)!; return `${fx(x.ratio)} / ${fx(x.fcSlr, 1)} / ${x.falseSnow ?? '–'}`; }),
    ]);
    out.push(table(['Candidate', `Fit (${fit})`, `Test (${test})`, 'Test, co-op', 'Test, other boards',
      ...coop.map((id) => `${id} Σfc/Σobs / ratio fc / false snow (test)`)], rows), '');
  }

  // Which single change helps each region on both seasons?
  const best = (ids: string[]) => [...results].sort((a, b) => SEASONS.reduce((s, x) => s + obj(a, x.name, ids), 0) - SEASONS.reduce((s, x) => s + obj(b, x.name, ids), 0))[0];
  out.push('## Best on both seasons, by region', '');
  out.push(table(['Boards', 'Best candidate', 'Objective (both seasons)', 'Current'], [
    ['co-op (Washington)', best(coop).c.name, fx(SEASONS.reduce((s, x) => s + obj(best(coop), x.name, coop), 0) / SEASONS.length, 3), fx(SEASONS.reduce((s, x) => s + obj(current, x.name, coop), 0) / SEASONS.length, 3)],
    ['other boards (Alps, Japan)', best(others).c.name, fx(SEASONS.reduce((s, x) => s + obj(best(others), x.name, others), 0) / SEASONS.length, 3), fx(SEASONS.reduce((s, x) => s + obj(current, x.name, others), 0) / SEASONS.length, 3)],
    ['all', best([...coop, ...others]).c.name, fx(SEASONS.reduce((s, x) => s + obj(best([...coop, ...others]), x.name), 0) / SEASONS.length, 3), fx(SEASONS.reduce((s, x) => s + obj(current, x.name), 0) / SEASONS.length, 3)],
  ]), '');

  // All three scores on both seasons: MAE alone rewards forecasting less snow, so a candidate must not win by shrinking.
  const both = (f: (x: StationScore[]) => number, r: (typeof results)[number]) => SEASONS.reduce((acc, x) => acc + f(r.by[x.name]), 0) / SEASONS.length;
  const rawPhysics = results.find((r) => r.c.raw)!;
  const shortlist = [current, rawPhysics, ...[...results].sort((a, b) => both(objective, a) - both(objective, b)).slice(0, 5),
    ...[...results].sort((a, b) => both(biasObjective, a) - both(biasObjective, b)).slice(0, 5)]
    .filter((r, i, xs) => xs.indexOf(r) === i);
  out.push('## Candidates on all three scores (mean of both seasons)', '',
    `MAE ÷ MAE of none (lower is better), mean |ln(Σfc ÷ Σobs)| (lower is better; 0.41 is a factor of 1.5), and the mean CSI for days of at least ${BIG_DAY_CM} cm (higher is better). Then each board's Σfc ÷ Σobs, 2024-25 / 2025-26.`, '');
  out.push(table(['Candidate', 'MAE score', 'Bias score', 'CSI', ...boards.map((b) => b.id)], shortlist.map((r) => [
    r.c.name, fx(both(objective, r), 3), fx(both(biasObjective, r), 3), fx(both(csiObjective, r), 3),
    ...boards.map((b) => SEASONS.map((x) => fx(r.by[x.name].find((y) => y.id === b.id)!.ratio)).join(' / ')),
  ])), '');

  // Washington only: the co-op boards, every candidate, fit one season and test the other on all three scores.
  out.push('## Washington co-op boards: fit on one season, test on the other', '',
    'For each direction, the three best candidates on the fit season\'s MAE score, and the current physics, scored on the test season: MAE score, bias score, CSI, then Paradise and Hyak Σfc ÷ Σobs and forecast ratio.', '');
  const wa = (r: (typeof results)[number], season: string) => r.by[season].filter((x) => coop.includes(x.id));
  const waRows: string[][] = [];
  for (const [fit, test] of [[SEASONS[0].name, SEASONS[1].name], [SEASONS[1].name, SEASONS[0].name]]) {
    const ranked = [...results].sort((a, b) => objective(wa(a, fit)) - objective(wa(b, fit)));
    for (const r of [current, rawPhysics, ...ranked.filter((x) => x !== current && x !== rawPhysics).slice(0, 3)]) {
      const t = wa(r, test);
      const par = t.find((x) => x.id === coop[0])!;
      const hy = t.find((x) => x.id === coop[1])!;
      waRows.push([`${fit} → ${test}`, r.c.name, fx(objective(t), 3), fx(biasObjective(t), 3), fx(csiObjective(t), 3),
        `${fx(par.ratio)} / ${fx(par.fcSlr, 1)} (obs ${fx(par.obsSlr, 1)})`, `${fx(hy.ratio)} / ${fx(hy.fcSlr, 1)} (obs ${fx(hy.obsSlr, 1)})`]);
    }
  }
  out.push(table(['Fit → test', 'Candidate', 'MAE score', 'Bias score', 'CSI', `${coop[0]} Σfc÷Σobs / ratio`, `${coop[1]} Σfc÷Σobs / ratio`], waRows), '');

  // SWE gain at the SNOTEL stations: not used in the fit, so a check on it.
  const sweCands = [current, rawPhysics, ...shortlist.filter((r) => r !== current && r !== rawPhysics && r.c.slrScale === 1 && r.c.twMid === CURRENT.twMid)];
  out.push('## SWE gain at the SNOTEL stations (not used in the fit; blend, day 1, both seasons)', '',
    'Cold days with a pack, after QC, as in the verification report; then only the days with a mean temperature from −3 to 0 °C. MAE (mm) and Σfc ÷ Σobs.', '');
  const sweRows: string[][] = [];
  for (const p of CAL_POINTS.filter((x) => x.role === 'temperature')) {
    for (const near of [false, true]) {
      const cells = sweCands.map((r) => {
        const t = SEASONS.map((sn) => scoreSwe(p, data.get(`${p.id}|${sn.name}`) ?? [], files.get(p.id) ?? null, sn.from, sn.to, r.c, near))
          .reduce((x, y) => ({ n: x.n + y.n, absErr: x.absErr + y.absErr, sumFc: x.sumFc + y.sumFc, sumObs: x.sumObs + y.sumObs }));
        return t.n ? `${fx(t.absErr / t.n)} / ${fx(t.sumObs > 0 ? t.sumFc / t.sumObs : null)}` : '–';
      });
      const n = SEASONS.reduce((x, sn) => x + scoreSwe(p, data.get(`${p.id}|${sn.name}`) ?? [], files.get(p.id) ?? null, sn.from, sn.to, CURRENT, near).n, 0);
      sweRows.push([p.id, `${p.elevation} m`, near ? '−3…0 °C' : 'all cold', String(n), ...cells]);
    }
  }
  out.push(table(['Station', 'Elev.', 'Days', 'n', ...sweCands.map((r) => `${r.c.name}: MAE / Σfc÷Σobs`)], sweRows), '');

  // Temperature: the blend's daily mean (local day) against each station's measured daily mean (SNOTEL, SLF).
  out.push('## Forecast temperature against stations (blend, day 1, daily mean − measured, °C)', '');
  const tRows: string[][] = [];
  for (const p of CAL_POINTS.filter((x) => files.get(x.id)?.series.tavgC)) {
    const f = files.get(p.id) ?? null;
    const wet: number[] = [];
    const dry: number[] = [];
    for (const s of SEASONS) {
      const models = data.get(`${p.id}|${s.name}`) ?? [];
      for (let i = 0; i <= daysBetween(s.from, s.to); i++) {
        const date = addDays(s.from, i);
        const obs = valueAt(f, 'tavgC', date);
        if (obs == null) continue;
        const [a, b] = dayWindow(p, date);
        const means: Record<string, number> = {};
        const prec: Record<string, number> = {};
        for (const m of models) {
          let sum = 0;
          let pr = 0;
          let n = 0;
          for (let k = 0; k < m.time.length; k++) {
            if (m.time[k] <= a || m.time[k] > b || !isNum(m.tC[k])) continue;
            sum += m.tC[k] as number;
            pr += Math.max(0, (m.precip[k] as number) ?? 0);
            n++;
          }
          if (n === 24) {
            means[m.modelId] = sum / n;
            prec[m.modelId] = pr;
          }
        }
        const t = stationBlend(means);
        if (t == null) continue;
        (stationBlend(prec)! >= 5 ? wet : dry).push(t - obs);
      }
    }
    const mean = (xs: number[]) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : NaN);
    const warm = physicsAt(p.lat, p.lon, p.elevation).tOffsetC;
    tRows.push([p.id, p.name, `${p.elevation} m`, fx(warm), String(wet.length), fx(mean(wet)), fx(mean(wet) - warm), String(dry.length), fx(mean(dry)), fx(mean(dry) - warm)]);
  }
  out.push(table(['Station', 'Name', 'Elev.', 'Correction', 'Wet days (fc ≥ 5 mm)', 'Bias wet', 'Bias wet, uncorrected', 'Dry days', 'Bias dry', 'Bias dry, uncorrected'], tRows), '');
  out.push('SNOTEL TAVG is the midnight-to-midnight (PST) mean, the local day in winter; SLF\'s is the mean of its 30-minute readings over the ' +
    'local (Europe/Zurich) day, from unheated, unventilated sensors that can read warm on sunny days.', '');

  const text = out.join('\n');
  const dest = arg('--out');
  if (dest) {
    await writeFile(resolve(dest), text);
    console.error(`wrote ${resolve(dest)}`);
  } else process.stdout.write(text);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`calibration failed: ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
