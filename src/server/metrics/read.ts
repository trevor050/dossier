import { addDays, dayKey, hourKey, parseRange, resolveWindow, type RangeKey } from '../analytics/range.js';
import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import { boardsOn, metricsOn, moduleOn, signalsOn } from './ingest.js';
import { displayKey, fold, suppress, suppressOne, type Cell } from './math.js';
import { AGGS, NAME_RE, valueLabel, type Agg, type MetricDef } from './registry.js';

/**
 * Read routes of the metrics module (admin API, read-only; also allowed for read tokens):
 *
 *   ?api=metrics.registry                                     metrics and signal kinds
 *   ?api=metrics.series&metric=&by=&agg=&range=&compare=1     one metric over time
 *   ?api=metrics.breakdown&metric=&by=&agg=&range=            one metric split by a dimension
 *   ?api=signals.list&range=&kinds=a,b&limit=                 signals, newest first
 *   ?api=boards                                               the site's boards
 *
 * A site without the module answers 404 for all of them.
 */

export const METRICS_ROUTES = ['metrics.registry', 'metrics.series', 'metrics.breakdown', 'signals.list', 'boards'];

export class MetricsReadError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Series values beyond this many get folded into "Other". */
export const TOP_SERIES = 6;
export const TOP_ROWS = 20;
export const OTHER = '_other';
export const FEWER = '_fewer';

export type MetricInfo = Pick<MetricDef, 'label' | 'unit' | 'kind' | 'grain' | 'k' | 'description'> & {
  id: string;
  dims: Array<{ id: string; label: string; values: Array<{ value: string; label: string }> | null }>;
};

function info(id: string, def: MetricDef): MetricInfo {
  return {
    id,
    label: def.label,
    unit: def.unit,
    kind: def.kind,
    grain: def.grain,
    k: def.k,
    ...(def.description ? { description: def.description } : {}),
    dims: Object.entries(def.dims).map(([d, dd]) => ({
      id: d,
      label: dd.label ?? valueLabel(undefined, d),
      values: dd.values ? dd.values.map((v) => ({ value: v, label: valueLabel(dd, v) })) : null,
    })),
  };
}

const tzOf = (site: Site) => site.settings.timezone || 'UTC';

/** Display keys between two instants: local hours or local days. */
function keysBetween(from: Date, to: Date, hourly: boolean, tz: string): string[] {
  const out: string[] = [];
  if (hourly) {
    for (let t = from.getTime(); t <= to.getTime(); t += 3_600_000) out.push(hourKey(t, tz));
    out.push(hourKey(to, tz));
    return [...new Set(out)];
  }
  const last = dayKey(to, tz);
  for (let k = dayKey(from, tz); k <= last && out.length < 4000; k = addDays(k, 1)) out.push(k);
  return out;
}

type Period = { from: Date; to: Date; keys: string[] };
type Frame = { range: RangeKey; tz: string; hourly: boolean; current: Period; previous: Period | null };

async function frame(db: Db, site: Site, metric: string, def: MetricDef, rangeParam: string | null, now: Date): Promise<Frame> {
  const tz = tzOf(site);
  const range = parseRange(rangeParam);
  const { rows } = await db.query<{ first: Date | string | null }>(`SELECT min(bucket) AS first FROM metric_points WHERE site_id = $1 AND metric = $2`, [site.id, metric]);
  const first = rows[0]?.first ? new Date(rows[0].first) : null;
  const w = resolveWindow(range, tz, now, first);
  // Day-grain metrics are never split into hours.
  const hourly = w.hourly && def.grain === 'hour';
  const period = (from: Date, to: Date): Period => ({ from, to, keys: keysBetween(from, to, hourly, tz) });
  return { range, tz, hourly, current: period(w.from, w.to), previous: w.prev ? period(w.prev.from, w.prev.to) : null };
}

async function loadCells(db: Db, siteId: string, metric: string, by: string | null, p: Period): Promise<Cell[]> {
  const { rows } = await db.query<{ bucket: Date | string; v: string; value: number | string }>(
    `SELECT bucket, ${by ? `COALESCE(dims->>$5::text, '')` : `''`} AS v, sum(value)::float8 AS value
       FROM metric_points WHERE site_id = $1 AND metric = $2 AND bucket >= $3::timestamptz AND bucket <= $4::timestamptz
      GROUP BY 1, 2 ORDER BY 1`,
    [siteId, metric, p.from.toISOString(), p.to.toISOString(), ...(by ? [by] : [])],
  );
  return rows.map((r) => ({ bucket: new Date(r.bucket).getTime(), v: r.v, value: Number(r.value) }));
}

