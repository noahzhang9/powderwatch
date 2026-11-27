import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useAsync } from '../hooks/useAsync';
import { NOT_IN_SNAPSHOT, isNotInSnapshot, netStatus, snapshotAge, snapshotInfo, subscribeNet } from '../lib/cache';
import { ago, nowUnix } from '../lib/time';

export function Seg<T extends string>({ value, options, onChange, label }: {
  value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void; label: string;
}) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A headline number. `compact` tightens it below the `sm` breakpoint only (phones); wider screens are
 * unchanged. 'row' also sets the sub-line beside the number, for a tile spanning a phone's full width.
 */
export function Tile({ label, value, sub, title, compact, className = '' }: {
  label: string; value: ReactNode; sub?: ReactNode; title?: string; compact?: 'tile' | 'row'; className?: string;
}) {
  const row = compact === 'row';
  return (
    <div
      className={`card min-w-0 ${compact ? 'px-3 py-2 sm:px-4 sm:py-3' : 'px-4 py-3'} ${row ? 'grid grid-cols-[auto_1fr] gap-x-4 sm:block' : ''} ${className}`}
      title={title}
    >
      <div className={`${compact ? 'text-[10px] leading-tight sm:text-[11px] sm:leading-normal' : 'text-[11px]'} uppercase tracking-wide text-ink-3`}>{label}</div>
      <div className={`${compact ? 'text-xl sm:text-2xl' : 'text-2xl'} font-semibold leading-tight mt-0.5 break-words`}>{value}</div>
      {sub != null && (
        <div className={`${compact ? 'text-[11px] leading-snug sm:text-xs sm:leading-4' : 'text-xs'} ${row ? 'col-start-2 row-start-1 row-span-2 self-center sm:mt-0.5' : 'mt-0.5'} text-ink-2`}>
          {sub}
        </div>
      )}
    </div>
  );
}

export function Section({ title, subtitle, right, children }: { title: string; subtitle?: ReactNode; right?: ReactNode; children: ReactNode }) {
  return (
    <section className="card p-4 mt-4">
      <div className="flex flex-wrap items-start justify-between gap-2 mb-2">
        <div>
          <h2 className="text-base font-semibold">{title}</h2>
          {subtitle && <div className="text-xs text-ink-2 mt-0.5 max-w-3xl">{subtitle}</div>}
        </div>
        {right}
      </div>
      {children}
    </section>
  );
}

export function Notice({ tone = 'info', children }: { tone?: 'info' | 'warn' | 'error'; children: ReactNode }) {
  const icon = tone === 'error' ? '⛔' : tone === 'warn' ? '⚠️' : 'ℹ️';
  const border = tone === 'error' ? 'var(--critical)' : tone === 'warn' ? 'var(--warning)' : 'var(--axis)';
  return (
    <div className="text-xs text-ink-2 rounded-lg px-3 py-2 mt-2 bg-surface-2" style={{ borderLeft: `3px solid ${border}` }} role={tone === 'error' ? 'alert' : undefined}>
      <span aria-hidden className="mr-1.5">{icon}</span>
      {children}
    </div>
  );
}

/**
 * A failed request. In a snapshot-only build, a request the local snapshot doesn't hold is an
 * inline note rather than a failure; anything else is an error with an optional Retry.
 */
export function RequestError({ what, error, retry }: { what: string; error: Error; retry?: () => void }) {
  if (isNotInSnapshot(error)) return <Notice>{NOT_IN_SNAPSHOT}: {what.toLowerCase()} data.</Notice>;
  return (
    <Notice tone="error">
      {what} request failed: {error.message}
      {retry && <button type="button" className="btn ml-2" onClick={retry}>Retry</button>}
    </Notice>
  );
}

/** The deployed (or, in snapshot-only builds, local) snapshot's manifest summary and age, read once per page. */
function useSnapshotAge() {
  const info = useAsync(snapshotInfo, []);
  return { info, age: snapshotAge(info.data?.generatedAt, nowUnix()) };
}

