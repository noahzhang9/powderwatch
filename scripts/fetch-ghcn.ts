/**
 * NOAA co-op snow boards for verification (VERIFY_POINTS in src/config/stations.ts): each day's new snow,
 * melted precipitation and snow depth from NCEI's GHCN-Daily (Access Data Service), written to
 * .cache/verification-obs/<point id>.json for scripts/score-verification.ts. Local and script-only: no view
 * reads these files and the site's Content-Security-Policy doesn't allow NCEI. GHCN-Daily publishes co-op
 * reports days to weeks late, so fetch just before scoring.
 *
 *   npm run fetch:ghcn                                   # 2024-10-01 to today (UTC)
 *   npm run fetch:ghcn -- --from 2025-10-01 --to 2026-05-01
 *
 * Each value is GHCN-Daily's for its date: the 24 h ending at the observer's reading time on that date.
 * A value with a quality flag, or read at another time than the point's `reportEnd`, is left out.
 *
 * Env: GHCN_OUT (output directory), PW_CONTACT (URL added to the User-Agent).
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GHCN_ATTR, VERIFY_POINTS, type VerifyPoint } from '../src/config/stations';
import { addDays, daysBetween, isIsoDate } from '../src/lib/time';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = process.env.GHCN_OUT ? resolve(process.env.GHCN_OUT) : join(ROOT, '.cache/verification-obs');
const CONTACT = process.env.PW_CONTACT;
const UA = `PowderWatch/0.2 (personal snow dashboard; forecast verification${CONTACT ? `; +${CONTACT}` : ''})`;
const API = 'https://www.ncei.noaa.gov/access/services/data/v1';

/** The co-op file scripts/score-verification.ts reads; arrays run day by day from `start`. */
export interface GhcnFile {
  id: string;
  source: 'GHCN-Daily';
  name: string;
  attribution: string;
  lat: number;
  lon: number;
  elev: number;
  /** The reading time, local wall clock in `tz` ('08:00'). */
  obsTime: string;
  tz: string;
  start: string;
  fetchedAt: string;
  snowCm: (number | null)[];
  precipMm: (number | null)[];
  depthCm: (number | null)[];
  /** Values left out: a quality flag, or a reading at another time. */
  dropped: { flagged: number; otherTime: number };
}

/** GHCN-Daily element → [file key, divisor to the file's unit, upper bound in the API's metric unit (mm)]. */
const ELEMENTS = { SNOW: ['snowCm', 10, 2000], PRCP: ['precipMm', 1, 1000], SNWD: ['depthCm', 10, 15000] } as const;

export const ghcnUrl = (p: VerifyPoint, from: string, to: string) =>
  `${API}?dataset=daily-summaries&stations=${p.sourceId}&dataTypes=${Object.keys(ELEMENTS).join(',')}` +
  `&startDate=${from}&endDate=${to}&format=json&units=metric&includeAttributes=true`;

const hhmm = (h: number) => `${String(h).padStart(2, '0')}00`;

/** Validates an Access Data Service response (untrusted) into a co-op file. */
export function parseGhcn(rows: unknown, p: VerifyPoint, from: string, to: string, fetchedAt: string): GhcnFile {
  if (!Array.isArray(rows)) throw new Error('GHCN-Daily: expected an array of rows');
  const n = daysBetween(from, to) + 1;
  const file: GhcnFile = {
    id: p.id, source: 'GHCN-Daily', name: p.name, attribution: GHCN_ATTR, lat: p.lat, lon: p.lon, elev: p.elevation,
    obsTime: `${String(p.reportEnd.hour).padStart(2, '0')}:00`, tz: p.reportEnd.tz, start: from, fetchedAt,
    snowCm: Array(n).fill(null), precipMm: Array(n).fill(null), depthCm: Array(n).fill(null),
    dropped: { flagged: 0, otherTime: 0 },
  };
  for (const row of rows as Record<string, unknown>[]) {
    if (!row || typeof row !== 'object') continue;
    const date = row.DATE;
    if (typeof date !== 'string' || !isIsoDate(date) || row.STATION !== p.sourceId) continue;
    const i = daysBetween(from, date);
    if (i < 0 || i >= n) continue;
    for (const [el, [key, div, max]] of Object.entries(ELEMENTS)) {
      const raw = row[el];
      if (raw == null || raw === '') continue;
      const v = Number(raw);
      if (!Number.isFinite(v) || v < 0 || v > max) continue;
      // Attributes: measurement flag, quality flag, source flag, reading time (HHMM).
      const [, quality = '', , time = ''] = typeof row[`${el}_ATTRIBUTES`] === 'string' ? (row[`${el}_ATTRIBUTES`] as string).split(',') : [];
      if (quality.trim()) {
        file.dropped.flagged++;
        continue;
      }
      if (time && time !== hhmm(p.reportEnd.hour)) {
        file.dropped.otherTime++;
        continue;
      }
      file[key][i] = Math.round((v / div) * 10) / 10;
    }
  }
  return file;
}

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const from = arg('--from') ?? '2024-10-01';
  const to = arg('--to') ?? new Date().toISOString().slice(0, 10);
  if (!isIsoDate(from) || !isIsoDate(to) || daysBetween(from, to) < 0) throw new Error(`bad window ${from}..${to}`);
  await mkdir(OUT, { recursive: true });
  let failed = 0;
  for (const p of VERIFY_POINTS) {
    try {
      const res = await fetch(ghcnUrl(p, from, to), { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(120_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
      const file = parseGhcn(JSON.parse(text), p, from, to, new Date().toISOString().replace(/\.\d+Z$/, 'Z'));
      await writeFile(join(OUT, `${p.id}.json`), JSON.stringify(file));
      const last = file.snowCm.map((v, i) => (v == null ? null : addDays(from, i))).filter((d) => d != null).pop();
      const count = (xs: (number | null)[]) => xs.filter((v) => v != null).length;
      console.log(`✓ ${p.id.padEnd(18)} snow ${count(file.snowCm)} days, precip ${count(file.precipMm)}, depth ${count(file.depthCm)}; ` +
        `last snow report ${last ?? 'none'}; left out: ${file.dropped.flagged} flagged, ${file.dropped.otherTime} at another time`);
    } catch (err) {
      failed++;
      console.warn(`✗ ${p.id}: ${(err as Error).message}`);
    }
  }
  console.log(`→ ${OUT}`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`fetch-ghcn failed: ${(err as Error).message}`);
    process.exitCode = 1;
  });
}
