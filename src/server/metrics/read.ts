import { addDays, dayKey, hourKey, parseRange, resolveWindow, type RangeKey } from '../analytics/range.js';
import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import { boardsOn, metricsOn, moduleOn, signalsOn } from './ingest.js';
import { displayKey, fold, suppress, suppressOne, type Cell, type Fold } from './math.js';
import { AGGS, boardsOf, DOC_VERSION, kindsOf, metricZone, NAME_RE, registryOf, valueLabel, type Agg, type MetricDef } from './registry.js';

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
  /** Time zone the metric's buckets are cut in (pinned per metric). */
  timezone: string;
  /** Latest time any producer stored a point of this metric (null: never). */
  last_received_at: string | null;
  dims: Array<{ id: string; label: string; values: Array<{ value: string; label: string }> | null }>;
};

/** Latest `last_received_at` per metric, across producers. */
async function lastReceived(db: Db, siteId: string, metrics: string[]): Promise<Map<string, string>> {
  if (!metrics.length) return new Map();
  const { rows } = await db.query<{ metric: string; at: Date | string }>(
    `SELECT metric, max(last_received_at) AS at FROM metric_sources WHERE site_id = $1 AND metric = ANY($2::text[]) GROUP BY metric`,
    [siteId, metrics],
  );
  return new Map(rows.map((r) => [r.metric, new Date(r.at).toISOString()]));
}

