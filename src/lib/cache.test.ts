import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FALLBACK_MAX_AGE_S, MANIFEST_RECHECK_MS, MANIFEST_RETRY_MS, NOT_IN_SNAPSHOT, NoFreshCopyError, NotInSnapshotError, SNAPSHOT_INTERVAL_H, SNAPSHOT_MAX_AGE_S, SNAPSHOT_OVERDUE_S,
  cachedJson, clearCache, netStatus, snapshotAge,
  isSnapshotOnly, manifestGeneratedAt, parseManifest, snapshotInfo, snapshotIsFresh, snapshotUse, type SnapshotEntry,
} from './cache';

const NOW = Date.parse('2026-11-19T22:30:00Z');
const NOW_S = NOW / 1000;
const A = 'https://api.open-meteo.com/v1/forecast?latitude=1&models=a';
const B = 'https://api.open-meteo.com/v1/forecast?latitude=2&models=b';
const FILE_A = '0123456789abcdef-0123456789.json';
const FILE_B = 'fedcba9876543210-9876543210.json';
const TTL = 30 * 60;

interface Site {
  manifest?: unknown;
  /** Snapshot files by name. */
  files?: Record<string, unknown>;
  /** Status for Open-Meteo requests (200 → `{ live: url }`). */
  liveStatus?: number;
}

let calls: { url: string; init?: RequestInit }[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function serve(site: Site) {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith('https://')) {
      const status = site.liveStatus ?? 200;
      return status === 200 ? json({ live: url }) : json({ error: true, reason: 'Too many concurrent requests' }, status);
    }
    if (url === '/data/fc/manifest.json') return site.manifest === undefined ? new Response('not found', { status: 404 }) : json(site.manifest);
    const file = url.replace('/data/fc/', '');
    return site.files && file in site.files ? json(site.files[file]) : new Response('not found', { status: 404 });
  });
}

const manifest = (entries: Record<string, SnapshotEntry>) => ({ version: 1, generatedAt: NOW_S - 600, entries });
const live = () => calls.filter((c) => c.url.startsWith('https://'));
const manifestLoads = () => calls.filter((c) => c.url.endsWith('manifest.json'));

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubEnv('VITE_SNAPSHOT_ONLY', ''); // production behaviour unless a test opts in
  await clearCache();
  calls = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('snapshotAge', () => {
  it('is fresh, then stale past the max age, then overdue past two refresh intervals', () => {
    expect(SNAPSHOT_OVERDUE_S).toBe(2 * SNAPSHOT_INTERVAL_H * 3600);
    expect(snapshotAge(NOW_S - 2 * 3600, NOW_S)).toEqual({ ageS: 2 * 3600, stale: false, overdue: false });
    expect(snapshotAge(NOW_S - SNAPSHOT_MAX_AGE_S, NOW_S)).toMatchObject({ stale: true, overdue: false });
    expect(snapshotAge(NOW_S - SNAPSHOT_OVERDUE_S - 60, NOW_S)).toMatchObject({ stale: true, overdue: true });
  });

  it('has no age without a timestamp, and none below zero', () => {
    expect(snapshotAge(null, NOW_S)).toBeNull();
    expect(snapshotAge(Number.NaN, NOW_S)).toBeNull();
    expect(snapshotAge(NOW_S + 600, NOW_S)?.ageS).toBe(0);
  });
});

describe('snapshotIsFresh', () => {
  it('accepts copies younger than one refresh interval plus 30 minutes', () => {
    expect(SNAPSHOT_MAX_AGE_S).toBe((SNAPSHOT_INTERVAL_H + 0.5) * 3600);
    expect(snapshotIsFresh({ file: FILE_A, fetchedAt: NOW_S - SNAPSHOT_INTERVAL_H * 3600 }, NOW_S)).toBe(true);
    expect(snapshotIsFresh({ file: FILE_A, fetchedAt: NOW_S - SNAPSHOT_MAX_AGE_S + 1 }, NOW_S)).toBe(true);
    expect(snapshotIsFresh({ file: FILE_A, fetchedAt: NOW_S - SNAPSHOT_MAX_AGE_S }, NOW_S)).toBe(false);
  });
});

