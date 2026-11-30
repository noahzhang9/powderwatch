import { describe, expect, it } from 'vitest';
import { splitPrecip } from '../src/lib/physics';
import { CAL_POINTS, CURRENT, calibrationUrl, dayWindow, objective, ramp, scoreBoard, splitWith, windowSnow, type Hourly } from './calibrate-snow-physics';

const T0 = Date.parse('2026-01-10T08:00:00Z') / 1000; // 00:00 PST
const hours = (n: number, t: number, p = 1, rh = 90): Hourly => ({
  modelId: 'gfs_global', time: Array.from({ length: n }, (_, i) => T0 + (i + 1) * 3600), tC: Array(n).fill(t), rh: Array(n).fill(rh), precip: Array(n).fill(p),
});

describe('snow physics calibration', () => {
  it('reproduces the site physics exactly with the current settings', () => {
    for (const t of [-12, -5, -1, 0, 0.5, 1, 1.5, 2, 3]) {
      for (const rh of [60, 85, 99]) {
        const a = splitPrecip(2, t, rh);
        const b = splitWith(2, t, rh, CURRENT, 1500);
        expect(b.snowCm).toBeCloseTo(a.snowCm, 12);
        expect(b.rainMm).toBeCloseTo(a.rainMm, 12);
      }
    }
    expect(splitWith(0, -5, 90, CURRENT, 1500)).toEqual({ snowCm: 0, rainMm: 0 });
  });

  it('warms by elevation above the ramp start, and a warmer point gets less, denser snow', () => {
    const r = ramp(2, 1000);
    expect([r(800), r(1000), r(1650)]).toEqual([0, 0, 1.3]);
    const cold = splitWith(1, -3, 90, CURRENT, 1650);
    const warmed = splitWith(1, -3, 90, { ...CURRENT, tOffset: r }, 1650);
    expect(warmed.snowCm).toBeLessThan(cold.snowCm);
    expect(splitWith(1, 0.5, 90, { ...CURRENT, tOffset: r }, 1650).rainMm).toBeGreaterThan(splitWith(1, 0.5, 90, CURRENT, 1650).rainMm);
  });

  it('caps the snow ratio without touching the rain/snow split', () => {
    const capped = splitWith(1, -8, 90, { ...CURRENT, slrCap: 10 }, 1500);
    expect(capped.snowCm).toBeCloseTo(1, 12); // 1 mm at 10:1
    expect(capped.rainMm).toBe(splitWith(1, -8, 90, CURRENT, 1500).rainMm);
    expect(splitWith(1, 0, 90, { ...CURRENT, slrCap: 10 }, 1500).snowCm).toBeCloseTo(splitWith(1, 0, 90, CURRENT, 1500).snowCm, 12); // 8.4:1, under the cap
  });

  it('totals a window only when every hour has inputs', () => {
    const h = hours(24, -5);
    expect(windowSnow(h, T0, T0 + 24 * 3600, CURRENT, 1500)!.precipMm).toBe(24);
    expect(windowSnow(hours(23, -5), T0, T0 + 24 * 3600, CURRENT, 1500)).toBeNull();
    const gap = { ...h, tC: h.tC.map((v, i) => (i === 3 ? null : v)) };
    expect(windowSnow(gap, T0, T0 + 24 * 3600, CURRENT, 1500)).toBeNull();
  });

  it("uses each board's report window", () => {
    const paradise = CAL_POINTS.find((p) => p.id === 'ghcn-USC00456898')!;
    expect(dayWindow(paradise, '2026-01-10')).toEqual([Date.parse('2026-01-10T16:00:00Z') / 1000, Date.parse('2026-01-11T16:00:00Z') / 1000]);
    const att2 = CAL_POINTS.find((p) => p.id === 'slf-ATT2')!;
    expect(dayWindow(att2, '2026-01-10')).toEqual([Date.parse('2026-01-09T23:00:00Z') / 1000, Date.parse('2026-01-10T23:00:00Z') / 1000]);
    expect(new URL(calibrationUrl(paradise, '2024-10-31', '2025-05-01')).searchParams.get('hourly'))
      .toBe('temperature_2m_previous_day1,relative_humidity_2m_previous_day1,precipitation_previous_day1');
  });

  it('scores the blend against the board, and the snow ratio and false snow where the board melts its snow', () => {
    const p = { id: 'ghcn-x', name: 'x', lat: 0, lon: 0, elevation: 1500, tz: 'America/Los_Angeles', role: 'board' as const };
    const w: [number, number] = [T0, T0 + 24 * 3600];
    const snow = windowSnow(hours(24, -5), ...w, CURRENT, 1500)!.snowCm;
    const s = scoreBoard(p, [hours(24, -5)], [{ date: '2026-01-10', obsSnow: 20, obsWater: 24, windowS: w }], CURRENT);
    expect(s).toMatchObject({ n: 1, maeZero: 20 });
    expect(s.mae).toBeCloseTo(Math.abs(snow - 20));
    expect(s.obsSlr).toBeCloseTo(200 / 24);
    expect(s.fcSlr).toBeCloseTo((10 * snow) / 24);
    const rain = scoreBoard(p, [hours(24, -5)], [{ date: '2026-01-10', obsSnow: 0, obsWater: 24, windowS: w }], CURRENT);
    expect(rain).toMatchObject({ rainDays: 1, falseSnow: 1 });
    expect(objective([s, { id: 'y', n: 1, mae: 1, maeZero: 2, ratio: 1 }])).toBeCloseTo((s.mae / 20 + 0.5) / 2);
  });
});