function lookup(site: Site, metric: string | null, by: string | null, aggParam: string | null): { id: string; def: MetricDef; by: string | null; agg: Agg } {
  if (!metricsOn(site)) throw new MetricsReadError(404, 'no metric registry for this site');
  const registry = site.settings.metrics!;
  if (!metric || !NAME_RE.test(metric) || !Object.hasOwn(registry, metric)) throw new MetricsReadError(404, 'unknown_metric');
  const def = registry[metric]!;
  if (by && !Object.hasOwn(def.dims, by)) throw new MetricsReadError(400, `${metric} has no dimension "${by}"`);
  let agg: Agg = def.kind === 'gauge' ? 'last' : 'sum';
  if (aggParam) {
    if (!(AGGS as readonly string[]).includes(aggParam)) throw new MetricsReadError(400, `agg must be one of ${AGGS.join(', ')}`);
    if (def.kind === 'gauge' && aggParam === 'sum') throw new MetricsReadError(400, `${metric} is a gauge; gauges are never summed across time`);
    agg = aggParam as Agg;
  }
  return { id: metric, def, by: by || null, agg };
}

/**
 * A published total series with its range figure. Sum metrics publish both the buckets and their
 * total, so the buckets get complementary suppression (see `suppress`); gauges publish snapshots
 * that do not add up across time, so each bucket and the figure are checked on their own.
 */
function totals(def: MetricDef, agg: Agg, row: Array<number | null>, raw: number | null): { values: Array<number | null>; stat: number | null; hidden: boolean } {
  if (def.k <= 0) return { values: row, stat: raw, hidden: false };
  if (def.kind === 'gauge') {
    const values = row.map((v) => suppressOne(v, def.k));
    return { values, stat: suppressOne(raw, def.k), hidden: values.some((v, i) => v === null && row[i] !== null) };
  }
  const s = suppress(row.map((v) => v ?? 0), def.k);
  const hidden = s.foldedCount > 0;
  let stat: number | null = raw;
  if (hidden) {
    if (agg === 'sum' || agg === 'avg') stat = s.total === null ? null : raw;
    else if (agg === 'last') stat = s.shown[s.shown.length - 1] ?? null;
    else {
      const max = Math.max(...row.map((v) => v ?? 0));
      stat = s.shown.some((v) => v === max) ? max : null;
    }
  }
  return { values: s.shown, stat, hidden };
}

export type SeriesReport = {
  metric: MetricInfo;
  by: string | null;
  agg: Agg;
  range: RangeKey;
  tz: string;
  hourly: boolean;
  keys: string[];
  total: Array<number | null>;
  stat: { value: number | null; previous: number | null };
  series: Array<{ value: string; label: string; values: Array<number | null> }>;
  previous: { keys: string[]; total: Array<number | null> } | null;
  /** Some figure was withheld or folded because it was below the metric's k. */
  suppressed: boolean;
};

