/**
 * Fetch-through cache: in-memory map + IndexedDB, keyed by URL.
 * Past model runs are immutable and cached indefinitely; live forecasts use a TTL.
 * Before going to the network it consults the forecast snapshot that the
 * scheduled job publishes with the site (scripts/snapshot-forecasts.ts).
 * Also limits concurrent network requests to stay polite to free APIs.
 *
 * Snapshot-only builds (VITE_SNAPSHOT_ONLY=1, `npm run preview:local`) never
 * call Open-Meteo: they use snapshot copies of any age, and anything not in
 * the snapshot fails with NotInSnapshotError, which views show inline.
 *
 * A request made with `{ live: false }` never calls Open-Meteo in any build:
 * it is for heavy requests a view can do without (see CacheOpts).
 */

const DB_NAME = 'powderwatch';
const STORE = 'http';
const mem = new Map<string, { t: number; data: unknown }>();
const inflight = new Map<string, Promise<unknown>>();

// IndexedDB only saves requests: anything that goes wrong with it (storage blocked, a closed
// connection, an aborted transaction) is a cache miss, never a reason for a request to fail.
let dbPromise: Promise<IDBDatabase | null> | null = null;
function db(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch {
      return resolve(null); // e.g. SecurityError where the browser blocks storage
    }
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => {
      const d = req.result;
      // Close on a delete/upgrade request (e.g. another tab clearing the cache) so it isn't
      // blocked by this connection, and open a new one on next use.
      d.onversionchange = () => {
        d.close();
        dbPromise = null;
      };
      d.onclose = () => (dbPromise = null); // closed by the browser
      resolve(d);
    };
    req.onerror = () => resolve(null);
  });
  return dbPromise;
}

/** One request in its own transaction; resolves to `fallback` on any failure. */
async function inStore<R>(mode: IDBTransactionMode, make: (s: IDBObjectStore) => IDBRequest, fallback: R): Promise<R> {
  const d = await db();
  if (!d) return fallback;
  return new Promise((resolve) => {
    try {
      const tx = d.transaction(STORE, mode);
      const req = make(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(mode === 'readonly' ? (req.result as R) : fallback);
      tx.onerror = () => resolve(fallback);
      tx.onabort = () => resolve(fallback);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'InvalidStateError') dbPromise = null; // closed: reopen next time
      resolve(fallback);
    }
  });
}

const idbGet = (key: string) => inStore<{ t: number; data: unknown } | undefined>('readonly', (s) => s.get(key), undefined);

const idbPut = (key: string, value: { t: number; data: unknown }) => inStore<void>('readwrite', (s) => s.put(value, key), undefined);

export async function clearCache(): Promise<void> {
  mem.clear();
  manifest = null;
  fallbacks.clear();
  await inStore<void>('readwrite', (s) => s.clear(), undefined);
}

// --- concurrency limiter with two priorities ---
// High-priority requests (the forecast on screen) always go first; low-priority
// ones (ensembles, past runs, side panels) start only when no high-priority
// request is running or waiting, so they never compete for bandwidth with it.
export type Priority = 'high' | 'low';
const MAX_CONCURRENT = 4;
let active = 0;
let activeHigh = 0;
const queues: Record<Priority, (() => void)[]> = { high: [], low: [] };

function pump() {
  while (active < MAX_CONCURRENT) {
    const next = queues.high.shift() ?? (activeHigh === 0 ? queues.low.shift() : undefined);
    if (!next) break;
    next();
  }
}

async function withSlot<T>(priority: Priority, fn: () => Promise<T>): Promise<T> {
  await new Promise<void>((r) => {
    queues[priority].push(() => {
      active++;
      if (priority === 'high') activeHigh++;
      r();
    });
    pump();
    notify();
  });
  try {
    return await fn();
  } finally {
    active--;
    if (priority === 'high') activeHigh--;
    pump();
    notify();
  }
}

