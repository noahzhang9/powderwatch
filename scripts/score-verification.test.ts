import { describe, expect, it } from 'vitest';
import { NBM } from '../src/config/models';
import { addDays as addDaysIso } from '../src/lib/time';
import {
  BLEND, PACK_MIN_MM, ZERO, benchPairs, brier, buildPairs, categorical, continuous, coverage, forecastFor, isWet, loadRecords, observe, orderModels,
  parseSeriesFile, phase4, quantitiesFor, ratioPhase, reliability, renderReport, rowsFor, stationBlend, windowFor, windowPairs,
  type ForecastDay, type Pair, type SeriesFile,
} from './score-verification';

const IFS = 'ecmwf_ifs025';
const AIFS = 'ecmwf_aifs025_single';
const GFS = 'gfs_global';
const GEM = 'gem_global';

const file = (start: string, series: SeriesFile['series']): SeriesFile => ({ start, series });
/** Local-day fields for one model over a point's days. */
const fields = (snow: number[], precip: number[], rain: number[]) => ({ snow, precip, rain, tmin: snow.map(() => -5), tmax: snow.map(() => -1) });

const ensFields = (p50: number[]) => ({
  ensembles: ['ecmwf_ifs025'], members: 51, centres: p50.map(() => 5),
  snow: { p10: p50.map((v) => v / 2), p50, p90: p50.map((v) => v * 2) },
  precip: { p10: p50.map((v) => v / 2), p50, p90: p50.map((v) => v * 2) },
  pge: p50.map((v) => [v >= 2.54 ? 0.9 : 0.1, v >= 10.16 ? 0.6 : 0.05, 0, 0, 0]),
  win: { days: [3, 7, 10], snow: { p10: [0, 0, 0], p50: [0, 0, 0], p90: [0, 0, 0] }, pge: [[0, 0, 0, 0, 0]] },
});

const DAYS = ['2026-11-25', '2026-11-26', '2026-11-27'];

function cycleRecord(points: unknown[], cycle = '2026-11-24T12Z') {
  return {
    v: 1, kind: 'cycle', cycle, generatedAt: '2026-11-24T20:00Z', thresholdsCm: [2.54, 10.16, 20.32, 30.48, 50.8],
    runs: {}, lagging: [], skipped: [], unknownKey: { ignored: true }, points,
  };
}

const slfPoint = (over: Record<string, unknown> = {}) => ({
  resort: 'verbier', tz: 'Europe/Zurich', days: DAYS, kind: 'station', id: 'slf-ATT2', lat: 46.1, lon: 7.2, elev: 2550,
  models: { [IFS]: fields([10, 0, 4], [9, 0, 4], [0, 0, 0]), [GFS]: fields([6, 2, 0], [5, 2, 0], [0, 0, 0]) },
  ens: ensFields([8, 1, 2]),
  ...over,
});

const midPoint = { resort: 'verbier', tz: 'Europe/Zurich', days: DAYS, kind: 'mid', id: 'mid', lat: 46, lon: 7, elev: 2000, models: {}, ens: null };

function backfillRecord(date: string, points: unknown[]) {
  return { v: 1, kind: 'backfill', date, generatedAt: '2026-11-20T01:00Z', source: 'open-meteo-previous-runs', leads: [1, 2, 3], points };
}

const bfPoint = (id: string, snow: number[], precip = snow, rain = snow.map(() => 0)) => ({
  resort: 'crystal', kind: 'station', id, lat: 46.9, lon: -121.5, elev: 1646, tz: 'America/Los_Angeles',
  models: { [IFS]: fields(snow, precip, rain), [GFS]: fields(snow.map((v) => v * 2), precip.map((v) => v * 2), rain) },
});