describe('snapshotUse', () => {
  const fresh = { file: FILE_A, fetchedAt: NOW_S - 600 };
  const stale = { file: FILE_A, fetchedAt: NOW_S - SNAPSHOT_MAX_AGE_S };
  const weekOld = { file: FILE_A, fetchedAt: NOW_S - 7 * 86400 };
  it('normal builds: fresh copies from the snapshot, everything else live', () => {
    expect(snapshotUse(fresh, NOW_S, false)).toBe('snapshot');
    expect(snapshotUse(stale, NOW_S, false)).toBe('live');
    expect(snapshotUse(undefined, NOW_S, false)).toBe('live');
  });
  it('snapshot-only builds: any copy regardless of age, never live', () => {
    expect(snapshotUse(fresh, NOW_S, true)).toBe('snapshot');
    expect(snapshotUse(stale, NOW_S, true)).toBe('snapshot');
    expect(snapshotUse(weekOld, NOW_S, true)).toBe('snapshot');
    expect(snapshotUse(undefined, NOW_S, true)).toBe('unavailable');
  });
  it('is off unless VITE_SNAPSHOT_ONLY is exactly "1"', () => {
    expect(isSnapshotOnly()).toBe(false);
    vi.stubEnv('VITE_SNAPSHOT_ONLY', 'true');
    expect(isSnapshotOnly()).toBe(false);
    vi.stubEnv('VITE_SNAPSHOT_ONLY', '1');
    expect(isSnapshotOnly()).toBe(true);
  });
});

describe('parseManifest', () => {
  it('keeps well-formed entries and drops the rest', () => {
    const m = parseManifest(manifest({
      [A]: { file: FILE_A, fetchedAt: NOW_S },
      [B]: { file: '../../index.html', fetchedAt: NOW_S },
      'http://example.com/x': { file: FILE_B, fetchedAt: NOW_S },
      'https://api.open-meteo.com/v1/forecast?x': { file: FILE_B, fetchedAt: Number.NaN },
    }));
    expect([...m!.keys()]).toEqual([A]);
  });
  it('reads generatedAt only when it is a plausible unix time', () => {
    expect(manifestGeneratedAt(manifest({}))).toBe(NOW_S - 600);
    expect(manifestGeneratedAt({ version: 1, generatedAt: 'yesterday', entries: {} })).toBeNull();
    expect(manifestGeneratedAt(null)).toBeNull();
  });
  it('rejects other versions and non-objects', () => {
    expect(parseManifest({ version: 2, entries: {} })).toBeNull();
    expect(parseManifest('<!doctype html>')).toBeNull();
    expect(parseManifest(null)).toBeNull();
  });
});

