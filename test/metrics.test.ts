import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { listDeliveries, runAlerts, saveRule } from '../src/server/alerts/engine.js';
import type { FetchFn } from '../src/server/alerts/channels.js';
import { parseSpec, SpecError } from '../src/server/alerts/spec.js';
import { createCollectHandler } from '../src/server/collect.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { defineMetrics, setBoards } from '../src/server/metrics/config.js';
import { METRIC_LIMITS, parseMetricPoints, parseSignals, storeMetricPoints, storeSignals, type SignalInput } from '../src/server/metrics/ingest.js';
import { metricMoments } from '../src/server/metrics/alerts.js';
import { metricsCommand } from '../src/cli/metrics-command.js';
import { boardRoute } from '../ui/src/lib/board-route.js';
import { fromNumber } from '../src/server/metrics/decimal.js';
import { fold, suppress, suppressOne, truncate, type Cell } from '../src/server/metrics/math.js';
import { breakdownReport, seriesReport } from '../src/server/metrics/read.js';
import { MetricConfigError, parseBoardsDoc, parseMetricsDoc, parseRegistry, parseSignalKinds, registryOf, type MetricRegistry } from '../src/server/metrics/registry.js';
import { createSite, getSite, invalidateSites, issueServerKey, updateSite, type Site } from '../src/server/sites.js';

const TOKEN = 'test-admin-token-0123456789';
const H = 3_600_000;
const D = 86_400_000;

const REGISTRY = {
  api_cost_usd: { label: 'API spend', unit: 'usd', kind: 'sum', grain: 'hour', dims: { model: {}, feature: { values: ['chat', 'search', 'titles'] } } },
  active_users: { label: 'Active users', unit: 'count', kind: 'gauge', grain: 'day', dims: { role: { values: ['member', 'admin', 'guest', 'owner'] } }, k: 5 },
  signups: { label: 'Signups', unit: 'count', kind: 'sum', grain: 'day', dims: { plan: { values: ['free', 'team', 'business', 'trial'] } }, k: 5 },
  queue_depth: { label: 'Queue depth', unit: 'count', kind: 'gauge', grain: 'hour' },
  errors: { label: 'Errors', unit: 'count', kind: 'sum', grain: 'hour' },
  spend_usd: { label: 'Spend', unit: 'usd', kind: 'sum', grain: 'day', dims: { team: { values: ['a', 'b', 'c'] } }, k: 3 },
  editors: { label: 'Editors', unit: 'count', kind: 'sum', grain: 'hour', k: 3 },
};
/** The app site has k metrics, so its signal kinds build titles from templates. */
const KINDS = {
  deploy_guard: { label: 'Deploy guard', title: 'Canary {step}', fields: { step: { values: ['held', 'rolled_back'], labels: { rolled_back: 'rolled back' } } } },
  cost_guard: { label: 'Cost guard', title: 'Daily cap {what}', fields: { what: { values: ['reached', 'reached_again'], labels: { reached: 'reached', reached_again: 'reached again' } } } },
};
/** How alert subjects and moment keys name a producer key (a hash, never the key itself). */
const keyId = (k: string) => createHash('sha256').update(`key|${k}`).digest('hex').slice(0, 12);
const K_METRICS = new Set(Object.entries(REGISTRY).filter(([, d]) => (d as { k?: number }).k).map(([m]) => m));

let db: Db;
let collect: ReturnType<typeof createCollectHandler>;
let admin: ReturnType<typeof createAdminHandler>;
let key: string;
let plainKey: string;

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  collect = createCollectHandler({ db });
  admin = createAdminHandler({ db });
  await createSite(db, { id: 'app', hosts: ['app.example'], settings: { timezone: 'UTC' } });
  await createSite(db, { id: 'plain', hosts: ['plain.example'] });
  key = await issueServerKey(db, 'app');
  plainKey = await issueServerKey(db, 'plain');
  await defineMetrics(db, 'app', { version: 1, metrics: REGISTRY, signal_kinds: KINDS });
  await setBoards(db, 'app', {
    version: 1,
    boards: [{ id: 'usage', label: 'Usage', panels: [{ type: 'stat', metric: 'active_users' }, { type: 'stacked', metric: 'signups', by: 'plan' }, { type: 'signals' }] }],
  });
});

afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`DELETE FROM metric_points; DELETE FROM metric_sources; DELETE FROM metric_batches; DELETE FROM signal_transitions; DELETE FROM signals; DELETE FROM metric_alert_state; DELETE FROM alert_rules; DELETE FROM alert_moments; DELETE FROM alert_subjects; DELETE FROM alert_deliveries`);
});

async function app(): Promise<Site> {
  invalidateSites(db);
  return (await getSite(db, 'app'))!;
}

