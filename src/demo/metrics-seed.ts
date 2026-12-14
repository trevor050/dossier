import type { Db } from '../server/db.js';
import { createSite } from '../server/sites.js';
import { defineMetrics, setBoards } from '../server/metrics/config.js';
import { parseSignals, storeMetricPoints, storeSignals, type MetricPoint, type SignalInput } from '../server/metrics/ingest.js';
import { fromNumber } from '../server/metrics/decimal.js';
import { truncate } from '../server/metrics/math.js';
import { dimsKey, parseSignalKinds, type MetricGrain } from '../server/metrics/registry.js';
import { writeVisit, type SyntheticVisit } from './visit-writer.js';

/**
 * Demo site for the metrics module: "Quillmark", an invented writing app. Everything here is
 * synthetic (names, hosts, numbers). It shows the three things a host pushes (metrics, signals)
 * and the boards that lay them out, next to a small amount of ordinary site traffic so the
 * built-in analytics panels have something to show.
 */
export const DEMO_METRICS_SITE = 'quillmark';
const TZ = 'America/Chicago';
const DAYS = 60;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const DEMO_METRICS = {
  version: 1,
  metrics: {
    signups: {
      label: 'Signups',
      unit: 'count',
      kind: 'sum',
      grain: 'day',
      k: 3,
      timezone: TZ,
      dims: {
        channel: {
          label: 'Channel',
          values: ['organic', 'referral', 'paid', 'partner'],
          labels: { organic: 'Organic', referral: 'Referral', paid: 'Paid', partner: 'Partner' },
        },
      },
      description: 'Completed account signups.',
    },
    active_writers: { label: 'Active writers', unit: 'count', kind: 'gauge', grain: 'day', description: 'Distinct accounts that edited a document that day.' },
    documents_created: {
      label: 'Documents created',
      unit: 'count',
      kind: 'sum',
      grain: 'day',
      dims: {
        template: {
          label: 'Template',
          values: ['blank', 'meeting_notes', 'brief', 'outline', 'journal'],
          labels: { blank: 'Blank page', meeting_notes: 'Meeting notes', brief: 'Project brief', outline: 'Outline', journal: 'Journal' },
        },
      },
    },
    mrr_usd: { label: 'Monthly recurring revenue', unit: 'usd', kind: 'gauge', grain: 'day' },
    api_requests: {
      label: 'API requests',
      unit: 'count',
      kind: 'sum',
      grain: 'hour',
      dims: {
        endpoint: {
          label: 'Endpoint',
          values: ['sync', 'search', 'export', 'share'],
          labels: { sync: 'Sync', search: 'Search', export: 'Export', share: 'Share' },
        },
      },
    },
    api_errors: {
      label: 'API errors',
      unit: 'count',
      kind: 'sum',
      grain: 'hour',
      dims: {
        class: { label: 'Class', values: ['client', 'server', 'timeout'], labels: { client: 'Client (4xx)', server: 'Server (5xx)', timeout: 'Timeout' } },
      },
    },
    p95_latency_ms: { label: 'p95 latency', unit: 'ms', kind: 'gauge', grain: 'hour', description: 'Sync endpoint, 95th percentile.' },
    ai_spend_usd: {
      label: 'AI spend',
      unit: 'usd',
      kind: 'sum',
      grain: 'day',
      dims: {
        feature: {
          label: 'Feature',
          values: ['draft', 'summarize', 'translate'],
          labels: { draft: 'Drafting', summarize: 'Summaries', translate: 'Translation' },
        },
      },
    },
    exports: {
      label: 'Exports',
      unit: 'count',
      kind: 'sum',
      grain: 'day',
      k: 5,
      timezone: TZ,
      dims: {
        format: {
          label: 'Format',
          values: ['pdf', 'docx', 'markdown', 'epub', 'html'],
          labels: { pdf: 'PDF', docx: 'Word', markdown: 'Markdown', epub: 'EPUB', html: 'HTML' },
        },
      },
    },
    storage_bytes: { label: 'Stored attachments', unit: 'bytes', kind: 'gauge', grain: 'day' },
  },
  // This site has k-protected metrics, so every signal kind builds its title from a template.
  signal_kinds: {
    deploy: { label: 'Deploy', description: 'A production release.', title: 'Release 4.{minor}', fields: { minor: { type: 'number' } } },
    incident: {
      label: 'Incident',
      description: 'Opened by the on-call rotation.',
      title: '{service} {problem}',
      fields: {
        service: { values: ['sync_api', 'web_app'], labels: { sync_api: 'Sync API', web_app: 'Web app' } },
        problem: {
          values: ['failover_5xx', 'regional_latency'],
          labels: { failover_5xx: 'returning 5xx after a database failover', regional_latency: 'with elevated latency in one region' },
        },
      },
    },
    campaign: {
      label: 'Campaign',
      description: 'A marketing launch or newsletter.',
      title: '{campaign}',
      fields: {
        campaign: {
          values: ['spring_templates', 'partner_newsletter', 'student_discount'],
          labels: { spring_templates: 'Spring templates launch', partner_newsletter: 'Partner newsletter', student_discount: 'Student discount announced' },
        },
      },
    },
    guard: { label: 'Cost guard', description: 'Opened when a spending limit trips; resolved when spend is back under it.', title: 'AI spend above the daily budget' },
  },
};