export async function seriesReport(db: Db, site: Site, q: { metric: string | null; by?: string | null; agg?: string | null; range?: string | null; compare?: boolean }, now = new Date()): Promise<SeriesReport> {
  const { id, def, by, agg } = lookup(site, q.metric, q.by ?? null, q.agg ?? null);
  const f = await frame(db, site, id, def, q.range ?? null, now);
  const keyOf = (b: number) => displayKey(b, f.hourly, f.tz);
  let suppressed = false;

  const all = await loadCells(db, site.id, id, by, f.current);
  const totalFold = fold(def, all.map((c) => ({ ...c, v: '' })), f.current.keys, keyOf, agg, ['']);
  const cur = totals(def, agg, totalFold.series.get('')!, totalFold.range.get('')!);
  suppressed ||= cur.hidden;

  let previous: SeriesReport['previous'] = null;
  let prevStat: number | null = null;
  if (q.compare !== false && f.previous) {
    const cells = await loadCells(db, site.id, id, null, f.previous);
    const pf = fold(def, cells, f.previous.keys, (b) => displayKey(b, f.hourly, f.tz), agg, ['']);
    const p = totals(def, agg, pf.series.get('')!, pf.range.get('')!);
    suppressed ||= p.hidden;
    previous = { keys: f.previous.keys, total: p.values };
    prevStat = p.stat;
  }

  const series: SeriesReport['series'] = [];
  if (by) {
    const dd = def.dims[by]!;
    const distinct = [...new Set(all.map((c) => c.v))];
    const rank = fold(def, all, f.current.keys, keyOf, agg, distinct).range;
    const ordered = distinct.sort((a, b) => (rank.get(b) ?? -Infinity) - (rank.get(a) ?? -Infinity) || a.localeCompare(b));
    const top = ordered.slice(0, TOP_SERIES);
    const groups = ordered.length > TOP_SERIES ? [...top, OTHER] : top;
    const mapped = all.map((c) => ({ ...c, v: top.includes(c.v) ? c.v : OTHER }));
    const rows = fold(def, mapped, f.current.keys, keyOf, agg, groups).series;
    const out = groups.map((g) => ({ value: g, label: g === OTHER ? 'Other' : valueLabel(dd, g), values: rows.get(g)!.slice() }));
    if (def.k > 0) {
      const fewer: Array<number | null> = f.current.keys.map(() => 0);
      f.current.keys.forEach((_, i) => {
        const col = out.map((s) => s.values[i]);
        if (col.every((v) => v === null)) return;
        const s = suppress(col.map((v) => v ?? 0), def.k);
        if (!s.foldedCount) return;
        suppressed = true;
        out.forEach((sr, j) => (sr.values[i] = col[j] === null ? null : s.shown[j]!));
        fewer[i] = s.folded;
      });
      if (fewer.some((v) => v !== 0)) out.push({ value: FEWER, label: `Fewer than ${def.k} each`, values: fewer });
    }
    series.push(...out);
  }

  return {
    metric: info(id, def),
    by,
    agg,
    range: f.range,
    tz: f.tz,
    hourly: f.hourly,
    keys: f.current.keys,
    total: cur.values,
    stat: { value: cur.stat, previous: prevStat },
    series,
    previous,
    suppressed,
  };
}

export type BreakdownRow = { value: string; label: string; current: number | null; previous: number | null };
export type BreakdownReport = {
  metric: MetricInfo;
  by: string;
  agg: Agg;
  range: RangeKey;
  rows: BreakdownRow[];
  /** Cells below k, folded together (value null when even the group must be withheld). */
  folded: { count: number; value: number | null } | null;
  total: number | null;
  previousTotal: number | null;
  suppressed: boolean;
};

export async function breakdownReport(db: Db, site: Site, q: { metric: string | null; by: string | null; agg?: string | null; range?: string | null; compare?: boolean }, now = new Date()): Promise<BreakdownReport> {
  if (!q.by) throw new MetricsReadError(400, 'by is required');
  const { id, def, by, agg } = lookup(site, q.metric, q.by, q.agg ?? null);
  const dd = def.dims[by!]!;
  const f = await frame(db, site, id, def, q.range ?? null, now);
  const keyOf = (b: number) => displayKey(b, f.hourly, f.tz);
  const cur = await loadCells(db, site.id, id, by, f.current);
  const prev = q.compare !== false && f.previous ? await loadCells(db, site.id, id, by, f.previous) : null;
  const values = [...new Set([...(dd.values ?? []), ...cur.map((c) => c.v), ...(prev ?? []).map((c) => c.v)])];
  const curRange = fold(def, cur, f.current.keys, keyOf, agg, values).range;
  const prevRange = prev && f.previous ? fold(def, prev, f.previous.keys, keyOf, agg, values).range : null;
  // A breakdown's total is the sum of its rows: for gauges, the snapshot total (dims partition it).
  const cv = values.map((v) => curRange.get(v) ?? 0);
  const pv = prevRange ? values.map((v) => prevRange.get(v) ?? 0) : null;
  const cs = suppress(cv, def.k);
  const ps = pv ? suppress(pv, def.k) : null;
  let rows: BreakdownRow[] = values.map((v, i) => ({ value: v, label: valueLabel(dd, v), current: cs.shown[i]!, previous: ps ? ps.shown[i]! : null }));
  // Hidden rows leave the list; what they add up to is the folded figure.
  rows = rows.filter((_, i) => cs.shown[i] !== null && (cv[i] !== 0 || (pv?.[i] ?? 0) !== 0));
  rows.sort((a, b) => (b.current ?? 0) - (a.current ?? 0) || a.label.localeCompare(b.label));
  if (rows.length > TOP_ROWS) {
    const rest = rows.slice(TOP_ROWS - 1);
    const prevs = rest.map((r) => r.previous);
    rows = [
      ...rows.slice(0, TOP_ROWS - 1),
      { value: OTHER, label: 'Other', current: rest.reduce((a, r) => a + (r.current ?? 0), 0), previous: prevs.some((p) => p === null) ? null : prevs.reduce<number>((a, p) => a + (p ?? 0), 0) },
    ];
  }
  return {
    metric: info(id, def),
    by: by!,
    agg,
    range: f.range,
    rows,
    folded: cs.foldedCount ? { count: cs.foldedCount, value: cs.folded } : null,
    total: cs.total,
    previousTotal: ps ? ps.total : null,
    suppressed: cs.foldedCount > 0 || (ps?.foldedCount ?? 0) > 0,
  };
}

