/**
 * BC River Forecast Centre ASWS files (https://www.env.gov.bc.ca/wsd/data_searches/snow/asws/data/), read by
 * scripts/fetch-obs.ts: wide CSVs with one column per station (header "3A25P Squamish River Upper") and one row per
 * hour, stamped in UTC (`DATE(UTC)`, "2026-11-30 08:00"). The daily archives (`*_DailyArchive.csv`) have date-only
 * stamps instead.
 */

const PST_MS = 8 * 3600_000;

export function splitCsvLine(line: string): string[] {
  if (!line.includes('"')) return line.split(',');
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

export interface BcReading {
  /** The row's UTC time (ms); null for a date-only stamp. */
  utcMs: number | null;
  /** The row's date as stamped (YYYY-MM-DD). */
  date: string;
  v: number;
}

/** One station's finite readings, in file order; null when the file has no column for it. */
export function bcColumn(text: string, stationId: string): BcReading[] | null {
  const lines = text.split(/\r?\n/);
  const header = splitCsvLine(lines[0]);
  const col = header.findIndex((h) => h.trim().replace(/^"|"$/g, '').startsWith(`${stationId} `));
  if (col < 0) return null;
  const out: BcReading[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cells = splitCsvLine(line);
    const raw = cells[col];
    if (raw === undefined || raw.trim() === '') continue;
    const v = Number(raw);
    if (!Number.isFinite(v)) continue;
    const stamp = cells[0].trim();
    const utcMs = stamp.length > 10 ? Date.parse(`${stamp.replace(' ', 'T').slice(0, 16)}:00Z`) : null;
    if (utcMs != null && !Number.isFinite(utcMs)) continue;
    out.push({ utcMs, date: stamp.slice(0, 10), v });
  }
  return out;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The median of each PST (climatological) day's readings; date-only rows count for their own date. */
export function pstDailyMedians(rows: BcReading[]): Map<string, number> {
  const byDay = new Map<string, number[]>();
  for (const r of rows) {
    const day = r.utcMs == null ? r.date : new Date(r.utcMs - PST_MS).toISOString().slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(r.v);
  }
  return new Map([...byDay].map(([day, vals]) => [day, median(vals)]));
}

/**
 * An accumulating series (the precipitation gauge's running total) at the start of each PST day, dated by the day it
 * opens, as SNOTEL's midnight readings are: the median of the hourly readings within `halfWindowH` of 00:00 PST
 * (08:00 UTC), so one noisy or missing hour doesn't move it. Date-only rows are left out: they can't be placed at
 * midnight.
 */
export function pstStartReadings(rows: BcReading[], halfWindowH = 2): Map<string, number> {
  const byDay = new Map<string, number[]>();
  for (const r of rows) {
    if (r.utcMs == null) continue;
    const pst = r.utcMs - PST_MS;
    // The nearest PST midnight, and how far this reading is from it.
    const midnight = Math.round(pst / 86_400_000) * 86_400_000;
    if (Math.abs(pst - midnight) > halfWindowH * 3600_000) continue;
    const day = new Date(midnight).toISOString().slice(0, 10);
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push(r.v);
  }
  return new Map([...byDay].map(([day, vals]) => [day, median(vals)]));
}