function post(kind: 'metrics' | 'signals', body: unknown, auth: string | null = key, extra = '', headers: Record<string, string> = {}) {
  return collect(
    new Request(`https://dossier.example/api/collect?kind=${kind}${extra}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

function read(route: string, params: Record<string, string> = {}, opts: { site?: string; auth?: boolean } = {}) {
  const q = new URLSearchParams({ api: route, site: opts.site ?? 'app', ...params });
  return admin(new Request(`https://dossier.example/api/admin?${q}`, { headers: opts.auth === false ? {} : { authorization: `Bearer ${TOKEN}` } }));
}

const iso = (t: number) => new Date(t).toISOString();
/** Half an hour ago, but never before the start of the current UTC day, so `range: 'today'` reads it back at any time of day. */
const recent = () => { const now = Date.now(); const dayStart = now - (now % 86_400_000); return Math.max(now - 30 * 60_000, dayStart); };

describe('registry and boards', () => {
  test('rejects bad metric definitions with the path of the problem', () => {
    const bad = (m: unknown, re: RegExp) => expect(() => parseRegistry(m)).toThrow(re);
    bad({ 'Bad Name': {} }, /metrics\.Bad Name: metric names/);
    bad({ x: { unit: 'euros' } }, /metrics\.x\.unit: must be one of count, usd/);
    bad({ x: { kind: 'counter' } }, /metrics\.x\.kind/);
    bad({ x: { grain: 'minute' } }, /metrics\.x\.grain: must be one of hour, day/);
    bad({ x: { k: 2.5 } }, /metrics\.x\.k: must be a whole number/);
    bad({ x: { dims: { a: {}, b: {}, c: {}, d: {}, e: {} } } }, /at most 4 dimensions/);
    bad({ x: { dims: { role: { values: ['Has Space'] } } } }, /values\[0\]/);
    bad('{not json', /not valid JSON/);
    expect(parseRegistry({ x: {} }).x).toEqual({ label: 'x', unit: 'count', kind: 'sum', grain: 'day', dims: {}, k: 0 });
    bad({ x: { timezone: 'Mars/Olympus' } }, /metrics\.x\.timezone: must be an IANA time zone/);
  });

  test('boards are checked against the registry', () => {
    const reg = parseRegistry(REGISTRY);
    const boards = (list: unknown[]) => parseBoardsDoc({ version: 1, boards: list }, 'write', reg);
    const bad = (panel: unknown, re: RegExp) => expect(() => boards([{ id: 'b', label: 'B', panels: [panel] }])).toThrow(re);
    bad({ type: 'line', metric: 'nope' }, /"nope" is not in the metric registry/);
    bad({ type: 'line', metric: 'signups', by: 'country' }, /"country" is not a dimension of signups \(dims: plan\)/);
    bad({ type: 'stacked', metric: 'signups' }, /a stacked panel needs "by"/);
    bad({ type: 'bar', metric: 'signups', by: 'plan' }, /use "stacked"/);
    bad({ type: 'stat', metric: 'active_users', agg: 'sum' }, /gauges are never summed across time/);
    bad({ type: 'stat', metric: 'errors', thresholds: { warn: 10, critical: 5 } }, /critical must be at least warn/);
    bad({ type: 'analytics', query: 'analytics.secret' }, /query: must be one of analytics.pulse, analytics.funnels/);
    bad({ type: 'analytics', query: 'analytics.pulse', block: 'everything' }, /block: must be one of activity/);
    bad({ type: 'signals', metric: 'errors' }, /metric: does not apply to signals panels/);
    expect(() => boards([{ id: 'a', label: 'A', panels: [{ type: 'signals' }] }, { id: 'a', label: 'A2', panels: [{ type: 'signals' }] }])).toThrow(/duplicate board id/);
    const ok = boards([{ id: 'ok', label: 'OK', panels: [{ type: 'analytics', query: 'analytics.funnels' }] }]);
    expect(ok.boards[0]!.panels[0]).toEqual({ type: 'analytics', query: 'analytics.funnels', block: 'funnel' });
  });

  test('boards set via the config API refuses panels that do not fit the registry', async () => {
    await expect(setBoards(db, 'app', { version: 1, boards: [{ id: 'x', label: 'X', panels: [{ type: 'line', metric: 'unknown_metric' }] }] })).rejects.toBeInstanceOf(MetricConfigError);
    // A registry change that breaks the stored boards is reported, not silently accepted.
    const r = await defineMetrics(db, 'app', { version: 1, metrics: { errors: REGISTRY.errors } }, { dryRun: true });
    expect(r.warnings[0]).toMatch(/existing boards no longer validate: .*active_users/);
  });
});

describe('ingest validation', () => {
  const reg = parseRegistry(REGISTRY) as MetricRegistry;
  const now = Date.UTC(2026, 11, 13, 15, 30);
  const utc = () => 'UTC';
  const one = (p: Record<string, unknown>, mode?: string, extra: Record<string, unknown> = {}) =>
    parseMetricPoints({ ...(mode ? { mode } : {}), ...extra, points: [{ at: iso(now - H), value: 1, ...p }] }, reg, utc, now);

  test('only registered metrics, dims and values; numbers finite; batches bounded', () => {
    expect(one({ metric: 'nope' })).toMatchObject({ ok: false, error: expect.stringMatching(/"nope" is not registered/) });
    expect(one({ metric: 'errors', dims: { host: 'x' } })).toMatchObject({ ok: false, error: expect.stringMatching(/dims.host is not a dimension of errors \(it has none\)/) });
    expect(one({ metric: 'signups', dims: {}, contributors: 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/dims.plan is required/) });
    expect(one({ metric: 'signups', dims: { plan: 'enterprise' }, contributors: 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/must be one of free, team/) });
    // Free text and ids never pass a dimension without a value list.
    for (const model of ['Some Model', 'user@example.com', 'x'.repeat(65), '']) {
      expect(one({ metric: 'api_cost_usd', dims: { model, feature: 'chat' } }).ok).toBe(false);
    }
    expect(one({ metric: 'api_cost_usd', dims: { model: 'm-1.5:fast', feature: 'chat' } }).ok).toBe(true);
    for (const value of [NaN, Infinity, -Infinity, 'many', '1e3', '1.0000001', '', null, 1e16, '10000000000000000']) expect(one({ metric: 'errors', value }).ok).toBe(false);
    // Decimal strings carry exact values beyond what a JSON number holds.
    expect(one({ metric: 'errors', value: '100000000000000.000001' })).toMatchObject({ ok: true, value: { points: [{ value: 100000000000000000001n }] } });
    expect(one({ metric: 'errors' }, 'set', { source: 'Has Space' })).toMatchObject({ ok: false, error: expect.stringMatching(/^source must be/) });
    expect(one({ metric: 'errors' }, 'set', { source: 'billing-worker' })).toMatchObject({ ok: true, value: { source: 'billing-worker' } });
    expect(one({ metric: 'errors' })).toMatchObject({ ok: true, value: { source: 'default' } });
    expect(one({ metric: 'errors', at: iso(now + 10 * 60_000) })).toMatchObject({ ok: false, error: expect.stringMatching(/future/) });
    expect(one({ metric: 'errors', at: 'yesterday' }).ok).toBe(false);
    expect(one({ metric: 'errors' }, 'replace')).toMatchObject({ ok: false, error: 'mode must be "set" or "add"' });
    const many = Array.from({ length: METRIC_LIMITS.points + 1 }, () => ({ metric: 'errors', at: iso(now), value: 1 }));
    expect(parseMetricPoints({ points: many }, reg, utc, now)).toMatchObject({ ok: false, error: expect.stringMatching(/at most 1000 points/) });
  });

  test('grain truncation follows the site time zone', () => {
    const t = Date.UTC(2026, 11, 13, 3, 47, 12);
    expect(iso(truncate(t, 'hour', 'UTC'))).toBe('2026-12-13T03:00:00.000Z');
    expect(iso(truncate(t, 'day', 'UTC'))).toBe('2026-12-13T00:00:00.000Z');
    // 03:47 UTC is 22:47 the day before in New York (UTC-5).
    expect(iso(truncate(t, 'day', 'America/New_York'))).toBe('2026-12-12T05:00:00.000Z');
    // Half-hour zones keep local hours: 03:47 UTC = 09:17 IST, so the hour starts 09:00 IST = 03:30 UTC.
    expect(iso(truncate(t, 'hour', 'Asia/Kolkata'))).toBe('2026-12-13T03:30:00.000Z');
    // Points inside one bucket merge: set keeps the last, add sums.
    const pts = [{ metric: 'errors', at: iso(t), value: 2 }, { metric: 'errors', at: iso(t + 60_000), value: 5 }];
    const set = parseMetricPoints({ points: pts }, reg, utc, t + H);
    const add = parseMetricPoints({ mode: 'add', points: pts }, reg, utc, t + H);
    expect(set.ok && set.value.points.map((p) => p.value)).toEqual([fromNumber(5)]);
    expect(add.ok && add.value.points.map((p) => p.value)).toEqual([fromNumber(7)]);
  });

  test('k metrics: every point names its contributors, and add is refused (contributors do not add up)', () => {
    expect(one({ metric: 'signups', dims: { plan: 'free' } })).toMatchObject({ ok: false, error: expect.stringMatching(/contributors is required: signups has k = 5/) });
    expect(one({ metric: 'signups', dims: { plan: 'free' }, contributors: 1.5 })).toMatchObject({ ok: false, error: expect.stringMatching(/contributors must be a whole number/) });
    expect(one({ metric: 'signups', dims: { plan: 'free' }, contributors: 0, value: 4 })).toMatchObject({ ok: false, error: expect.stringMatching(/at least 1 when value is not 0/) });
    expect(one({ metric: 'signups', dims: { plan: 'free' }, contributors: 0, value: 0 }).ok).toBe(true);
    expect(one({ metric: 'spend_usd', dims: { team: 'a' }, value: 812.5, contributors: 2 })).toMatchObject({ ok: true, value: { points: [{ value: fromNumber(812.5), contributors: 2 }] } });
    expect(one({ metric: 'signups', dims: { plan: 'free' }, contributors: 1 }, 'add')).toMatchObject({ ok: false, error: expect.stringMatching(/k = 5: send the cell's current value and contributors with mode "set"/) });
    // Metrics without k may carry contributors; they are stored but not required.
    expect(one({ metric: 'errors' }).ok).toBe(true);
  });

  test('daily buckets are cut in the metric zone the caller passes', () => {
    const t = Date.UTC(2026, 11, 13, 3, 47);
    const r = parseMetricPoints({ points: [{ metric: 'spend_usd', at: iso(t), value: 1, contributors: 3, dims: { team: 'a' } }] }, reg, () => 'America/New_York', t + H);
    expect(r.ok && iso(r.value.points[0]!.bucket)).toBe('2026-12-12T05:00:00.000Z');
  });

  test('signals: registered kinds, bounded host-written titles, http links', () => {
    const kinds = { deploy_guard: { label: 'Deploy guard' } };
    expect(parseSignals({ kind: 'other', severity: 'warn', title: 'x' }, kinds).ok).toBe(false);
    expect(parseSignals({ kind: 'deploy_guard', severity: 'loud', title: 'x' }, kinds).ok).toBe(false);
    expect(parseSignals({ kind: 'deploy_guard', title: 'x'.repeat(121) }, kinds)).toMatchObject({ ok: false, error: 'title must be at most 120 characters' });
    expect(parseSignals({ kind: 'deploy_guard', title: 'x', link: 'javascript:alert(1)' }, kinds).ok).toBe(false);
    const ok = parseSignals({ kind: 'deploy_guard', title: 'Rollback\n\tstarted', count: 2 }, kinds);
    expect(ok.ok && ok.value[0]).toMatchObject({ title: 'Rollback started', severity: 'info', count: 2, state: null });
    // Conditions: state needs a key; a resolve may leave out title and severity (the record keeps them).
    expect(parseSignals({ kind: 'deploy_guard', title: 'x', state: 'open' }, kinds)).toMatchObject({ ok: false, error: expect.stringMatching(/state needs a key/) });
    expect(parseSignals({ kind: 'deploy_guard', title: 'x', key: 'k1', state: 'closed' }, kinds).ok).toBe(false);
    expect(parseSignals({ kind: 'deploy_guard', key: 'k1', state: 'open' }, kinds)).toMatchObject({ ok: false, error: 'title is required' });
    expect(parseSignals({ kind: 'deploy_guard', key: 'k1', state: 'resolved' }, kinds)).toMatchObject({ ok: true, value: [{ state: 'resolved', title: null, severity: null }] });
  });
});

describe('ingest over HTTP', () => {
  test('server key only: no key, an admin token or another site key are refused; a site without the module gets 404', async () => {
    const body = { points: [{ metric: 'errors', at: iso(Date.now()), value: 1 }] };
    expect((await post('metrics', body, null)).status).toBe(401);
    expect((await post('metrics', body, TOKEN)).status).toBe(401);
    expect((await post('metrics', body, 'dsk_wrong')).status).toBe(401);
    expect((await post('metrics', body, key, '&site=plain')).status).toBe(403);
    expect((await post('metrics', body, plainKey)).status).toBe(404);
    expect((await post('signals', { kind: 'deploy_guard', fields: { step: 'held' } }, plainKey)).status).toBe(404);
    expect((await post('metrics', 'x'.repeat(METRIC_LIMITS.bodyBytes + 10))).status).toBe(413);
    const bad = await post('metrics', { points: [{ metric: 'errors', at: iso(Date.now()), value: 'many' }] });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'points[0]: value must be a decimal number such as "12.5"' });
    // A rejected batch stores nothing, even its valid points.
    await post('metrics', { points: [{ metric: 'errors', at: iso(Date.now()), value: 1 }, { metric: 'nope', at: iso(Date.now()), value: 1 }] });
    expect((await db.query(`SELECT 1 FROM metric_points`)).rows).toHaveLength(0);
  });

  test('set is idempotent, add increments, and set replaces again', async () => {
    const at = iso(recent());
    const p = (value: number) => ({ metric: 'api_cost_usd', at, value, dims: { model: 'm1', feature: 'chat' } });
    const value = async () => (await db.query<{ value: string }>(`SELECT value::text AS value FROM metric_points WHERE metric = 'api_cost_usd'`)).rows.map((r) => Number(r.value));
    expect((await post('metrics', { points: [p(1.25)] })).status).toBe(200);
    expect(await (await post('metrics', { mode: 'set', points: [p(1.25)] })).json()).toMatchObject({ ok: true, mode: 'set', source: 'default', points: 1 });
    expect(await value()).toEqual([1.25]);
    await post('metrics', { mode: 'add', points: [p(0.5)] }, key, '', { 'idempotency-key': 'b1' });
    await post('metrics', { mode: 'add', points: [p(0.5)] }, key, '', { 'idempotency-key': 'b2' });
    expect(await value()).toEqual([2.25]);
    await post('metrics', { points: [p(4)] });
    expect(await value()).toEqual([4]);
  });

  test('add needs an Idempotency-Key: a retried batch is a no-op, a reused key with another body is refused', async () => {
    const at = iso(recent());
    const body = (value: number) => ({ mode: 'add', points: [{ metric: 'errors', at, value }] });
    const stored = async () => (await db.query<{ value: string }>(`SELECT sum(value)::text AS value FROM metric_points WHERE metric = 'errors'`)).rows[0]!.value;
    const missing = await post('metrics', body(2));
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toMatch(/needs an Idempotency-Key header/);
    expect((await post('metrics', body(2), key, '', { 'idempotency-key': 'has space' })).status).toBe(400);
    expect(await (await post('metrics', body(2), key, '', { 'idempotency-key': 'job-7:batch-1' })).json()).toMatchObject({ ok: true, points: 1 });
    const retry = await post('metrics', body(2), key, '', { 'idempotency-key': 'job-7:batch-1' });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ ok: true, points: 0, duplicate: true });
    const clash = await post('metrics', body(3), key, '', { 'idempotency-key': 'job-7:batch-1' });
    expect(clash.status).toBe(422);
    expect(await stored()).toBe('2.000000');
    // Keys are per site: another site may use the same key.
    const rows = await db.query(`SELECT site_id, idem_key FROM metric_batches`);
    expect(rows.rows).toEqual([{ site_id: 'app', idem_key: 'job-7:batch-1' }]);
  });

  test('values are exact decimals: repeated cents do not drift', async () => {
    const at = iso(recent());
    for (let i = 0; i < 10; i++) {
      await post('metrics', { mode: 'add', points: [{ metric: 'api_cost_usd', at, value: 0.1, dims: { model: 'm1', feature: 'chat' } }] }, key, '', { 'idempotency-key': `cents-${i}` });
    }
    const { rows } = await db.query<{ value: string }>(`SELECT value::text AS value FROM metric_points WHERE metric = 'api_cost_usd'`);
    expect(rows[0]!.value).toBe('1.000000');
    const r = await seriesReport(db, await app(), { metric: 'api_cost_usd', range: 'today' });
    expect(r.stat.value).toBe(1);
  });

  test('each producer source owns its partial; reads add sources up', async () => {
    const at = iso(recent());
    const send = (source: string, value: number) => post('metrics', { source, points: [{ metric: 'errors', at, value }] });
    await send('web-1', 4);
    await send('web-2', 6);
    await send('web-1', 5); // web-1 recomputes its own figure; web-2's stays.
    const r = await seriesReport(db, await app(), { metric: 'errors', range: 'today' });
    expect(r.stat.value).toBe(11);
    const sources = await db.query<{ source: string }>(`SELECT source FROM metric_sources WHERE metric = 'errors' ORDER BY source`);
    expect(sources.rows.map((x) => x.source)).toEqual(['web-1', 'web-2']);
    expect(r.metric.last_received_at).not.toBeNull();
  });

  test('a dimension without a value list is capped per bucket', async () => {
    const at = iso(Date.now());
    const pts = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ metric: 'api_cost_usd', at, value: 1, dims: { model: `m${from + i}`, feature: 'chat' } }));
    expect((await post('metrics', { points: pts(0, 400) })).status).toBe(200);
    const over = await post('metrics', { points: pts(400, 101) });
    expect(over.status).toBe(400);
    expect((await over.json()).error).toMatch(/more than 500 stored cells/);
    // Rewriting existing cells is always fine.
    expect((await post('metrics', { points: pts(0, 400) })).status).toBe(200);
  });

  test('signals: stored, listed newest first, and a key makes resends idempotent', async () => {
    expect((await post('signals', { kind: 'deploy_guard', severity: 'warn', fields: { step: 'held' }, key: 'canary-42', at: iso(Date.now() - H) })).status).toBe(200);
    await post('signals', { kind: 'deploy_guard', severity: 'critical', fields: { step: 'rolled_back' }, key: 'canary-42', at: iso(Date.now() - H) });
    await post('signals', { signals: [{ kind: 'cost_guard', fields: { what: 'reached' }, count: 3 }] });
    const res = await read('signals.list', { range: '7d' });
    expect(res.status).toBe(200);
    const { signals } = (await res.json()) as { signals: Array<{ kind: string; title: string; severity: string; label: string }> };
    expect(signals.map((s) => [s.kind, s.title, s.severity])).toEqual([['cost_guard', 'Daily cap reached', 'info'], ['deploy_guard', 'Canary rolled back', 'critical']]);
    expect(signals[1]!.label).toBe('Deploy guard');
    const only = await (await read('signals.list', { range: '7d', kinds: 'cost_guard' })).json();
    expect(only.signals).toHaveLength(1);
  });

  test('conditions: one record per key, opened and resolved by the host, re-opens counted', async () => {
    const t0 = Date.now() - 5 * H;
    const cond = (state: string, at: number, extra: Record<string, unknown> = {}) =>
      post('signals', { kind: 'cost_guard', key: 'daily-cap', state, at: iso(at), fields: { what: 'reached' }, severity: 'warn', ...extra });
    expect((await cond('open', t0)).status).toBe(200);
    await cond('open', t0 + H, { fields: { what: 'reached_again' } }); // still open: opened time kept
    const list = async () => (await (await read('signals.list', { range: '7d' })).json()) as { open: number; signals: Array<Record<string, unknown>> };
    let l = await list();
    expect(l.open).toBe(1);
    expect(l.signals).toEqual([expect.objectContaining({ key: null, state: 'open', at: iso(t0), resolved_at: null, reopens: 0, title: 'Daily cap reached again' })]);
    await post('signals', { kind: 'cost_guard', key: 'daily-cap', state: 'resolved', at: iso(t0 + 2 * H) });
    l = await list();
    expect(l.open).toBe(0);
    expect(l.signals[0]).toMatchObject({ state: 'resolved', at: iso(t0), resolved_at: iso(t0 + 2 * H), severity: 'warn', title: 'Daily cap reached again' });
    await cond('open', t0 + 3 * H);
    l = await list();
    expect(l.signals).toHaveLength(1);
    expect(l.signals[0]).toMatchObject({ state: 'open', at: iso(t0 + 3 * H), resolved_at: null, reopens: 1 });
    // An open condition shows in any range that it overlaps, even when it opened before the range.
    await db.query(`UPDATE signals SET at = $1`, [iso(Date.now() - 40 * D)]);
    expect((await list()).signals.map((s) => s.state)).toEqual(['open']);
    // Stateless markers are unchanged.
    await post('signals', { kind: 'deploy_guard', fields: { step: 'held' } });
    expect((await list()).signals.map((s) => s.state)).toEqual(['open', null]);
  });
});

/** Store points directly. k metrics default to one contributor per unit (`c` overrides). */
async function seed(points: Array<{ metric: string; at: number; value: number; dims?: Record<string, string>; c?: number; source?: string }>, site = 'app') {
  for (const p of points) {
    await db.query(
      `INSERT INTO metric_points (site_id, metric, bucket, dims_key, source, dims, value, contributors) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::int)`,
      [
        site,
        p.metric,
        iso(p.at),
        Object.entries(p.dims ?? {}).sort().map(([k, v]) => `${k}=${v}`).join('|'),
        p.source ?? 'default',
        JSON.stringify(p.dims ?? {}),
        p.value,
        p.c ?? (K_METRICS.has(p.metric) ? p.value : null),
      ],
    );
  }
}

/** Micro-units of a decimal (exact values, decimal.ts). */
const m = (x: number) => fromNumber(x);

