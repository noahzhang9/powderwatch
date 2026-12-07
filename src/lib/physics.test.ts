import { describe, expect, it } from 'vitest';
import { NBM } from '../config/models';
import { RESORTS } from '../config/resorts';
import { STATIONS, VERIFY_POINTS } from '../config/stations';
import { parseEnsemble, parseNbm, parsePreviousRuns, parseSurface, previousRunVar, type OmResponse } from './openmeteo';
import {
  CASCADES, UNCORRECTED, freezingLevel, freshSnowDensity, physicsAt, regionAt, regionWarming, snowFraction, snowLevel, snowToLiquidRatio,
  splitPrecip, wetBulb,
} from './physics';

describe('wetBulb', () => {
  it('matches Stull (2011) reference value', () => {
    expect(wetBulb(20, 50)).toBeCloseTo(13.7, 1);
  });
  it('equals air temperature when saturated (within formula error)', () => {
    expect(Math.abs(wetBulb(0, 99) - 0)).toBeLessThan(0.5);
  });
});

describe('phase split', () => {
  it('is all snow below 0 °C wet-bulb and all rain above 2 °C', () => {
    expect(snowFraction(-1)).toBe(1);
    expect(snowFraction(1)).toBeCloseTo(0.5);
    expect(snowFraction(3)).toBe(0);
  });
  it('uses a temperature-dependent snow ratio', () => {
    expect(snowToLiquidRatio(0)).toBeCloseTo(8.4, 1);
    expect(snowToLiquidRatio(-10)).toBeGreaterThan(14);
    expect(freshSnowDensity(5)).toBe(200);
  });
  it('conserves water', () => {
    const s = splitPrecip(10, 0.8, 95);
    expect(s.snowWaterMm + s.rainMm).toBeCloseTo(10);
    expect(s.snowCm).toBeGreaterThan(0);
  });
});

describe('profile levels', () => {
  const profile = [
    { z: 110, t: 6, rh: 90 },
    { z: 760, t: 3, rh: 92 },
    { z: 1450, t: -1, rh: 95 },
    { z: 3000, t: -9, rh: 80 },
  ];
  it('interpolates the 0 °C height', () => {
    expect(freezingLevel(profile)).toBeCloseTo(760 + (3 / 4) * 690, 0);
  });
  it('places the snow level below the freezing level', () => {
    const fzl = freezingLevel(profile)!;
    const sl = snowLevel(profile)!;
    expect(sl).toBeLessThan(fzl);
    expect(sl).toBeGreaterThan(760);
  });
  it('reports the lowest level when fully frozen', () => {
    expect(freezingLevel([{ z: 100, t: -2 }, { z: 1500, t: -10 }])).toBe(100);
  });
  it('uses the top of a warm nose', () => {
    expect(freezingLevel([{ z: 100, t: -2 }, { z: 1000, t: 2 }, { z: 2000, t: -2 }])).toBeCloseTo(1500, 0);
  });
});

describe('regional corrections', () => {
  const US = new Set(['crystal', 'snoqualmie', 'stevens']);

  it('cover the Washington resorts, their stations and co-op boards, and nothing else', () => {
    for (const r of RESORTS) for (const b of r.bands) expect(regionAt(b.lat, b.lon)?.id ?? null, `${r.id} ${b.key}`).toBe(US.has(r.id) ? 'cascades' : null);
    for (const s of STATIONS) expect(regionAt(s.lat, s.lon)?.id ?? null, s.id).toBe(US.has(s.resortId) ? 'cascades' : null);
    for (const p of VERIFY_POINTS) expect(regionAt(p.lat, p.lon), p.id).toBe(CASCADES);
  });

  it('warm 2.5 °C per km from 1,200 m to 1,800 m, and no more above', () => {
    expect(regionWarming(CASCADES, 900)).toBe(0);
    expect(regionWarming(CASCADES, 1200)).toBe(0);
    expect(regionWarming(CASCADES, 1651)).toBeCloseTo(1.1275, 6);
    expect(regionWarming(CASCADES, 1800)).toBeCloseTo(1.5, 9);
    expect(regionWarming(CASCADES, 2100)).toBeCloseTo(1.5, 9);
    expect(physicsAt(46.93, -121.49, 1740)).toMatchObject({ region: CASCADES, slrCap: 10 });
    expect(physicsAt(46.1, 7.23, 2200)).toBe(UNCORRECTED);
    expect(physicsAt(undefined, -121.49, 1740)).toBe(UNCORRECTED);
  });

  it('cap the snow ratio without changing the rain/snow split', () => {
    expect(snowToLiquidRatio(-10, 10)).toBe(10);
    expect(snowToLiquidRatio(0, 10)).toBe(snowToLiquidRatio(0)); // about 8.4:1, under the cap
    const capped = splitPrecip(2, -8, 90, 10);
    const free = splitPrecip(2, -8, 90);
    expect(capped.snowWaterMm).toBe(free.snowWaterMm);
    expect(capped.rainMm).toBe(free.rainMm);
    expect(capped.snowCm).toBeCloseTo(2, 9);
    expect(free.snowCm).toBeGreaterThan(2.6);
  });

  it('apply where forecasts are parsed: surface, previous runs and ensembles, but never NBM', () => {
    const hourly = { time: [0, 3600], temperature_2m: [-5, null], relative_humidity_2m: [90, 90], precipitation: [1, 1], snowfall: [0.7, 0.7] };
    const at = { latitude: 46.93, longitude: -121.49, elevation: 1740 };
    const warm = regionWarming(CASCADES, 1740);
    const [s] = parseSurface({ hourly, ...at }, ['gfs_global']);
    expect(s.tC[0]).toBeCloseTo(-5 + warm, 9);
    expect(s.tC[1]).toBeNull();
    expect(s.slrCap).toBe(10);
    // The caller's point wins over the coordinates Open-Meteo echoes.
    expect(parseSurface({ hourly, ...at }, ['gfs_global'], { lat: 46.1, lon: 7.23, elevation: 1740 })[0].tC[0]).toBe(-5);
    expect(parseSurface({ hourly }, ['gfs_global'])[0]).toMatchObject({ tC: [-5, null], slrCap: null });
    const prev: OmResponse = { hourly: { time: [0], [previousRunVar('temperature_2m', 1)]: [-5], [previousRunVar('precipitation', 1)]: [1] }, ...at };
    expect(parsePreviousRuns(prev, ['gfs_global'], 1)[0].tC[0]).toBeCloseTo(-5 + warm, 9);
    expect(parsePreviousRuns(prev, ['gfs_global'], 1, UNCORRECTED)[0].tC[0]).toBe(-5);
    const ens = parseEnsemble({ hourly: { time: [0], precipitation: [1], precipitation_member01: [1], temperature_2m: [-5], temperature_2m_member01: [-4] }, elevation: 1740 }, 'gfs025', { lat: 46.93, lon: -121.49, elevation: 1740 });
    expect(ens.members.map((m) => m.tC[0])).toEqual([-5 + warm, -4 + warm]);
    expect(ens.slrCap).toBe(10);
    const nbm = parseNbm({ hourly: { time: [0], temperature_2m: [-5], precipitation: [1], snowfall: [1], snowfall_height: [1500] }, ...at });
    expect(nbm.tC[0]).toBe(-5);
    expect(NBM.id).toBe('ncep_nbm_conus');
  });
});
