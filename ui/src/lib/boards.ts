import { useQuery } from '@tanstack/react-query';
import { get, SITE } from './api';
import { TZ } from './format';
import type { Range } from './types';

/** UI copies of the metrics read API shapes (src/server/metrics/read.ts). */
export type Unit = 'count' | 'usd' | 'ms' | 'percent' | 'ratio' | 'bytes';
export type Agg = 'sum' | 'avg' | 'max' | 'last';
export type Thresholds = { warn?: number; critical?: number; direction: 'above' | 'below' };
export const PANEL_TYPES = ['stat', 'line', 'bar', 'stacked', 'table', 'breakdown', 'signals', 'analytics'] as const;
export type Panel = {
  /** A type from a newer Dossier may appear; the board skips panels it does not know. */
  type: (typeof PANEL_TYPES)[number];
  title?: string;
  metric?: string;
  by?: string;
  agg?: Agg;
  compare?: boolean;
  thresholds?: Thresholds;
  span?: 1 | 2 | 3;
  query?: string;
  block?: string;
  kinds?: string[];
  note?: string;
};
export type Board = { id: string; label: string; description?: string; panels: Panel[] };
export type MetricInfo = {
  id: string;
  label: string;
  unit: Unit;
  kind: 'sum' | 'gauge';
  grain: 'hour' | 'day';
  timezone: string;
  /** Latest time any producer stored a point (null: never). */
  last_received_at: string | null;
  k: number;
  description?: string;
  dims: Array<{ id: string; label: string; values: Array<{ value: string; label: string }> | null }>;
};
export type Series = {
  metric: MetricInfo;
  by: string | null;
  agg: Agg;
  tz: string;
  hourly: boolean;
  keys: string[];
  total: Array<number | null>;
  /** Buckets without any stored point (gaps; other nulls are withheld figures). */
  missing: boolean[];
  stat: { value: number | null; previous: number | null };
  series: Array<{ value: string; label: string; values: Array<number | null> }>;
  previous: { keys: string[]; total: Array<number | null> } | null;
  suppressed: boolean;
};
export type Breakdown = {
  metric: MetricInfo;
  by: string;
  agg: Agg;
  rows: Array<{ value: string; label: string; current: number | null; previous: number | null }>;
  folded: { count: number; value: number | null } | null;
  total: number | null;
  previousTotal: number | null;
  suppressed: boolean;
};
export type Signal = {
  id: number;
  at: string;
  kind: string;
  label: string;
  severity: 'info' | 'warn' | 'critical' | string;
  title: string;
  count: number | null;
  link: string | null;
  key: string | null;
  /** Conditions: open or resolved; null for a plain marker. `at` is when it (re)opened. */
  state: 'open' | 'resolved' | null;
  resolved_at: string | null;
  reopens: number;
};
export type Registry = {
  metrics: MetricInfo[];
  signal_kinds: Array<{ id: string; label: string; description?: string }>;
};

/** Series ids the server uses for folded rows. */
/** Server group ids for folded values (`#` never appears in a dimension value). */
export const OTHER = '#other';
export const FEWER = '#fewer';

const live = (range: Range) => ({ staleTime: 30_000, refetchInterval: range === 'today' ? 60_000 : (false as const) });

export const useBoards = () =>
  useQuery({ queryKey: ['boards', SITE], queryFn: () => get<{ version: number; boards: Board[] }>('boards'), staleTime: 5 * 60_000, retry: 0 });

export const useRegistry = () =>
  useQuery({ queryKey: ['metrics.registry', SITE], queryFn: () => get<Registry>('metrics.registry'), staleTime: 5 * 60_000, retry: 0 });

export const useSeries = (p: Panel, range: Range, compare: boolean) =>
  useQuery({
    queryKey: ['metrics.series', SITE, p.metric, p.by ?? '', p.agg ?? '', range, compare],
    queryFn: () => get<Series>('metrics.series', { metric: p.metric, by: p.by, agg: p.agg, range, compare: compare ? undefined : '0' }),
    ...live(range),
  });

export const useBreakdown = (p: Panel, range: Range, compare: boolean) =>
  useQuery({
    queryKey: ['metrics.breakdown', SITE, p.metric, p.by ?? '', p.agg ?? '', range, compare],
    queryFn: () => get<Breakdown>('metrics.breakdown', { metric: p.metric, by: p.by, agg: p.agg, range, compare: compare ? undefined : '0' }),
    ...live(range),
  });

/** One signals request per board and range; panels and chart markers filter it by kind. */
export const useSignals = (range: Range, enabled: boolean) =>
  useQuery({
    queryKey: ['signals.list', SITE, range],
    queryFn: () => get<{ open: number; signals: Signal[] }>('signals.list', { range, limit: 500 }),
    enabled,
    ...live(range),
  });

const num = (x: number, d = 0) => x.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: 0 });

/** Same rules as the server's alert text (metrics/alerts.ts formatValue). */
export function fmt(v: number | null | undefined, unit: Unit, compact = false): string {
  if (v == null || !Number.isFinite(v)) return '–';
  if (compact && Math.abs(v) >= 10_000 && unit !== 'bytes' && unit !== 'ms') {
    const s = Math.abs(v) >= 1e6 ? num(v / 1e6, 1) + 'M' : num(v / 1e3, Math.abs(v) >= 1e5 ? 0 : 1) + 'k';
    return unit === 'usd' ? '$' + s : s;
  }
  switch (unit) {
    case 'usd':
      return '$' + (Math.abs(v) >= 100 || (compact && Number.isInteger(v)) ? num(v, 0) : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    case 'ms':
      return v >= 1000 ? `${num(v / 1000, 1)} s` : `${num(v, 0)} ms`;
    case 'percent':
      return `${num(v, 1)}%`;
    case 'ratio':
      return num(v, 3);
    case 'bytes': {
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let x = v;
      let i = 0;
      while (Math.abs(x) >= 1024 && i < units.length - 1) [x, i] = [x / 1024, i + 1];
      return `${num(x, compact && Math.abs(x) >= 10 ? 0 : 1)} ${units[i]}`;
    }
    default:
      return num(v, compact ? 1 : 2);
  }
}

/** Threshold state of a value; null when the panel has no thresholds or the value is missing. */
export function thresholdState(v: number | null | undefined, t: Thresholds | undefined): 'ok' | 'warn' | 'critical' | null {
  if (!t || v == null) return null;
  const past = (limit: number | undefined) => limit != null && (t.direction === 'above' ? v > limit : v < limit);
  return past(t.critical) ? 'critical' : past(t.warn) ? 'warn' : 'ok';
}

/** The display bucket (day or hour key, site timezone) that an instant falls in. */
export function bucketOf(at: string, hourly: boolean, tz = TZ): string {
  const d = new Date(at);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const dayKey = `${parts.year}-${parts.month}-${parts.day}`;
  return hourly ? `${dayKey}T${parts.hour}` : dayKey;
}

/**
 * Categorical slot for a series. Color follows the dimension value, never its rank: whitelisted
 * values keep their registry position (lists of up to 8), anything else falls back to the order
 * the server returned. Folded rows are neutral.
 */
export function slotFor(metric: MetricInfo, by: string | null, value: string, rank: number): string {
  if (value === OTHER) return 'var(--viz-other)';
  if (value === FEWER) return 'var(--viz-fewer)';
  const values = metric.dims.find((d) => d.id === by)?.values;
  const i = values && values.length <= 8 ? values.findIndex((v) => v.value === value) : -1;
  return `var(--color-viz-${(i >= 0 ? i : rank % 8) + 1})`;
}