describe('cachedJson with a forecast snapshot', () => {
  it('serves fresh snapshot copies without calling Open-Meteo, reading the manifest once', async () => {
    serve({
      manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 2 * 3600 }, [B]: { file: FILE_B, fetchedAt: NOW_S - 600 } }),
      files: { [FILE_A]: { snap: 'a' }, [FILE_B]: { snap: 'b' } },
    });
    expect(await Promise.all([cachedJson(A, TTL), cachedJson(B, TTL, 'low')])).toEqual([{ snap: 'a' }, { snap: 'b' }]);
    // Older than the TTL but as new as the snapshot: kept in memory, not re-read.
    expect(await cachedJson(A, TTL)).toEqual({ snap: 'a' });
    expect(live()).toHaveLength(0);
    expect(manifestLoads()).toHaveLength(1);
    expect(manifestLoads()[0].init?.cache).toBe('no-cache');
    expect(calls.filter((c) => c.url.endsWith(FILE_A))).toHaveLength(1);
  });

  it('goes live when the entry is stale', async () => {
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - SNAPSHOT_MAX_AGE_S - 60 } }), files: { [FILE_A]: { snap: 'a' } } });
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
    expect(live()).toHaveLength(1);
  });

  it('goes live when the entry is missing, the manifest is missing or not JSON', async () => {
    serve({ manifest: manifest({ [B]: { file: FILE_B, fetchedAt: NOW_S } }), files: { [FILE_B]: { snap: 'b' } } });
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
    await clearCache();
    serve({});
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
    await clearCache();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      String(input).startsWith('https://') ? json({ live: String(input) }) : new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }));
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
  });

  it('retries a failed manifest read after 30 s, but keeps a missing one for the hour', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push({ url });
      return url.startsWith('https://') ? json({ live: url }) : new Response('unavailable', { status: 503 });
    });
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
    vi.setSystemTime(NOW + MANIFEST_RETRY_MS + 1000);
    serve({ manifest: manifest({ [B]: { file: FILE_B, fetchedAt: NOW_S } }), files: { [FILE_B]: { snap: 'b' } } });
    expect(await cachedJson(B, TTL)).toEqual({ snap: 'b' });
    expect(manifestLoads()).toHaveLength(2);

    await clearCache();
    calls = [];
    serve({}); // 404: no snapshot deployed
    await cachedJson(A, TTL);
    vi.setSystemTime(NOW + 2 * MANIFEST_RETRY_MS + 2000);
    await cachedJson(B, TTL);
    expect(manifestLoads()).toHaveLength(1);
  });

  it('goes live when a fresh entry points at a missing file', async () => {
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 60 } }), files: {} });
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
  });

  it("re-reads the manifest when a newer deploy has removed a file this tab's copy names", async () => {
    serve({
      manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 600 }, [B]: { file: FILE_B, fetchedAt: NOW_S - 600 } }),
      files: { [FILE_A]: { snap: 'a' }, [FILE_B]: { snap: 'b' } },
    });
    expect(await cachedJson(B, TTL)).toEqual({ snap: 'b' });
    // Ten minutes later the next deploy has replaced the site: FILE_A is gone, A now lives in FILE_B.
    vi.setSystemTime(NOW + 10 * 60_000);
    serve({ manifest: { ...manifest({ [A]: { file: FILE_B, fetchedAt: NOW_S + 300 } }), generatedAt: NOW_S + 300 }, files: { [FILE_B]: { snap: 'a2' } } });
    expect(await cachedJson(A, TTL, 'low', { live: false })).toEqual({ snap: 'a2' });
    expect(live()).toHaveLength(0);
    expect(manifestLoads()).toHaveLength(2);
  });

  it('re-reads an overdue manifest before going live for a stale entry, at most every few minutes', async () => {
    const gen = NOW_S - (SNAPSHOT_INTERVAL_H - 0.1) * 3600;
    serve({
      manifest: { ...manifest({ [A]: { file: FILE_A, fetchedAt: gen }, [B]: { file: FILE_B, fetchedAt: gen } }), generatedAt: gen },
      files: { [FILE_A]: { snap: 'a' }, [FILE_B]: { snap: 'b' } },
    });
    expect(await cachedJson(B, TTL)).toEqual({ snap: 'b' });
    // 40 min on, before the hourly reload: A's copy is stale and a newer snapshot is out.
    vi.setSystemTime(NOW + 40 * 60_000);
    const later = NOW_S + 30 * 60;
    serve({ manifest: { ...manifest({ [A]: { file: FILE_B, fetchedAt: later } }), generatedAt: later }, files: { [FILE_B]: { snap: 'a2' } } });
    expect(await cachedJson(A, TTL)).toEqual({ snap: 'a2' });
    expect(live()).toHaveLength(0);
    expect(manifestLoads()).toHaveLength(2);

    // A request the snapshot doesn't hold goes live; the manifest isn't overdue, so it isn't re-read for it.
    const C = 'https://api.open-meteo.com/v1/forecast?latitude=3&models=c';
    vi.setSystemTime(NOW + 40 * 60_000 + MANIFEST_RECHECK_MS);
    expect(await cachedJson(C, TTL)).toEqual({ live: C });
    expect(manifestLoads()).toHaveLength(2);
  });

  it('falls back to the stale snapshot copy when Open-Meteo rate-limits', async () => {
    serve({
      manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 6 * 3600 } }),
      files: { [FILE_A]: { snap: 'old' } },
      liveStatus: 429,
    });
    const p = cachedJson(A, TTL);
    await vi.advanceTimersByTimeAsync(60_000); // the client's own retry backoff
    expect(await p).toEqual({ snap: 'old' });
    expect(live()).toHaveLength(3); // first try + two retries
    expect(netStatus().fallbackSince).toBe(NOW_S - 6 * 3600); // the page says it shows an older copy
  });

  it('shows an older copy only while it is under the fallback age, and stops flagging it once live answers', async () => {
    const site: Site = {}; // no snapshot: this browser's own copy is the only one
    serve(site);
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
    site.liveStatus = 429;
    const failAt = async (ms: number) => {
      vi.setSystemTime(NOW + ms);
      const p = cachedJson(A, TTL).catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(60_000);
      return p;
    };
    expect(await failAt(FALLBACK_MAX_AGE_S * 1000 - 3600_000)).toEqual({ live: A });
    expect(netStatus().fallbackSince).toBe(NOW_S);
    expect(String(await failAt(FALLBACK_MAX_AGE_S * 1000 + 60_000))).toContain('429'); // too old to show
    site.liveStatus = 200;
    vi.setSystemTime(NOW + FALLBACK_MAX_AGE_S * 1000 + 600_000);
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
    expect(netStatus().fallbackSince).toBeNull();
  });

  it("doesn't hold slots through a rate-limit backoff, and holds new live requests until it ends", async () => {
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 600 } }), files: { [FILE_A]: { snap: 'a' } }, liveStatus: 429 });
    const url = (n: number) => `https://api.open-meteo.com/v1/forecast?latitude=${10 + n}`;
    // Four background requests the snapshot lacks fill every slot, then all back off (each first for 3.75–6.25 s).
    const background = [1, 2, 3, 4].map((n) => cachedJson(url(n), TTL, 'low').catch(() => null));
    await vi.advanceTimersByTimeAsync(100);
    expect(live()).toHaveLength(4);
    // A snapshot read loads at once,
    let got: unknown = null;
    void cachedJson(A, TTL).then((x) => (got = x));
    await vi.advanceTimersByTimeAsync(100);
    expect(got).toEqual({ snap: 'a' });
    // and a new live request waits for the backoff to end rather than running into the limit too.
    const late = cachedJson(url(5), TTL).catch(() => null);
    await vi.advanceTimersByTimeAsync(3000);
    expect(live()).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.all([...background, late]);
    expect(live()).toHaveLength(15); // each: first try + two retries
  });

  it('still fails when there is no copy anywhere', async () => {
    serve({ liveStatus: 429 });
    const p = cachedJson(A, TTL).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(String(await p)).toContain('429');
  });
});

