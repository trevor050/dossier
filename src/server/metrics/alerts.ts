import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { log } from '../log.js';
import type { Site } from '../sites.js';
import type { ComposeOptions, Message } from '../alerts/compose.js';
import { clean, md } from '../alerts/escape.js';
import type { DetectContext, Moment } from '../alerts/detect.js';
import { configKey, type TriggerSpec } from '../alerts/spec.js';
import { metricsOn } from './ingest.js';
import { fold, type Cell } from './math.js';
import { GRAIN_MS, valueLabel, type MetricDef, type MetricUnit } from './registry.js';

/**
 * Metric threshold moments for the alert engine (trigger type `metric`).
 *
 * The window is the grain buckets that start within the last `window_minutes` (rounded up to one
 * grain), reduced like a stat panel: sum metrics add up (absent = 0), gauges take the latest
 * snapshot (or avg/max). With `by`, each value of the dimension is its own subject, so the rule's
 * throttle applies per value. A moment's key names the window period, so a breach that lasts
 * fires once per window and then waits for the throttle like any other subject. `critical`
 * severity is urgent (skips the throttle). Cells below the metric's k never fire.
 */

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

/** Moments for every `metric` trigger among `triggers`. No query unless such a trigger exists and the site has metrics. */
export async function metricMoments(db: Db, site: Site, triggers: readonly TriggerSpec[], now: number): Promise<Moment[]> {
  const list = triggers.filter((t) => t.type === 'metric');
  if (!list.length || !metricsOn(site)) return [];
  const registry = site.settings.metrics!;
  const out: Moment[] = [];
  const seen = new Set<string>();
  for (const t of list) {
    const config = configKey(t);
    if (seen.has(config)) continue;
    seen.add(config);
    const def: MetricDef | undefined = Object.hasOwn(registry, t.metric!) ? registry[t.metric!] : undefined;
    if (!def || (t.by && !def.dims[t.by])) {
      log('warn', 'metric alert trigger skipped: metric or dimension not registered', { site: site.id, metric: t.metric, by: t.by ?? null });
      continue;
    }
    if (def.kind === 'gauge' && t.agg === 'sum') continue;
    const windowMs = Math.max((t.window_minutes ?? 60) * 60_000, GRAIN_MS[def.grain]);
    const { rows } = await db.query<{ bucket: Date | string; v: string; value: number | string }>(
      `SELECT bucket, ${t.by ? `COALESCE(dims->>$5::text, '')` : `''`} AS v, sum(value)::float8 AS value
         FROM metric_points WHERE site_id = $1 AND metric = $2 AND bucket > $3::timestamptz AND bucket <= $4::timestamptz
        GROUP BY 1, 2`,
      [site.id, t.metric, new Date(now - windowMs).toISOString(), new Date(now).toISOString(), ...(t.by ? [t.by] : [])],
    );
    const cells: Cell[] = rows.map((r) => ({ bucket: new Date(r.bucket).getTime(), v: r.v, value: Number(r.value) }));
    const dd = t.by ? def.dims[t.by]! : undefined;
    const values = t.by ? [...new Set([...(dd!.values ?? []), ...cells.map((c) => c.v)])] : [''];
    const figures = fold(def, cells, ['w'], () => 'w', t.agg, values).range;
    const period = Math.floor(now / windowMs);
    for (const v of values) {
      const x = figures.get(v);
      if (x === null || x === undefined) continue;
      if (def.k > 0 && x > 0 && x < def.k) continue;
      if (t.op === 'above' ? !(x > t.value!) : !(x < t.value!)) continue;
      const name = `${def.label}${t.by ? ` (${dd!.label ?? t.by}: ${valueLabel(dd, v)})` : ''}`;
      const reading = def.kind === 'gauge' && (t.agg ?? 'last') === 'last' ? `is ${formatValue(x, def.unit)}` : `${(t.agg ?? (def.kind === 'gauge' ? 'last' : 'sum')) === 'sum' ? 'totals' : `${t.agg}`} ${formatValue(x, def.unit)} over the last ${windowText(windowMs)}`;
      const label = `${name} ${reading}, ${t.op} ${formatValue(t.value!, def.unit)}`;
      out.push({
        key: `metric:${short(config)}:${v}:${period}`,
        trigger: 'metric',
        kind: 'metric',
        at: now,
        subject: `metric:${t.metric}${t.by ? `:${v}` : ''}`,
        named: false,
        label,
        mini: label,
        urgent: t.severity === 'critical',
        force: false,
        sid: null,
        sessionStart: null,
        facts: { ...neutral },
        config,
      });
    }
  }
  return out;
}


/** One message per metric subject. Host values (labels, dim values) come from the registry, never visitors. */
export function composeMetric(_subject: string, ms: Moment[], ctx: DetectContext, opts: ComposeOptions): Message {
  const lead = ms[0]!;
  const urgent = ms.some((m) => m.urgent);
  const word = urgent ? 'Critical' : 'Metric alert';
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
