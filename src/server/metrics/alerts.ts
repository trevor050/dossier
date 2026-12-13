import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { log } from '../log.js';
import type { Site } from '../sites.js';
import type { ComposeOptions, Message } from '../alerts/compose.js';
import { clean, md } from '../alerts/escape.js';
import type { DetectContext, Moment } from '../alerts/detect.js';
import { configKey, type TriggerSpec, type TriggerType } from '../alerts/spec.js';
import { metricsOn, signalsOn } from './ingest.js';
import { fromDb, fromNumber, toNumber } from './decimal.js';
import { fold, suppressOne, type Cell } from './math.js';
import { GRAIN_MS, kindsOf, registryOf, SEVERITIES, valueLabel, type MetricDef, type MetricUnit } from './registry.js';

/**
 * Moments of the metrics module for the alert engine. Three trigger types, each read only when a
 * rule uses it and the site has the module:
 *
 * `metric` (threshold): the window is the grain buckets that start within the last
 * `window_minutes` (rounded up to one grain), reduced over those grain buckets like a stat panel:
 * sum adds them up, avg / max / last take the average, largest or latest bucket (so `max` of an
 * hourly sum is the busiest hour, never two hours added); gauges take the latest snapshot (or
 * avg/max). Values and the threshold are compared exactly (decimal.ts). A window without any
 * stored point has no figure and never fires (a dead producer is not "below"; use `metric_stale`
 * for it). With `by`, each value of the dimension is its own subject, so the rule's throttle
 * applies per value. A moment's key names the window period, so a breach that lasts fires once per
 * window and then waits for the throttle like any other subject. Figures with fewer than k
 * contributors never fire.
 *
 * `metric_stale`: no producer (or the named `source`) stored a point of the metric for `minutes`.
 * Keyed by the last receipt, so one silence fires once. A metric that never received a point has
 * no silence to report.
 *
 * Both are conditions that hold now, dated when Dossier first observed them (`metric_alert_seen`):
 * the time stays the same between evaluations (a rule's quiet interval and its maximum can elapse),
 * a breach of a daily bucket that began at midnight is dated when it crossed the threshold, and a
 * condition still holding after evaluator downtime stays eligible (the engine keeps metric moments
 * for the rule's dedupe period, not only its window). A trigger that fails is logged and skipped;
 * the others still evaluate.
 *
 * `signal`: a signal of the listed kinds at or above `severity` was stored (a marker), or a
 * condition opened (and, with `resolve`, resolved). Read from the immutable transition log over the
 * rule window, so an open -> resolved -> open between two evaluations fires for each step. Keyed by
 * the condition and its re-open count, so each opening fires once however often it is repeated.
 * Producer keys are identifiers, never display text: subjects and moment keys carry a hash of them.
 *
 * Urgency: a `metric` or `metric_stale` moment is urgent when the matched rule's trigger says
 * `severity: critical` (decided per rule in the engine); a signal moment when the signal is critical.
 */

export const METRIC_TRIGGERS: ReadonlySet<TriggerType> = new Set(['metric', 'metric_stale', 'signal']);

const neutral = { host: null, staff: false, tier: null, who: null, verified: null, confidence: null, page: null } as const;
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);