describe('cachedJson with { live: false }', () => {
  const noLive = { live: false };

  it('serves a fresh snapshot copy, like any request', async () => {
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 2 * 3600 } }), files: { [FILE_A]: { snap: 'a' } } });
    expect(await cachedJson(A, TTL, 'low', noLive)).toEqual({ snap: 'a' });
    expect(live()).toHaveLength(0);
  });

  it('rejects with NoFreshCopyError instead of calling Open-Meteo', async () => {
    const cases: Site[] = [
      { manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - SNAPSHOT_MAX_AGE_S } }), files: { [FILE_A]: { snap: 'stale' } } },
      { manifest: manifest({ [B]: { file: FILE_B, fetchedAt: NOW_S } }), files: { [FILE_B]: { snap: 'b' } } },
      { manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 60 } }), files: {} },
      {},
    ];
    for (const site of cases) {
      await clearCache();
      serve(site);
      const err = await cachedJson(A, TTL, 'low', noLive).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NoFreshCopyError);
      expect((err as NoFreshCopyError).url).toBe(A);
    }
    expect(live()).toHaveLength(0);
  });

  it("uses this browser's own copy while it is younger than the snapshot's freshness limit", async () => {
    serve({}); // no snapshot: a normal request goes live and keeps the answer
    expect(await cachedJson(A, TTL)).toEqual({ live: A });
    vi.setSystemTime(NOW + (SNAPSHOT_MAX_AGE_S - 60) * 1000);
    expect(await cachedJson(A, TTL, 'low', noLive)).toEqual({ live: A });
    vi.setSystemTime(NOW + SNAPSHOT_MAX_AGE_S * 1000);
    await expect(cachedJson(A, TTL, 'low', noLive)).rejects.toBeInstanceOf(NoFreshCopyError);
    expect(live()).toHaveLength(1);
  });

  it('never makes a concurrent normal request inherit its rejection', async () => {
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - SNAPSHOT_MAX_AGE_S - 60 } }), files: { [FILE_A]: { snap: 'stale' } } });
    const [cached, normal] = await Promise.allSettled([cachedJson(A, TTL, 'low', noLive), cachedJson(A, TTL)]);
    expect(cached.status === 'rejected' && cached.reason).toBeInstanceOf(NoFreshCopyError);
    expect(normal).toEqual({ status: 'fulfilled', value: { live: A } });
    expect(live()).toHaveLength(1);
  });

  it('in a snapshot-only build, takes a copy of any age or rejects with NotInSnapshotError', async () => {
    vi.stubEnv('VITE_SNAPSHOT_ONLY', '1');
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 3 * 86400 } }), files: { [FILE_A]: { snap: 'old' } } });
    expect(await cachedJson(A, TTL, 'low', noLive)).toEqual({ snap: 'old' });
    await expect(cachedJson(B, TTL, 'low', noLive)).rejects.toBeInstanceOf(NotInSnapshotError);
    expect(live()).toHaveLength(0);
  });
});

