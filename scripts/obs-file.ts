/**
 * Daily series ↔ station files (public/data/obs/<id>.json, `StationFile` in src/lib/obs.ts), shared by
 * scripts/fetch-obs.ts and scripts/backfill-snodas.ts.
 */
import type { StationDef } from '../src/config/stations';
import type { StationFile } from '../src/lib/obs';
import { addDays } from '../src/lib/time';

export type Daily = Map<string, { depth?: number; swe?: number; newSnow?: number; tavg?: number; precip?: number }>;
export type DailyKey = 'depth' | 'swe' | 'newSnow' | 'tavg' | 'precip';

/**
 * Each series' plausible range, the same as `BOUNDS` in scripts/validate_obs.py. The commit job rejects the whole
 * batch over one value outside it, so a single sensor glitch would hold back every station and the deploy: drop it here.
 */
export const OBS_BOUNDS = { depth: [0, 1500], swe: [0, 5000], newSnow: [0, 300], tavg: [-60, 50], precip: [0, 400] } as const;

export function setVal(d: Daily, date: string, key: DailyKey, v: number | null | undefined) {
  const [lo, hi] = OBS_BOUNDS[key];
  if (v == null || !Number.isFinite(v) || v < lo || v > hi) return;
  const e = d.get(date) ?? {};
  e[key] = v;
  d.set(date, e);
}

export function fromFile(f: StationFile): Daily {
  const d: Daily = new Map();
  const put = (arr: (number | null)[] | null | undefined, key: DailyKey) =>
    arr?.forEach((v, i) => {
      if (v == null) return;
      const date = new Date(Date.parse(`${f.start}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
      setVal(d, date, key, v);
    });
  put(f.depthCm, 'depth');
  put(f.sweMm, 'swe');
  put(f.newSnowCm, 'newSnow');
  put(f.tavgC, 'tavg');
  put(f.precipMm, 'precip');
  return d;
}

/** The station file for a non-empty daily series. */
export function toFile(st: Pick<StationDef, 'id'>, d: Daily): StationFile {
  const dates = [...d.keys()].sort();
  const withDepth = dates.filter((x) => d.get(x)!.depth != null);
  const withSwe = dates.filter((x) => d.get(x)!.swe != null);
  const start = [withDepth[0], withSwe[0]].filter(Boolean).sort()[0] ?? dates[0];
  const end = dates[dates.length - 1];
  const n = Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;
  const depthCm: (number | null)[] = new Array(n).fill(null);
  const sweMm: (number | null)[] = new Array(n).fill(null);
  const newSnowCm: (number | null)[] = new Array(n).fill(null);
  const tavgC: (number | null)[] = new Array(n).fill(null);
  const precipMm: (number | null)[] = new Array(n).fill(null);
  for (const [date, v] of d) {
    const i = Math.round((Date.parse(date) - Date.parse(start)) / 86_400_000);
    if (i < 0 || i >= n) continue;
    if (v.depth != null) depthCm[i] = Math.round(v.depth * 10) / 10;
    if (v.swe != null) sweMm[i] = Math.round(v.swe * 10) / 10;
    if (v.newSnow != null) newSnowCm[i] = Math.round(v.newSnow * 10) / 10;
    if (v.tavg != null) tavgC[i] = Math.round(v.tavg * 10) / 10;
    if (v.precip != null) precipMm[i] = Math.round(v.precip * 10) / 10;
  }
  return {
    id: st.id,
    updated: new Date().toISOString(),
    start,
    depthCm,
    sweMm: withSwe.length ? sweMm : null,
    newSnowCm: newSnowCm.some((x) => x != null) ? newSnowCm : null,
    // Only files with temperatures (or a precipitation gauge) carry the key, so every other file stays byte for byte as it was.
    ...(tavgC.some((x) => x != null) ? { tavgC } : {}),
    ...(precipMm.some((x) => x != null) ? { precipMm } : {}),
    lastDepthDate: withDepth[withDepth.length - 1] ?? null,
    lastSweDate: withSwe[withSwe.length - 1] ?? null,
  };
}

/**
 * A precipitation gauge's accumulated readings (date → mm, each at the reading that opens the date) → the precipitation
 * of each date in the report-date convention of src/lib/recent.ts: acc(D) − acc(D − 1), the 24 h ending at the reading
 * that opens D. A date needs both readings. A step below 0 (a reset or gauge service) gives nothing, except that steps
 * from −`noiseMm` to 0 count as 0 (gauge noise); steps above `maxMm` give nothing too (service refills).
 */
export function gaugeSteps(acc: Map<string, number>, { noiseMm = 0, maxMm = Infinity } = {}): Map<string, number> {
  const out = new Map<string, number>();
  for (const [date, v] of acc) {
    const prev = acc.get(addDays(date, -1));
    if (prev == null) continue;
    const step = v - prev;
    if (step > maxMm || step < -noiseMm) continue;
    out.set(date, Math.max(0, step));
  }
  return out;
}

/** Every daily series a station file can hold. */
const SERIES = ['depthCm', 'sweMm', 'newSnowCm', 'tavgC', 'precipMm'] as const;
/** A full refresh may lose up to this share of a series' readings (QC revisions), and at most this many. */
export const FULL_REFRESH_MAX_LOSS = { share: 0.1, readings: 30 };

/**
 * The series a full refresh would cut by more than FULL_REFRESH_MAX_LOSS of the readings the previous file holds:
 * a renamed column or a truncated download rather than QC. A full refresh replaces the record, so writing it would
 * wipe that history; empty when the new file is safe to write.
 */
export function shrunkSeries(previous: StationFile, next: StationFile): string[] {
  const count = (f: StationFile, k: (typeof SERIES)[number]) => (f[k] ?? []).filter((v) => v != null).length;
  return SERIES.filter((k) => {
    const lost = count(previous, k) - count(next, k);
    return lost > FULL_REFRESH_MAX_LOSS.readings && lost > FULL_REFRESH_MAX_LOSS.share * count(previous, k);
  }).map((k) => `${count(previous, k) - count(next, k)} of ${count(previous, k)} ${k} readings`);
}

/** Same readings, ignoring the fetch time (a write that would change only `updated` is skipped). */
export const sameData = (a: StationFile | null, b: StationFile) => a != null && JSON.stringify({ ...a, updated: '' }) === JSON.stringify({ ...b, updated: '' });

/**
 * Does `previous` hold `fetched`'s readings one day early? That is how SNOTEL files were dated before
 * scripts/fetch-obs.ts asked AWDB for periodRef=START. Counts, over both depth and SWE, the fetched readings that
 * `previous` has on the same date and those it has on the day before. Only days when a reading changed tell the
 * two apart, so a window without one (snow-free all along) is never judged early.
 */
export function datedADayEarly(previous: Daily, fetched: Daily): boolean {
  const near = (a: number | undefined, b: number) => a != null && Math.abs(a - b) < 0.05; // files keep 0.1 cm / 0.1 mm
  let same = 0;
  let early = 0;
  for (const [date, v] of fetched) {
    for (const key of ['depth', 'swe'] as const) {
      const x = v[key];
      if (x == null) continue;
      const r = Math.round(x * 10) / 10;
      if (near(previous.get(date)?.[key], r)) same++;
      if (near(previous.get(addDays(date, -1))?.[key], r)) early++;
    }
  }
  return early > same;
}