describe('series and breakdown math', () => {
  const NOW = new Date(Date.UTC(2026, 11, 13, 15, 30));
  const day = (n: number) => Date.UTC(2026, 11, 13) - n * D;

  test('fold: sums add across buckets, gauges take last / avg / max and are never added across time', () => {
    const keys = ['a', 'b'];
    const cells: Cell[] = [
      { bucket: 1, v: '', value: m(10) },
      { bucket: 2, v: '', value: m(30) },
      { bucket: 3, v: '', value: m(5) },
    ];
    const keyOf = (b: number) => (b < 3 ? 'a' : 'b');
    const sum = fold({ kind: 'sum' }, cells, keys, keyOf, undefined, ['']);
    expect(sum.series.get('')).toEqual([m(40), m(5)]);
    // A sum display bucket without data is a gap too (missing is not zero); a range without data has no figure.
    expect(fold({ kind: 'sum' }, cells, ['a', 'b', 'c'], keyOf, undefined, ['']).series.get('')).toEqual([m(40), m(5), null]);
    expect(fold({ kind: 'sum' }, [], ['a'], keyOf, undefined, ['']).range.get('')).toBeNull();
    // avg is per display bucket with data.
    expect(fold({ kind: 'sum' }, cells, ['a', 'b', 'c'], keyOf, 'avg', ['']).range.get('')).toBe(m(22.5));
    expect(sum.range.get('')).toBe(m(45));
    expect(fold({ kind: 'sum' }, cells, keys, keyOf, 'avg', ['']).range.get('')).toBe(m(22.5));
    expect(fold({ kind: 'sum' }, cells, keys, keyOf, 'max', ['']).range.get('')).toBe(m(40));
    expect(fold({ kind: 'sum' }, cells, keys, keyOf, 'last', ['']).range.get('')).toBe(m(5));
    const last = fold({ kind: 'gauge' }, cells, keys, keyOf, undefined, ['']);
    expect(last.series.get('')).toEqual([m(30), m(5)]);
    expect(last.range.get('')).toBe(m(5));
    expect(fold({ kind: 'gauge' }, cells, keys, keyOf, 'avg', ['']).range.get('')).toBe(m(15));
    expect(fold({ kind: 'gauge' }, cells, keys, keyOf, 'max', ['']).series.get('')).toEqual([m(30), m(5)]);
    // A gauge display bucket without data is a gap, not a zero.
    expect(fold({ kind: 'gauge' }, cells, ['a', 'b', 'c'], (b) => (b < 3 ? 'a' : 'b'), undefined, ['']).series.get('')).toEqual([m(30), m(5), null]);
  });

  test('series over a 7-day range: sum per day, hourly grain folded into days, previous period aligned', async () => {
    await seed([
      { metric: 'errors', at: day(0) + 2 * H, value: 3 },
      { metric: 'errors', at: day(0) + 9 * H, value: 4 },
      { metric: 'errors', at: day(2) + H, value: 10 },
      { metric: 'errors', at: day(8), value: 6 }, // previous period
      { metric: 'errors', at: day(30), value: 1 }, // makes the previous period comparable
    ]);
    const r = await seriesReport(db, await app(), { metric: 'errors', range: '7d' }, NOW);
    expect(r.keys).toHaveLength(7);
    expect(r.keys.at(-1)).toBe('2026-12-13');
    // Days without any stored point are gaps (null), not zeros.
    expect(r.total).toEqual([null, null, null, null, 10, null, 7]);
    expect(r.stat).toEqual({ value: 17, previous: 6, value_exact: '17', previous_exact: '6' });
    expect(r.previous!.total).toEqual([null, null, null, null, null, 6, null]);
    const today = await seriesReport(db, await app(), { metric: 'errors', range: 'today' }, NOW);
    expect(today.hourly).toBe(true);
    expect(today.total.slice(0, 10)).toEqual([null, null, 3, null, null, null, null, null, null, 4]);
    // A producer that reports quiet hours sends 0: those read as 0.
    await seed([{ metric: 'errors', at: day(0) + 3 * H, value: 0 }]);
    expect((await seriesReport(db, await app(), { metric: 'errors', range: 'today' }, NOW)).total[3]).toBe(0);
    // Nothing at all in the range: the figure is unknown, not 0.
    await db.exec(`DELETE FROM metric_points`);
    expect((await seriesReport(db, await app(), { metric: 'errors', range: '7d' }, NOW)).stat.value).toBeNull();
  });

  test('a gauge by day: latest snapshot per bucket, latest for the range; agg=sum is refused', async () => {
    const roles = (n: number, member: number, admin: number) => [
      { metric: 'active_users', at: day(n), value: member, dims: { role: 'member' } },
      { metric: 'active_users', at: day(n), value: admin, dims: { role: 'admin' } },
    ];
    await seed([...roles(2, 100, 10), ...roles(1, 120, 12), ...roles(0, 90, 11)]);
    const r = await seriesReport(db, await app(), { metric: 'active_users', range: '7d', compare: false }, NOW);
    expect(r.total).toEqual([null, null, null, null, 110, 132, 101]);
    expect(r.stat.value).toBe(101);
    expect((await seriesReport(db, await app(), { metric: 'active_users', range: '7d', agg: 'max' }, NOW)).stat.value).toBe(132);
    expect((await seriesReport(db, await app(), { metric: 'active_users', range: '7d', agg: 'avg' }, NOW)).stat.value).toBeCloseTo(343 / 3);
    await expect(seriesReport(db, await app(), { metric: 'active_users', agg: 'sum' }, NOW)).rejects.toThrow(/never summed/);
    const b = await breakdownReport(db, await app(), { metric: 'active_users', by: 'role', range: '7d' }, NOW);
    expect(b.rows.map((x) => [x.value, x.current])).toEqual([['member', 90], ['admin', 11]]);
    expect(b.total).toBe(101);
  });

  test('sum series split by a dimension', async () => {
    await seed([
      { metric: 'api_cost_usd', at: day(1) + H, value: 2.5, dims: { model: 'm1', feature: 'chat' } },
      { metric: 'api_cost_usd', at: day(1) + 2 * H, value: 1.5, dims: { model: 'm2', feature: 'chat' } },
      { metric: 'api_cost_usd', at: day(0) + H, value: 4, dims: { model: 'm1', feature: 'search' } },
    ]);
    const r = await seriesReport(db, await app(), { metric: 'api_cost_usd', by: 'feature', range: '7d' }, NOW);
    expect(r.series.map((s) => [s.value, s.label, s.values.slice(-2)])).toEqual([
      // Equal totals (4 each) order by label.
      ['chat', 'Chat', [4, 0]],
      ['search', 'Search', [0, 4]],
    ]);
    expect(r.stat.value).toBe(8);
  });
});

describe('k-suppression', () => {
  // Counts where every unit is one contributor: contributors = values, groups add up.
  const counts = (values: number[], k: number) => {
    const s = suppress(values.map(BigInt), values, k, (hidden) => values.reduce((n, v, i) => n + (hidden[i] ? v : 0), 0));
    const n = (x: bigint | null) => (x === null ? null : Number(x));
    return { shown: s.shown.map(n), folded: n(s.folded), foldedCount: s.foldedCount, total: n(s.total) };
  };

  test('cells below k fold; a lone small cell pulls the next smallest in so totals cannot be subtracted', () => {
    expect(counts([100, 30, 8], 5)).toEqual({ shown: [100, 30, 8], folded: null, foldedCount: 0, total: 138 });
    // Without the rule, total 153 - 100 - 50 would reveal the 3. With it, 3 and 50 fold together.
    const s = counts([100, 3, 50], 5);
    expect(s).toEqual({ shown: [100, null, null], folded: 53, foldedCount: 2, total: 153 });
    expect(s.total! - (s.shown[0] ?? 0)).toBe(s.folded);
    // Two small cells that add up to k or more fold on their own.
    expect(counts([40, 2, 3], 5)).toEqual({ shown: [40, null, null], folded: 5, foldedCount: 2, total: 45 });
    // Two small cells below k together: the next smallest joins.
    expect(counts([40, 1, 2, 9], 5)).toEqual({ shown: [40, null, null, null], folded: 12, foldedCount: 3, total: 52 });
    // Everything small: nothing (not even the total) is published.
    expect(counts([1, 2], 5)).toEqual({ shown: [null, null], folded: null, foldedCount: 2, total: null });
    expect(counts([0, 0], 5).total).toBe(0);
    expect(counts([2, 1], 0).shown).toEqual([2, 1]);
  });

  test('contributors decide, not the value: a large amount from one person is hidden', () => {
    // Spend per team: $5,000 from 1 person, $900 from 10, $40 from 4 (k = 3).
    const values = [5000, 900, 40];
    const people = [1, 10, 4];
    const s = suppress(values.map(BigInt), people, 3, (hidden) => people.reduce((n, c, i) => n + (hidden[i] ? c : 0), 0));
    // The lone hidden cell pulls in the visible cell with the fewest people, so total - shown = the fold.
    expect(s).toEqual({ shown: [null, 900n, null], folded: 5040n, foldedCount: 2, total: 5940n });
    expect(s.total! - 900n).toBe(s.folded);
    expect(suppressOne(5000n, 1, 3)).toBeNull();
    expect(suppressOne(3n, 3, 3)).toBe(3n);
    expect(suppressOne(0n, 0, 3)).toBe(0n);
  });

  test('contributors are not added across time: the same person in many hours is still one person', () => {
    // Two hours, one contributor each, folded into one day: the day has at least 1 contributor, not 2.
    const f = fold({ kind: 'sum' }, [{ bucket: 1, v: '', value: 4n, c: 1 }, { bucket: 2, v: '', value: 6n, c: 1 }], ['d'], () => 'd', undefined, ['']);
    expect(f.series.get('')).toEqual([10n]);
    expect(f.seriesC.get('')).toEqual([1]);
    expect(f.rangeC.get('')).toBe(1);
    // Within one bucket, cells partition contributors, so they add up.
    const g = fold({ kind: 'sum' }, [{ bucket: 1, v: 'a', value: 4n, c: 2 }, { bucket: 1, v: 'b', value: 6n, c: 2 }], ['d'], () => 'd', undefined, ['a', 'b']);
    expect(g.groupC(['a', 'b'], g.grains)).toBe(4);
    // A gauge figure built from several snapshots counts the weakest snapshot.
    const h = fold({ kind: 'gauge' }, [{ bucket: 1, v: '', value: 50n, c: 50 }, { bucket: 2, v: '', value: 2n, c: 2 }], ['d'], () => 'd', 'avg', ['']);
    expect(h.rangeC.get('')).toBe(2);
  });

  test('through the API: breakdown and stacked series never show a cell below k, and the total minus the rows equals the fold', async () => {
    const NOW = new Date(Date.UTC(2026, 11, 13, 15));
    const d = Date.UTC(2026, 11, 12);
    await seed([
      { metric: 'signups', at: d, value: 40, dims: { plan: 'free' } },
      { metric: 'signups', at: d, value: 3, dims: { plan: 'business' } },
      { metric: 'signups', at: d, value: 12, dims: { plan: 'team' } },
    ]);
    const b = await breakdownReport(db, await app(), { metric: 'signups', by: 'plan', range: '7d' }, NOW);
    expect(b.rows.map((r) => [r.value, r.current])).toEqual([['free', 40]]);
    expect(b.folded).toEqual({ count: 2, value: 15, value_exact: '15' });
    expect(b.total).toBe(55);
    expect(b.total! - b.rows.reduce((a, r) => a + (r.current ?? 0), 0)).toBe(b.folded!.value);
    expect(JSON.stringify(b)).not.toMatch(/"current":3\b/);
    const s = await seriesReport(db, await app(), { metric: 'signups', by: 'plan', range: '7d' }, NOW);
    const col = s.keys.indexOf('2026-12-12');
    // Series withheld in every bucket are left out (their labels alone would name them).
    expect(s.series.map((x) => [x.value, x.values[col]])).toEqual([['free', 40], ['#fewer', 15]]);
    expect(s.suppressed).toBe(true);

    // A gauge snapshot below k is withheld; the admin JSON never carries it.
    await seed([{ metric: 'active_users', at: d, value: 2, dims: { role: 'owner' } }]);
    const res = await read('metrics.series', { metric: 'active_users', range: '7d' });
    const json = (await res.json()) as { total: Array<number | null>; stat: { value: number | null } };
    expect(json.total.filter((x) => x !== null)).toEqual([]);
    expect(json.stat.value).toBeNull();
  });
});

describe('contributors through the API', () => {
  const NOW = new Date(Date.UTC(2026, 11, 13, 15));
  const d = Date.UTC(2026, 11, 12);

  test('a breakdown of spend hides a team whose large amount comes from one person', async () => {
    await seed([
      { metric: 'spend_usd', at: d, value: 5000, c: 1, dims: { team: 'a' } },
      { metric: 'spend_usd', at: d, value: 900, c: 10, dims: { team: 'b' } },
      { metric: 'spend_usd', at: d, value: 40, c: 4, dims: { team: 'c' } },
    ]);
    const b = await breakdownReport(db, await app(), { metric: 'spend_usd', by: 'team', range: '7d', compare: false }, NOW);
    expect(b.rows.map((r) => [r.value, r.current])).toEqual([['b', 900]]);
    expect(b.folded).toEqual({ count: 2, value: 5040, value_exact: '5040' });
    expect(b.total).toBe(5940);
    expect(JSON.stringify(b)).not.toMatch(/5000/);
  });

  test('hours with one contributor each never add up to k across a day', async () => {
    // Three hours, one editor each (possibly the same person): the day stays hidden at k = 3.
    await seed([
      { metric: 'editors', at: d + 9 * H, value: 1, c: 1 },
      { metric: 'editors', at: d + 10 * H, value: 1, c: 1 },
      { metric: 'editors', at: d + 11 * H, value: 1, c: 1 },
    ]);
    const r = await seriesReport(db, await app(), { metric: 'editors', range: '7d', compare: false }, NOW);
    expect(r.total.filter((x) => x !== null)).toEqual([]);
    expect(r.stat.value).toBeNull();
    // A busy hour with 3 distinct editors publishes the day.
    await seed([{ metric: 'editors', at: d + 12 * H, value: 3, c: 3 }]);
    const r2 = await seriesReport(db, await app(), { metric: 'editors', range: '7d', compare: false }, NOW);
    expect(r2.total[r2.keys.indexOf('2026-12-12')]).toBe(6);
  });
});

