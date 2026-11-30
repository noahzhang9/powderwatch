import { describe, expect, it } from 'vitest';
import { VERIFY_POINTS } from '../src/config/stations';
import { ghcnUrl, parseGhcn } from './fetch-ghcn';

const PARADISE = VERIFY_POINTS.find((p) => p.id === 'ghcn-USC00456898')!;
const row = (date: string, snow: string, prcp: string, snwd: string, attr = ',,H,0800') => ({
  DATE: date, STATION: 'USC00456898', SNOW: snow, SNOW_ATTRIBUTES: attr, PRCP: prcp, PRCP_ATTRIBUTES: attr, SNWD: snwd, SNWD_ATTRIBUTES: attr,
});

describe('GHCN-Daily co-op files', () => {
  it('asks NCEI for the three elements, in metric, with attributes', () => {
    const u = new URL(ghcnUrl(PARADISE, '2026-11-01', '2026-11-30'));
    expect(u.host).toBe('www.ncei.noaa.gov');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      dataset: 'daily-summaries', stations: 'USC00456898', dataTypes: 'SNOW,PRCP,SNWD', units: 'metric', includeAttributes: 'true',
      startDate: '2026-11-01', endDate: '2026-11-30',
    });
  });

  it('files each value by its date, in cm and mm, with the reading time', () => {
    const f = parseGhcn([row('2026-11-16', '51.0', '2.5', '76.0'), row('2026-11-14', '8.0', '16.8', '25.0')], PARADISE, '2026-11-14', '2026-11-17', '2026-11-30T00:00:00Z');
    expect(f).toMatchObject({ id: 'ghcn-USC00456898', source: 'GHCN-Daily', start: '2026-11-14', obsTime: '08:00', tz: 'America/Los_Angeles', elev: 1651 });
    expect(f.snowCm).toEqual([0.8, null, 5.1, null]);
    expect(f.precipMm).toEqual([16.8, null, 2.5, null]);
    expect(f.depthCm).toEqual([2.5, null, 7.6, null]);
    expect(f.dropped).toEqual({ flagged: 0, otherTime: 0 });
  });

  it('keeps a trace as zero but leaves out flagged values and readings at another time', () => {
    const f = parseGhcn([
      row('2026-11-14', '0.0', '0.0', '0.0', 'T,,H,0800'),
      row('2026-11-15', '30.0', '3.0', '30.0', ',X,H,0800'),
      row('2026-11-16', '30.0', '3.0', '30.0', ',,H,1700'),
    ], PARADISE, '2026-11-14', '2026-11-16', 'x');
    expect(f.snowCm).toEqual([0, null, null]);
    expect(f.dropped).toEqual({ flagged: 3, otherTime: 3 });
  });

  it('ignores anything it does not expect', () => {
    const f = parseGhcn([
      null, 'x', { DATE: '2026-11-14', STATION: 'USC00453859', SNOW: '10' }, { DATE: '2026-13-01', STATION: 'USC00456898', SNOW: '10' },
      { DATE: '2026-11-14', STATION: 'USC00456898', SNOW: 'NaN', PRCP: '-1', SNWD: '1e9' }, { DATE: '2026-11-20', STATION: 'USC00456898', SNOW: '10' },
    ], PARADISE, '2026-11-14', '2026-11-15', 'x');
    expect([...f.snowCm, ...f.precipMm, ...f.depthCm]).toEqual(Array(6).fill(null));
    expect(() => parseGhcn({ rows: [] }, PARADISE, '2026-11-14', '2026-11-15', 'x')).toThrow();
  });
});
