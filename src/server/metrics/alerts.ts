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
import { GRAIN_MS, kindsOf, registryOf, SEVERITIES, shownTitle, valueLabel, type MetricDef, type MetricUnit } from './registry.js';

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
 * Both are conditions that hold now. The engine keeps their state per rule (`metric_alert_state`,
 * engine.ts): the rule's first observation dates the moment (so a rule's quiet interval and its
 * maximum can elapse, and a breach of a daily bucket that began at midnight is dated when it
 * crossed the threshold), and a handled condition stays handled until its episode ends (the key is
 * no longer produced: new data arrived, the window period passed), however long that takes. A
 * trigger that fails is logged and skipped; the others still evaluate, and the failed one's state
 * is kept.
 *
 * `signal`: a signal of the listed kinds at or above `severity` was stored (a marker), or a
 * condition opened (and, with `resolve`, resolved). Read from the immutable transition log over the
 * rule window, so an open -> resolved -> open between two evaluations fires for each step. Keyed by
 * the condition and its re-open count, so each opening fires once however often it is repeated.
 * Producer keys are identifiers, never display text: subjects and moment keys carry a hash of them.
 * Earlier builds put the raw key where the hash now is; `currentSignalKeys` maps a moment key
 * claimed under that form to today's, so an upgraded database does not deliver them again. On sites
 * with k-protected metrics the label uses `shownTitle` (registry text only).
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
};

/**
 * Moments of the metrics module, plus the configs (`configKey`) of the `metric` / `metric_stale`
 * triggers that evaluated: for those, a condition without a moment no longer holds (its episode
 * ended). A trigger whose evaluation failed is not listed. Condition moments are dated `now`; the
 * engine dates them by the rule's first observation. No query unless such a trigger exists and the
 * site has the module.
 */
export async function metricConditions(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number, opts: MetricMomentOptions = {}): Promise<{ moments: Moment[]; evaluated: Set<string> }> {
  const evaluated = new Set<string>();
  const moments = [
    ...(await thresholdMoments(db, site, triggers, now, evaluated)),
    ...(await staleMoments(db, site, triggers, now, evaluated)),
    ...(await signalMoments(db, site, triggers, now, opts.windowHours ?? 48)),
  ];
  return { moments, evaluated };
}

/** The moments of `metricConditions`. */
export async function metricMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number, opts: MetricMomentOptions = {}): Promise<Moment[]> {
  return (await metricConditions(db, site, triggers, now, opts)).moments;
}

const failed = (site: Site, t: TriggerSpec, err: unknown) =>
  log('warn', 'metric alert trigger skipped: evaluation failed', { site: site.id, type: t.type, metric: t.metric ?? null, error: err instanceof Error ? err.message : String(err) });

async function thresholdMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number, evaluated: Set<string>): Promise<Moment[]> {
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
        evaluated.add(config); // nothing to watch: no condition holds
        continue;
      }
      if (def.kind === 'gauge' && t.agg === 'sum') {
        evaluated.add(config);
        continue;
      }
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
      const found: Moment[] = [];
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
        found.push(
          moment({ key: `metric:${short(config)}:${v}:${period}`, trigger: 'metric', kind: 'metric', at: now, subject: `metric:${t.metric}${t.by ? `:${v}` : ''}`, label, urgent: t.severity === 'critical', config }),
        );
      }
      out.push(...found);
      evaluated.add(config);
    } catch (err) {
      failed(site, t, err);
    }
  }
  return out;
}

async function staleMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number, evaluated: Set<string>): Promise<Moment[]> {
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
        evaluated.add(config);
        continue;
      }
      const { rows } = await db.query<{ last: Date | string | null }>(
        `SELECT max(last_received_at) AS last FROM metric_sources WHERE site_id = $1 AND metric = $2 AND ($3::text IS NULL OR source = $3::text)`,
        [site.id, t.metric, t.source ?? null],
      );
      evaluated.add(config);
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

const LEGACY_STATE = /^(signal:[0-9a-f]{12}:(?:open|resolved):[a-z][a-z0-9_]*:)(.+)(:\d+)$/s;
const LEGACY_MARKER = /^(signal:[0-9a-f]{12}:[a-z][a-z0-9_]*:)(.+)(:-?\d+)$/s;

/**
 * Today's form of a stored signal moment key: the producer key's part replaced by its hash. Earlier
 * builds stored the raw key there. A key that parses both ways (a kind named `open`) yields both
 * candidates; one already in today's form yields a candidate that matches nothing.
 */
export function currentSignalKeys(stored: string): string[] {
  const out: string[] = [];
  for (const re of [LEGACY_STATE, LEGACY_MARKER]) {
    const m = re.exec(stored);
    if (m) out.push(`${m[1]}${short(`key|${m[2]}`)}${m[3]}`);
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
      const name = `${kinds[r.kind]!.label}: ${shownTitle(site, r.kind, r.title)}${r.count ? ` (${r.count.toLocaleString('en-US')})` : ''}`;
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