export const DEMO_BOARDS = {
  version: 1,
  boards: [
    {
      id: 'growth',
      label: 'Growth',
      description: 'Signups, usage and revenue.',
      panels: [
        { type: 'stat', metric: 'signups' },
        { type: 'stat', metric: 'active_writers', agg: 'last' },
        { type: 'stat', metric: 'mrr_usd', title: 'MRR' },
        { type: 'stacked', metric: 'signups', by: 'channel', title: 'Signups by channel', kinds: ['campaign'] },
        { type: 'breakdown', metric: 'documents_created', by: 'template' },
        { type: 'line', metric: 'active_writers', kinds: ['deploy', 'campaign'] },
        { type: 'signals', kinds: ['campaign', 'deploy'], title: 'Launches and releases' },
        { type: 'analytics', query: 'analytics.pulse', block: 'activity', span: 3 },
        { type: 'analytics', query: 'analytics.funnels', block: 'funnel' },
        { type: 'analytics', query: 'analytics.pulse', block: 'sources' },
        { type: 'analytics', query: 'analytics.pulse', block: 'pages' },
      ],
    },
    {
      id: 'reliability',
      label: 'Reliability',
      description: 'API health. Thresholds match the on-call alert rules.',
      panels: [
        { type: 'stat', metric: 'p95_latency_ms', agg: 'last', title: 'p95 latency now', thresholds: { warn: 450, critical: 800, direction: 'above' } },
        { type: 'stat', metric: 'api_errors', title: 'API errors' },
        { type: 'stat', metric: 'api_requests', title: 'API requests' },
        {
          type: 'line',
          metric: 'p95_latency_ms',
          agg: 'max',
          title: 'p95 latency, daily peak',
          thresholds: { warn: 450, critical: 800, direction: 'above' },
          kinds: ['deploy', 'incident'],
        },
        { type: 'signals', kinds: ['deploy', 'incident'] },
        { type: 'stacked', metric: 'api_errors', by: 'class', kinds: ['incident'] },
        { type: 'bar', metric: 'api_requests', note: 'All endpoints.' },
        { type: 'table', metric: 'api_errors', by: 'class', span: 2 },
        { type: 'breakdown', metric: 'api_requests', by: 'endpoint' },
      ],
    },
    {
      id: 'costs',
      label: 'Costs',
      description: 'What usage costs to serve.',
      panels: [
        { type: 'stat', metric: 'ai_spend_usd', thresholds: { warn: 2500, critical: 4000, direction: 'above' } },
        { type: 'stat', metric: 'storage_bytes', agg: 'last' },
        { type: 'stat', metric: 'exports' },
        { type: 'stacked', metric: 'ai_spend_usd', by: 'feature', span: 2, kinds: ['guard'] },
        { type: 'signals', kinds: ['guard'], title: 'Cost guards' },
        { type: 'breakdown', metric: 'exports', by: 'format', note: 'Formats used by fewer than 5 exports are folded.' },
        { type: 'line', metric: 'storage_bytes' },
        { type: 'table', metric: 'ai_spend_usd', by: 'feature', span: 2 },
      ],
    },
  ],
};