function info(site: Site, id: string, def: MetricDef, received: string | null): MetricInfo {
  return {
    id,
    label: def.label,
    unit: def.unit,
    kind: def.kind,
    grain: def.grain,
    timezone: metricZone(def, site),
    last_received_at: received,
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

/**
 * Display time zone: day-grain metrics are read in their pinned zone (their stored days stay whole
 * when the site's time zone changes); hour-grain metrics are re-bucketed into the site's zone.
 */
const displayZone = (site: Site, def: MetricDef) => (def.grain === 'day' ? metricZone(def, site) : tzOf(site));

async function frame(db: Db, site: Site, metric: string, def: MetricDef, rangeParam: string | null, now: Date): Promise<Frame> {
  const tz = displayZone(site, def);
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
  const { rows } = await db.query<{ bucket: Date | string; v: string; value: number | string; c: number | string }>(
    `SELECT bucket, ${by ? `COALESCE(dims->>$5::text, '')` : `''`} AS v, sum(value)::float8 AS value, COALESCE(sum(contributors), 0)::int AS c
       FROM metric_points WHERE site_id = $1 AND metric = $2 AND bucket >= $3::timestamptz AND bucket <= $4::timestamptz
      GROUP BY 1, 2 ORDER BY 1`,
    [siteId, metric, p.from.toISOString(), p.to.toISOString(), ...(by ? [by] : [])],
  );
  return rows.map((r) => ({ bucket: new Date(r.bucket).getTime(), v: r.v, value: Number(r.value), c: Number(r.c) }));
}

function lookup(site: Site, metric: string | null, by: string | null, aggParam: string | null): { id: string; def: MetricDef; by: string | null; agg: Agg } {
  if (!metricsOn(site)) throw new MetricsReadError(404, 'no metric registry for this site');
  const registry = registryOf(site);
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
 * A published total series (the fold's '' value) with its range figure. Sum metrics publish both
 * the buckets and their total, so the buckets get complementary suppression (see `suppress`; the
 * people behind hidden buckets together = the most behind any of their grain buckets); gauges
 * publish snapshots that do not add up across time, so each bucket and the figure are checked on
 * their own. Buckets without data stay null and never count as hidden.
 */
function totals(def: MetricDef, agg: Agg, f: Fold): { values: Array<number | null>; stat: number | null; hidden: boolean } {
  const row = f.series.get('')!;
  const raw = f.range.get('')!;
  if (def.k <= 0) return { values: row, stat: raw, hidden: false };
  const rowC = f.seriesC.get('')!;
  const rawC = f.rangeC.get('')!;
  if (def.kind === 'gauge') {
    const values = row.map((v, i) => suppressOne(v, rowC[i]!, def.k));
    return { values, stat: suppressOne(raw, rawC, def.k), hidden: values.some((v, i) => v === null && row[i] !== null) };
  }
  const s = suppress(
    row.map((v) => v ?? 0),
    rowC,
    def.k,
    (hidden) => f.groupC([''], f.keyGrains.filter((_, i) => hidden[i]).flat()),
  );
  const values = s.shown.map((v, i) => (row[i] === null ? null : v));
  const hidden = s.foldedCount > 0;
  let stat: number | null = suppressOne(raw, rawC, def.k);
  if (hidden && stat !== null) {
    if (agg === 'sum' || agg === 'avg') stat = s.total === null ? null : raw;
    else if (agg === 'last') stat = values.filter((_, i) => row[i] !== null).at(-1) ?? null;
    else stat = values.some((v) => v === raw) ? raw : null;
  }
  return { values, stat, hidden };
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
  /** Per display bucket: no point was stored for it (a gap, not a withheld figure). */
  missing: boolean[];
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
  const cur = totals(def, agg, totalFold);
  suppressed ||= cur.hidden;

  let previous: SeriesReport['previous'] = null;
  let prevStat: number | null = null;
  if (q.compare !== false && f.previous) {
    const cells = await loadCells(db, site.id, id, null, f.previous);
    const pf = fold(def, cells, f.previous.keys, (b) => displayKey(b, f.hourly, f.tz), agg, ['']);
    const p = totals(def, agg, pf);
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
    const gf = fold(def, mapped, f.current.keys, keyOf, agg, groups);
    const out = groups.map((g) => ({ value: g, label: g === OTHER ? 'Other' : valueLabel(dd, g), values: gf.series.get(g)!.slice() }));
    if (def.k > 0) {
      const fewer: Array<number | null> = f.current.keys.map((_, i) => (totalFold.series.get('')![i] === null ? null : 0));
      f.current.keys.forEach((_, i) => {
        const col = out.map((s) => s.values[i]);
        if (col.every((v) => v === null)) return;
        const s = suppress(
          col.map((v) => v ?? 0),
          groups.map((g) => gf.seriesC.get(g)![i]!),
          def.k,
          (hidden) => gf.groupC(groups.filter((_, j) => hidden[j]), gf.keyGrains[i]!),
        );
        if (!s.foldedCount) return;
        suppressed = true;
        out.forEach((sr, j) => (sr.values[i] = col[j] === null ? null : s.shown[j]!));
        fewer[i] = s.folded;
      });
      if (fewer.some((v) => v !== 0 && v !== null)) out.push({ value: FEWER, label: `Fewer than ${def.k} each`, values: fewer });
    }
    series.push(...out);
  }

  const received = (await lastReceived(db, site.id, [id])).get(id) ?? null;
  return {
    metric: info(site, id, def, received),
    by,
    agg,
    range: f.range,
    tz: f.tz,
    hourly: f.hourly,
    keys: f.current.keys,
    total: cur.values,
    missing: totalFold.series.get('')!.map((v) => v === null),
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
  const curFold = fold(def, cur, f.current.keys, keyOf, agg, values);
  const prevFold = prev && f.previous ? fold(def, prev, f.previous.keys, keyOf, agg, values) : null;
  // A breakdown's total is the sum of its rows: for gauges, the snapshot total (dims partition it).
  // A period without any data has no rows and a null total (missing is not zero).
  const curHas = curFold.grains.length > 0;
  const prevHas = !!prevFold && prevFold.grains.length > 0;
  const cut = (fd: Fold) => {
    const xs = values.map((v) => fd.range.get(v) ?? 0);
    const cs = values.map((v) => fd.rangeC.get(v) ?? 0);
    // People behind several rows together: per grain bucket the rows partition them; across the
    // range use the same rule as one row. When rows are built from different buckets (sum + max),
    // the group has at least as many as its largest row.
    const group = (hidden: boolean[]) => {
      const vs = values.filter((_, i) => hidden[i]);
      return fd.rangeGrains ? fd.groupC(vs, fd.rangeGrains) : Math.max(0, ...vs.map((v) => fd.rangeC.get(v) ?? 0));
    };
    return { xs, s: suppress(xs, cs, def.k, group) };
  };
  const c = curHas ? cut(curFold) : null;
  const p = prevHas ? cut(prevFold!) : null;
  let rows: BreakdownRow[] = values.map((v, i) => ({ value: v, label: valueLabel(dd, v), current: c ? c.s.shown[i]! : null, previous: p ? p.s.shown[i]! : null }));
  // Hidden rows leave the list; what they add up to is the folded figure.
  rows = rows.filter((_, i) => c !== null && c.s.shown[i] !== null && (c.xs[i] !== 0 || (p?.xs[i] ?? 0) !== 0));
  rows.sort((a, b) => (b.current ?? 0) - (a.current ?? 0) || a.label.localeCompare(b.label));
  if (rows.length > TOP_ROWS) {
    const rest = rows.slice(TOP_ROWS - 1);
    const prevs = rest.map((r) => r.previous);
    rows = [
      ...rows.slice(0, TOP_ROWS - 1),
      { value: OTHER, label: 'Other', current: rest.reduce((a, r) => a + (r.current ?? 0), 0), previous: prevs.some((p) => p === null) ? null : prevs.reduce<number>((a, p) => a + (p ?? 0), 0) },
    ];
  }
  const received = (await lastReceived(db, site.id, [id])).get(id) ?? null;
  return {
    metric: info(site, id, def, received),
    by: by!,
    agg,
    range: f.range,
    rows,
    folded: c?.s.foldedCount ? { count: c.s.foldedCount, value: c.s.folded } : null,
    total: c ? c.s.total : null,
    previousTotal: p ? p.s.total : null,
    suppressed: (c?.s.foldedCount ?? 0) > 0 || (p?.s.foldedCount ?? 0) > 0,
  };
}

export type SignalRow = {
  id: number;
  at: string;
  kind: string;
  label: string;
  severity: string;
  title: string;
  count: number | null;
  link: string | null;
  key: string | null;
  /** Conditions only: open or resolved (null = a plain marker). `at` is when it (re)opened. */
  state: 'open' | 'resolved' | null;
  resolved_at: string | null;
  reopens: number;
};

/**
 * Signals in the range, newest first: markers dated in it, plus conditions overlapping it (opened
 * before its end and still open or resolved after its start). `open` counts open conditions.
 */
export async function signalsList(db: Db, site: Site, q: { range?: string | null; kinds?: string[] | null; limit?: number }, now = new Date()): Promise<{ range: RangeKey; open: number; signals: SignalRow[] }> {
  if (!signalsOn(site)) throw new MetricsReadError(404, 'no signal kinds for this site');
  const kinds = kindsOf(site);
  const range = parseRange(q.range ?? null);
  const w = resolveWindow(range, tzOf(site), now, null);
  const filter = q.kinds?.filter((k) => Object.hasOwn(kinds, k)) ?? null;
  const limit = Math.max(1, Math.min(500, Math.floor(q.limit ?? 100) || 100));
  const { rows } = await db.query<{
    id: string | number;
    at: Date | string;
    kind: string;
    severity: string;
    title: string;
    count: number | null;
    link: string | null;
    key: string | null;
    state: 'open' | 'resolved' | null;
    resolved_at: Date | string | null;
    reopens: number;
  }>(
    `SELECT id, at, kind, severity, title, count, link, key, state, resolved_at, reopens FROM signals
      WHERE site_id = $1 AND at <= $3::timestamptz AND ($4::text[] IS NULL OR kind = ANY($4::text[]))
        AND (at >= $2::timestamptz OR state = 'open' OR (state = 'resolved' AND resolved_at >= $2::timestamptz))
      ORDER BY (state = 'open') DESC NULLS LAST, at DESC, id DESC LIMIT $5::int`,
    [site.id, w.from.toISOString(), new Date(now.getTime() + 60_000).toISOString(), filter, limit],
  );
  const signals = rows
    .filter((r) => Object.hasOwn(kinds, r.kind))
    .map((r) => ({
      id: Number(r.id),
      at: new Date(r.at).toISOString(),
      kind: r.kind,
      label: kinds[r.kind]!.label,
      severity: r.severity,
      title: r.title,
      count: r.count,
      link: r.link,
      key: r.key,
      state: r.state,
      resolved_at: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
      reopens: Number(r.reopens),
    }));
  return { range, open: signals.filter((s) => s.state === 'open').length, signals };
}

export async function registryReport(db: Db, site: Site) {
  if (!moduleOn(site)) throw new MetricsReadError(404, 'metrics module is off for this site');
  const registry = registryOf(site);
  const received = await lastReceived(db, site.id, Object.keys(registry));
  return {
    version: site.settings.metrics?.version ?? DOC_VERSION,
    metrics: Object.entries(registry).map(([id, def]) => info(site, id, def, received.get(id) ?? null)),
    signal_kinds: Object.entries(kindsOf(site)).map(([id, def]) => ({ id, label: def.label, ...(def.description ? { description: def.description } : {}) })),
  };
}

export function boardsReport(site: Site) {
  if (!boardsOn(site)) throw new MetricsReadError(404, 'no boards for this site');
  return { version: site.settings.boards!.version, boards: boardsOf(site) };
}

/** Admin GET dispatcher for METRICS_ROUTES. */
export async function metricsGet(db: Db, site: Site, route: string, url: URL, now = new Date()): Promise<unknown> {
  const p = (name: string) => url.searchParams.get(name) || null;
  const compare = url.searchParams.get('compare') !== '0';
  switch (route) {
    case 'metrics.registry':
      return registryReport(db, site);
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
