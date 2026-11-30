/**
 * SLF IMIS air temperature, read by scripts/fetch-obs.ts for verification (forecast temperature against measured).
 *
 * IMIS stations report `TA_30MIN_MEAN`, the air temperature averaged over the 30 minutes ending at `measure_date`
 * (UTC), documented at https://measurement-data.slf.ch/ ("Measurands with 30 Minute Interval") and
 * https://measurement-api.slf.ch/ (IMIS "Measurements By Station"). Two sources carry it:
 *  - history: https://measurement-data.slf.ch/imis/data/by_station/<code>.csv (CSV with a header row);
 *  - the last 7 days: https://measurement-api.slf.ch/public/api/imis/station/<code>/measurements?period_in_days=7 (JSON).
 *
 * Each date's value is the mean of the half-hours ending after 00:00 and at or before 24:00 on that date in
 * Europe/Zurich (the resort's local day, which the forecasts' days follow), kept only when at least
 * MIN_COVERAGE of them are present. SLF publishes no daily air temperature.
 */
import { addDays, localMidnightUnix, localParts } from '../src/lib/time';

export const SLF_TZ = 'Europe/Zurich';
/** A day's mean needs at least this share of its half-hours, rounded down (43 of 48; 45 of 50 on a 25 h day). */
export const MIN_COVERAGE = 0.9;
/** A half-hour outside this (°C) is a sensor fault. */
const SAMPLE_BOUNDS = [-50, 40] as const;
/** A daily mean outside this is dropped, as for SNOTEL's TAVG. */
const DAILY_BOUNDS = [-45, 35] as const;

export interface HalfHour {
  /** End of the half-hour, unix s. */
  t: number;
  ta: number;
}

const STAMP = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;

/** A `measure_date` (UTC when it carries no offset) → unix s, or null when it isn't a timestamp. */
export function parseStamp(s: string): number | null {
  const m = STAMP.exec(s.trim());
  if (!m) return null;
  const zone = !m[3] || m[3] === 'Z' ? 'Z' : m[3].length === 5 ? `${m[3].slice(0, 3)}:${m[3].slice(3)}` : m[3];
  const ms = Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${zone}`);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

const sample = (t: number | null, raw: unknown): HalfHour | null => {
  if (t == null || raw == null || raw === '') return null;
  const ta = Number(raw);
  return Number.isFinite(ta) && ta >= SAMPLE_BOUNDS[0] && ta <= SAMPLE_BOUNDS[1] ? { t, ta } : null;
};

/**
 * The history CSV → one station's half-hours. Throws when the header lacks `measure_date` or `TA_30MIN_MEAN`
 * (a format change), so the caller keeps what it had rather than writing a file without temperatures.
 */
export function parseImisCsv(text: string, code: string): HalfHour[] {
  const lines = text.split(/\r?\n/);
  const header = lines[0].split(',').map((h) => h.trim());
  const iDate = header.indexOf('measure_date');
  const iTa = header.indexOf('TA_30MIN_MEAN');
  const iCode = header.indexOf('station_code');
  if (iDate < 0 || iTa < 0) throw new Error(`IMIS CSV: no measure_date/TA_30MIN_MEAN column in "${lines[0].slice(0, 120)}"`);
  const out: HalfHour[] = [];
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const c = line.split(',');
    if (iCode >= 0 && c[iCode]?.trim() !== code) continue;
    const s = sample(parseStamp(c[iDate] ?? ''), c[iTa]?.trim());
    if (s) out.push(s);
  }
  return out;
}

/** The API's station measurements (JSON, untrusted) → one station's half-hours. Throws unless it is an array. */
export function parseImisApi(json: unknown, code: string): HalfHour[] {
  if (!Array.isArray(json)) throw new Error('IMIS API: expected an array');
  const out: HalfHour[] = [];
  for (const r of json as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object' || r.station_code !== code || typeof r.measure_date !== 'string') continue;
    const s = sample(parseStamp(r.measure_date), r.TA_30MIN_MEAN);
    if (s) out.push(s);
  }
  return out;
}

/**
 * Daily means over the local day in `tz`. A half-hour belongs to the date on which it ends, a value stamped exactly
 * at local midnight to the day before. Later lists win where two hold the same half-hour (history, then the API).
 */
export function dailyMeanTemps(lists: HalfHour[][], tz = SLF_TZ, minCoverage = MIN_COVERAGE): Map<string, number> {
  const byT = new Map<number, number>();
  for (const list of lists) for (const s of list) byT.set(s.t, s.ta);
  const days = new Map<string, { sum: number; n: number }>();
  for (const [t, ta] of byT) {
    const { date } = localParts(t - 1, tz);
    const d = days.get(date) ?? { sum: 0, n: 0 };
    d.sum += ta;
    d.n++;
    days.set(date, d);
  }
  const out = new Map<string, number>();
  for (const [date, { sum, n }] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    const expected = (localMidnightUnix(addDays(date, 1), tz) - localMidnightUnix(date, tz)) / 1800;
    const mean = sum / n;
    if (n >= Math.floor(minCoverage * expected) && mean > DAILY_BOUNDS[0] && mean < DAILY_BOUNDS[1]) out.set(date, mean);
  }
  return out;
}