describe('loadRecords', () => {
  it('flattens cycle station points by day and lead, keeps the ensemble and counts mid points', () => {
    const r = loadRecords([cycleRecord([midPoint, slfPoint()])]);
    expect(r).toMatchObject({ cycles: 1, backfills: 0, midPoints: 1, badRecords: 0, badPoints: 0 });
    expect(r.days.map((d) => [d.date, d.lead, d.run, d.rep])).toEqual([
      ['2026-11-25', 1, '2026-11-24T12Z', false], ['2026-11-26', 2, '2026-11-24T12Z', false], ['2026-11-27', 3, '2026-11-24T12Z', false],
    ]);
    expect(r.days[2].models[IFS]).toEqual({ snow: 4, precip: 4, rain: 0 });
    expect(r.days[0].ens).toEqual({ snow: { p10: 4, p50: 8, p90: 16 }, precip: { p10: 4, p50: 8, p90: 16 }, pge: [0.9, 0.05, 0, 0, 0] });
    expect(r.days[0].thresholdsCm).toEqual([2.54, 10.16, 20.32, 30.48, 50.8]);
  });

  it('reads report windows (rep, record v 2) when a point has them, with the local-day ensemble as fallback', () => {
    const rep = { end: { tz: 'UTC', hour: 6 }, models: { [IFS]: { snow: [7, 3, 1], precip: [7, 3, 1], rain: [0, 0, 0] } } };
    const noEns = loadRecords([{ ...cycleRecord([slfPoint({ rep })]), v: 2 }]);
    expect(noEns.days[0]).toMatchObject({ rep: true, repModels: { [IFS]: { snow: 7, precip: 7, rain: 0 } } });
    expect(noEns.days[0].models[IFS].snow).toBe(10); // the local day is kept beside it
    const used = forecastFor(noEns.days[0], 'snow');
    expect(used).toMatchObject({ rep: true, models: { [IFS]: { snow: 7 } } });
    expect(Object.keys(used.models)).toEqual([IFS]);
    expect(used.ens?.snow?.p50).toBe(8);
    const withEns = loadRecords([{ ...cycleRecord([slfPoint({ rep: { ...rep, ens: ensFields([5, 5, 5]) } })]), v: 2 }]);
    expect(forecastFor(withEns.days[0], 'snow').ens?.snow?.p50).toBe(5);
  });

  it("scores BC's gauge over the local day but its SWE over the report window", () => {
    expect(windowFor('bc-3A20P', 'precip')).toBe('day');
    expect(windowFor('bc-3A20P', 'swe')).toBe('rep');
    expect(windowFor('ghcn-USC00456898', 'precip')).toBe('rep');
    expect(windowFor('ms-FIO', 'snow')).toBe('rep');
    const rep = { end: { tz: 'Etc/GMT+8', hour: 12 }, models: { [IFS]: { snow: [7, 3, 1], precip: [7, 3, 1], rain: [0, 0, 0] } } };
    const [d] = loadRecords([{ ...cycleRecord([slfPoint({ id: 'bc-3A20P', rep })]), v: 2 }]).days;
    expect(forecastFor(d, 'precip')).toMatchObject({ rep: false, models: { [IFS]: { precip: 9 } } });
    expect(forecastFor(d, 'swe')).toMatchObject({ rep: true, models: { [IFS]: { precip: 7 } } });
  });

  it('assigns backfill leads to pseudo-runs issued `lead` days before the valid date', () => {
    const r = loadRecords([backfillRecord('2026-11-10', [bfPoint('snotel-642', [1, 2, 3])])]);
    expect(r.backfills).toBe(1);
    expect(r.days.map((d) => [d.lead, d.run, d.models[IFS].snow])).toEqual([[1, '2026-11-09', 1], [2, '2026-11-08', 2], [3, '2026-11-07', 3]]);
  });

  it('skips malformed input, ignores unknown keys and keeps the first of two equal copies', () => {
    const first = cycleRecord([slfPoint()]);
    const second = cycleRecord([slfPoint({ models: { [IFS]: fields([99, 99, 99], [99, 99, 99], [0, 0, 0]) } })]);
    const r = loadRecords([
      null, { kind: 'cycle' }, { kind: 'other', points: [] }, first, second,
      cycleRecord([slfPoint({ id: '../../etc' }), 'junk'], '2026-11-25T00Z'),
    ]);
    expect(r.badRecords).toBe(3);
    expect(r.badPoints).toBe(2);
    expect(r.cycles).toBe(2);
    expect(r.duplicates).toEqual({ cycles: 1, backfillPoints: 0 });
    expect(r.days).toHaveLength(3);
    expect(r.days[0].models[IFS].snow).toBe(10);
  });

  it('reads each cycle and each backfill station-day once across overlapping archives: higher v, then later generatedAt', () => {
    const v1 = { ...backfillRecord('2026-11-10', [bfPoint('snotel-642', [1, 1, 1]), bfPoint('slf-ATT2', [2, 2, 2])]), generatedAt: '2026-11-25T00:00Z' };
    const v2 = {
      ...backfillRecord('2026-11-10', [bfPoint('snotel-642', [5, 5, 5]), bfPoint('ghcn-USC00456898', [7, 7, 7])]), v: 2, generatedAt: '2026-11-20T00:00Z',
    };
    const oldCycle = { ...cycleRecord([slfPoint({ models: { [IFS]: fields([1, 1, 1], [1, 1, 1], [0, 0, 0]) } })]), generatedAt: '2026-11-24T19:00Z' };
    const newCycle = { ...cycleRecord([slfPoint({ models: { [IFS]: fields([3, 3, 3], [3, 3, 3], [0, 0, 0]) } })]), generatedAt: '2026-11-24T21:00Z' };
    const v2Cycle = { ...cycleRecord([slfPoint({ models: { [IFS]: fields([8, 8, 8], [8, 8, 8], [0, 0, 0]) } })]), v: 2, generatedAt: '2026-11-24T18:00Z' };
    for (const order of [[v1, v2, oldCycle, newCycle], [v2, v1, newCycle, oldCycle]]) {
      const r = loadRecords(order);
      expect(r.duplicates).toEqual({ cycles: 1, backfillPoints: 1 });
      expect(r).toMatchObject({ cycles: 1, backfills: 1 });
      const lead1 = (id: string, ds: string) => r.days.find((d) => d.station === id && d.dataset === ds && d.lead === 1)?.models[IFS].snow;
      expect(lead1('snotel-642', 'backfill')).toBe(5); // v2 wins over v1, though generated earlier
      expect(lead1('slf-ATT2', 'backfill')).toBe(2); // only in v1
      expect(lead1('ghcn-USC00456898', 'backfill')).toBe(7); // only in v2
      expect(lead1('slf-ATT2', 'cycles')).toBe(3); // same v: the later generatedAt
      expect(r.days.filter((d) => d.dataset === 'backfill')).toHaveLength(3 * 3);
    }
    const withV2 = loadRecords([newCycle, v2Cycle, oldCycle]);
    expect(withV2.duplicates.cycles).toBe(2);
    expect(withV2.days.find((d) => d.lead === 1)?.models[IFS].snow).toBe(8);
  });
});

