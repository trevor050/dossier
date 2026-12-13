/**
 * Core Web Vitals for one page load, measured with the browser's own PerformanceObserver
 * (no library). The tracker reads them once, when the page is first hidden or closed.
 *
 * Lazy tracker module (`vitals: true`). Observers use `buffered: true` and `read()` drains
 * `takeRecords()`, so loading late, even after the page was hidden, loses nothing.
 */
import { safe } from '../util.js';
import type { Track } from './types.js';

export type Vitals = {
  /** Largest Contentful Paint, ms. */
  lcp?: number;
  /** Interaction to Next Paint, ms (worst interaction, or the 98th percentile past 50 interactions). */
  inp?: number;
  /** Cumulative Layout Shift: the largest session window. 0 when supported and nothing shifted. */
  cls?: number;
  /** First Contentful Paint, ms. */
  fcp?: number;
  /** Time to First Byte, ms. */
  ttfb?: number;
};

export type VitalsWatcher = {
  /** The values measured so far, rounded, or null when the browser measured nothing. */
  read(): Vitals | null;
  stop(): void;
};

type ShiftEntry = PerformanceEntry & { value: number; hadRecentInput: boolean };
type EventEntry = PerformanceEntry & { interactionId?: number };

export function watchVitals(): VitalsWatcher {
  const PO = typeof PerformanceObserver === 'function' ? PerformanceObserver : undefined;
  const raw: Vitals = {};
  const observers: Array<[PerformanceObserver, (entries: PerformanceEntry[]) => void]> = [];
  const observe = (type: string, onEntries: (entries: PerformanceEntry[]) => void, extra: Record<string, unknown> = {}) => {
    if (!PO) return;
    try {
      const po = new PO((list) => onEntries(list.getEntries()));
      po.observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
      observers.push([po, onEntries]);
    } catch {
      /* entry type not supported */
    }
  };

  try {
    const nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
    if (nav && nav.responseStart > 0) raw.ttfb = nav.responseStart;
  } catch {
    /* no navigation timing */
  }

  observe('paint', (entries) => {
    for (const e of entries) if (e.name === 'first-contentful-paint') raw.fcp = e.startTime;
  });
  observe('largest-contentful-paint', (entries) => {
    const last = entries[entries.length - 1];
    if (last) raw.lcp = last.startTime;
  });

  // CLS: the largest session window (shifts under 1 s apart, at most 5 s long). A page that
  // never shifted reports 0, which is the best score, not a missing one.
  try {
    if (PO?.supportedEntryTypes?.includes('layout-shift')) raw.cls = 0;
  } catch {
    /* ignore */
  }
  let windowValue = 0;
  let windowStart = 0;
  let windowLast = 0;
  observe('layout-shift', (entries) => {
    for (const e of entries as ShiftEntry[]) {
      if (e.hadRecentInput) continue;
      if (windowValue && e.startTime - windowLast < 1000 && e.startTime - windowStart < 5000) windowValue += e.value;
      else {
        windowValue = e.value;
        windowStart = e.startTime;
      }
      windowLast = e.startTime;
      raw.cls = Math.max(raw.cls ?? 0, windowValue);
    }
  });

  // INP: the slowest interaction, or the 98th percentile once there are 50 or more. The browser
  // only reports event timings of 16 ms and up, which matters only for that percentile.
  const interactions = new Map<number, number>();
  observe(
    'event',
    (entries) => {
      for (const e of entries as EventEntry[]) {
        if (!e.interactionId) continue;
        interactions.set(e.interactionId, Math.max(interactions.get(e.interactionId) ?? 0, e.duration));
      }
      const sorted = [...interactions.values()].sort((a, b) => b - a);
      if (sorted.length) raw.inp = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length / 50))];
    },
    { durationThreshold: 16 },
  );
  observe('first-input', (entries) => {
    const e = entries[0];
    if (e && raw.inp === undefined) raw.inp = e.duration;
  });

  return {
    read() {
      // Entries the browser has queued but not delivered yet (buffered ones right after observe()).
      for (const [po, onEntries] of observers) {
        const pending = safe(() => po.takeRecords?.() ?? [], [] as PerformanceEntry[]);
        if (pending.length) onEntries(pending);
      }
      const out: Vitals = {};
      for (const k of ['lcp', 'inp', 'fcp', 'ttfb'] as const) {
        const v = raw[k];
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.round(v);
      }
      if (typeof raw.cls === 'number' && Number.isFinite(raw.cls)) out.cls = Math.round(raw.cls * 10_000) / 10_000;
      return Object.keys(out).length ? out : null;
    },
    stop() {
      for (const [po] of observers.splice(0)) {
        try {
          po.disconnect();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

/**
 * The vitals module: starts measuring now, and returns `flush(at)`, which reports `web_vitals`
 * for the landing page once (the first time anything was measured), and `stop()`.
 */
export function vitals(track: Track, path: string | undefined): { flush(at: number): void; stop(): void } {
  const watcher = safe(() => watchVitals(), null);
  let sent = false;
  return {
    flush(at) {
      if (!watcher || sent) return;
      const values = watcher.read();
      if (!values) return;
      sent = true;
      watcher.stop();
      track('web_vitals', { ...values, path }, at);
    },
    stop: () => watcher?.stop(),
  };
}