/** Snapshot-only builds: says so, and how old the snapshot is. */
export function SnapshotOnlyBanner() {
  const { info, age } = useSnapshotAge();
  const t = info.data?.generatedAt ?? null;
  const taken = t == null ? null : new Date(t * 1000).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return (
    <div className="bg-surface-2 border-b border-line text-xs text-ink-2" role="note" aria-label="Snapshot-only mode">
      <div className="max-w-7xl mx-auto px-4 py-1.5">
        <b className="text-ink">Snapshot-only preview</b>
        {info.loading ? ' · reading the local snapshot…' : info.data ? (
          <>
            {' '}· forecasts from the local snapshot taken {t == null ? 'at an unknown time' : <>{ago(t)}<span className="hidden sm:inline"> ({taken})</span></>}
            <span className="hidden sm:inline">, {info.data.entries} requests</span>
            {age?.stale ? ', older than the live site would use' : ''}
          </>
        ) : ' · no local snapshot found (.cache/fc/ is empty)'}
        {' '}· no live Open-Meteo calls.
      </div>
    </div>
  );
}

/**
 * Normal builds: one quiet footer line saying when the scheduled job last refreshed the forecasts.
 * Snapshot-only builds say this in their banner instead.
 */
export function SnapshotFreshness() {
  const { info, age } = useSnapshotAge();
  if (info.loading) return null;
  if (!info.data) return <>Forecasts load live from Open-Meteo (no snapshot deployed).</>;
  if (!age) return null;
  return age.stale
    ? <>Last scheduled forecast update {ago(info.data.generatedAt!)}; newer forecasts load live from Open-Meteo.</>
    : <>Forecasts updated {ago(info.data.generatedAt!)}.</>;
}

/** Normal builds, only when the scheduled update is overdue: a one-line warning above the header. */
export function UpdateOverdueBanner() {
  const { info, age } = useSnapshotAge();
  if (!age?.overdue) return null;
  return (
    <div className="bg-surface-2 border-b border-line text-xs text-ink-1" role="status" style={{ borderLeft: '3px solid var(--warning)' }}>
      <div className="max-w-7xl mx-auto px-4 py-1.5">
        <span aria-hidden className="mr-1.5">⚠️</span>
        <b>Scheduled update overdue</b> — showing live data where needed (last update {ago(info.data!.generatedAt!)}).
      </div>
    </div>
  );
}

let snapshot = netStatus();
const getSnapshot = () => {
  const n = netStatus();
  if (n.active !== snapshot.active || n.queued !== snapshot.queued || n.retryUntil !== snapshot.retryUntil || n.fallbackSince !== snapshot.fallbackSince) snapshot = n;
  return snapshot;
};

/** Says so while a chart shows an older copy because Open-Meteo didn't answer (rate limit, offline). */
export function FallbackBanner() {
  const net = useSyncExternalStore(subscribeNet, getSnapshot);
  if (net.fallbackSince == null) return null;
  return (
    <div className="bg-surface-2 border-b border-line text-xs text-ink-1" role="status" style={{ borderLeft: '3px solid var(--warning)' }}>
      <div className="max-w-7xl mx-auto px-4 py-1.5">
        <span aria-hidden className="mr-1.5">⚠️</span>
        <b>Open-Meteo didn&rsquo;t answer</b> — some charts show an older copy (from {ago(net.fallbackSince)}). Reload to try again.
      </div>
    </div>
  );
}

/** Loading text that says what it is waiting for (queue, rate-limit backoff). */
export function Loading({ what }: { what: string }) {
  const net = useSyncExternalStore(subscribeNet, getSnapshot);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!net.retryUntil) return;
    const id = setInterval(() => tick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, [net.retryUntil]);
  const wait = net.retryUntil ? Math.max(0, Math.ceil((net.retryUntil - Date.now()) / 1000)) : null;
  return (
    <div className="text-sm text-ink-3 py-10 text-center" aria-live="polite">
      Loading {what}…
      {wait != null ? (
        <div className="text-xs mt-1">Open-Meteo is rate-limiting this network ({net.lastHttpStatus}); retrying in {wait} s. Shared networks such as a corporate VPN hit this sooner.</div>
      ) : net.active + net.queued > 0 ? (
        <div className="text-xs mt-1">{net.active} request{net.active === 1 ? '' : 's'} in flight{net.queued ? `, ${net.queued} queued` : ''}</div>
      ) : null}
    </div>
  );
}