describe('observations', () => {
  const START = '2026-11-20';
  it('aligns each board source as src/lib/recent.ts does', () => {
    const hn = file(START, { newSnowCm: [0, 1, 2, 3, 4, 5, 6, 7] });
    expect(observe('slf-ATT2', '2026-11-22', 'snow', hn, null)).toBe(3);
    expect(observe('ms-FIO', '2026-11-22', 'snow', hn, null)).toBe(2);
    expect(observe('jma-16217', '2026-11-22', 'snow', hn, null)).toBe(2);
    const coop = file(START, { snowCm: [0, 10, 20, 30], precipMm: [0, 1, 2, 3] });
    expect(observe('ghcn-USC00456898', '2026-11-21', 'snow', coop, null)).toBe(20);
    expect(observe('ghcn-USC00456898', '2026-11-21', 'precip', coop, null)).toBe(2);
    expect(observe('slf-ATT2', '2026-12-30', 'snow', hn, null)).toBeNull();
    expect(quantitiesFor('eccc-1101300')).toEqual([]);
    expect(quantitiesFor('snotel-642')).toEqual(['precip', 'swe']);
  });

  it('takes gauge precipitation from the next date (the 24 h ending at the reading that opens it)', () => {
    const g = file(START, { precipMm: [0, 12.5, 0, -1, null] });
    expect(observe('snotel-642', '2026-11-20', 'precip', g, null)).toBe(12.5);
    expect(observe('bc-3A20P', '2026-11-21', 'precip', g, null)).toBe(0);
    expect(observe('snotel-642', '2026-11-22', 'precip', g, null)).toBeNull(); // negative: not a value
    expect(observe('snotel-642', '2026-11-23', 'precip', g, null)).toBeNull();
    expect(observe('snotel-642', '2026-11-20', 'precip', file(START, { sweMm: [1, 2] }), null)).toBeNull();
    expect(observe('slf-ATT2', '2026-11-20', 'precip', g, null)).toBeNull();
  });

  it('scores SWE gain only on cold days with a pack, clipped at 0', () => {
    const s = file(START, { sweMm: [20, 30, 40, 38, 50, 60], depthCm: [100, 110, 120, 118, 140, 150], tavgC: [-3, -3, 1, -2, null, -1] });
    expect(observe('snotel-642', '2026-11-20', 'swe', s, null)).toBeNull(); // pack 20 < 25
    expect(observe('snotel-642', '2026-11-21', 'swe', s, null)).toBe(10);
    expect(observe('snotel-642', '2026-11-22', 'swe', s, null)).toBeNull(); // 1 °C
    expect(observe('snotel-642', '2026-11-23', 'swe', s, null)).toBe(12);
    expect(observe('snotel-642', '2026-11-24', 'swe', s, null)).toBeNull(); // no temperature that day
    const melt = file(START, { sweMm: [40, 35], depthCm: [100, 95], tavgC: [-1] });
    expect(observe('snotel-642', '2026-11-20', 'swe', melt, null)).toBe(0);
    expect(PACK_MIN_MM).toBe(25);
  });

  it('uses the blend rain as the cold-day test where there is no temperature series (BC)', () => {
    const bc = file(START, { sweMm: [30, 40], depthCm: [100, 110] });
    expect(observe('bc-3A20P', '2026-11-20', 'swe', bc, 0.4)).toBe(10);
    expect(observe('bc-3A20P', '2026-11-20', 'swe', bc, 3)).toBeNull();
    expect(observe('bc-3A20P', '2026-11-20', 'swe', bc, null)).toBeNull();
  });

  it('rejects implausible SWE days (QC)', () => {
    // bc-3A25P, 2026-11-24 → 25: 87.5 → 133 mm SWE while depth went 40 → 21 cm.
    const dense = file(START, { sweMm: [87.5, 133], depthCm: [40, 21] });
    expect(observe('bc-3A25P', '2026-11-20', 'swe', dense, 0)).toBe('qc');
    const jump = file(START, { sweMm: [100, 170], depthCm: [200, 205], tavgC: [-4] });
    expect(observe('snotel-642', '2026-11-20', 'swe', jump, null)).toBe('qc');
    const jumpNoDepth = file(START, { sweMm: [100, 170], depthCm: [null, null], tavgC: [-4] });
    expect(observe('snotel-642', '2026-11-20', 'swe', jumpNoDepth, null)).toBe(70);
    const storm = file(START, { sweMm: [100, 170], depthCm: [200, 260], tavgC: [-4] });
    expect(observe('snotel-642', '2026-11-20', 'swe', storm, null)).toBe(70);
  });

  it('parses series files defensively', () => {
    expect(parseSeriesFile({ start: 'bad', depthCm: [] })).toBeNull();
    expect(parseSeriesFile({ start: '2026-11-01', sweMm: [1, 'x', null, Infinity], other: [1] })).toEqual({ start: '2026-11-01', series: { sweMm: [1, null, null, null] } });
  });
});

