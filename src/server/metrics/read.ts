import { addDays, dayKey, hourKey, parseRange, resolveWindow, type RangeKey } from '../analytics/range.js';
import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import { metricsModuleOn, metricsOn } from './ingest.js';
import { format, fromDb, sumMicro, toNumber, type Micro } from './decimal.js';
import { displayKey, fold, suppress, suppressOne, type Cell, type Fold } from './math.js';
import { AGGS, boardsOf, DOC_VERSION, kindsOf, metricZone, NAME_RE, registryOf, shownTitle, templatesRequired, valueLabel, type Agg, type MetricDef } from './registry.js';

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
/**
 * Internal group ids. `#` is not allowed in dimension values (VALUE_RE), so no stored value can
 * collide with them.
 */
export const OTHER = '#other';
export const FEWER = '#fewer';

const num = (x: Micro | null): number | null => (x === null ? null : toNumber(x));
/** The exact decimal text of a figure (six places at most, trailing zeros trimmed), next to its number. */
const exact = (x: Micro | null): string | null => (x === null ? null : format(x));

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
    // Quarter-hour steps: a local hour shortened to 30 minutes by an offset change is never skipped.
    for (let t = from.getTime(); t <= to.getTime(); t += 900_000) out.push(hourKey(t, tz));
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
  const { rows } = await db.query<{ bucket: Date | string; v: string; value: string; c: number | string }>(
    `SELECT bucket, ${by ? `COALESCE(dims->>$5::text, '')` : `''`} AS v, sum(value)::text AS value, COALESCE(sum(contributors), 0)::bigint AS c
       FROM metric_points WHERE site_id = $1 AND metric = $2 AND bucket >= $3::timestamptz AND bucket <= $4::timestamptz
      GROUP BY 1, 2 ORDER BY 1`,
    [siteId, metric, p.from.toISOString(), p.to.toISOString(), ...(by ? [by] : [])],
  );
  return rows.map((r) => ({ bucket: new Date(r.bucket).getTime(), v: r.v, value: fromDb(r.value), c: Number(r.c) }));
}