describe('time zone pinning', () => {
  test('a metric keeps the zone it was defined in; days stay whole when the site zone changes', async () => {
    await createSite(db, { id: 'tz', hosts: ['tz.example'], settings: { timezone: 'America/New_York' } });
    const tzKey = await issueServerKey(db, 'tz');
    await defineMetrics(db, 'tz', { version: 1, metrics: { orders: { grain: 'day' }, pings: { grain: 'hour' } } });
    invalidateSites(db);
    let site = (await getSite(db, 'tz'))!;
    expect(registryOf(site).orders!.timezone).toBe('America/New_York');
    // Redefining keeps the pinned zone; changing zone or grain is refused.
    await updateSite(db, 'tz', { settings: { timezone: 'Pacific/Pago_Pago' } });
    await defineMetrics(db, 'tz', { version: 1, metrics: { orders: { grain: 'day', label: 'Orders' }, pings: { grain: 'hour' } } });
    invalidateSites(db);
    site = (await getSite(db, 'tz'))!;
    expect(registryOf(site).orders).toMatchObject({ label: 'Orders', timezone: 'America/New_York' });
    await expect(defineMetrics(db, 'tz', { version: 1, metrics: { orders: { grain: 'day', timezone: 'UTC' } } })).rejects.toThrow(/is America\/New_York and cannot change/);
    await expect(defineMetrics(db, 'tz', { version: 1, metrics: { orders: { grain: 'hour' } } })).rejects.toThrow(/grain: is day and cannot change/);
    // A new metric takes the site's current zone.
    await defineMetrics(db, 'tz', { version: 1, metrics: { orders: { grain: 'day' }, pings: { grain: 'hour' }, refunds: { grain: 'day' } } });
    invalidateSites(db);
    expect(registryOf((await getSite(db, 'tz'))!).refunds!.timezone).toBe('Pacific/Pago_Pago');

    // Ingest after the site zone changed still cuts days in New York.
    const at = Date.now() - H;
    const res = await post('metrics', { points: [{ metric: 'orders', at: iso(at), value: 7 }] }, tzKey);
    expect(res.status).toBe(200);
    const { rows } = await db.query<{ bucket: Date }>(`SELECT bucket FROM metric_points WHERE site_id = 'tz' AND metric = 'orders'`);
    expect(new Date(rows[0]!.bucket).getTime()).toBe(truncate(at, 'day', 'America/New_York'));
    await db.query(`DELETE FROM metric_points WHERE site_id = 'tz'`);

    // Reading: the New York day 2026-12-12 starts 05:00 UTC, which is still 2026-12-11 in Pago Pago.
    await seed([{ metric: 'orders', at: Date.UTC(2026, 11, 12, 5), value: 4 }], 'tz');
    const r = await seriesReport(db, (await getSite(db, 'tz'))!, { metric: 'orders', range: '7d', compare: false }, new Date(Date.UTC(2026, 11, 13, 15)));
    expect(r.tz).toBe('America/New_York');
    expect(r.metric.timezone).toBe('America/New_York');
    expect(r.total[r.keys.indexOf('2026-12-12')]).toBe(4);
    // Hourly metrics are re-bucketed into the site's current zone.
    await seed([{ metric: 'pings', at: Date.UTC(2026, 11, 12, 5), value: 2 }], 'tz');
    const h = await seriesReport(db, (await getSite(db, 'tz'))!, { metric: 'pings', range: '7d', compare: false }, new Date(Date.UTC(2026, 11, 13, 15)));
    expect(h.tz).toBe('Pacific/Pago_Pago');
    expect(h.total[h.keys.indexOf('2026-12-11')]).toBe(2);
  });
});

describe('versioned documents', () => {
  test('write: unknown fields fail loudly with their path, newer versions are refused, version is required', () => {
    expect(() => parseMetricsDoc({ version: 1, metrics: { x: { lable: 'X' } } }, 'write')).toThrow(/metrics\.metrics\.x\.lable: unknown field \(did you mean "label"\?\)/);
    expect(() => parseMetricsDoc({ version: 1, metircs: {} }, 'write')).toThrow(/metrics\.metircs: unknown field \(did you mean "metrics"\?\)/);
    expect(() => parseBoardsDoc({ version: 1, boards: [{ id: 'b', label: 'B', panels: [{ type: 'line', metirc: 'errors' }] }] }, 'write')).toThrow(/boards\.boards\[0\]\.panels\[0\]\.metirc: unknown field/);
    expect(() => parseBoardsDoc({ version: 1, boards: [{ id: 'b', label: 'B', panels: [{ type: 'heatmap' }] }] }, 'write')).toThrow(/type: must be one of/);
    expect(() => parseBoardsDoc({ version: 1, boards: [{ id: 'b', label: 'B', x: 0, panels: [{ type: 'signals' }] }] }, 'write')).toThrow(/boards\.boards\[0\]\.x: unknown field/);
    expect(() => parseBoardsDoc({ version: 2, boards: [] }, 'write')).toThrow(/version: 2 is newer than this Dossier understands/);
    expect(() => parseBoardsDoc({ boards: [] }, 'write')).toThrow(/boards\.version: is required/);
  });

  test('write: size and nesting are capped', () => {
    expect(() => parseMetricsDoc({ version: 1, metrics: {}, pad: 'x'.repeat(256 * 1024) }, 'read')).toThrow(/larger than 256 KiB/);
    expect(() => parseMetricsDoc(`{"version":1,"pad":"${'x'.repeat(256 * 1024)}"}`, 'write')).toThrow(/larger than 256 KiB/);
    let deep: unknown = 1;
    for (let i = 0; i < 9; i++) deep = { a: deep };
    expect(() => parseMetricsDoc({ version: 1, metrics: {}, future: deep }, 'read')).toThrow(/nests deeper than 8 levels/);
  });

  test('read: a newer writer’s fields, panels and version survive being read and re-saved by this version', async () => {
    const newer = {
      version: 2,
      layout: { density: 'compact' },
      boards: [{ id: 'usage', label: 'Usage', theme: 'night', panels: [{ type: 'stat', metric: 'errors', sparkline: true }, { type: 'heatmap', metric: 'errors', cells: 7 }] }],
    };
    await db.query(`UPDATE sites SET settings = jsonb_set(settings, '{boards}', $1::jsonb) WHERE id = 'app'`, [JSON.stringify(newer)]);
    const site = await app();
    expect(site.settings.boards).toMatchObject({ version: 2, layout: { density: 'compact' } });
    // An unrelated settings change re-saves every setting: nothing of the newer document is lost.
    await updateSite(db, 'app', { settings: { timezone: 'UTC' } });
    const { rows } = await db.query<{ boards: unknown }>(`SELECT settings->'boards' AS boards FROM sites WHERE id = 'app'`);
    expect(rows[0]!.boards).toEqual(newer);
    // The sites route lists the board; the boards route serves the unknown panel as is (the dashboard skips it).
    const boards = await (await read('boards')).json();
    expect(boards.version).toBe(2);
    expect(boards.boards[0].panels[1]).toEqual({ type: 'heatmap', metric: 'errors', cells: 7 });
    // Writing through the settings API is strict, like the CLI.
    await expect(updateSite(db, 'app', { settings: { boards: newer } })).rejects.toThrow(/newer than this Dossier understands/);
    await setBoards(db, 'app', {
      version: 1,
      boards: [{ id: 'usage', label: 'Usage', panels: [{ type: 'stat', metric: 'active_users' }, { type: 'stacked', metric: 'signups', by: 'plan' }, { type: 'signals' }] }],
    });
  });
});