describe('station blend', () => {
  it('weighs each forecast centre equally, as forecast.ts does', () => {
    // ECMWF (IFS 10, AIFS 20 → 15) and NOAA (GFS 30): (15 + 30) / 2.
    expect(stationBlend({ [IFS]: 10, [AIFS]: 20, [GFS]: 30 })).toBeCloseTo(22.5);
    expect(stationBlend({ [IFS]: 10, [GEM]: 20 })).toBeCloseTo(15);
    expect(stationBlend({})).toBeNull();
  });
});

describe('pairs', () => {
  const obs: Record<string, SeriesFile> = {
    'slf-ATT2': file('2026-11-24', { newSnowCm: [0, 0, 9, 1, 3] }), // reports 11-26 = 9 cm, 11-27 = 1, 11-28 = 3
    'snotel-642': file('2026-11-05', { sweMm: [30, 32, 35, 45, 45, 45, 45], depthCm: [80, 82, 85, 95, 95, 95, 95], tavgC: [-2, -2, -2, -2, -2, -2, -2] }),
    'eccc-1101300': file('2026-11-01', { depthCm: [1, 2, 3] }),
  };
  const get = (id: string) => obs[id] ?? null;

  it('pairs each forecast with its observation, adding the blend and the zero baseline', () => {
    const r = loadRecords([cycleRecord([slfPoint()]), backfillRecord('2026-11-07', [bfPoint('snotel-642', [3, 4, 5], [3, 4, 5]), bfPoint('eccc-1101300', [1, 1, 1]), bfPoint('snotel-999', [1, 1, 1])])]);
    const pr = buildPairs(r.days, get);
    const snow = pr.pairs.filter((p) => p.quantity === 'snow');
    expect(snow.map((p) => [p.date, p.obs, p.fc[IFS], p.fc[GFS], p.fc[BLEND], p.fc[ZERO]])).toEqual([
      ['2026-11-25', 9, 10, 6, 8, 0], ['2026-11-26', 1, 0, 2, 1, 0], ['2026-11-27', 3, 4, 0, 2, 0],
    ]);
    const swe = pr.pairs.filter((p) => p.quantity === 'swe');
    // 11-07 → 11-08: 35 → 45 mm; forecast precip − rain at each lead (IFS 3/4/5, GFS ×2).
    expect(swe.map((p) => [p.lead, p.obs, p.fc[IFS], p.fc[GFS]])).toEqual([[1, 10, 3, 6], [2, 10, 4, 8], [3, 10, 5, 10]]);
    expect(pr.unscored).toEqual(['eccc-1101300']);
    expect(pr.noFile).toEqual(['snotel-999']);
    expect(pr.ens.map((e) => [e.date, e.obs, e.q?.p50, e.pge?.[0]])).toEqual([['2026-11-25', 9, 8, 0.9], ['2026-11-26', 1, 1, 0.1], ['2026-11-27', 3, 2, 0.1]]);
    expect(pr.repDays).toEqual({ cycles: 0, backfill: 0 });
  });

  it('keeps NOAA NBM out of the blend, and has no SWE gain for it (no rain field)', () => {
    const nbm = { snow: [0, 0, 0], precip: [2, 3, 4], tmin: [-5, -5, -5], tmax: [-1, -1, -1] };
    const rec = { ...backfillRecord('2026-11-07', [{ ...bfPoint('snotel-642', [3, 4, 5], [3, 4, 5]), nbm }]), v: 3 };
    const swe = buildPairs(loadRecords([rec]).days, get).pairs.filter((p) => p.quantity === 'swe');
    expect(swe).toHaveLength(3);
    for (const p of swe) {
      expect(p.bench).toBeUndefined();
      expect(p.fc[NBM.id]).toBeUndefined();
      expect(p.fc[BLEND]).toBe(stationBlend({ [IFS]: p.fc[IFS], [GFS]: p.fc[GFS] }));
    }
  });

  it('counts QC rejections per station', () => {
    const bad = { 'snotel-642': file('2026-11-07', { sweMm: [87.5, 133], depthCm: [40, 21], tavgC: [-3] }) };
    const r = loadRecords([backfillRecord('2026-11-07', [bfPoint('snotel-642', [1, 1, 1])])]);
    const pr = buildPairs(r.days, (id) => bad[id as 'snotel-642'] ?? null);
    expect(pr.qc).toEqual({ 'snotel-642': ['2026-11-07'] });
    expect(pr.pairs.filter((p) => p.quantity === 'swe')).toHaveLength(0);
  });

  it('assembles backfill pseudo-runs from consecutive records at leads 1, 2, 3', () => {
    // A pseudo-run issued 11-09: 11-10 at lead 1, 11-11 at lead 2, 11-12 at lead 3.
    const recs = ['2026-11-10', '2026-11-11', '2026-11-12'].map((d, i) =>
      backfillRecord(d, [bfPoint('slf-ATT2', [10 * (i + 1) + 1, 10 * (i + 1) + 2, 10 * (i + 1) + 3])]));
    const hn = { 'slf-ATT2': file('2026-11-10', { newSnowCm: [0, 5, 6, 7, 8] }) };
    const days = loadRecords(recs).days;
    const w = windowPairs(days, (id) => hn[id as 'slf-ATT2'] ?? null, 3);
    const run = w.find((p) => p.run === '2026-11-09')!;
    expect(run).toMatchObject({ dataset: 'backfill', date: '2026-11-10', span: 3, obs: 5 + 6 + 7 });
    expect(run.fc[IFS]).toBe(11 + 22 + 33);
    expect(run.fc[GFS]).toBe(2 * (11 + 22 + 33));
    expect(run.fc[BLEND]).toBe(1.5 * (11 + 22 + 33));
    // Runs that lack a lead inside the window are left out.
    expect(w.map((p) => p.run)).toEqual(['2026-11-09']);
  });

  it('totals a cycle over its first days', () => {
    const days = loadRecords([cycleRecord([slfPoint()])]).days;
    const w = windowPairs(days, (id) => (id === 'slf-ATT2' ? file('2026-11-24', { newSnowCm: [0, 0, 9, 1, 3] }) : null), 2);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ dataset: 'cycles', obs: 10, fc: { [IFS]: 10, [GFS]: 8, [BLEND]: 9, [ZERO]: 0 } });
  });
});