function lookup(site: Site, metric: string | null, by: string | null, aggParam: string | null): { id: string; def: MetricDef; by: string | null; agg: Agg } {
  if (!metricsModuleOn(site)) throw new MetricsReadError(404, 'metrics module is off for this site');
  if (!metricsOn(site)) throw new MetricsReadError(404, 'unknown_metric');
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
 * publish snapshots that do not add up across time, so each bucket is checked on its own.
 * `forced` buckets are hidden because another part of the same response (a category column) needs
 * them hidden. The range figure is withheld whenever it, together with the visible buckets, would
 * pin down a hidden one. Buckets without data stay null and never count as hidden.
 */
function totals(def: MetricDef, agg: Agg, f: Fold, forced: ReadonlySet<number> = new Set()): { values: Array<Micro | null>; stat: Micro | null; hidden: boolean } {
  const row = f.series.get('')!;
  const raw = f.range.get('')!;
  if (def.k <= 0) return { values: row, stat: raw, hidden: false };
  const rowC = f.seriesC.get('')!;
  const rawC = f.rangeC.get('')!;
  let stat: Micro | null = suppressOne(raw, rawC, def.k);
  let values: Array<Micro | null>;
  if (def.kind === 'gauge') {
    values = row.map((v, i) => (v === null || forced.has(i) ? null : suppressOne(v, rowC[i]!, def.k)));
  } else {
    const s = suppress(
      row.map((v) => v ?? 0n),
      rowC,
      def.k,
      (hidden) => f.groupC([''], f.keyGrains.filter((_, i) => hidden[i]).flat()),
      row.map((v, i) => v !== null && forced.has(i)),
    );
    values = s.shown.map((v, i) => (row[i] === null ? null : v));
    // A sum (or average over a known number of buckets) minus the visible buckets is the hidden group.
    if (s.foldedCount && (agg === 'sum' || agg === 'avg') && s.total === null) stat = null;
  }
  const hidden = values.some((v, i) => v === null && row[i] !== null);
  if (hidden && stat !== null) {
    const last = row.reduce<number>((at, v, i) => (v === null ? at : i), -1);
    if (agg === 'last') stat = last >= 0 && values[last] !== null ? stat : null;
    else if (agg === 'max') stat = values.some((v) => v !== null && v === raw) ? stat : null;
    else if (def.kind === 'gauge') stat = null; // an average of snapshots with one hidden reveals it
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
  /** `total` as exact decimal strings (numbers above 2^53 or with six decimals lose digits as JSON numbers). */
  total_exact: Array<string | null>;
  /** Per display bucket: no point was stored for it (a gap, not a withheld figure). */
  missing: boolean[];
  stat: { value: number | null; previous: number | null; value_exact: string | null; previous_exact: string | null };
  series: Array<{ value: string; label: string; values: Array<number | null>; values_exact: Array<string | null> }>;
  previous: { keys: string[]; total: Array<number | null>; total_exact: Array<string | null> } | null;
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
  const totalRow = totalFold.series.get('')!;
  // Buckets hidden because a category column of the same bucket cannot be published otherwise.
  const forced = new Set<number>();
  let cur = totals(def, agg, totalFold, forced);

  let previous: SeriesReport['previous'] = null;
  let prevStat: Micro | null = null;
  if (q.compare !== false && f.previous) {
    const cells = await loadCells(db, site.id, id, null, f.previous);
    const pf = fold(def, cells, f.previous.keys, (b) => displayKey(b, f.hourly, f.tz), agg, ['']);
    const p = totals(def, agg, pf);
    suppressed ||= p.hidden;
    previous = { keys: f.previous.keys, total: p.values.map(num), total_exact: p.values.map(exact) };
    prevStat = p.stat;
  }

  const series: SeriesReport['series'] = [];
  if (by) {
    const dd = def.dims[by]!;
    const distinct = [...new Set(all.map((c) => c.v))];
    const rank = fold(def, all, f.current.keys, keyOf, agg, distinct);
    // Only values that could be shown compete for a named series, ranked by size; the rest follow in
    // name order (their size must not decide what is named) and land in Other.
    const shown = (v: string) => def.k <= 0 || (rank.rangeC.get(v) ?? 0) >= def.k;
    const size = (v: string) => rank.range.get(v) ?? 0n;
    const big = distinct.filter(shown).sort((a, b) => (size(b) > size(a) ? 1 : size(b) < size(a) ? -1 : a.localeCompare(b)));
    const small = distinct.filter((v) => !shown(v)).sort((a, b) => a.localeCompare(b));
    const ordered = [...big, ...small];
    const top = ordered.slice(0, TOP_SERIES);
    const groups = ordered.length > TOP_SERIES ? [...top, OTHER] : top;
    const mapped = all.map((c) => ({ ...c, v: top.includes(c.v) ? c.v : OTHER }));
    const gf = fold(def, mapped, f.current.keys, keyOf, agg, groups);
    const raw = groups.map((g) => gf.series.get(g)!);
    let out = raw.map((r) => r.slice());
    let fewer: Array<Micro | null> = totalRow.map((v) => (v === null ? null : 0n));
    // The response is suppressed as a whole: a hidden bucket total hides its column, and a column
    // whose small cells cannot be folded into a group of at least k hides its bucket total, which
    // can hide further buckets (complementary suppression) and the range figure. Repeat until stable.
    for (let round = 0; def.k > 0 && round <= f.current.keys.length; round++) {
      out = raw.map((r) => r.slice());
      fewer = totalRow.map((v) => (v === null ? null : 0n));
      let grew = false;
      f.current.keys.forEach((_, i) => {
        if (totalRow[i] === null) return;
        if (cur.values[i] === null) {
          out.forEach((sr) => (sr[i] = null));
          fewer[i] = null;
          return;
        }
        const col = raw.map((r) => r[i] ?? 0n);
        const s = suppress(
          col,
          groups.map((g) => gf.seriesC.get(g)![i]!),
          def.k,
          (hidden) => gf.groupC(groups.filter((_, j) => hidden[j]), gf.keyGrains[i]!),
        );
        if (!s.foldedCount) return;
        if (s.folded === null) {
          forced.add(i);
          grew = true;
          return;
        }
        out.forEach((sr, j) => (sr[i] = s.shown[j]!));
        fewer[i] = s.folded;
      });
      if (!grew) break;
      cur = totals(def, agg, totalFold, forced);
    }
    groups.forEach((g, j) => {
      const values = out[j]!;
      // A series withheld in every bucket is left out entirely: its label alone would name it.
      if (def.k > 0 && values.every((v) => v === null)) return;
      series.push({ value: g, label: g === OTHER ? 'Other' : valueLabel(dd, g), values: values.map(num), values_exact: values.map(exact) });
    });
    if (def.k > 0) {
      suppressed ||= out.some((r, j) => r.some((v, i) => v === null && raw[j]![i] !== null));
      if (fewer.some((v) => v !== null && v !== 0n)) series.push({ value: FEWER, label: 'Withheld', values: fewer.map(num), values_exact: fewer.map(exact) });
    }
  }
  suppressed ||= cur.hidden;

  const received = (await lastReceived(db, site.id, [id])).get(id) ?? null;
  return {
    metric: info(site, id, def, received),
    by,
    agg,
    range: f.range,
    tz: f.tz,
    hourly: f.hourly,
    keys: f.current.keys,
    total: cur.values.map(num),
    total_exact: cur.values.map(exact),
    missing: totalRow.map((v) => v === null),
    stat: { value: num(cur.stat), previous: num(prevStat), value_exact: exact(cur.stat), previous_exact: exact(prevStat) },
    series,
    previous,
    suppressed,
  };
}

export type BreakdownRow = { value: string; label: string; current: number | null; previous: number | null; current_exact: string | null; previous_exact: string | null };
export type BreakdownReport = {
  metric: MetricInfo;
  by: string;
  agg: Agg;
  range: RangeKey;
  rows: BreakdownRow[];
  /** Cells below k, folded together (value null when even the group must be withheld). */
  folded: { count: number; value: number | null; value_exact: string | null } | null;
  total: number | null;
  previousTotal: number | null;
  /** `total` and `previousTotal` as exact decimal strings. */
  total_exact: string | null;
  previousTotal_exact: string | null;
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
    const xs = values.map((v) => fd.range.get(v) ?? 0n);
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
  type Row = { value: string; label: string; current: Micro | null; previous: Micro | null };
  let rows: Row[] = values.map((v, i) => ({ value: v, label: valueLabel(dd, v), current: c ? c.s.shown[i]! : null, previous: p ? p.s.shown[i]! : null }));
  // Hidden rows leave the list; what they add up to is the folded figure.
  rows = rows.filter((_, i) => c !== null && c.s.shown[i] !== null && (c.xs[i] !== 0n || (p?.xs[i] ?? 0n) !== 0n));
  rows.sort((a, b) => ((b.current ?? 0n) > (a.current ?? 0n) ? 1 : (b.current ?? 0n) < (a.current ?? 0n) ? -1 : a.label.localeCompare(b.label)));
  if (rows.length > TOP_ROWS) {
    const rest = rows.slice(TOP_ROWS - 1);
    const prevs = rest.map((r) => r.previous);
    rows = [
      ...rows.slice(0, TOP_ROWS - 1),
      { value: OTHER, label: 'Other', current: sumMicro(rest.map((r) => r.current ?? 0n)), previous: prevs.some((p) => p === null) ? null : sumMicro(prevs.map((p) => p ?? 0n)) },
    ];
  }
  const received = (await lastReceived(db, site.id, [id])).get(id) ?? null;
  return {
    metric: info(site, id, def, received),
    by: by!,
    agg,
    range: f.range,
    rows: rows.map((r) => ({ ...r, current: num(r.current), previous: num(r.previous), current_exact: exact(r.current), previous_exact: exact(r.previous) })),
    folded: c?.s.foldedCount ? { count: c.s.foldedCount, value: num(c.s.folded), value_exact: exact(c.s.folded) } : null,
    total: c ? num(c.s.total) : null,
    previousTotal: p ? num(p.s.total) : null,
    total_exact: c ? exact(c.s.total) : null,
    previousTotal_exact: p ? exact(p.s.total) : null,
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
  if (!metricsModuleOn(site)) throw new MetricsReadError(404, 'metrics module is off for this site');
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
  // Producer keys are identifiers, not display text; on sites with k-protected metrics they are not returned at all.
  const hideKeys = templatesRequired(site);
  const signals = rows
    .filter((r) => Object.hasOwn(kinds, r.kind))
    .map((r) => ({
      id: Number(r.id),
      at: new Date(r.at).toISOString(),
      kind: r.kind,
      label: kinds[r.kind]!.label,
      severity: r.severity,
      title: shownTitle(site, r.kind, r.title),
      count: r.count,
      link: r.link,
      key: hideKeys ? null : r.key,
      state: r.state,
      resolved_at: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
      reopens: Number(r.reopens),
    }));
  return { range, open: signals.filter((s) => s.state === 'open').length, signals };
}

export async function registryReport(db: Db, site: Site) {
  if (!metricsModuleOn(site)) throw new MetricsReadError(404, 'metrics module is off for this site');
  const registry = registryOf(site);
  const received = await lastReceived(db, site.id, Object.keys(registry));
  return {
    version: site.settings.metrics?.version ?? DOC_VERSION,
    metrics: Object.entries(registry).map(([id, def]) => info(site, id, def, received.get(id) ?? null)),
    signal_kinds: Object.entries(kindsOf(site)).map(([id, def]) => ({ id, label: def.label, ...(def.description ? { description: def.description } : {}) })),
  };
}

export function boardsReport(site: Site) {
  if (!metricsModuleOn(site)) throw new MetricsReadError(404, 'metrics module is off for this site');
  return { version: site.settings.boards?.version ?? DOC_VERSION, boards: boardsOf(site) };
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