describe('read routes and the module switch', () => {
  test('admin auth required; a site without the module answers 404 everywhere and shows no boards', async () => {
    expect((await read('metrics.registry', {}, { auth: false })).status).toBe(401);
    for (const route of ['metrics.registry', 'boards']) expect((await read(route)).status).toBe(200);
    expect((await read('metrics.series', { metric: 'errors' })).status).toBe(200);
    expect((await read('metrics.series', { metric: 'nope' })).status).toBe(404);
    expect((await read('metrics.breakdown', { metric: 'signups' })).status).toBe(400);
    expect((await read('metrics.breakdown', { metric: 'signups', by: 'country' })).status).toBe(400);
    for (const [route, params] of [
      ['metrics.registry', {}],
      ['metrics.series', { metric: 'errors' }],
      ['metrics.breakdown', { metric: 'signups', by: 'plan' }],
      ['signals.list', {}],
      ['boards', {}],
    ] as const) {
      expect((await read(route, params, { site: 'plain' })).status, route).toBe(404);
    }
    const sites = (await (await read('sites')).json()) as { sites: Array<{ id: string; boards: Array<{ id: string }> }> };
    expect(sites.sites.find((s) => s.id === 'plain')!.boards).toEqual([]);
    expect(sites.sites.find((s) => s.id === 'app')!.boards).toEqual([{ id: 'usage', label: 'Usage' }]);
    const boards = await (await read('boards')).json();
    expect(boards.boards[0].panels[1]).toEqual({ type: 'stacked', metric: 'signups', by: 'plan' });
  });

  test('the dashboard loads board code only when a board is opened', async () => {
    const { NEXT_ASSETS, NEXT_HTML } = await import('../src/generated/next-assets.js');
    const text = (name: string) => Buffer.from(NEXT_ASSETS[name]!.body, 'base64').toString('utf8');
    const entry = NEXT_HTML.match(/next_asset=(assets\/index-[^"']+\.js)/)![1]!;
    const lazy = Object.keys(NEXT_ASSETS).filter((n) => /^assets\/Boards-.*\.js$/.test(n));
    expect(lazy).toHaveLength(1);
    // The initial chunk only carries the tab list (from `sites`) and the lazy import.
    for (const marker of ['metrics.series', 'metrics.breakdown', 'signals.list', 'dossier-boards-css']) {
      expect(text(entry), marker).not.toContain(marker);
      expect(text(lazy[0]!), marker).toContain(marker);
    }
  });

  test('a site without the module makes no metric queries on the alert path', async () => {
    const plain = (await getSite(db, 'plain'))!;
    const calls: string[] = [];
    const spy = { ...db, query: (sql: string, params?: unknown[]) => (calls.push(sql), db.query(sql, params)) } as Db;
    const { metricMoments } = await import('../src/server/metrics/alerts.js');
    const triggers = [
      { type: 'metric' as const, metric: 'errors', op: 'above' as const, value: 1 },
      { type: 'metric_stale' as const, metric: 'errors', minutes: 60 },
      { type: 'signal' as const },
    ];
    expect(await metricMoments(spy, plain, triggers, Date.now())).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe('metric alert rules', () => {
  const ENV = { DOSSIER_ALERT_NTFY_URL: 'https://ntfy.example/topic' };
  const noFetch: FetchFn = async () => {
    throw new Error('no network in tests');
  };
  const NOW = Date.UTC(2026, 11, 13, 15, 10);
  const run = (now: number) => runAlerts(db, { now, env: ENV, fetch: noFetch, siteId: 'app', dashboard: 'https://dash.example/api/admin' });
  const deliveries = () => listDeliveries(db, 'app', { limit: 100 });

  test('spec validation', () => {
    const spec = (t: Record<string, unknown>) => () => parseSpec({ triggers: [{ type: 'metric', ...t }] });
    expect(spec({ metric: 'errors', op: 'over', value: 1 })).toThrow(SpecError);
    expect(spec({ metric: 'errors', op: 'above' })).toThrow(/value must be a number/);
    expect(spec({ metric: 'Errors', op: 'above', value: 1 })).toThrow(/metric must name/);
    expect(spec({ metric: 'errors', op: 'above', value: 1, severity: 'urgent' })).toThrow(/severity/);
    expect(parseSpec({ triggers: [{ type: 'metric', metric: 'errors', op: 'above', value: 1 }] }).triggers[0]).toMatchObject({ window_minutes: 60 });
  });

  test('fires above the threshold, once per window, then waits for the throttle; per-value subjects with by', async () => {
    await saveRule(db, 'app', {
      id: 'errs',
      shadow: true,
      spec: { triggers: [{ type: 'metric', metric: 'errors', op: 'above', value: 10, window_minutes: 60 }], actions: [{ id: 'ntfy', type: 'ntfy', url_env: 'DOSSIER_ALERT_NTFY_URL', detail: 'full' }], throttle_minutes: 120, hold_seconds: 0 },
    });
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    const hour = Date.UTC(2026, 11, 13, 15);
    await seed([{ metric: 'errors', at: hour, value: 4 }]);
    expect((await run(NOW)).sites[0]!.rules[0]!.messages).toBe(0);
    await db.query(`UPDATE metric_points SET value = 14`);
    expect((await run(NOW)).sites[0]!.rules[0]!.messages).toBe(1);
    const [d] = await deliveries();
    expect(d!.title).toMatch(/^Metric alert: Errors totals 14/);
    expect(d!.body).toContain('Errors totals 14 over the last 1 h, above 10');
    // Same window: deduped. Next window, still breaching: throttled (no message) until 120 min passed.
    expect((await run(NOW + 20 * 60_000)).sites[0]!.rules[0]!.messages).toBe(0);
    await seed([{ metric: 'errors', at: hour + H, value: 30 }]);
    const next = await run(NOW + H);
    expect(next.sites[0]!.rules[0]).toMatchObject({ messages: 0, throttled: 1 });
    await seed([{ metric: 'errors', at: hour + 2 * H + H, value: 30 }]);
    expect((await run(NOW + 3 * H)).sites[0]!.rules[0]!.messages).toBe(1);
    expect(await deliveries()).toHaveLength(2);
  });

  test('critical severity skips the throttle; below thresholds and gauge snapshots; cells below k never fire', async () => {
    await saveRule(db, 'app', {
      id: 'queue',
      shadow: true,
      spec: {
        triggers: [
          { type: 'metric', metric: 'queue_depth', op: 'above', value: 100, severity: 'critical' },
          { type: 'metric', metric: 'active_users', by: 'role', op: 'below', value: 50, window_minutes: 1440 },
        ],
        actions: [],
        throttle_minutes: 600,
        hold_seconds: 0,
      },
    });
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    await seed([
      { metric: 'queue_depth', at: Date.UTC(2026, 11, 13, 14), value: 500 },
      { metric: 'queue_depth', at: Date.UTC(2026, 11, 13, 15), value: 150 },
      { metric: 'active_users', at: Date.UTC(2026, 11, 13), value: 40, dims: { role: 'member' } },
      { metric: 'active_users', at: Date.UTC(2026, 11, 13), value: 3, dims: { role: 'owner' } },
      { metric: 'active_users', at: Date.UTC(2026, 11, 13), value: 70, dims: { role: 'admin' } },
    ]);
    await run(NOW);
    const first = await deliveries();
    // The owner cell (3 < k) never fires; guest is in the snapshot with 0 and is below.
    expect(first.map((d) => [d.subject, d.urgent]).sort()).toEqual([
      ['metric:active_users:guest', false], ['metric:active_users:member', false], ['metric:queue_depth', true],
    ]);
    expect(first.find((d) => d.subject === 'metric:queue_depth')!.body).toContain('Queue depth is 150, above 100');
    // An hour later: the daily window is the same period (deduped), the critical gauge fires again despite the throttle.
    await db.query(`DELETE FROM alert_deliveries`);
    await seed([{ metric: 'queue_depth', at: Date.UTC(2026, 11, 13, 16), value: 300 }]);
    await run(NOW + H);
    expect((await deliveries()).map((d) => d.subject)).toEqual(['metric:queue_depth']);
  });

  test('missing data: a below rule stays quiet, a stale rule fires once per silence', async () => {
    await saveRule(db, 'app', {
      id: 'quiet',
      shadow: true,
      spec: {
        triggers: [
          { type: 'metric', metric: 'errors', op: 'below', value: 5 },
          { type: 'metric_stale', metric: 'errors', minutes: 30, severity: 'critical' },
        ],
        actions: [],
        throttle_minutes: 60,
        hold_seconds: 0,
      },
    });
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    // No points and no producer yet: nothing is "below", and there is no silence to report.
    await run(NOW);
    expect(await deliveries()).toEqual([]);
    // The producer last reported two hours ago and the window is empty: stale fires, below still does not.
    await db.query(`INSERT INTO metric_sources (site_id, metric, source, last_received_at) VALUES ('app', 'errors', 'default', $1)`, [iso(NOW - 2 * H)]);
    await run(NOW);
    let d = await deliveries();
    expect(d.map((x) => [x.subject, x.urgent])).toEqual([['metric:errors:stale', true]]);
    expect(d[0]!.body).toContain('Errors has received no points for 2 h');
    await run(NOW + 10 * 60_000);
    expect(await deliveries()).toHaveLength(1);
    // A quiet hour reported as 0 is data: below fires on it.
    await seed([{ metric: 'errors', at: Date.UTC(2026, 11, 13, 15), value: 0 }]);
    await db.query(`UPDATE metric_sources SET last_received_at = $1`, [iso(NOW)]);
    await run(NOW + 15 * 60_000);
    d = await deliveries();
    expect(d.map((x) => x.subject).sort()).toEqual(['metric:errors', 'metric:errors:stale']);
    expect(d.find((x) => x.subject === 'metric:errors')!.body).toContain('Errors totals 0 over the last 1 h, below 5');
  });

  test('signal rules fire when a condition opens, once per opening; resolve is opt-in; severity filters', async () => {
    await saveRule(db, 'app', {
      id: 'guards',
      shadow: true,
      spec: { triggers: [{ type: 'signal', kinds: ['cost_guard'], severity: 'warn', resolve: true }], actions: [], throttle_minutes: 0, hold_seconds: 0 },
    });
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    const sig = (at: number, extra: Partial<SignalInput>): SignalInput => ({ at, kind: 'cost_guard', severity: 'warn', title: 'Daily cap reached', count: null, link: null, key: 'cap', state: 'open', ...extra });
    await storeSignals(db, 'app', [
      sig(NOW - 20 * 60_000, {}),
      sig(NOW - 20 * 60_000, { key: null, state: null, severity: 'info', title: 'Cache warmed' }), // below the rule's severity
      sig(NOW - 20 * 60_000, { kind: 'deploy_guard', key: 'canary', title: 'Canary held' }), // another kind
    ]);
    await run(NOW);
    let d = await deliveries();
    expect(d.map((x) => [x.subject, x.title])).toEqual([[`signal:cost_guard:${keyId('cap')}`, 'Signal: Cost guard: Daily cap reached opened']]);
    // The host repeats the open: same opening, no new message.
    await storeSignals(db, 'app', [sig(NOW - 15 * 60_000, {})]);
    await run(NOW + 60_000);
    expect(await deliveries()).toHaveLength(1);
    // Resolved, then re-opened: one message each.
    await storeSignals(db, 'app', [sig(NOW - 10 * 60_000, { state: 'resolved', title: null, severity: null })]);
    await run(NOW + 2 * 60_000);
    d = await deliveries();
    expect(d).toHaveLength(2);
    expect(d.some((x) => x.body.includes('Daily cap reached resolved'))).toBe(true);
    await storeSignals(db, 'app', [sig(NOW - 5 * 60_000, { severity: 'critical' })]);
    await run(NOW + 3 * 60_000);
    d = await deliveries();
    expect(d).toHaveLength(3);
    expect(d.filter((x) => x.urgent)).toHaveLength(1);
  });
});

// ---- Independent review of PR #5: one regression per finding ---------------------------------

/** Rank of a small matrix (Gaussian elimination; the systems here have small integer coefficients). */
function rank(rows: number[][]): number {
  const m = rows.map((r) => r.slice());
  const cols = m[0]?.length ?? 0;
  let r = 0;
  for (let c = 0; c < cols && r < m.length; c++) {
    let p = r;
    for (let i = r; i < m.length; i++) if (Math.abs(m[i]![c]!) > Math.abs(m[p]![c]!)) p = i;
    if (Math.abs(m[p]![c]!) < 1e-9) continue;
    [m[r], m[p]] = [m[p]!, m[r]!];
    for (let i = 0; i < m.length; i++) {
      if (i === r) continue;
      const f = m[i]![c]! / m[r]![c]!;
      for (let j = c; j < cols; j++) m[i]![j]! -= f * m[r]![j]!;
    }
    r++;
  }
  return r;
}

/**
 * Every linear relation one series response publishes about the stored cells x(value, bucket):
 * bucket totals, the range figure (agg sum), named category figures and each bucket's "fewer"
 * figure (the sum of the cells not shown in that bucket). No Other group in these scenarios.
 */
function published(res: Awaited<ReturnType<typeof seriesReport>>, values: string[]) {
  const n = res.keys.length;
  const at = (v: string, i: number) => values.indexOf(v) * n + i;
  const zero = () => new Array<number>(values.length * n).fill(0);
  const eqs: number[][] = [];
  const named = res.series.filter((s) => values.includes(s.value));
  res.keys.forEach((_, i) => {
    if (res.total[i] !== null) {
      const row = zero();
      for (const v of values) row[at(v, i)] = 1;
      eqs.push(row);
    }
    for (const s of named) {
      if (s.values[i] === null) continue;
      const row = zero();
      row[at(s.value, i)] = 1;
      eqs.push(row);
    }
    const fewer = res.series.find((s) => s.value === '#fewer')?.values[i];
    if (fewer !== null && fewer !== undefined) {
      const row = zero();
      for (const v of values) if (!named.some((s) => s.value === v && s.values[i] !== null)) row[at(v, i)] = 1;
      eqs.push(row);
    }
  });
  if (res.stat.value !== null) eqs.push(new Array<number>(values.length * n).fill(1));
  const determined = (target: number[]) => (eqs.length ? rank([...eqs, target]) === rank(eqs) : false);
  return {
    cell: (v: string, i: number) => {
      const t = zero();
      t[at(v, i)] = 1;
      return determined(t);
    },
    bucket: (i: number) => {
      const t = zero();
      for (const v of values) t[at(v, i)] = 1;
      return determined(t);
    },
  };
}

describe('review: k-suppression covers the whole response', () => {
  const NOW = new Date(Date.UTC(2026, 11, 13, 15));
  const day = (n: number) => Date.UTC(2026, 11, 13) - n * D;
  const dayKeyOf = (n: number) => new Date(day(n)).toISOString().slice(0, 10);
  const PLANS = ['free', 'team', 'business', 'trial'];

  test('a bucket hidden only to protect another cannot be rebuilt from its categories and the range total', async () => {
    // Day -2 has 2 contributors (hidden); day -1 (6, one category) is hidden as its complement, the
    // range total is published. Publishing day -1's categories would give day -2 = total - rest.
    await seed([
      { metric: 'signups', at: day(2), value: 2, dims: { plan: 'free' } },
      { metric: 'signups', at: day(1), value: 6, dims: { plan: 'team' } },
      { metric: 'signups', at: day(0), value: 30, dims: { plan: 'free' } },
      { metric: 'signups', at: day(0), value: 20, dims: { plan: 'team' } },
    ]);
    const res = await seriesReport(db, await app(), { metric: 'signups', by: 'plan', range: '7d', compare: false }, NOW);
    const i2 = res.keys.indexOf(dayKeyOf(2));
    const i1 = res.keys.indexOf(dayKeyOf(1));
    expect(res.total[i2]).toBeNull();
    expect(res.total[i1]).toBeNull();
    expect(res.series.every((s) => s.values[i1] === null)).toBe(true);
    const p = published(res, PLANS);
    expect(p.bucket(i2)).toBe(false);
    expect(p.cell('free', i2)).toBe(false);
  });

  test('a column whose small cells cannot be grouped hides its bucket total too', async () => {
    // Day -1: free 40 (40 people) and business 2 (2 people), nothing else: the 2 cannot be folded
    // with anything, so publishing the day total would reveal it.
    await seed([
      { metric: 'signups', at: day(1), value: 40, dims: { plan: 'free' } },
      { metric: 'signups', at: day(1), value: 2, dims: { plan: 'business' } },
      { metric: 'signups', at: day(0), value: 25, dims: { plan: 'free' } },
      { metric: 'signups', at: day(2), value: 30, dims: { plan: 'team' } },
    ]);
    const res = await seriesReport(db, await app(), { metric: 'signups', by: 'plan', range: '7d', compare: false }, NOW);
    const p = published(res, PLANS);
    const i1 = res.keys.indexOf(dayKeyOf(1));
    expect(p.cell('business', i1)).toBe(false);
    expect(p.cell('free', i1)).toBe(false);
    // The two withheld cells fold into one group that is large enough to show.
    expect(res.series.find((s) => s.value === '#fewer')!.values[i1]).toBe(42);
  });

  test('randomized: no figure below k is ever determined by one response', async () => {
    let state = 7;
    const r = () => (state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let round = 0; round < 40; round++) {
      await db.exec(`DELETE FROM metric_points`);
      const cells: Array<{ v: string; d: number; x: number }> = [];
      for (let d = 0; d < 4; d++) for (const v of PLANS.slice(0, 3)) if (r() < 0.7) cells.push({ v, d, x: 1 + Math.floor(r() * (r() < 0.5 ? 5 : 30)) });
      if (!cells.length) continue;
      await seed(cells.map((c) => ({ metric: 'signups', at: day(c.d), value: c.x, dims: { plan: c.v } })));
      const res = await seriesReport(db, await app(), { metric: 'signups', by: 'plan', range: '7d', compare: false }, NOW);
      const p = published(res, PLANS);
      for (const c of cells) {
        if (c.x < 5) expect(p.cell(c.v, res.keys.indexOf(dayKeyOf(c.d))), `round ${round}: ${c.v} on day -${c.d} (${c.x})`).toBe(false);
      }
      for (let d = 0; d < 4; d++) {
        const sum = cells.filter((c) => c.d === d).reduce((a, c) => a + c.x, 0);
        if (sum > 0 && sum < 5) expect(p.bucket(res.keys.indexOf(dayKeyOf(d))), `round ${round}: day -${d} (${sum})`).toBe(false);
      }
    }
  });

  test('a series withheld in every bucket is left out with its label', async () => {
    await seed([
      { metric: 'signups', at: day(1), value: 40, dims: { plan: 'free' } },
      { metric: 'signups', at: day(1), value: 2, dims: { plan: 'business' } },
      { metric: 'signups', at: day(1), value: 3, dims: { plan: 'trial' } },
    ]);
    const res = await seriesReport(db, await app(), { metric: 'signups', by: 'plan', range: '7d', compare: false }, NOW);
    expect(res.series.map((s) => s.value)).toEqual(['free', '#fewer']);
    expect(JSON.stringify(res.series)).not.toMatch(/Business|Trial|"business"|"trial"/);
  });
});

describe('review: internal group ids never collide with stored values', () => {
  test('a stored value "_other" is its own series, separate from the folded Other group', async () => {
    await createSite(db, { id: 'collide', hosts: ['collide.example'], settings: { timezone: 'UTC' } });
    const teams = ['_other', 'a', 'b', 'c', 'd', 'e', 'f', 'g'];
    await defineMetrics(db, 'collide', { version: 1, metrics: { tickets: { kind: 'sum', grain: 'day', k: 3, dims: { team: { values: teams } } } } });
    const d = Date.UTC(2026, 11, 12);
    const values: Record<string, number> = { _other: 50, a: 10, b: 10, c: 10, d: 10, e: 10, f: 10, g: 9 };
    await seed(teams.map((t) => ({ metric: 'tickets', at: d, value: values[t]!, c: values[t]!, dims: { team: t } })), 'collide');
    invalidateSites(db);
    const site = (await getSite(db, 'collide'))!;
    const now = new Date(Date.UTC(2026, 11, 13, 15));
    const res = await seriesReport(db, site, { metric: 'tickets', by: 'team', range: '7d', compare: false }, now);
    const col = res.keys.indexOf('2026-12-12');
    const byValue = Object.fromEntries(res.series.map((s) => [s.value, s.values[col]]));
    expect(byValue._other).toBe(50);
    expect(byValue['#other']).toBe(19); // f + g, the two smallest
    expect(res.series.filter((s) => s.value === '_other')).toHaveLength(1);
    expect(res.series.reduce((a, s) => a + (s.values[col] ?? 0), 0)).toBe(res.total[col]);
    const b = await breakdownReport(db, site, { metric: 'tickets', by: 'team', range: '7d', compare: false }, now);
    expect(b.rows.find((r) => r.value === '_other')!.current).toBe(50);
    expect(b.total).toBe(119);
  });
});

describe('review: identifiers in open fields', () => {
  test('a k-protected metric must list the values of each dimension', () => {
    expect(() => parseRegistry({ tickets: { k: 3, dims: { team: {} } } })).toThrow(/tickets\.dims\.team\.values: is required: tickets has k = 3/);
    expect(() => parseRegistry({ tickets: { k: 3, dims: { team: {} } } }, 'read')).toThrow(/is required/);
    expect(parseRegistry({ tickets: { k: 0, dims: { team: {} } } }).tickets!.dims.team).toEqual({});
  });

  test('signal title templates: typed fields, every placeholder declared and used', () => {
    const kinds = (k: unknown) => () => parseSignalKinds({ guard: k });
    expect(kinds({ title: 'Cap hit in {region}' })).toThrow(/\{region\} is not one of the kind's fields/);
    expect(kinds({ title: 'Cap hit', fields: { region: { values: ['eu'] } } })).toThrow(/fields\.region: is not used/);
    expect(kinds({ fields: { region: { values: ['eu'] } } })).toThrow(/title: is required when the kind has fields/);
    expect(kinds({ title: '{region}', fields: { region: {} } })).toThrow(/values: is required: a text field lists its values/);
    expect(kinds({ title: '{n}', fields: { n: { type: 'number', values: ['1'] } } })).toThrow(/a number field takes no values/);
    const ks = parseSignalKinds({ guard: { label: 'Guard', title: 'Cap hit in {region} ({n} jobs)', fields: { region: { values: ['eu', 'us'], labels: { eu: 'Europe' } }, n: { type: 'number' } } } });
    const ok = parseSignals({ kind: 'guard', fields: { region: 'eu', n: 1200 } }, ks, { templatesOnly: true });
    expect(ok.ok && ok.value[0]!.title).toBe('Cap hit in Europe (1,200 jobs)');
    expect(parseSignals({ kind: 'guard', title: 'free text' }, ks)).toMatchObject({ ok: false, error: expect.stringMatching(/builds its title from fields/) });
    expect(parseSignals({ kind: 'guard', fields: { region: 'mars', n: 1 } }, ks)).toMatchObject({ ok: false, error: 'fields.region must be one of eu, us' });
    expect(parseSignals({ kind: 'guard', fields: { region: 'eu' } }, ks)).toMatchObject({ ok: false, error: 'fields.n is required' });
    expect(parseSignals({ kind: 'guard', fields: { region: 'eu', n: 1, who: 'x' } }, ks)).toMatchObject({ ok: false, error: expect.stringMatching(/fields\.who is not a field/) });
    // Without a template, free titles only where no metric is k-protected.
    const plain = parseSignalKinds({ note: {} });
    expect(parseSignals({ kind: 'note', title: 'Anything' }, plain).ok).toBe(true);
    expect(parseSignals({ kind: 'note', title: 'Anything' }, plain, { templatesOnly: true })).toMatchObject({ ok: false, error: expect.stringMatching(/needs a title template/) });
    expect(parseSignals({ kind: 'note', key: 'k', state: 'resolved' }, plain, { templatesOnly: true }).ok).toBe(true);
  });

  test('over HTTP, a site with k metrics refuses free titles', async () => {
    const res = await post('signals', { kind: 'cost_guard', title: 'jane.doe@example.com exceeded the cap' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/builds its title from fields/);
    expect((await db.query(`SELECT 1 FROM signals`)).rows).toHaveLength(0);
  });
});

describe('review: exact money', () => {
  test('an add batch keeps micro-units through the merge, storage and reads', async () => {
    const at = iso(recent());
    const p = (value: number | string) => ({ metric: 'api_cost_usd', at, value, dims: { model: 'm1', feature: 'chat' } });
    const res = await post('metrics', { mode: 'add', points: [p(1e14), p('0.000001'), p(-1e14)] }, key, '', { 'idempotency-key': 'exact-1' });
    expect(res.status).toBe(200);
    const { rows } = await db.query<{ value: string }>(`SELECT value::text AS value FROM metric_points WHERE metric = 'api_cost_usd'`);
    expect(rows[0]!.value).toBe('0.000001');
    expect((await seriesReport(db, await app(), { metric: 'api_cost_usd', range: 'today' })).stat.value).toBe(0.000001);
  });

  test('alert thresholds compare exactly', async () => {
    const now = Date.UTC(2026, 11, 13, 15, 10);
    await db.query(`INSERT INTO metric_points (site_id, metric, bucket, dims_key, source, dims, value) VALUES ('app', 'errors', $1, '', 'default', '{}', '100000000000000.000001')`, [iso(Date.UTC(2026, 11, 13, 15))]);
    const triggers = (value: number) => parseSpec({ triggers: [{ type: 'metric', metric: 'errors', op: 'above', value }] }).triggers;
    expect(await metricMoments(db, await app(), triggers(1e14), now)).toHaveLength(1);
    expect(await metricMoments(db, await app(), triggers(1e14 + 0.5), now)).toHaveLength(0);
  });

  test('an add past NUMERIC(24,6) is a clear 422 and stores nothing, not even the key', async () => {
    const at = iso(recent());
    const points = Array.from({ length: 1000 }, () => ({ metric: 'errors', at, value: 1e15 }));
    const res = await post('metrics', { mode: 'add', points }, key, '', { 'idempotency-key': 'huge-1' });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatch(/value out of range/);
    expect((await db.query(`SELECT 1 FROM metric_points`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT 1 FROM metric_batches`)).rows).toHaveLength(0);
  });
});

describe('review: the cell cap and contributor sums', () => {
  const cells = (at: number, from: number, n: number) =>
    Array.from({ length: n }, (_, i) => ({ metric: 'api_cost_usd', bucket: at, dims: { feature: 'chat', model: `m${from + i}` }, key: `feature=chat|model=m${from + i}`, value: 1_000_000n, contributors: null }));

  test('cells are matched on their whole identity: a key stored in another bucket does not free a slot', async () => {
    const a = Date.UTC(2026, 11, 13, 10);
    const b = Date.UTC(2026, 11, 13, 11);
    await storeMetricPoints(db, 'app', { mode: 'set', source: 'default', points: cells(b, 0, 500) });
    // m0 exists in bucket b; writing it to bucket a must not make room for a new cell in b.
    await expect(storeMetricPoints(db, 'app', { mode: 'set', source: 'default', points: [...cells(a, 0, 1), ...cells(b, 500, 1)] })).rejects.toThrow(/more than 500 stored cells/);
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM metric_points WHERE bucket = $1`, [iso(b)]);
    expect(rows[0]!.n).toBe(500);
  });

  test('concurrent batches into one bucket cannot pass the cap together', async () => {
    const b = Date.UTC(2026, 11, 13, 11);
    await storeMetricPoints(db, 'app', { mode: 'set', source: 'default', points: cells(b, 0, 450) });
    const results = await Promise.allSettled([
      storeMetricPoints(db, 'app', { mode: 'set', source: 'default', points: cells(b, 1000, 40) }),
      storeMetricPoints(db, 'app', { mode: 'set', source: 'default', points: cells(b, 2000, 40) }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM metric_points`)).rows[0]!.n).toBe(490);
  });

  test('contributor sums beyond 2^31 read fine', async () => {
    const d = Date.UTC(2026, 11, 12);
    await seed(['free', 'team', 'business'].map((plan) => ({ metric: 'signups', at: d, value: 1_000_000_000, c: 1_000_000_000, dims: { plan } })));
    const r = await seriesReport(db, await app(), { metric: 'signups', range: '7d', compare: false }, new Date(Date.UTC(2026, 11, 13, 15)));
    expect(r.total[r.keys.indexOf('2026-12-12')]).toBe(3_000_000_000);
  });
});

describe('review: writes need transactions', () => {
  test('an adapter without Db.transaction is refused before anything is written', async () => {
    const plain: Db = { ...db, transaction: undefined };
    const point = { metric: 'errors', bucket: Date.UTC(2026, 11, 13, 10), dims: {}, key: '', value: 1_000_000n, contributors: null };
    await expect(storeMetricPoints(plain, 'app', { mode: 'add', source: 'default', points: [point] }, { key: 'k1', hash: 'h' })).rejects.toThrow(/need a database adapter with transactions/);
    await expect(storeSignals(plain, 'app', [{ at: Date.now(), kind: 'cost_guard', severity: 'warn', title: 'x', count: null, link: null, key: null, state: null }])).rejects.toThrow(/transactions/);
    expect((await db.query(`SELECT 1 FROM metric_batches UNION ALL SELECT 1 FROM metric_points UNION ALL SELECT 1 FROM signals`)).rows).toHaveLength(0);
  });
});

describe('review: buckets across offset changes', () => {
  test('writes: skipped midnight, 30-minute changes and repeated hours', () => {
    // Havana skips 00:00-01:00 on 2026-03-08: that day starts at 01:00 local (05:00 UTC).
    expect(iso(truncate(Date.UTC(2026, 2, 8, 17), 'day', 'America/Havana'))).toBe('2026-03-08T05:00:00.000Z');
    // The day of a repeated midnight hour starts at the first 00:00.
    expect(iso(truncate(Date.UTC(2026, 10, 1, 6, 30), 'day', 'America/Havana'))).toBe('2026-11-01T04:00:00.000Z');
    // Lord Howe springs from 02:00 to 02:30 (+10:30 to +11): local hour 02 starts at the change.
    expect(iso(truncate(Date.UTC(2026, 9, 3, 15, 45), 'hour', 'Australia/Lord_Howe'))).toBe('2026-10-03T15:30:00.000Z');
    expect(iso(truncate(Date.UTC(2026, 9, 3, 15, 20), 'hour', 'Australia/Lord_Howe'))).toBe('2026-10-03T14:30:00.000Z');
    // ... and falls back from 02:00 to 01:30: 01:30-02:00 happens twice, one bucket per offset.
    expect(iso(truncate(Date.UTC(2026, 3, 4, 14, 45), 'hour', 'Australia/Lord_Howe'))).toBe('2026-04-04T14:00:00.000Z');
    expect(iso(truncate(Date.UTC(2026, 3, 4, 15, 15), 'hour', 'Australia/Lord_Howe'))).toBe('2026-04-04T15:00:00.000Z');
    // A repeated whole hour (New York, 01:00-02:00 on 2026-11-01) is two buckets.
    expect(iso(truncate(Date.UTC(2026, 10, 1, 5, 30), 'hour', 'America/New_York'))).toBe('2026-11-01T05:00:00.000Z');
    expect(iso(truncate(Date.UTC(2026, 10, 1, 6, 30), 'hour', 'America/New_York'))).toBe('2026-11-01T06:00:00.000Z');
    // Every bucket is the first instant of its local hour or day.
    const localDay = (tz: string, t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(t);
    for (const [tz, start] of [['Australia/Lord_Howe', Date.UTC(2026, 9, 3, 10)], ['America/Havana', Date.UTC(2026, 2, 7, 20)], ['Australia/Lord_Howe', Date.UTC(2026, 3, 4, 10)]] as const) {
      for (let t = start; t < start + 12 * H; t += 7 * 60_000) {
        const b = truncate(t, 'hour', tz);
        expect(b <= t && truncate(b, 'hour', tz) === b && truncate(b - 1, 'hour', tz) !== b).toBe(true);
        const d = truncate(t, 'day', tz);
        expect(localDay(tz, d)).toBe(localDay(tz, t));
        expect(localDay(tz, d - 1)).not.toBe(localDay(tz, t));
      }
    }
  });

  test('reads: a 30-minute local hour keeps its data, and a skipped midnight keeps its day', async () => {
    await createSite(db, { id: 'lh', hosts: ['lh.example'], settings: { timezone: 'Australia/Lord_Howe' } });
    await defineMetrics(db, 'lh', { version: 1, metrics: { pings: { grain: 'hour' } } });
    const from = Date.UTC(2026, 9, 3, 13, 30); // 00:00 local, 2026-10-04
    const buckets = new Set<number>();
    for (let t = from; t < from + 23.5 * H; t += 15 * 60_000) buckets.add(truncate(t, 'hour', 'Australia/Lord_Howe'));
    expect(buckets.size).toBe(24);
    await seed([...buckets].map((b) => ({ metric: 'pings', at: b, value: 1 })), 'lh');
    invalidateSites(db);
    const r = await seriesReport(db, (await getSite(db, 'lh'))!, { metric: 'pings', range: 'today', compare: false }, new Date(from + 23.4 * H));
    expect(r.keys).toHaveLength(24);
    expect(r.keys).toContain('2026-10-04T02');
    expect(r.total.every((v) => v === 1)).toBe(true);

    await createSite(db, { id: 'hv', hosts: ['hv.example'], settings: { timezone: 'America/Havana' } });
    await defineMetrics(db, 'hv', { version: 1, metrics: { orders: { grain: 'day' } } });
    const at = (day: number) => truncate(Date.UTC(2026, 2, day, 17), 'day', 'America/Havana');
    await seed([{ metric: 'orders', at: at(7), value: 1 }, { metric: 'orders', at: at(8), value: 2 }, { metric: 'orders', at: at(9), value: 3 }], 'hv');
    invalidateSites(db);
    const d = await seriesReport(db, (await getSite(db, 'hv'))!, { metric: 'orders', range: '7d', compare: false }, new Date(Date.UTC(2026, 2, 9, 23)));
    expect(['2026-03-07', '2026-03-08', '2026-03-09'].map((k) => d.total[d.keys.indexOf(k)])).toEqual([1, 2, 3]);
  });
});

describe('review: every settings write keeps the module invariants', () => {
  test('a generic site update pins time zones and grains like dossier metrics define', async () => {
    await createSite(db, { id: 'gen', hosts: ['gen.example'], settings: { timezone: 'America/Chicago', metrics: { version: 1, metrics: { orders: { grain: 'day' } } } } });
    invalidateSites(db);
    expect(registryOf((await getSite(db, 'gen'))!).orders!.timezone).toBe('America/Chicago');
    await expect(updateSite(db, 'gen', { settings: { metrics: { version: 1, metrics: { orders: { grain: 'hour' } } } } })).rejects.toThrow(/grain: is day and cannot change/);
    await expect(updateSite(db, 'gen', { settings: { metrics: { version: 1, metrics: { orders: { grain: 'day', timezone: 'UTC' } } } } })).rejects.toThrow(/cannot change/);
    // Changing the site zone and rewriting the registry without a zone keeps the pinned one.
    await updateSite(db, 'gen', { settings: { timezone: 'UTC', metrics: { version: 1, metrics: { orders: { grain: 'day', label: 'Orders' } } } } });
    invalidateSites(db);
    expect(registryOf((await getSite(db, 'gen'))!).orders).toMatchObject({ label: 'Orders', timezone: 'America/Chicago' });
  });

  test('an unrelated update keeps a document this version cannot read, as stored', async () => {
    const newer = { version: 2, metrics: { orders: { unit: 'eur', grain: 'week' } }, layouts: { x: 1 } };
    await db.query(`UPDATE sites SET settings = jsonb_set(settings, '{metrics}', $1::jsonb) WHERE id = 'gen'`, [JSON.stringify(newer)]);
    invalidateSites(db);
    await updateSite(db, 'gen', { settings: { timezone: 'Europe/Berlin' } });
    const { rows } = await db.query<{ m: unknown }>(`SELECT settings->'metrics' AS m FROM sites WHERE id = 'gen'`);
    expect(rows[0]!.m).toEqual(newer);
  });
});

describe('review: metric alerts', () => {
  const NOW = Date.UTC(2026, 11, 13, 15, 10);
  const spec = (t: Record<string, unknown>) => parseSpec({ triggers: [{ type: 'metric', metric: 'errors', window_minutes: 120, ...t }] }).triggers;

  test('max and avg reduce over real grain buckets, never over the merged window', async () => {
    await seed([
      { metric: 'errors', at: Date.UTC(2026, 11, 13, 14), value: 8 },
      { metric: 'errors', at: Date.UTC(2026, 11, 13, 15), value: 9 },
    ]);
    expect(await metricMoments(db, await app(), spec({ op: 'above', value: 10, agg: 'max' }), NOW)).toHaveLength(0);
    expect(await metricMoments(db, await app(), spec({ op: 'above', value: 8.4, agg: 'avg' }), NOW)).toHaveLength(1);
    expect(await metricMoments(db, await app(), spec({ op: 'above', value: 8.6, agg: 'avg' }), NOW)).toHaveLength(0);
    const [sum] = await metricMoments(db, await app(), spec({ op: 'above', value: 10 }), NOW);
    expect(sum!.label).toContain('totals 17');
  });

  test('moments keep their time between evaluations, so a quiet interval and its maximum elapse', async () => {
    const run = (now: number) => runAlerts(db, { now, env: {}, fetch: (async () => new Response(null)) as unknown as FetchFn, siteId: 'app' });
    const quiet = { actions: [], throttle_minutes: 0, hold_seconds: 0, quiet_seconds: 3600, quiet_max_seconds: 1800 };
    await saveRule(db, 'app', { id: 'breach', shadow: true, spec: { triggers: spec({ op: 'above', value: 10 }), ...quiet } });
    await saveRule(db, 'app', { id: 'silence', shadow: true, spec: { triggers: [{ type: 'metric_stale', metric: 'errors', minutes: 60 }], ...quiet } });
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    await seed([{ metric: 'errors', at: Date.UTC(2026, 11, 13, 15), value: 30 }]);
    await db.query(`INSERT INTO metric_sources (site_id, metric, source, last_received_at) VALUES ('app', 'errors', 'default', $1)`, [iso(NOW - 3 * H)]);
    // Dated when the rule first observed them (not the bucket start), and the same on later passes:
    // still quiet after 20 minutes, sent once the 30-minute maximum has elapsed.
    await run(NOW);
    await run(NOW + 20 * 60_000);
    expect((await db.query(`SELECT 1 FROM alert_deliveries`)).rows).toHaveLength(0);
    await run(NOW + 40 * 60_000);
    const { rows } = await db.query<{ rule_id: string; at: Date | string }>(`SELECT rule_id, at FROM alert_moments ORDER BY rule_id`);
    expect(rows.map((r) => [r.rule_id, iso(new Date(r.at).getTime())])).toEqual([['breach', iso(NOW)], ['silence', iso(NOW)]]);
  });

  test('urgency comes from the rule that matched, not from another rule sharing the trigger', async () => {
    const trigger = { type: 'metric', metric: 'errors', op: 'above', value: 10, window_minutes: 60 };
    for (const [id, severity] of [['calm', 'warn'], ['loud', 'critical']] as const) {
      await saveRule(db, 'app', { id, shadow: true, spec: { triggers: [{ ...trigger, severity }], actions: [], throttle_minutes: 60, hold_seconds: 0 } });
    }
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    await seed([{ metric: 'errors', at: Date.UTC(2026, 11, 13, 15), value: 30 }]);
    await runAlerts(db, { now: NOW, env: {}, fetch: (async () => new Response(null)) as unknown as FetchFn, siteId: 'app' });
    const { rows } = await db.query<{ rule_id: string; urgent: boolean }>(`SELECT rule_id, urgent FROM alert_deliveries ORDER BY rule_id`);
    expect(rows.map((r) => [r.rule_id, r.urgent])).toEqual([['calm', false], ['loud', true]]);
  });

  test('every transition between two evaluations fires, over the whole rule window', async () => {
    const t0 = NOW - 3 * H;
    const cond = (state: 'open' | 'resolved', at: number): SignalInput => ({ at, kind: 'cost_guard', severity: 'warn', title: 'Daily cap reached', count: null, link: null, key: 'cap', state });
    await storeSignals(db, 'app', [cond('open', t0), cond('resolved', t0 + H), cond('open', t0 + 2 * H)]);
    const triggers = parseSpec({ triggers: [{ type: 'signal', resolve: true }] }).triggers;
    const keys = (await metricMoments(db, await app(), triggers, NOW)).map((m) => m.key.split(':').slice(2).join(':'));
    expect(keys).toEqual([`open:cost_guard:${keyId('cap')}:0`, `resolved:cost_guard:${keyId('cap')}:0`, `open:cost_guard:${keyId('cap')}:1`]);
    // A rule window longer than 48 hours reads that far back.
    await storeSignals(db, 'app', [{ at: NOW - 60 * H, kind: 'deploy_guard', severity: 'info', title: 'Canary held', count: null, link: null, key: null, state: null }]);
    const deploys = async (hours: number) => (await metricMoments(db, await app(), triggers, NOW, { windowHours: hours })).filter((m) => m.label.startsWith('Deploy guard'));
    expect(await deploys(48)).toHaveLength(0);
    expect(await deploys(96)).toHaveLength(1);
    // The log is append-only.
    await expect(db.query(`UPDATE signal_transitions SET title = 'changed'`)).rejects.toThrow(/immutable/);
  });
});

describe('review: CLI', () => {
  test('a flag without its value is refused before anything runs; boards clear works', async () => {
    await seed([{ metric: 'errors', at: Date.UTC(2026, 11, 13, 10), value: 1 }]);
    await expect(metricsCommand('metrics', ['delete', 'errors', '--site', 'app', '--before'], { db })).rejects.toThrow(/--before needs a value/);
    await expect(metricsCommand('signals', ['delete', '--site', 'app', '--kind'], { db })).rejects.toThrow(/--kind needs a value/);
    await expect(metricsCommand('signals', ['delete', '--site', 'app', '--kind', '--before', '2026-01-01'], { db })).rejects.toThrow(/--kind needs a value/);
    expect((await db.query(`SELECT 1 FROM metric_points`)).rows).toHaveLength(1);
    const log = console.log;
    console.log = () => {};
    try {
      await metricsCommand('boards', ['clear', '--site', 'app'], { db });
    } finally {
      console.log = log;
    }
    expect((await app()).settings.boards).toBeUndefined();
    await setBoards(db, 'app', {
      version: 1,
      boards: [{ id: 'usage', label: 'Usage', panels: [{ type: 'stat', metric: 'active_users' }, { type: 'stacked', metric: 'signups', by: 'plan' }, { type: 'signals' }] }],
    });
  });
});

describe('module switch: CLI', () => {
  test('defining metrics, signal kinds or boards on a site whose preset turns the module off is refused with the fix', async () => {
    if (!(await getSite(db, 'cli-shop'))) await createSite(db, { id: 'cli-shop', hosts: ['cli-shop.example'], settings: { preset: 'business' } });
    const error = console.error;
    const printed: string[] = [];
    console.error = (line: string) => printed.push(line);
    try {
      for (const group of ['metrics', 'signals', 'boards'] as const) {
        await metricsCommand(group, [group === 'boards' ? 'set' : 'define', '--site', 'cli-shop', '--file', 'missing.json'], { db });
      }
      expect(process.exitCode).toBe(1);
    } finally {
      console.error = error;
      process.exitCode = 0;
    }
    expect(printed).toHaveLength(3);
    for (const line of printed) expect(line).toMatch(/metrics module is off for site "cli-shop".*modules=\{"metrics":true\}/);
  });
});

describe('review: dashboard routes', () => {
  test('a board route mounts the boards module only for a site that has boards', () => {
    expect(boardRoute(undefined, { pending: true, boards: [] })).toBe('wait');
    expect(boardRoute(undefined, { pending: false, boards: [] })).toBe('fallback');
    expect(boardRoute('gone', { pending: false, boards: [] })).toBe('fallback');
    expect(boardRoute('gone', { pending: false, boards: [{ id: 'a' }, { id: 'b' }] })).toEqual({ id: 'a' });
    expect(boardRoute('b', { pending: false, boards: [{ id: 'a' }, { id: 'b' }] })).toEqual({ id: 'b' });
  });
});

// ---- Re-check of PR #5 at d6480e6: one regression per finding ---------------------------------

describe('re-check: migration 22 repairs a database that ran an earlier migration 21', () => {
  test('creates signal_transitions when missing and backfills it from signals, once', async () => {
    const old = await createPgliteDb();
    try {
      await migrate(old);
      // The database as an earlier build of migration 21 left it: no transition log, no migration 22.
      await old.exec(`DROP TABLE signal_transitions; DROP TABLE IF EXISTS metric_alert_seen; DROP FUNCTION dossier_immutable_signal_transition(); DELETE FROM dossier_migrations WHERE id = 22`);
      await createSite(old, { id: 'legacy', hosts: ['legacy.example'] });
      const t = Date.UTC(2026, 11, 10, 12);
      await old.query(
        `INSERT INTO signals (site_id, at, kind, severity, title, key, state, resolved_at, reopens) VALUES
           ('legacy', $1, 'deploy', 'info', 'Release 4.1', NULL, NULL, NULL, 0),
           ('legacy', $1, 'incident', 'critical', 'API unavailable', 'inc-1', 'open', NULL, 2),
           ('legacy', $1, 'guard', 'warn', 'Cap reached', 'cap', 'resolved', $2, 0)`,
        [iso(t), iso(t + H)],
      );
      expect(await migrate(old)).toEqual(['22_metrics-alert-state']);
      const rows = async () =>
        (await old.query<{ kind: string; state: string | null; at: Date | string; reopens: number }>(`SELECT kind, state, at, reopens FROM signal_transitions ORDER BY kind, at`)).rows.map((r) => [
          r.kind,
          r.state,
          iso(new Date(r.at).getTime()),
          r.reopens,
        ]);
      expect(await rows()).toEqual([
        ['deploy', null, iso(t), 0],
        ['guard', 'open', iso(t), 0],
        ['guard', 'resolved', iso(t + H), 0],
        ['incident', 'open', iso(t), 2],
      ]);
      // Signal writes work again, and the log stays append-only.
      await storeSignals(old, 'legacy', [{ at: t + 2 * H, kind: 'incident', severity: null, title: null, count: null, link: null, key: 'inc-1', state: 'resolved' }]);
      expect(await rows()).toHaveLength(5);
      await expect(old.query(`UPDATE signal_transitions SET title = 'x'`)).rejects.toThrow(/immutable/);
      // Re-running the statements (a database that already had the table) adds nothing.
      await old.exec(`DELETE FROM dossier_migrations WHERE id = 22`);
      expect(await migrate(old)).toEqual(['22_metrics-alert-state']);
      expect(await rows()).toHaveLength(5);
    } finally {
      await old.close();
    }
  });
});

describe('re-check: a resolve with no record never stores its key as text', () => {
  test('the title comes from the registry and the key stays out of lists and alerts', async () => {
    const res = await post('signals', { kind: 'cost_guard', key: 'jane.doe-example.com', state: 'resolved' });
    expect(res.status).toBe(200);
    const { rows } = await db.query<{ title: string }>(`SELECT title FROM signals UNION ALL SELECT title FROM signal_transitions`);
    expect(rows.map((r) => r.title)).toEqual(['Cost guard', 'Cost guard']);
    const list = await (await read('signals.list', { range: '7d' })).text();
    expect(list).not.toContain('jane');
    const triggers = parseSpec({ triggers: [{ type: 'signal', resolve: true }] }).triggers;
    const moments = await metricMoments(db, await app(), triggers, Date.now() + 60_000);
    expect(moments).toHaveLength(1);
    expect(JSON.stringify(moments)).not.toContain('jane');
    // A kind with a fixed template falls back to that template.
    const ks = parseSignalKinds({ guard: { label: 'Guard', title: 'Budget guard tripped' }, flex: { label: 'Flex', title: '{n} jobs', fields: { n: { type: 'number' } } } });
    const parsed = parseSignals({ signals: [{ kind: 'guard', key: 'k1', state: 'resolved' }, { kind: 'flex', key: 'k2', state: 'resolved' }] }, ks, { templatesOnly: true });
    expect(parsed.ok && parsed.value.map((s) => s.fallback)).toEqual(['Budget guard tripped', 'Flex']);
  });
});

describe('re-check: metric alert timing', () => {
  const NOW = Date.UTC(2026, 11, 13, 15, 10);
  const ruleSpec = (trigger: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ triggers: [trigger], actions: [], throttle_minutes: 0, hold_seconds: 0, ...extra });
  const runAt = (now: number) => runAlerts(db, { now, env: {}, fetch: (async () => new Response(null)) as unknown as FetchFn, siteId: 'app' });
  const delivered = async () => (await db.query<{ rule_id: string }>(`SELECT rule_id FROM alert_deliveries ORDER BY id`)).rows.map((r) => r.rule_id);

  test('a breach of a daily bucket that began at midnight fires for a rule with a short window', async () => {
    await saveRule(db, 'app', { id: 'daily', shadow: true, spec: ruleSpec({ type: 'metric', metric: 'signups', op: 'above', value: 40, window_minutes: 1440 }, { window_hours: 6, dedupe_days: 8 }) });
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    await seed([{ metric: 'signups', at: Date.UTC(2026, 11, 13), value: 30, dims: { plan: 'free' } }]);
    await runAt(NOW - 60_000);
    expect(await delivered()).toEqual([]);
    // Updated a minute ago, crossing the threshold: dated now, not at the bucket's midnight start.
    await db.query(`UPDATE metric_points SET value = 50, contributors = 50`);
    await runAt(NOW);
    expect(await delivered()).toEqual(['daily']);
    await runAt(NOW + 5 * 60_000);
    expect(await delivered()).toEqual(['daily']);
  });

  test('a silence still holding after evaluator downtime stays eligible, and fires once', async () => {
    await saveRule(db, 'app', { id: 'stale', shadow: true, spec: ruleSpec({ type: 'metric_stale', metric: 'errors', minutes: 60 }, { window_hours: 1, quiet_seconds: 0 }) });
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - 10 * D)]);
    await db.query(`INSERT INTO metric_sources (site_id, metric, source, last_received_at) VALUES ('app', 'errors', 'default', $1)`, [iso(NOW - 3 * D)]);
    // Observed two days ago by a pass that could not deliver (throttled), then the evaluator went down.
    await db.query(`INSERT INTO alert_subjects (site_id, rule_id, subject, last_at) VALUES ('app', 'stale', 'metric:errors:stale', $1)`, [iso(NOW - 2 * D)]);
    await db.query(`UPDATE alert_rules SET spec = jsonb_set(spec, '{throttle_minutes}', '60')`);
    await runAt(NOW - 2 * D + 60_000);
    expect(await delivered()).toEqual([]);
    await runAt(NOW);
    expect(await delivered()).toEqual(['stale']);
    await runAt(NOW + H);
    expect(await delivered()).toEqual(['stale']);
  });

  test('a dry run records no condition state', async () => {
    await saveRule(db, 'app', { id: 'dry', shadow: true, spec: ruleSpec({ type: 'metric', metric: 'errors', op: 'above', value: 10 }) });
    await seed([{ metric: 'errors', at: Date.UTC(2026, 11, 13, 15), value: 30 }]);
    const { testRule } = await import('../src/server/alerts/engine.js');
    const { deliveries } = await testRule(db, await app(), 'dry', { now: NOW, env: {} });
    expect(deliveries[0]!.title).toContain('Errors');
    expect((await db.query(`SELECT 1 FROM metric_alert_state`)).rows).toHaveLength(0);
  });
});

describe('re-check: thresholds and malformed rules', () => {
  const NOW = Date.UTC(2026, 11, 13, 15, 10);

  test('a threshold outside the metric value range is refused when the rule is saved', async () => {
    const trig = (value: number) => ({ triggers: [{ type: 'metric', metric: 'errors', op: 'above', value }], actions: [] });
    await expect(saveRule(db, 'app', { id: 'huge', spec: trig(1e21) })).rejects.toThrow(/triggers\[0\]\.value must be within ±1e15/);
    expect(() => parseSpec(trig(1e15))).not.toThrow();
  });

  test('a stored malformed rule is skipped; the site\'s other rules still evaluate', async () => {
    await saveRule(db, 'app', { id: 'good', shadow: true, spec: { triggers: [{ type: 'metric', metric: 'errors', op: 'above', value: 10 }], actions: [], throttle_minutes: 0, hold_seconds: 0 } });
    const bad = { triggers: [{ type: 'metric', metric: 'errors', op: 'above', value: 1e21 }], actions: [], throttle_minutes: 0, hold_seconds: 0 };
    await db.query(`INSERT INTO alert_rules (site_id, id, name, enabled, shadow, spec, position) VALUES ('app', 'bad', 'bad', true, true, $1::jsonb, 0)`, [JSON.stringify(bad)]);
    await db.query(`UPDATE alert_rules SET started_at = $1`, [iso(NOW - D)]);
    await seed([{ metric: 'errors', at: Date.UTC(2026, 11, 13, 15), value: 30 }]);
    const summary = await runAlerts(db, { now: NOW, env: {}, fetch: (async () => new Response(null)) as unknown as FetchFn, siteId: 'app' });
    expect(summary.sites[0]!.rules.map((r) => [r.rule, r.messages])).toEqual([['good', 1]]);
  });
});

describe('re-check: signal locks and keyed marker retries', () => {
  test('keyed locks are taken first, in sorted order, whatever the request order', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const spy: Db = {
      ...db,
      transaction: (fn) =>
        db.transaction!((tx) =>
          fn({ ...tx, query: ((sql: string, params: unknown[] = []) => (queries.push({ sql, params }), tx.query(sql, params))) as Db['query'] }),
        ),
    };
    const at = Date.UTC(2026, 11, 13, 12);
    const s = (kind: string, key: string | null, state: 'open' | null): SignalInput => ({ at, kind, severity: 'warn', title: 'Daily cap reached', count: null, link: null, key, state });
    await storeSignals(spy, 'app', [s('deploy_guard', 'zeta', null), s('cost_guard', 'beta', 'open'), s('deploy_guard', null, null), s('cost_guard', 'alpha', 'open'), s('cost_guard', 'beta', 'open')]);
    const locks = queries.map((q, i) => ({ i, q })).filter(({ q }) => q.sql.includes('pg_advisory_xact_lock'));
    expect(locks.map(({ q }) => q.params[0])).toEqual(['dossier-signals|app|cost_guard|alpha', 'dossier-signals|app|cost_guard|beta', 'dossier-signals|app|deploy_guard|zeta']);
    expect(locks.map(({ i }) => i)).toEqual([0, 1, 2]);
  });

  test('a keyed marker needs at, and an identical retry adds no transition or alert', async () => {
    const res = await post('signals', { kind: 'deploy_guard', key: 'release-42', fields: { step: 'held' } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/at is required with key/);
    const at = iso(Date.now() - 10 * 60_000);
    const body = { kind: 'deploy_guard', key: 'release-42', at, fields: { step: 'held' } };
    expect((await post('signals', body)).status).toBe(200);
    expect((await post('signals', body)).status).toBe(200);
    expect((await db.query(`SELECT 1 FROM signal_transitions`)).rows).toHaveLength(1);
    const triggers = parseSpec({ triggers: [{ type: 'signal' }] }).triggers;
    expect(await metricMoments(db, await app(), triggers, Date.now() + 60_000)).toHaveLength(1);
    // A changed marker (a new time) is a new occurrence.
    expect((await post('signals', { ...body, at: iso(Date.now() - 5 * 60_000) })).status).toBe(200);
    expect(await metricMoments(db, await app(), triggers, Date.now() + 60_000)).toHaveLength(2);
  });
});

describe('re-check: exact decimals in responses', () => {
  test('series and breakdown carry exact decimal strings next to the numbers', async () => {
    const at = iso(Date.UTC(2026, 11, 13, 10));
    await db.query(
      `INSERT INTO metric_points (site_id, metric, bucket, dims_key, source, dims, value) VALUES
         ('app', 'api_cost_usd', $1, 'feature=chat|model=m1', 'default', '{"feature":"chat","model":"m1"}', '123456789012.345678'),
         ('app', 'api_cost_usd', $1, 'feature=search|model=m1', 'default', '{"feature":"search","model":"m1"}', '0.000001')`,
      [at],
    );
    const now = new Date(Date.UTC(2026, 11, 13, 15));
    const s = await seriesReport(db, await app(), { metric: 'api_cost_usd', by: 'feature', range: '7d' }, now);
    const i = s.keys.indexOf('2026-12-13');
    expect(s.total_exact[i]).toBe('123456789012.345679');
    expect(s.stat.value_exact).toBe('123456789012.345679');
    expect(s.series.find((x) => x.value === 'search')!.values_exact[i]).toBe('0.000001');
    expect(s.series.find((x) => x.value === 'chat')!.values_exact[i]).toBe('123456789012.345678');
    const b = await breakdownReport(db, await app(), { metric: 'api_cost_usd', by: 'feature', range: '7d' }, now);
    expect(b.rows.map((r) => [r.value, r.current_exact])).toEqual([['chat', '123456789012.345678'], ['search', '0.000001']]);
    expect(b.total_exact).toBe('123456789012.345679');
  });
});

describe('re-check: CLI flags', () => {
  test('--flag=value works; unknown, misplaced and valueless flags are refused before the database opens', async () => {
    await seed([{ metric: 'errors', at: Date.UTC(2026, 11, 13, 10), value: 1 }, { metric: 'errors', at: Date.UTC(2026, 11, 13, 14), value: 2 }]);
    const refused = async (args: string[], re: RegExp, group: 'metrics' | 'signals' = 'metrics') => {
      // No database: a refusal that got as far as opening one would fail differently.
      await expect(metricsCommand(group, args, {})).rejects.toThrow(re);
    };
    await refused(['delete', 'errors', '--site', 'app', '--force'], /unknown flag --force/);
    await refused(['delete', 'errors', '--site=app', '--befor=2026-12-13'], /unknown flag --befor/);
    await refused(['delete', 'errors', '--site', 'app', '--kind', 'x'], /metrics delete does not take --kind/);
    await refused(['delete', 'errors', '--site', 'app', '--dry-run=yes'], /--dry-run takes no value/);
    await refused(['delete', 'errors', 'extra', '--site', 'app'], /unexpected argument "extra"/);
    await refused(['delete', '--site', 'app', '--before='], /--before needs a value/, 'signals');
    const log = console.log;
    console.log = () => {};
    try {
      await metricsCommand('metrics', ['delete', 'errors', '--site=app', '--before=2026-12-13T12:00:00Z'], { db });
    } finally {
      console.log = log;
    }
    expect((await db.query(`SELECT 1 FROM metric_points`)).rows).toHaveLength(1);
  });
});

describe('re-check: board names', () => {
  test('a board id or label equal to a built-in tab is refused on write, naming the tab', () => {
    const doc = (b: Record<string, unknown>) => ({ version: 1, boards: [{ id: 'ok', label: 'OK', panels: [{ type: 'signals' }], ...b }] });
    expect(() => parseBoardsDoc(doc({ id: 'visits' }), 'write')).toThrow(/boards\.boards\[0\]\.id: "visits" collides with the built-in "Visits" tab/);
    expect(() => parseBoardsDoc(doc({ label: 'AUDIENCE' }), 'write')).toThrow(/boards\.boards\[0\]\.label: "AUDIENCE" collides with the built-in "Audience" tab/);
    expect(() => parseBoardsDoc(doc({ label: ' engagement ' }), 'write')).toThrow(/built-in "Engagement" tab/);
    expect(() => parseBoardsDoc(doc({ id: 'inbox' }), 'write')).toThrow(/built-in "Inbox" tab/);
    expect(parseBoardsDoc(doc({ id: 'readers', label: 'Readers' }), 'write').boards[0]!.id).toBe('readers');
    // A stored document is still read (a newer or older writer's choice is not lost).
    expect(parseBoardsDoc(doc({ id: 'visits' }), 'read').boards[0]!.id).toBe('visits');
  });
});