describe('metrics', () => {
  it('computes the amount scores', () => {
    const c = continuous([{ fc: 2, obs: 1 }, { fc: 6, obs: 10 }, { fc: 0, obs: 5 }], 5);
    expect(c.n).toBe(3);
    expect(c.ratio).toBeCloseTo(8 / 16);
    expect(c.mae).toBeCloseTo(10 / 3);
    expect(c.medAbs).toBe(4);
    expect(c.nBig).toBe(2);
    expect(c.medRatio).toBeCloseTo(0.3);
    expect(c.within).toBe(0);
    expect(continuous([{ fc: 12, obs: 10 }, { fc: 0, obs: 0 }], 5)).toMatchObject({ ratio: 1.2, within: 1 });
    expect(continuous([], 5)).toMatchObject({ n: 0, ratio: null, mae: null, medAbs: null });
  });

  it('computes POD, FAR and CSI', () => {
    const rows = [{ fc: 10, obs: 12 }, { fc: 11, obs: 2 }, { fc: 1, obs: 15 }, { fc: 0, obs: 0 }];
    expect(categorical(rows, 10)).toEqual({ hits: 1, misses: 1, falseAlarms: 1, pod: 0.5, far: 0.5, csi: 1 / 3 });
    expect(categorical([{ fc: 0, obs: 0 }], 10)).toMatchObject({ pod: null, far: null, csi: null });
  });

  it('computes the Brier score, its skill against the sample climatology, and reliability bins', () => {
    const rows = [{ p: 1, o: true }, { p: 0, o: false }, { p: 0.5, o: true }];
    const b = brier(rows);
    expect(b).toMatchObject({ n: 3, events: 2 });
    expect(b.bs).toBeCloseTo(0.25 / 3);
    expect(b.bsClim).toBeCloseTo(2 / 9);
    expect(b.skill).toBeCloseTo(1 - 0.25 / 3 / (2 / 9));
    expect(brier([{ p: 0.2, o: false }]).skill).toBeNull();
    const rel = reliability([{ p: 0.05, o: false }, { p: 0.15, o: true }, { p: 0.12, o: false }, { p: 1, o: true }]);
    expect(rel.map((x) => [x.lo.toFixed(1), x.n, x.meanP.toFixed(3), x.freq])).toEqual([['0.0', 1, '0.050', 0], ['0.1', 2, '0.135', 0.5], ['0.9', 1, '1.000', 1]]);
  });

  it('computes the ensemble range coverage', () => {
    expect(coverage([{ obs: 1, p10: 0, p90: 2 }, { obs: 3, p10: 0, p90: 2 }, { obs: 0, p10: 0.5, p90: 2 }, { obs: 0, p10: 0, p90: 0 }]))
      .toEqual({ n: 4, inside: 0.5, below: 0.25, above: 0.25 });
  });

  it('uses one wet set for every model, ignoring the zero baseline', () => {
    const p = (obs: number, fc: Record<string, number>): Pair => ({
      dataset: 'cycles', quantity: 'snow', station: 'slf-ATT2', run: 'r', date: '2026-11-25', lead: 1, span: 1, obs, fc: { ...fc, [ZERO]: 0 },
    });
    expect(isWet(p(0, { [IFS]: 3, [BLEND]: 0.5 }), 1)).toBe(true);
    expect(isWet(p(0, { [IFS]: 0.5, [BLEND]: 0.5 }), 1)).toBe(false);
    expect(isWet(p(2, { [IFS]: 0 }), 1)).toBe(true);
    expect(rowsFor([p(1, { [IFS]: 2 }), p(1, { [GFS]: 2 })], IFS)).toEqual([{ fc: 2, obs: 1 }]);
  });

  it('checks the Phase 4 criterion on the pairs every common model has', () => {
    const p = (obs: number, fc: Record<string, number>): Pair => ({
      dataset: 'backfill', quantity: 'snow', station: 's', run: 'r', date: '2026-11-25', lead: 1, span: 1, obs, fc: { ...fc, [ZERO]: 0 },
    });
    const pairs = Array.from({ length: 10 }, () => p(10, { [IFS]: 14, [GFS]: 6, [GEM]: 12, [BLEND]: 10.5 }));
    pairs.push(p(10, { [IFS]: 14, [GFS]: 6, [GEM]: 12, [AIFS]: 10, [BLEND]: 10.5 })); // AIFS in 1 of 11: not a common model
    const r = phase4(pairs, 1);
    expect(r.models).toEqual([IFS, GFS, GEM]);
    expect(r.n).toBe(11);
    expect(r.blend).toBeCloseTo(0.5);
    expect(r.median).toBeCloseTo(4); // MAEs 4, 4, 2
    expect(r.best).toEqual({ id: GEM, mae: 2 });
    expect(r.improvement).toBeCloseTo(1 - 0.5 / 4);
    expect(r.pass).toBe(true);
    expect(phase4([], 1)).toMatchObject({ n: 0, pass: null });
  });

  it('orders models: blend, the catalogue, others, then the baseline', () => {
    expect(orderModels([ZERO, 'zz_model', GFS, BLEND, IFS])).toEqual([BLEND, IFS, GFS, 'zz_model', ZERO]);
  });
});