// --- network status, so loading messages can say why they are waiting ---
export interface NetStatus {
  active: number;
  queued: number;
  /** Unix ms until which a rate-limited request is backing off, if any. */
  retryUntil: number | null;
  lastHttpStatus: number | null;
  /** When the oldest older copy shown after a failed live request was fetched, unix seconds; null when none is. */
  fallbackSince: number | null;
}
/** Unix ms until which live calls wait after a 429 or 5xx, so the next one doesn't run into the limit again. */
let retryUntil: number | null = null;
let lastHttpStatus: number | null = null;
const listeners = new Set<() => void>();
function notify() {
  for (const l of listeners) l();
}
/** Requests answered with an older copy after a live request failed, by URL: when that copy was fetched. */
const fallbacks = new Map<string, number>();
function fallbackShown(url: string, t: number | null) {
  if (t == null ? !fallbacks.delete(url) : fallbacks.get(url) === t) return;
  if (t != null) fallbacks.set(url, t);
  notify();
}
export function netStatus(): NetStatus {
  const fallbackSince = fallbacks.size ? Math.min(...fallbacks.values()) : null;
  return { active, queued: queues.high.length + queues.low.length, retryUntil, lastHttpStatus, fallbackSince };
}
export function subscribeNet(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// --- forecast snapshot: same-origin copies of Open-Meteo responses, keyed by request URL ---
/** Snapshot location, relative to the site root. */
export const SNAPSHOT_DIR = 'data/fc/';
export const SNAPSHOT_MANIFEST = 'manifest.json';
/**
 * Where `npm run snapshot` also keeps its output, relative to the repo root. `vite build` empties
 * dist/ (snapshot included); snapshot-only builds copy this back in (vite.config.ts). Gitignored.
 */
export const LOCAL_SNAPSHOT_DIR = '.cache/fc/';
/** The scheduled job refreshes the snapshot this often (keep in step with the workflow's cron). */
export const SNAPSHOT_INTERVAL_H = 4;
/** Snapshot copies younger than this are used instead of calling Open-Meteo: one interval plus 30 minutes for a late run. */
export const SNAPSHOT_MAX_AGE_S = (SNAPSHOT_INTERVAL_H + 0.5) * 3600;
/** A deployed snapshot older than two refresh intervals means scheduled updates have stopped or been dropped. */
export const SNAPSHOT_OVERDUE_S = 2 * SNAPSHOT_INTERVAL_H * 3600;
/** After a failed live request, an older copy (stale snapshot or this browser's) is shown only if younger than this. */
export const FALLBACK_MAX_AGE_S = 48 * 3600;

export interface SnapshotAge {
  ageS: number;
  /** Older than SNAPSHOT_MAX_AGE_S: the browser fetches forecasts live instead (normal builds). */
  stale: boolean;
  /** Older than SNAPSHOT_OVERDUE_S: the scheduled update is overdue. */
  overdue: boolean;
}

/** How old a snapshot taken at `generatedAt` is (null: no snapshot, or no timestamp). */
export function snapshotAge(generatedAt: number | null | undefined, nowS: number): SnapshotAge | null {
  if (generatedAt == null || !Number.isFinite(generatedAt)) return null;
  const ageS = Math.max(0, nowS - generatedAt);
  return { ageS, stale: ageS >= SNAPSHOT_MAX_AGE_S, overdue: ageS > SNAPSHOT_OVERDUE_S };
}
/** `<url hash>-<content hash>.json`: content-addressed, so a cached copy is never out of date. */
export const SNAPSHOT_FILE_RE = /^[0-9a-f]{16}-[0-9a-f]{10}\.json$/;
/** The WPC chances file the job writes next to the snapshot (src/lib/wpc.ts), content-addressed too. */
export const WPC_FILE_RE = /^wpc-[0-9a-f]{10}\.json$/;
/** A tab open this long re-reads the manifest once, to pick up the next snapshot. */
const MANIFEST_RELOAD_MS = 60 * 60 * 1000;
/** After a failed manifest read (network error, HTTP error other than 404), how soon to try again. */
export const MANIFEST_RETRY_MS = 30 * 1000;
/** How often an overdue manifest (older than one snapshot interval) may be re-read early, looking for the next one. */
export const MANIFEST_RECHECK_MS = 5 * 60 * 1000;

export interface SnapshotEntry {
  file: string;
  /** When the job received the response, unix seconds. */
  fetchedAt: number;
}

export interface SnapshotManifest {
  version: 1;
  /** When the job started, unix seconds. */
  generatedAt: number;
  entries: Record<string, SnapshotEntry>;
  /** WPC's winter precipitation chances, fetched by the job (never by the browser); absent when that fetch failed. */
  wpc?: SnapshotEntry;
  /** Set when the same run's station refresh was the weekly full one; read only by the workflow's gate job. */
  fullRefresh?: true;
}

/** The manifest's WPC file, if it names a plausible one. */
export function manifestWpc(x: unknown): SnapshotEntry | null {
  const e = (x as Partial<SnapshotManifest> | null)?.wpc;
  return e && typeof e.file === 'string' && WPC_FILE_RE.test(e.file) && typeof e.fetchedAt === 'number' && Number.isFinite(e.fetchedAt)
    ? { file: e.file, fetchedAt: e.fetchedAt }
    : null;
}

/** Validates a manifest; anything malformed is treated as "no snapshot". */
export function parseManifest(x: unknown): Map<string, SnapshotEntry> | null {
  if (!x || typeof x !== 'object') return null;
  const m = x as Partial<SnapshotManifest>;
  if (m.version !== 1 || !m.entries || typeof m.entries !== 'object') return null;
  const out = new Map<string, SnapshotEntry>();
  for (const [url, e] of Object.entries(m.entries)) {
    if (!url.startsWith('https://') || !e || typeof e.file !== 'string' || !SNAPSHOT_FILE_RE.test(e.file)) continue;
    if (typeof e.fetchedAt !== 'number' || !Number.isFinite(e.fetchedAt)) continue;
    out.set(url, { file: e.file, fetchedAt: e.fetchedAt });
  }
  return out;
}

export const snapshotIsFresh = (e: SnapshotEntry, nowS: number) => nowS - e.fetchedAt < SNAPSHOT_MAX_AGE_S;

/**
 * Build-time switch for local testing: `VITE_SNAPSHOT_ONLY=1` (set by `npm run build:local` and
 * `npm run preview:local`, never by the deploy workflow). Read when called, so the snapshot
 * scripts can import this module outside Vite.
 */
export const isSnapshotOnly = (): boolean => import.meta.env.VITE_SNAPSHOT_ONLY === '1';

/** What a request uses: the snapshot copy, a live Open-Meteo call, or neither (snapshot-only mode, no copy). */
export type SnapshotUse = 'snapshot' | 'live' | 'unavailable';

/** Normal builds use a fresh snapshot copy and go live otherwise; snapshot-only builds use any copy and never go live. */
export function snapshotUse(entry: SnapshotEntry | undefined, nowS: number, snapshotOnly: boolean): SnapshotUse {
  if (snapshotOnly) return entry ? 'snapshot' : 'unavailable';
  return entry && snapshotIsFresh(entry, nowS) ? 'snapshot' : 'live';
}

export const NOT_IN_SNAPSHOT = 'Not in the local snapshot (snapshot-only mode)';

/** A request a snapshot-only build can't serve; views show it as an inline message, not a failure. */
export class NotInSnapshotError extends Error {
  readonly url: string;
  constructor(url: string) {
    super(NOT_IN_SNAPSHOT);
    this.name = 'NotInSnapshotError';
    this.url = url;
  }
}

export const isNotInSnapshot = (err: unknown): err is NotInSnapshotError => err instanceof NotInSnapshotError;

/** A `{ live: false }` request with no copy young enough (normal builds); the caller shows what it has instead. */
export class NoFreshCopyError extends Error {
  readonly url: string;
  constructor(url: string) {
    super('No snapshot copy young enough, and this request is never made live');
    this.name = 'NoFreshCopyError';
    this.url = url;
  }
}

export interface CacheOpts {
  /**
   * `false`: never call Open-Meteo. The request takes the copy a normal request would take from the cache or a
   * fresh snapshot, or else a copy this browser already holds that is younger than SNAPSHOT_MAX_AGE_S, the same
   * freshness rule as the snapshot's. Without one it rejects with NoFreshCopyError (in a snapshot-only build, as
   * usual there: a copy of any age, otherwise NotInSnapshotError). For heavy requests a view can do without: the
   * dashboard's ensembles, which the Forecast tab would fetch live once the snapshot is stale.
   */
  live?: boolean;
}

/** The manifest's own timestamp (when the job started), if it is a plausible unix time. */
export function manifestGeneratedAt(x: unknown): number | null {
  const t = (x as Partial<SnapshotManifest> | null)?.generatedAt;
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : null;
}

const snapshotBase = () => `${import.meta.env.BASE_URL}${SNAPSHOT_DIR}`;

interface LoadedManifest {
  entries: Map<string, SnapshotEntry>;
  generatedAt: number | null;
  wpc: SnapshotEntry | null;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

let manifest: { loadedAt: number; reloadMs: number; data: Promise<LoadedManifest | null> } | null = null;

/**
 * The manifest, fetched once per page (revalidated, never a stale HTTP-cache copy). A 404 means no
 * snapshot is deployed (dev server, first deploy) and everything goes live until the next reload; a
 * failed read is retried soon, so one bad response doesn't send a tab live (and toward 429s) for an hour.
 */
function loadManifest(): Promise<LoadedManifest | null> {
  if (!manifest || Date.now() - manifest.loadedAt > manifest.reloadMs) {
    const next = { loadedAt: Date.now(), reloadMs: MANIFEST_RELOAD_MS, data: Promise.resolve<LoadedManifest | null>(null) };
    const retrySoon = () => {
      next.reloadMs = MANIFEST_RETRY_MS;
      return null;
    };
    next.data = fetch(`${snapshotBase()}${SNAPSHOT_MANIFEST}`, { cache: 'no-cache' })
      .then((r) => (r.ok ? r.text() : r.status === 404 ? null : retrySoon()))
      .then((text) => {
        const json = text == null ? null : parseJson(text); // not JSON (a dev server's HTML fallback): no snapshot
        const entries = parseManifest(json);
        return entries && { entries, generatedAt: manifestGeneratedAt(json), wpc: manifestWpc(json) };
      })
      .catch(retrySoon); // network error
    manifest = next;
  }
  return manifest.data;
}

/**
 * The manifest again, re-read before its hourly reload when `seen` has probably been replaced by a newer deploy:
 * a file it names is gone (at most every MANIFEST_RETRY_MS), or it is older than one snapshot interval, so the
 * next one is due (at most every MANIFEST_RECHECK_MS). Otherwise an open tab would go live for up to an hour after
 * each deploy. Returns `seen` when there's no reason to re-read it yet.
 */
async function newerManifest(seen: LoadedManifest, fileGone: boolean): Promise<LoadedManifest | null> {
  const cur = manifest;
  if (!cur) return seen;
  const data = await cur.data;
  if (data !== seen) return data; // another request has re-read it already
  const sinceLoad = Date.now() - cur.loadedAt;
  const overdue = seen.generatedAt != null && Date.now() / 1000 - seen.generatedAt > SNAPSHOT_INTERVAL_H * 3600;
  if (!((fileGone && sinceLoad >= MANIFEST_RETRY_MS) || (overdue && sinceLoad >= MANIFEST_RECHECK_MS))) return seen;
  if (manifest === cur) manifest = null;
  return loadManifest();
}

/** When the deployed snapshot was taken and how many requests it holds (null: no snapshot). */
export async function snapshotInfo(): Promise<{ generatedAt: number | null; entries: number } | null> {
  const m = await loadManifest();
  return m && { generatedAt: m.generatedAt, entries: m.entries.size };
}

/**
 * The WPC chances file deployed with the snapshot, unvalidated (src/lib/wpc.ts parses it); null when there is
 * none. Same-origin only: there is no live fallback, so the browser never calls NOAA.
 */
export async function snapshotWpc(): Promise<unknown> {
  const e = (await loadManifest())?.wpc;
  return e ? fetchSnapshotFile<unknown>(e.file) : null;
}

async function fetchSnapshotFile<T>(file: string): Promise<T> {
  const res = await fetch(`${snapshotBase()}${file}`);
  if (!res.ok) throw new HttpError(res.status, `snapshot ${file}: ${res.status}`);
  return (await res.json()) as T;
}

/** Holds new live requests (their first try) for `ms`, or keeps the hold already running if it lasts longer. */
function backOff(ms: number) {
  const until = Date.now() + ms;
  if (retryUntil != null && retryUntil >= until) return;
  retryUntil = until;
  notify();
  setTimeout(() => {
    if (retryUntil !== until) return;
    retryUntil = null;
    notify();
  }, ms);
}

async function backoffOver() {
  while (retryUntil != null && retryUntil > Date.now()) await new Promise((r) => setTimeout(r, retryUntil! - Date.now()));
}

/** One live try, fetched and read in a slot. A first try waits out any backoff first, holding no slot. */
async function liveOnce(url: string, priority: Priority, first: boolean) {
  if (first) await backoffOver();
  return withSlot(priority, async () => {
    const res = await fetch(url);
    return { ok: res.ok, status: res.status, statusText: res.statusText, text: await res.text() };
  });
}

async function fetchLive<T>(url: string, priority: Priority): Promise<T> {
  let res = await liveOnce(url, priority, true);
  // Rate limits and server hiccups: retry twice with jittered backoff (~5 s, ~15 s). The wait holds no slot, so the
  // screen's other requests (snapshot reads among them) don't queue behind it; new live requests wait it out.
  for (const waitMs of [5000, 15000]) {
    if (res.ok || !(res.status === 429 || res.status >= 500)) break;
    lastHttpStatus = res.status;
    const wait = waitMs * (0.75 + Math.random() * 0.5);
    backOff(wait);
    await new Promise((r) => setTimeout(r, wait));
    res = await liveOnce(url, priority, false);
  }
  if (!res.ok) {
    let reason = res.statusText;
    try {
      reason = (JSON.parse(res.text) as { reason?: string }).reason ?? reason;
    } catch {
      /* non-JSON error body */
    }
    throw new HttpError(res.status, `${res.status}: ${reason}`);
  }
  return JSON.parse(res.text) as T;
}

/**
 * Fetch JSON with caching. `ttlSec = Infinity` caches forever.
 *
 * Order: a cached copy within `ttlSec` → a fresh snapshot copy (or a cached
 * copy at least as new; looked up again in a re-read manifest when this tab's
 * looks replaced, see `newerManifest`) → Open-Meteo → on failure, the newest older copy
 * (stale snapshot or stale cache) under FALLBACK_MAX_AGE_S, so a rate limit never
 * empties a chart that has recent enough data to show; netStatus().fallbackSince
 * tells the page it is showing one.
 *
 * Snapshot-only builds treat every snapshot copy as fresh and replace the
 * Open-Meteo call with a NotInSnapshotError (after any older cached copy).
 * `{ live: false }` replaces it with a cached copy younger than
 * SNAPSHOT_MAX_AGE_S, or a NoFreshCopyError.
 */
export async function cachedJson<T>(url: string, ttlSec: number, priority: Priority = 'high', opts: CacheOpts = {}): Promise<T> {
  const now = Date.now() / 1000;
  const live = opts.live !== false;
  const m = mem.get(url);
  if (m && now - m.t < ttlSec) return m.data as T;
  // A request that may go live never waits on one that may not (it would inherit its NoFreshCopyError).
  const flightKey = live ? url : `no-live ${url}`;
  const pending = inflight.get(flightKey);
  if (pending) return pending as Promise<T>;

  const p = (async () => {
    const stored = m ?? (await idbGet(url));
    const keep = (entry: { t: number; data: unknown }) => {
      mem.set(url, entry);
      if (entry !== stored) void idbPut(url, entry);
      return entry.data as T;
    };
    if (stored && now - stored.t < ttlSec) return keep(stored);

    const snapshotOnly = isSnapshotOnly();
    let loaded = await loadManifest();
    let snap = loaded?.entries.get(url);
    let storedCovers = false;
    let snapTried = false;
    // A fresh copy is read in a slot, so on-screen data still loads first. A fallback read
    // after a failed live request is not: it must not queue behind other requests' backoff.
    const readSnapshot = async (queued: boolean) => {
      snapTried = true;
      const read = () => fetchSnapshotFile<T>(snap!.file);
      const data = await (queued ? withSlot(priority, read) : read());
      return keep({ t: snap!.fetchedAt, data });
    };
    /** The fresh snapshot copy, if there is one; `gone` when the manifest names a file the site no longer has. */
    const fromSnapshot = async (): Promise<{ hit: true; data: T } | { hit: false; gone: boolean }> => {
      // A cached copy at least as new as the snapshot's makes the snapshot redundant.
      storedCovers = stored != null && snap != null && stored.t >= snap.fetchedAt;
      if (snapshotUse(snap, now, snapshotOnly) !== 'snapshot') return { hit: false, gone: false };
      if (storedCovers) return { hit: true, data: keep(stored!) };
      try {
        return { hit: true, data: await readSnapshot(true) };
      } catch (err) {
        return { hit: false, gone: err instanceof HttpError && err.status === 404 };
      }
    };
    let got = await fromSnapshot();
    if (got.hit) {
      fallbackShown(url, null);
      return got.data;
    }
    // This tab's manifest may be outdated (a newer deploy removed its files, or a newer snapshot is out):
    // look once more in the current one before going live.
    if (!snapshotOnly && loaded) {
      const newer = await newerManifest(loaded, got.gone);
      if (newer !== loaded) {
        loaded = newer;
        snap = newer?.entries.get(url);
        snapTried = false;
        got = await fromSnapshot();
        if (got.hit) {
          fallbackShown(url, null);
          return got.data;
        }
      }
    }
    if (snapshotOnly) {
      // Never call Open-Meteo: an older cached copy if there is one, otherwise say why there's no data.
      if (stored) return keep(stored);
      throw new NotInSnapshotError(url);
    }
    if (!live) {
      // Never call Open-Meteo: a copy this browser fetched recently enough (e.g. the Forecast tab's), or nothing.
      if (stored && now - stored.t < SNAPSHOT_MAX_AGE_S) return keep(stored);
      throw new NoFreshCopyError(url);
    }

    try {
      const data = await fetchLive<T>(url, priority);
      fallbackShown(url, null);
      return keep({ t: now, data });
    } catch (err) {
      // Offline or rate-limited: an older copy beats an empty chart, unless it is too old to be useful, and the page
      // says it is showing one (netStatus().fallbackSince).
      if (snap && !storedCovers && !snapTried && now - snap.fetchedAt < FALLBACK_MAX_AGE_S) {
        try {
          const data = await readSnapshot(false);
          fallbackShown(url, snap.fetchedAt);
          return data;
        } catch {
          /* fall through to the cached copy */
        }
      }
      if (stored && now - stored.t < FALLBACK_MAX_AGE_S) {
        fallbackShown(url, stored.t);
        return keep(stored);
      }
      throw err;
    }
  })();
  inflight.set(flightKey, p);
  try {
    return await p;
  } finally {
    inflight.delete(flightKey);
  }
}