export function formatValue(v: number, unit: MetricUnit): string {
  const n = (x: number, d = 0) => x.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: 0 });
  switch (unit) {
    case 'usd':
      return `$${Math.abs(v) >= 100 ? n(v, 0) : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    case 'ms':
      return v >= 1000 ? `${n(v / 1000, 1)} s` : `${n(v, 0)} ms`;
    case 'percent':
      return `${n(v, 1)}%`;
    case 'ratio':
      return n(v, 3);
    case 'bytes': {
      const units = ['B', 'KB', 'MB', 'GB', 'TB'];
      let x = v;
      let i = 0;
      while (Math.abs(x) >= 1024 && i < units.length - 1) [x, i] = [x / 1024, i + 1];
      return `${n(x, 1)} ${units[i]}`;
    }
    default:
      return n(v, 2);
  }
}

function windowText(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m % 1440 === 0) return m === 1440 ? '24 h' : `${m / 1440} days`;
  if (m % 60 === 0) return `${m / 60} h`;
  return `${m} min`;
}

function moment(m: Pick<Moment, 'key' | 'trigger' | 'kind' | 'at' | 'subject' | 'label' | 'urgent' | 'config'>): Moment {
  return { ...m, named: false, mini: m.label, force: false, sid: null, sessionStart: null, facts: { ...neutral } };
}

export type MetricMomentOptions = {
  /** Hours of signal transitions to read (the largest rule window). Default 48. */
  windowHours?: number;
  /** Record first observations (the alert pass). A dry run (`testRule`) only reads them. Default true. */
  record?: boolean;
};

/** Moments for every metrics-module trigger among `triggers`. No query unless such a trigger exists and the site has the module. */
export async function metricMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number, opts: MetricMomentOptions = {}): Promise<Moment[]> {
  const conditions = [...(await thresholdMoments(db, site, triggers, now)), ...(await staleMoments(db, site, triggers, now))];
  const watched = metricsOn(site) && triggers.some((t) => t.type === 'metric' || t.type === 'metric_stale');
  const seen = watched ? await firstSeen(db, site.id, conditions.map((m) => m.key), now, opts.record ?? true) : new Map<string, number>();
  return [...conditions.map((m) => ({ ...m, at: seen.get(m.key) ?? now })), ...(await signalMoments(db, site, triggers, now, opts.windowHours ?? 48))];
}

const SEEN_KEEP_MS = 2 * 86_400_000;

/**
 * When each condition moment was first observed. Recording inserts new keys at `now` and marks
 * known ones seen; keys not seen for two days (the condition ended) are pruned.
 */
async function firstSeen(db: Db, siteId: string, keys: string[], now: number, record: boolean): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (record) await db.query(`DELETE FROM metric_alert_seen WHERE site_id = $1 AND last_seen_at < $2::timestamptz`, [siteId, new Date(now - SEEN_KEEP_MS).toISOString()]);
  if (!keys.length) return out;
  const at = new Date(now).toISOString();
  const { rows } = record
    ? await db.query<{ moment_key: string; first_seen_at: Date | string }>(
        `INSERT INTO metric_alert_seen (site_id, moment_key, first_seen_at, last_seen_at)
         SELECT $1, k, $3::timestamptz, $3::timestamptz FROM unnest($2::text[]) AS k
         ON CONFLICT (site_id, moment_key) DO UPDATE SET last_seen_at = GREATEST(metric_alert_seen.last_seen_at, EXCLUDED.last_seen_at)
         RETURNING moment_key, first_seen_at`,
        [siteId, keys, at],
      )
    : await db.query<{ moment_key: string; first_seen_at: Date | string }>(
        `SELECT moment_key, first_seen_at FROM metric_alert_seen WHERE site_id = $1 AND moment_key = ANY($2::text[])`,
        [siteId, keys],
      );
  for (const r of rows) out.set(r.moment_key, new Date(r.first_seen_at).getTime());
  return out;
}

const failed = (site: Site, t: TriggerSpec, err: unknown) =>
  log('warn', 'metric alert trigger skipped: evaluation failed', { site: site.id, type: t.type, metric: t.metric ?? null, error: err instanceof Error ? err.message : String(err) });

async function thresholdMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number): Promise<Moment[]> {
  const list = triggers.filter((t) => t.type === 'metric');
  if (!list.length || !metricsOn(site)) return [];
  const registry = registryOf(site);
  const out: Moment[] = [];
  const seen = new Set<string>();
  for (const t of list) {
    const config = configKey(t);
    if (seen.has(config)) continue;
    seen.add(config);
    try {
      const def: MetricDef | undefined = Object.hasOwn(registry, t.metric!) ? registry[t.metric!] : undefined;
      if (!def || (t.by && !def.dims[t.by])) {
        log('warn', 'metric alert trigger skipped: metric or dimension not registered', { site: site.id, metric: t.metric, by: t.by ?? null });
        continue;
      }
      if (def.kind === 'gauge' && t.agg === 'sum') continue;
      const windowMs = Math.max((t.window_minutes ?? 60) * 60_000, GRAIN_MS[def.grain]);
      const { rows } = await db.query<{ bucket: Date | string; v: string; value: string; c: number | string }>(
        `SELECT bucket, ${t.by ? `COALESCE(dims->>$5::text, '')` : `''`} AS v, sum(value)::text AS value, COALESCE(sum(contributors), 0)::bigint AS c
           FROM metric_points WHERE site_id = $1 AND metric = $2 AND bucket > $3::timestamptz AND bucket <= $4::timestamptz
          GROUP BY 1, 2`,
        [site.id, t.metric, new Date(now - windowMs).toISOString(), new Date(now).toISOString(), ...(t.by ? [t.by] : [])],
      );
      const cells: Cell[] = rows.map((r) => ({ bucket: new Date(r.bucket).getTime(), v: r.v, value: fromDb(r.value), c: Number(r.c) }));
      const dd = t.by ? def.dims[t.by]! : undefined;
      const values = t.by ? [...new Set([...(dd!.values ?? []), ...cells.map((c) => c.v)])] : [''];
      // One fold key per grain bucket: avg / max / last reduce over real buckets, never over a merged window.
      const buckets = [...new Set(cells.map((c) => c.bucket))].sort((a, b) => a - b);
      const f = fold(def, cells, buckets.map(String), String, t.agg, values);
      const period = Math.floor(now / windowMs);
      const threshold = fromNumber(t.value!);
            for (const v of values) {
        const raw = f.range.get(v) ?? null;
        // No stored point in the window: no figure, nothing fires (missing is not zero).
        const x = suppressOne(raw, f.rangeC.get(v) ?? 0, def.k);
        if (x === null) continue;
        if (t.op === 'above' ? !(x > threshold) : !(x < threshold)) continue;
        const name = `${def.label}${t.by ? ` (${dd!.label ?? t.by}: ${valueLabel(dd, v)})` : ''}`;
        const shown = formatValue(toNumber(x), def.unit);
        const reading = def.kind === 'gauge' && (t.agg ?? 'last') === 'last' ? `is ${shown}` : `${(t.agg ?? (def.kind === 'gauge' ? 'last' : 'sum')) === 'sum' ? 'totals' : `${t.agg}`} ${shown} over the last ${windowText(windowMs)}`;
        const label = `${name} ${reading}, ${t.op} ${formatValue(t.value!, def.unit)}`;
        out.push(
          moment({ key: `metric:${short(config)}:${v}:${period}`, trigger: 'metric', kind: 'metric', at: now, subject: `metric:${t.metric}${t.by ? `:${v}` : ''}`, label, urgent: t.severity === 'critical', config }),
        );
      }
    } catch (err) {
      failed(site, t, err);
    }
  }
  return out;
}

async function staleMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number): Promise<Moment[]> {
  const list = triggers.filter((t) => t.type === 'metric_stale');
  if (!list.length || !metricsOn(site)) return [];
  const registry = registryOf(site);
  const out: Moment[] = [];
  const seen = new Set<string>();
  for (const t of list) {
    const config = configKey(t);
    if (seen.has(config)) continue;
    seen.add(config);
    try {
      const def = Object.hasOwn(registry, t.metric!) ? registry[t.metric!] : undefined;
      if (!def) {
        log('warn', 'metric_stale alert trigger skipped: metric not registered', { site: site.id, metric: t.metric });
        continue;
      }
      const { rows } = await db.query<{ last: Date | string | null }>(
        `SELECT max(last_received_at) AS last FROM metric_sources WHERE site_id = $1 AND metric = $2 AND ($3::text IS NULL OR source = $3::text)`,
        [site.id, t.metric, t.source ?? null],
      );
      if (!rows[0]?.last) continue;
      const last = new Date(rows[0].last).getTime();
      const silent = now - last;
      if (silent < t.minutes! * 60_000) continue;
      const label = `${def.label}${t.source ? ` (source ${t.source})` : ''} has received no points for ${windowText(silent)}`;
      out.push(moment({ key: `stale:${short(config)}:${last}`, trigger: 'metric_stale', kind: 'metric', at: now, subject: `metric:${t.metric}:stale`, label, urgent: t.severity === 'critical', config }));
    } catch (err) {
      failed(site, t, err);
    }
  }
  return out;
}

const rank = (s: string) => (SEVERITIES as readonly string[]).indexOf(s);

async function signalMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number, windowHours: number): Promise<Moment[]> {
  const list = triggers.filter((t) => t.type === 'signal');
  if (!list.length || !signalsOn(site)) return [];
  const kinds = kindsOf(site);
  const since = new Date(now - Math.max(1, windowHours) * 3_600_000).toISOString();
  const { rows } = await db.query<{
    signal_id: string | number;
    at: Date | string;
    kind: string;
    severity: string;
    title: string;
    count: number | null;
    key: string | null;
    state: 'open' | 'resolved' | null;
    reopens: number;
  }>(
    `SELECT signal_id, at, kind, severity, title, count, key, state, reopens FROM signal_transitions
      WHERE site_id = $1 AND at >= $2::timestamptz ORDER BY at, id`,
    [site.id, since],
  );
  const out: Moment[] = [];
  const seen = new Set<string>();
  for (const t of list) {
    const config = configKey(t);
    if (seen.has(config)) continue;
    seen.add(config);
    const tag = short(config);
    for (const r of rows) {
      if (!Object.hasOwn(kinds, r.kind) || (t.kinds && !t.kinds.includes(r.kind))) continue;
      if (t.severity && rank(r.severity) < rank(t.severity)) continue;
      const name = `${kinds[r.kind]!.label}: ${r.title}${r.count ? ` (${r.count.toLocaleString('en-US')})` : ''}`;
      const at = new Date(r.at).getTime();
      // The producer's key is an identifier, never shown: subjects and moment keys carry its hash.
      const k = r.key === null ? null : short(`key|${r.key}`);
      const subject = `signal:${r.kind}:${k ?? r.signal_id}`;
      if (r.state === 'open') {
        out.push(moment({ key: `signal:${tag}:open:${r.kind}:${k}:${r.reopens}`, trigger: 'signal', kind: 'signal', at, subject, label: `${name} opened`, urgent: r.severity === 'critical', config }));
      } else if (r.state === 'resolved') {
        if (t.resolve) out.push(moment({ key: `signal:${tag}:resolved:${r.kind}:${k}:${r.reopens}`, trigger: 'signal', kind: 'signal', at, subject, label: `${name} resolved`, urgent: false, config }));
      } else {
        // Markers: a keyed one is replaced by its producer (with the same `at` on a retry); each new time is a new occurrence.
        out.push(
          moment({ key: `signal:${tag}:${k ? `${r.kind}:${k}:${at}` : `id:${r.signal_id}`}`, trigger: 'signal', kind: 'signal', at, subject, label: name, urgent: r.severity === 'critical', config }),
        );
      }
    }
  }
  return out;
}

/** One message per metric subject. Host values (labels, dim values) come from the registry, never visitors. */
export function composeMetric(_subject: string, ms: Moment[], ctx: DetectContext, opts: ComposeOptions): Message {
  const lead = ms[0]!;
  const urgent = ms.some((m) => m.urgent);
  const word = urgent ? 'Critical' : lead.kind === 'signal' ? 'Signal' : 'Metric alert';
  const pre = (opts.tags.staff ? '[staff test] ' : '') + (opts.tags.demo ? '[demo] ' : '');
  const title = `${pre}${word}: ${lead.label.split(' ').slice(0, 8).join(' ')}`.slice(0, 160);
  const site = ctx.site.name || ctx.site.id;
  const link = opts.dashboard ? `${opts.dashboard}?site=${encodeURIComponent(ctx.site.id)}#/boards` : '';
  const lines = [`${pre}${site}: ${lead.label}.`, ...ms.slice(1).map((m) => `- ${m.label}`)];
  const full = clean([...lines, ...(link ? [link] : [])].join('\n'));
  return {
    title: clean(title),
    full,
    discord: [`**${md(title)}**`, ...lines.map((l) => md(l)), ...(link ? [clean(link)] : [])].join('\n'),
    minimal: clean(`${word}: ${lead.mini}`),
    link,
    urgent,
    kind: 'metric',
  };
}