/** Renders children only once scrolled near the viewport (defers their network requests). */
export function Lazy({ children, minHeight = 200 }: { children: ReactNode; minHeight?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (shown || !ref.current) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setShown(true), { rootMargin: '600px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [shown]);
  return <div ref={ref} style={shown ? undefined : { minHeight }}>{shown ? children : null}</div>;
}

/**
 * Disclosure for supporting material ("More detail"). Children mount only while open, so their
 * requests wait until someone asks for them. A button with aria-expanded, so it works from the keyboard.
 */
export function Disclosure({ label, hint, open, onToggle, children }: {
  label: string; hint?: ReactNode; open: boolean; onToggle: (open: boolean) => void; children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="mt-4" aria-label={label}>
      <button type="button" className="disclosure" aria-expanded={open} aria-controls={id} onClick={() => onToggle(!open)}>
        <span aria-hidden className="disclosure-mark">▸</span>
        <span className="font-semibold text-ink">{label}</span>
        {hint && <span className="text-xs text-ink-2">{hint}</span>}
      </button>
      <div id={id} hidden={!open}>{open ? children : null}</div>
    </section>
  );
}

/** Legend + visibility toggle for a model; mirrors the line mark it controls. */
/** How long the pointer rests on a model pill before its description opens, ms (the browser's own tooltip takes about a second). */
const INFO_HOVER_MS = 150;
/** After a tap (which also toggles the model), how long the description stays open, ms. */
const INFO_TAP_MS = 3000;

/**
 * A model's visibility toggle, keyed with the mark its chart draws: a line swatch by default, or the daily
 * chart's dot (global models) or diamond (high-res regional models), in the model's colour. `note` is short
 * muted text after the name (a regional model's range). `info` (lines separated by "\n") opens as a small
 * popover on hover, keyboard focus or a tap, and is the button's accessible description.
 */
export function ModelChip({ color, label, on, onToggle, title, thick, mark = 'line', note, info }: {
  color: string; label: string; on: boolean; onToggle: () => void; title?: string; thick?: boolean;
  mark?: 'line' | 'dot' | 'diamond'; note?: string; info?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [shift, setShift] = useState(0);
  const timer = useRef<number | undefined>(undefined);
  const tip = useRef<HTMLDivElement>(null);
  const clear = () => window.clearTimeout(timer.current);
  const openFor = (delay: number, closeAfter?: number) => {
    clear();
    timer.current = window.setTimeout(() => {
      setOpen(true);
      if (closeAfter) timer.current = window.setTimeout(() => setOpen(false), closeAfter);
    }, delay);
  };
  const close = () => {
    clear();
    setOpen(false);
  };
  useEffect(() => clear, []);
  // Keep the popover inside the viewport: shift it left when it would run off the right edge.
  useLayoutEffect(() => {
    if (!open || !tip.current) return setShift(0);
    const over = tip.current.getBoundingClientRect().right - (window.innerWidth - 8);
    setShift(over > 0 ? -over : 0);
  }, [open]);
  const swatch = mark === 'dot'
    ? { width: 9, height: 9, borderRadius: '50%' }
    : mark === 'diamond'
      ? { width: 8, height: 8, transform: 'rotate(45deg)', margin: '0 1px' }
      : { width: 14, height: thick ? 3 : 2, borderRadius: 1 };
  return (
    <span
      className="relative inline-flex"
      onPointerEnter={(e) => info && e.pointerType !== 'touch' && openFor(INFO_HOVER_MS)}
      onPointerLeave={(e) => e.pointerType !== 'touch' && close()}
    >
      <button
        type="button"
        className="chip"
        aria-pressed={on}
        onClick={onToggle}
        onPointerUp={(e) => info && e.pointerType === 'touch' && openFor(0, INFO_TAP_MS)}
        onFocus={(e) => info && e.currentTarget.matches(':focus-visible') && openFor(0)}
        onBlur={close}
        onKeyDown={(e) => e.key === 'Escape' && close()}
        title={info ? undefined : title}
        aria-describedby={info ? id : undefined}
      >
        <span aria-hidden style={{ ...swatch, background: color, display: 'inline-block', flex: 'none' }} />
        {label}
        {note && <span className="text-ink-3">· {note}</span>}
      </button>
      {info && (
        <div
          id={id}
          role="tooltip"
          ref={tip}
          hidden={!open}
          className="absolute left-0 top-full mt-1.5 z-30 w-max max-w-[260px] rounded-md border border-line bg-surface px-2.5 py-1.5 text-[11px] leading-snug text-ink-2 shadow-md"
          style={shift ? { transform: `translateX(${shift}px)` } : undefined}
        >
          {info.split('\n').map((line, i) => <div key={i} className={i === 0 ? 'text-ink' : undefined}>{line}</div>)}
        </div>
      )}
    </span>
  );
}

export function Pct({ p }: { p: number | null }) {
  if (p == null) return <>—</>;
  return <>{Math.round(p * 100)}%</>;
}