function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function seedMetricsDemo(db: Db, now = Date.now()): Promise<void> {
  await createSite(db, {
    id: DEMO_METRICS_SITE,
    name: 'Quillmark',
    hosts: ['quillmark.example', 'www.quillmark.example'],
    settings: {
      timezone: TZ,
      goals: 'signup_completed:Signups',
      funnels: [
        {
          name: 'Visit to signup',
          steps: [
            { label: 'Saw pricing', page: '/pricing' },
            { label: 'Started signup', page: '/signup' },
            { label: 'Created an account', event: 'signup_completed' },
          ],
        },
      ],
    },
  });
  await defineMetrics(db, DEMO_METRICS_SITE, DEMO_METRICS);
  await setBoards(db, DEMO_METRICS_SITE, DEMO_BOARDS);

  const r = rng(20261213);
  const noise = (spread: number) => 1 + (r() - 0.5) * 2 * spread;
  const set: MetricPoint[] = [];
  const point = (metric: string, grain: MetricGrain, at: number, value: number, dims: Record<string, string> = {}, contributors: number | null = null) =>
    set.push({ metric, bucket: truncate(at, grain, TZ), dims, key: dimsKey(dims), value: fromNumber(value), contributors });

  const start = now - DAYS * DAY;
  const incidentDay = now - 9 * DAY;
  // Day-grain metrics.
  for (let d = DAYS; d >= 0; d--) {
    const at = now - d * DAY;
    const t = (DAYS - d) / DAYS;
    const weekday = new Date(at).getUTCDay();
    const weekend = weekday === 0 || weekday === 6 ? 0.62 : 1;
    const launch = d <= 21 && d >= 17 ? 1.9 - (21 - d) * 0.15 : 1;
    const channels: Record<string, number> = { organic: 24, referral: 9, paid: 13, partner: 2.2 };
    for (const [channel, base] of Object.entries(channels)) {
      const v = Math.round(base * (1 + t * 0.5) * weekend * (channel === 'paid' ? launch : 1) * noise(0.3));
      // One signup is one person.
      point('signups', 'day', at, Math.max(0, v), { channel }, Math.max(0, v));
    }
    point('active_writers', 'day', at, Math.round((1850 + t * 640) * (weekend === 1 ? 1 : 0.71) * noise(0.04)));
    const templates: Record<string, number> = { blank: 410, meeting_notes: 260, brief: 140, outline: 95, journal: 38 };
    for (const [template, base] of Object.entries(templates))
      point('documents_created', 'day', at, Math.round(base * (1 + t * 0.35) * weekend * noise(0.18)), { template });
    point('mrr_usd', 'day', at, Math.round(48_200 + t * 7_400 + Math.sin(d / 4) * 260));
    const features: Record<string, number> = { draft: 46, summarize: 21, translate: 8.5 };
    for (const [feature, base] of Object.entries(features))
      point('ai_spend_usd', 'day', at, Math.round(base * (1 + t * 0.7) * weekend * noise(0.2) * 100) / 100, { feature });
    const formats: Record<string, number> = { pdf: 84, docx: 52, markdown: 31, epub: 0.12, html: 0.08 };
    for (const [format, base] of Object.entries(formats)) {
      const v = base < 1 ? Number(r() < base) : Math.max(0, Math.round(base * weekend * noise(0.35)));
      // Distinct accounts behind the exports (some export more than once a day).
      point('exports', 'day', at, v, { format }, Math.ceil(v * 0.8));
    }
    // The storage job did not run 5 and 6 days ago: those days have no point (a gap, not 0 bytes).
    const size = Math.round((182 + t * 41 + (d < 30 ? 6 : 0)) * 1024 ** 3 * noise(0.005));
    if (d !== 5 && d !== 6) point('storage_bytes', 'day', at, size);
  }
  // Hour-grain metrics: traffic follows the US working day, the incident window doubles errors.
  for (let at = start; at <= now; at += HOUR) {
    const hour = Number(new Date(at).toLocaleString('en-US', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }));
    const weekday = new Date(at).getUTCDay();
    const diurnal = (0.25 + Math.max(0, Math.sin(((hour - 6) / 16) * Math.PI))) * (weekday === 0 || weekday === 6 ? 0.6 : 1);
    const incident = at >= incidentDay && at < incidentDay + 5 * HOUR;
    const slowWeek = at > now - 4 * DAY && at < now - 2 * DAY;
    const endpoints: Record<string, number> = { sync: 5200, search: 1400, export: 260, share: 180 };
    let requests = 0;
    for (const [endpoint, base] of Object.entries(endpoints)) {
      const v = Math.round(base * diurnal * noise(0.15));
      requests += v;
      point('api_requests', 'hour', at, v, { endpoint });
    }
    point('api_errors', 'hour', at, Math.round(requests * 0.0021 * noise(0.5)), { class: 'client' });
    point('api_errors', 'hour', at, Math.round(requests * (incident ? 0.03 : 0.0004) * noise(0.6)), { class: 'server' });
    point('api_errors', 'hour', at, Math.round(requests * (incident ? 0.012 : slowWeek ? 0.0009 : 0.0002) * noise(0.7)), { class: 'timeout' });
    point('p95_latency_ms', 'hour', at, Math.round((incident ? 1150 : slowWeek ? 520 : 270) * (0.85 + diurnal * 0.2) * noise(0.12)));
  }
  for (let i = 0; i < set.length; i += 2000) await storeMetricPoints(db, DEMO_METRICS_SITE, { mode: 'set', source: 'default', points: set.slice(i, i + 2000) });

  // Signals go through the same validation as the HTTP API: titles come from the kinds' templates.
  const bodies: Array<Record<string, unknown>> = [];
  const signal = (daysAgo: number, kind: string, fields: Record<string, string | number> | null, severity: string | null = 'info', extra: Record<string, unknown> = {}) =>
    bodies.push({ at: new Date(now - daysAgo * DAY).toISOString(), kind, ...(severity ? { severity } : {}), ...(fields ? { fields } : {}), key: `${kind}-${daysAgo}`, ...extra });
  for (let d = 57; d > 0; d -= 3 + (d % 4)) signal(d + 0.3, 'deploy', { minor: Math.round((60 - d) / 3) }, 'info', { link: 'https://quillmark.example/changelog' });
  // Conditions: opened, then resolved with the same key (the failover lasted five hours).
  const failover = { service: 'sync_api', problem: 'failover_5xx' };
  signal(9, 'incident', failover, 'critical', { key: 'sync-failover', state: 'open' });
  signal(9 - 5 / 24, 'incident', null, null, { key: 'sync-failover', state: 'resolved' });
  signal(16, 'guard', null, 'warn', { key: 'ai-daily-budget', state: 'open' });
  signal(15.6, 'guard', null, null, { key: 'ai-daily-budget', state: 'resolved' });
  signal(1.4, 'guard', null, 'warn', { key: 'ai-daily-budget', state: 'open' });
  signal(3.5, 'incident', { service: 'sync_api', problem: 'regional_latency' }, 'warn');
  signal(21, 'campaign', { campaign: 'spring_templates' }, 'info', { link: 'https://quillmark.example/blog/templates' });
  signal(44, 'campaign', { campaign: 'partner_newsletter' }, 'info');
  signal(13, 'campaign', { campaign: 'student_discount' }, 'info');
  const parsed = parseSignals({ signals: bodies }, parseSignalKinds(DEMO_METRICS.signal_kinds), { now: now + 60_000, templatesOnly: true });
  if (!parsed.ok) throw new Error(`demo signals: ${parsed.error}`);
  const signals: SignalInput[] = parsed.value;
  await storeSignals(db, DEMO_METRICS_SITE, signals);

  // Ordinary traffic for the built-in analytics panels.
  const pages = ['/', '/pricing', '/templates', '/blog/writing-habits', '/blog/meeting-notes', '/signup'];
  const sources = [null, null, 'https://www.example-search.test/', 'https://news.example.org/', 'https://forum.example.net/'];
  let n = 0;
  for (let d = DAYS - 1; d >= 0; d--) {
    const count = Math.round(7 * noise(0.4) * (d < 21 && d > 16 ? 1.6 : 1));
    for (let i = 0; i < count; i++) {
      const startAt = new Date(now - d * DAY - Math.floor(r() * 20) * HOUR - Math.floor(r() * 3600) * 1000);
      if (startAt.getTime() > now) continue;
      const path = pages[Math.floor(r() * 4)]!;
      const depth = 1 + Math.floor(r() * 3);
      const visitPages: SyntheticVisit['pages'] = [];
      let at = 0;
      for (let p = 0; p < depth; p++) {
        const active = Math.round(6 + r() * 70);
        visitPages.push({ path: p === 0 ? path : p === depth - 1 && r() < 0.5 ? '/signup' : '/pricing', at, active, scroll: Math.round(20 + r() * 80) });
        at += active + 5;
      }
      const converted = visitPages.some((p) => p.path === '/signup') && r() < 0.55;
      n++;
      await writeVisit(db, DEMO_METRICS_SITE, {
        sid: `qm-sess-${String(n).padStart(4, '0')}`,
        vid: `qm-visitor-${String(n % 260).padStart(4, '0')}`,
        start: startAt,
        host: 'quillmark.example',
        referrer: sources[Math.floor(r() * sources.length)] ?? null,
        org: 'Example Broadband',
        asn: 64_700,
        geo: { city: 'Springfield', region: 'IL', country: 'US' },
        pages: visitPages,
        events: converted ? [{ at: at - 2, type: 'signup_completed', page: '/signup' }] : [],
      });
    }
  }
}
