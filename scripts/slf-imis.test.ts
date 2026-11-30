import { describe, expect, it } from 'vitest';
import { MIN_COVERAGE, dailyMeanTemps, parseImisApi, parseImisCsv, parseStamp, type HalfHour } from './slf-imis';

const T = (iso: string) => Date.parse(iso) / 1000;

/** Half-hours ending at each 30 minutes from `fromIso` (exclusive) for `n` steps, at `ta(i)`. */
const halfHours = (fromIso: string, n: number, ta: (i: number) => number): HalfHour[] =>
  Array.from({ length: n }, (_, i) => ({ t: T(fromIso) + (i + 1) * 1800, ta: ta(i) }));

describe('SLF IMIS air temperature', () => {
  it('reads measure_date in the forms SLF uses, as UTC when it carries no offset', () => {
    expect(parseStamp('2026-11-30T06:00:00Z')).toBe(T('2026-11-30T06:00:00Z'));
    expect(parseStamp('2026-11-30 06:00:00+00:00')).toBe(T('2026-11-30T06:00:00Z'));
    expect(parseStamp('2026-11-30 07:30:00+0100')).toBe(T('2026-11-30T06:30:00Z'));
    expect(parseStamp('2026-11-30 06:00')).toBe(T('2026-11-30T06:00:00Z'));
    expect(parseStamp('2026-11-30T06:00:00.000Z')).toBe(T('2026-11-30T06:00:00Z'));
    expect(parseStamp('30.11.2026 06:00')).toBeNull();
  });

  it("reads one station's temperatures from the history CSV, dropping blanks and faults", () => {
    const csv = [
      'station_code,measure_date,hyear,HS,TA_30MIN_MEAN,RH_30MIN_MEAN',
      'ATT2,2026-11-30 05:30:00+00:00,2027,80,-6.4,91',
      'ATT2,2026-11-30 06:00:00+00:00,2027,80,,90',
      'ATT2,2026-11-30 06:30:00+00:00,2027,80,-99.9,90',
      'NEN3,2026-11-30 06:30:00+00:00,2027,60,-3.0,88',
      'ATT2,2026-11-30 07:00:00+00:00,2027,81,-6.1,89',
      '',
    ].join('\n');
    expect(parseImisCsv(csv, 'ATT2')).toEqual([{ t: T('2026-11-30T05:30:00Z'), ta: -6.4 }, { t: T('2026-11-30T07:00:00Z'), ta: -6.1 }]);
    expect(() => parseImisCsv('station_code,measure_date,HS\nATT2,2026-11-30,80', 'ATT2')).toThrow(/TA_30MIN_MEAN/);
  });

  it("reads the API's station measurements, ignoring anything it doesn't expect", () => {
    const json = [
      { station_code: 'ATT2', measure_date: '2026-11-30T06:00:00Z', HS: 80, TA_30MIN_MEAN: -5.5 },
      { station_code: 'ATT2', measure_date: '2026-11-30T06:30:00Z', TA_30MIN_MEAN: null },
      { station_code: 'NEN3', measure_date: '2026-11-30T06:30:00Z', TA_30MIN_MEAN: -2 },
      { station_code: 'ATT2', measure_date: 'yesterday', TA_30MIN_MEAN: -5 },
      null, 'x',
    ];
    expect(parseImisApi(json, 'ATT2')).toEqual([{ t: T('2026-11-30T06:00:00Z'), ta: -5.5 }]);
    expect(() => parseImisApi({ data: [] }, 'ATT2')).toThrow();
  });

  it('averages the half-hours that end within each Europe/Zurich day', () => {
    // 2026-11-30 00:00 CET is 2026-11-29T23:00Z: 48 half-hours end after it, the last at 24:00 local.
    const day = halfHours('2026-11-29T23:00:00Z', 48, (i) => (i < 24 ? -10 : -6));
    const m = dailyMeanTemps([day]);
    expect([...m.keys()]).toEqual(['2026-11-30']);
    expect(m.get('2026-11-30')).toBeCloseTo(-8);
    // A value stamped exactly at local midnight closes the day before.
    const atMidnight = dailyMeanTemps([halfHours('2026-11-29T23:00:00Z', 48, () => -4), [{ t: T('2026-11-29T23:00:00Z'), ta: 30 }]]);
    expect(atMidnight.get('2026-11-30')).toBe(-4);
    expect(atMidnight.has('2026-11-29')).toBe(false); // one half-hour is not a day
  });

  it(`keeps a day only with at least ${MIN_COVERAGE * 100}% of its half-hours, counting DST days by their length`, () => {
    expect(dailyMeanTemps([halfHours('2026-11-29T23:00:00Z', 43, () => -5)]).get('2026-11-30')).toBe(-5);
    expect(dailyMeanTemps([halfHours('2026-11-29T23:00:00Z', 42, () => -5)]).has('2026-11-30')).toBe(false);
    // 2026-10-25 runs 25 h in Zurich (CEST ends): 50 half-hours, so 45 are needed.
    expect(dailyMeanTemps([halfHours('2026-10-24T22:00:00Z', 45, () => 1)]).get('2026-10-25')).toBe(1);
    expect(dailyMeanTemps([halfHours('2026-10-24T22:00:00Z', 44, () => 1)]).has('2026-10-25')).toBe(false);
  });

  it('lets the API overwrite a half-hour the history also holds', () => {
    const hist = halfHours('2026-11-29T23:00:00Z', 48, () => -5);
    const api = [{ t: hist[0].t, ta: -1 }];
    expect(dailyMeanTemps([hist, api]).get('2026-11-30')).toBeCloseTo((-5 * 47 - 1) / 48);
  });
});