describe('report', () => {
  it('renders every section with sample sizes and no NaN', () => {
    const loaded = loadRecords([
      cycleRecord([midPoint, slfPoint()]),
      ...['2026-11-07', '2026-11-08', '2026-11-09'].map((d) => backfillRecord(d, [bfPoint('snotel-642', [3, 4, 5]), bfPoint('eccc-1101300', [1, 1, 1])])),
    ]);
    const obs: Record<string, SeriesFile> = {
      'slf-ATT2': file('2026-11-24', { newSnowCm: [0, 0, 9, 1, 3] }),
      'snotel-642': file('2026-11-05', {
        sweMm: [30, 32, 35, 45, 50, 50, 50], depthCm: [80, 82, 85, 95, 99, 99, 99], tavgC: [-2, -2, -2, -2, -2, -2, -2],
        precipMm: [0, 1, 3, 10, 6, 0, 0],
      }),
    };
    const md = renderReport({ loaded, days: loaded.days, file: (id) => obs[id] ?? null, generatedAt: '2026-11-30T00:00Z' });
    for (const h of ['## 1. Coverage', '## 2. Daily scores by lead', '## 3. Totals', '## 4. Phase 4', '## 5. Ensembles', '## 6. By station', '## 8. NOAA NBM', '## Limits']) {
      expect(md).toContain(h);
    }
    expect(md).toContain('### New snow at boards (cm), cycles');
    expect(md).toContain('### Gauge precipitation (mm), backfill');
    expect(md).toContain('### SWE gain on cold days with a pack (mm), backfill');
    expect(md).toContain('Not scored (the files hold depth only): eccc-1101300');
    expect(md).toContain('Mid-band points: 1');
    expect(md).not.toMatch(/NaN|undefined|Infinity/);
    expect(md).toContain('No record holds NBM at a scored point.');
  });

  it('scores NOAA NBM against the blend on the pairs that hold it', () => {
    const nbm = { snow: [0, 0, 0], precip: [12, 12, 12], tmin: [-5, -5, -5], tmax: [-1, -1, -1] };
    const loaded = loadRecords(['2026-11-07', '2026-11-08'].map((d) => ({
      ...backfillRecord(d, [{ ...bfPoint('snotel-642', [3, 4, 5]), nbm }, bfPoint('snotel-418', [3, 4, 5])]), v: 3,
    })));
    const precipMm = [0, 1, 3, 10, 6, 0, 0];
    const obs: Record<string, SeriesFile> = {
      'snotel-642': file('2026-11-05', { precipMm }),
      'snotel-418': file('2026-11-05', { precipMm }),
    };
    const pr = buildPairs(loaded.days, (id) => obs[id] ?? null);
    const precip = pr.pairs.filter((p) => p.quantity === 'precip');
    const b = benchPairs(precip, NBM.id);
    expect(b.length).toBe(precip.filter((p) => p.station === 'snotel-642').length);
    expect(b.every((p) => Object.keys(p.fc).sort().join() === [BLEND, NBM.id, ZERO].sort().join() && p.fc[NBM.id] === 12)).toBe(true);
    const md = renderReport({ loaded, days: loaded.days, file: (id) => obs[id] ?? null, generatedAt: '2026-11-30T00:00Z' });
    const section = md.slice(md.indexOf('## 8. NOAA NBM'), md.indexOf('## Limits'));
    expect(section).toContain('### Gauge precipitation (mm), backfill');
    expect(section).toContain('| NOAA NBM (benchmark) |');
    expect(section).not.toMatch(/ECMWF IFS|GFS \|/);
    // The model tables don't list NBM.
    expect(md.slice(0, md.indexOf('## 8. NOAA NBM'))).not.toContain('NOAA NBM');
  });
});