describe('cachedJson in a snapshot-only build', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SNAPSHOT_ONLY', '1');
  });

  it('serves a snapshot copy of any age without calling Open-Meteo', async () => {
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 3 * 86400 } }), files: { [FILE_A]: { snap: 'old' } } });
    expect(await cachedJson(A, TTL)).toEqual({ snap: 'old' });
    expect(live()).toHaveLength(0);
    expect(await snapshotInfo()).toEqual({ generatedAt: NOW_S - 600, entries: 1 });
  });

  it('rejects requests the snapshot lacks with NotInSnapshotError, still without calling Open-Meteo', async () => {
    serve({ manifest: manifest({ [B]: { file: FILE_B, fetchedAt: NOW_S } }), files: { [FILE_B]: { snap: 'b' } } });
    const err = await cachedJson(A, TTL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotInSnapshotError);
    expect((err as Error).message).toBe(NOT_IN_SNAPSHOT);
    // No manifest at all, or an entry whose file is missing: the same.
    await clearCache();
    serve({});
    await expect(cachedJson(A, TTL)).rejects.toBeInstanceOf(NotInSnapshotError);
    await clearCache();
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S } }), files: {} });
    await expect(cachedJson(A, TTL)).rejects.toBeInstanceOf(NotInSnapshotError);
    expect(live()).toHaveLength(0);
  });

  it('keeps an older cached copy rather than failing', async () => {
    serve({ manifest: manifest({ [A]: { file: FILE_A, fetchedAt: NOW_S - 600 } }), files: { [FILE_A]: { snap: 'a' } } });
    expect(await cachedJson(A, TTL)).toEqual({ snap: 'a' });
    // A day later the copy is past its TTL and the re-read manifest no longer lists it.
    vi.setSystemTime(NOW + 86400_000);
    serve({ manifest: manifest({}) });
    expect(await cachedJson(A, TTL)).toEqual({ snap: 'a' });
    expect(manifestLoads()).toHaveLength(2);
    expect(live()).toHaveLength(0);
  });
});
