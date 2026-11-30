import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { addDays } from '../src/lib/time';
import { datedADayEarly, fromFile, gaugeSteps, OBS_BOUNDS, setVal, shrunkSeries, toFile, type Daily } from './obs-file';

describe('setVal', () => {
  it('drops values outside the commit validator’s bounds instead of storing them', () => {
    const d: Daily = new Map();
    setVal(d, '2026-11-20', 'newSnow', 350);
    setVal(d, '2026-11-20', 'swe', 5001);
    setVal(d, '2026-11-20', 'depth', 1500);
    setVal(d, '2026-11-20', 'tavg', -60.5);
    setVal(d, '2026-11-20', 'precip', 400.5);
    setVal(d, '2026-11-20', 'precip', -1);
    expect(d.get('2026-11-20')).toEqual({ depth: 1500 });
  });

  it('uses the same bounds as scripts/validate_obs.py', () => {
    const py = readFileSync(new URL('./validate_obs.py', import.meta.url), 'utf-8');
    const m = py.match(/^BOUNDS = (\{.*\})$/m);
    expect(m).not.toBeNull();
    const bounds = JSON.parse(m![1].replace(/'/g, '"').replace(/\(/g, '[').replace(/\)/g, ']'));
    expect(bounds).toEqual({
      depthCm: OBS_BOUNDS.depth, sweMm: OBS_BOUNDS.swe, newSnowCm: OBS_BOUNDS.newSnow, tavgC: OBS_BOUNDS.tavg, precipMm: OBS_BOUNDS.precip,
    });
  });
});

/** Daily SNOTEL values from inches, from `start` on, as scripts/fetch-obs.ts stores them. */
const daily = (start: string, depthIn: number[], sweIn: number[]): Daily =>
  new Map(depthIn.map((d, i) => [addDays(start, i), { depth: d * 2.54, swe: sweIn[i] * 25.4 }]));
/** Through a station file and back, so values carry the file's rounding. */
const viaFile = (d: Daily) => fromFile(toFile({ id: 'snotel-x' }, d));

describe('station files', () => {
  it('carry a mean-temperature series only when there are temperatures', () => {
    const d = daily('2026-11-18', [10, 12], [1.5, 1.6]);
    expect('tavgC' in toFile({ id: 'snotel-x' }, d)).toBe(false);
    d.get('2026-11-18')!.tavg = -3.27;
    const f = toFile({ id: 'snotel-x' }, d);
    expect(f.tavgC).toEqual([-3.3, null]);
    expect(Object.keys(f)).toEqual(['id', 'updated', 'start', 'depthCm', 'sweMm', 'newSnowCm', 'tavgC', 'lastDepthDate', 'lastSweDate']);
    expect(fromFile(f).get('2026-11-18')).toMatchObject({ tavg: -3.3 });
  });

  it('carry a precipitation-gauge series only when there is gauge data, after the temperatures', () => {
    const d = daily('2026-09-30', [0, 0, 0], [0, 0, 0]);
    expect('precipMm' in toFile({ id: 'snotel-x' }, d)).toBe(false);
    setVal(d, '2026-10-02', 'precip', 0.3 * 25.4);
    d.get('2026-09-30')!.tavg = 4;
    const f = toFile({ id: 'snotel-x' }, d);
    expect(f.precipMm).toEqual([null, null, 7.6]);
    expect(Object.keys(f)).toEqual(['id', 'updated', 'start', 'depthCm', 'sweMm', 'newSnowCm', 'tavgC', 'precipMm', 'lastDepthDate', 'lastSweDate']);
    expect(fromFile(f).get('2026-10-02')).toMatchObject({ precip: 7.6 });
  });
});

describe('gaugeSteps', () => {
  const acc = (start: string, mm: (number | null)[]) =>
    new Map(mm.flatMap((v, i) => (v == null ? [] : [[addDays(start, i), v] as [string, number]])));

  it("dates each step by the reading that closes it (the report date), and skips SNOTEL's Oct 1 reset", () => {
    // Morse Lake (642:WA:SNTL), AWDB PREC in inches: 81.6, 81.7 on Sep 29–30, the reset to 0 dated Oct 1, then rain.
    const steps = gaugeSteps(acc('2026-09-29', [81.6, 81.7, 0, 0, 0.3].map((x) => x * 25.4)));
    expect([...steps.keys()]).toEqual(['2026-09-30', '2026-10-02', '2026-10-03']);
    expect(steps.get('2026-09-30')).toBeCloseTo(2.54);
    expect(steps.get('2026-10-02')).toBe(0);
    expect(steps.get('2026-10-03')).toBeCloseTo(7.62);
  });

  it('needs both readings', () => {
    expect(gaugeSteps(acc('2026-11-01', [10, null, 12, 15]))).toEqual(new Map([['2026-11-04', 3]]));
  });

  it("treats BC's small falls as noise and large steps as gauge service", () => {
    const steps = gaugeSteps(acc('2026-11-01', [500, 498, 492, 742, 750, 420, 421]), { noiseMm: 5, maxMm: 250 });
    // −2 → 0; −6 → none; +250 → kept; +8; −330 (drained) → none; +1.
    expect(steps).toEqual(new Map([['2026-11-02', 0], ['2026-11-04', 250], ['2026-11-05', 8], ['2026-11-07', 1]]));
    expect(gaugeSteps(acc('2026-11-01', [400, 651]), { noiseMm: 5, maxMm: 250 }).size).toBe(0); // +251: a refill
  });
});

describe('shrunkSeries', () => {
  // Two seasons of daily depth and new snow, as an SLF file holds them.
  const history = (n: number, newSnow: boolean): Daily =>
    new Map(Array.from({ length: n }, (_, i) => [addDays('2024-10-01', i), { depth: 50 + (i % 30), ...(newSnow ? { newSnow: i % 3 } : {}) }]));
  const prev = toFile({ id: 'slf-x' }, history(400, true));

  it('accepts a full fetch that keeps the record (or revises a few readings)', () => {
    expect(shrunkSeries(prev, toFile({ id: 'slf-x' }, history(400, true)))).toEqual([]);
    expect(shrunkSeries(prev, toFile({ id: 'slf-x' }, history(380, true)))).toEqual([]);
  });

  it('flags a fetch that would drop much of a series: a renamed column or a truncated history', () => {
    // SLF renamed HS: only the 7-day API values are left, for both series.
    expect(shrunkSeries(prev, toFile({ id: 'slf-x' }, new Map([...history(400, true)].slice(-7))))).toEqual([
      '393 of 400 depthCm readings', '393 of 400 newSnowCm readings',
    ]);
    // MeteoSwiss renamed hns000d0: depth is all there, new snow gone.
    expect(shrunkSeries(prev, toFile({ id: 'slf-x' }, history(400, false)))).toEqual(['400 of 400 newSnowCm readings']);
  });

  it('accepts a series that is new to the file, and flags losing it again', () => {
    const withGauge = history(400, true);
    for (const v of withGauge.values()) v.precip = 1;
    expect(shrunkSeries(prev, toFile({ id: 'slf-x' }, withGauge))).toEqual([]);
    expect(shrunkSeries(toFile({ id: 'slf-x' }, withGauge), toFile({ id: 'slf-x' }, history(400, true)))).toEqual(['400 of 400 precipMm readings']);
  });
});

describe('datedADayEarly', () => {
  // Stevens Pass SNOTEL (791:WA:SNTL), 2025-12-01 to 04, from AWDB: the default dating and periodRef=START.
  const awdbDefault = daily('2025-12-01', [10, 9, 9, 12], [1.5, 1.5, 1.5, 1.9]);
  const awdbStart = daily('2025-12-01', [10, 10, 9, 9], [1.3, 1.5, 1.5, 1.5]);

  it('spots a file in AWDB’s default dating against a periodRef=START fetch', () => {
    expect(datedADayEarly(viaFile(awdbDefault), awdbStart)).toBe(true);
  });

  it('accepts a file that already uses periodRef=START, also after a QC revision', () => {
    expect(datedADayEarly(viaFile(awdbStart), awdbStart)).toBe(false);
    const revised = daily('2025-12-01', [10, 10, 9, 9, 15, 22, 21], [1.3, 1.5, 1.5, 1.5, 2.4, 3.1, 3.1]);
    const before = daily('2025-12-01', [10, 10, 9, 9, 15, 23, 21], [1.3, 1.5, 1.5, 1.5, 2.4, 3.0, 3.1]);
    expect(datedADayEarly(viaFile(before), revised)).toBe(false);
  });

  it('never judges a window without any change early', () => {
    const flat = daily('2026-08-01', new Array(45).fill(0), new Array(45).fill(0));
    expect(datedADayEarly(viaFile(flat), flat)).toBe(false);
    expect(datedADayEarly(new Map(), awdbStart)).toBe(false);
  });
});