export type SignalRow = { id: number; at: string; kind: string; label: string; severity: string; title: string; count: number | null; link: string | null };

export async function signalsList(db: Db, site: Site, q: { range?: string | null; kinds?: string[] | null; limit?: number }, now = new Date()): Promise<{ range: RangeKey; signals: SignalRow[] }> {
  if (!signalsOn(site)) throw new MetricsReadError(404, 'no signal kinds for this site');
  const kinds = site.settings.signal_kinds!;
  const range = parseRange(q.range ?? null);
  const w = resolveWindow(range, tzOf(site), now, null);
  const filter = q.kinds?.filter((k) => Object.hasOwn(kinds, k)) ?? null;
  const limit = Math.max(1, Math.min(500, Math.floor(q.limit ?? 100) || 100));
  const { rows } = await db.query<{ id: string | number; at: Date | string; kind: string; severity: string; title: string; count: number | null; link: string | null }>(
    `SELECT id, at, kind, severity, title, count, link FROM signals
      WHERE site_id = $1 AND at >= $2::timestamptz AND at <= $3::timestamptz AND ($4::text[] IS NULL OR kind = ANY($4::text[]))
      ORDER BY at DESC, id DESC LIMIT $5::int`,
    [site.id, w.from.toISOString(), new Date(now.getTime() + 60_000).toISOString(), filter, limit],
  );
  return {
    range,
    signals: rows
      .filter((r) => Object.hasOwn(kinds, r.kind))
      .map((r) => ({ id: Number(r.id), at: new Date(r.at).toISOString(), kind: r.kind, label: kinds[r.kind]!.label, severity: r.severity, title: r.title, count: r.count, link: r.link })),
  };
}

export function registryReport(site: Site) {
  if (!moduleOn(site)) throw new MetricsReadError(404, 'metrics module is off for this site');
  return {
    metrics: Object.entries(site.settings.metrics ?? {}).map(([id, def]) => info(id, def)),
    signal_kinds: Object.entries(site.settings.signal_kinds ?? {}).map(([id, def]) => ({ id, ...def })),
  };
}

export function boardsReport(site: Site) {
  if (!boardsOn(site)) throw new MetricsReadError(404, 'no boards for this site');
  return { boards: site.settings.boards! };
}

/** Admin GET dispatcher for METRICS_ROUTES. */
export async function metricsGet(db: Db, site: Site, route: string, url: URL, now = new Date()): Promise<unknown> {
  const p = (name: string) => url.searchParams.get(name) || null;
  const compare = url.searchParams.get('compare') !== '0';
  switch (route) {
    case 'metrics.registry':
      return registryReport(site);
    case 'metrics.series':
      return seriesReport(db, site, { metric: p('metric'), by: p('by'), agg: p('agg'), range: p('range'), compare }, now);
    case 'metrics.breakdown':
      return breakdownReport(db, site, { metric: p('metric'), by: p('by'), agg: p('agg'), range: p('range'), compare }, now);
    case 'signals.list':
      return signalsList(db, site, { range: p('range'), kinds: p('kinds')?.split(',').filter(Boolean) ?? null, limit: Number(p('limit')) || undefined }, now);
    case 'boards':
      return boardsReport(site);
  }
  return null;
}