describe('ratioPhase', () => {
  const day = (date: string, snow: number, precip: number, rain: number, lead = 1): ForecastDay => ({
    dataset: 'backfill', station: 'ghcn-USC00456898', run: addDaysIso(date, -lead), date, lead, rep: true, thresholdsCm: [],
    models: {}, repModels: { [IFS]: { snow, precip, rain }, [GFS]: { snow, precip, rain } },
  });
  // Board dates are report dates: day D's forecast pairs with D + 1.
  const coop = file('2026-11-02', { snowCm: [10, 0, 0, 8], precipMm: [10, 8, 1, 4] });

  it('compares the snow ratio and phase on days the board melts its snow', () => {
    const [r] = ratioPhase([
      day('2026-11-01', 15, 10, 0), // snow day: observed 10:1, forecast 15:1
      day('2026-11-02', 3, 8, 6), // rain day, but the blend called 3 cm of snow
      day('2026-11-03', 0, 1, 1), // too little water to count
      day('2026-11-04', 6, 6, 2), // snow day: observed 20:1, forecast 15:1
      day('2026-11-01', 15, 10, 0, 4), // lead 4: left out
    ], () => coop);
    expect(r).toMatchObject({ station: 'ghcn-USC00456898', snowDays: 2, obsRatio: 15, fcRatio: 15, obsSnow: 18, fcSnow: 21, obsWater: 14, fcWater: 16 });
    expect(r.fcRainShare).toBeCloseTo(2 / 16);
    expect(r).toMatchObject({ rainDays: 1, falseSnow: 1 });
  });

  it('needs a board that reports melted water', () => {
    expect(ratioPhase([day('2026-11-01', 15, 10, 0)], () => file('2026-11-02', { snowCm: [10] }))).toEqual([]);
  });
});

