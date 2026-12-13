import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { listDeliveries, runAlerts, saveRule } from '../src/server/alerts/engine.js';
import type { FetchFn } from '../src/server/alerts/channels.js';
import { parseSpec, SpecError } from '../src/server/alerts/spec.js';
import { createCollectHandler } from '../src/server/collect.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { defineMetrics, setBoards } from '../src/server/metrics/config.js';
import { METRIC_LIMITS, parseMetricPoints, parseSignals } from '../src/server/metrics/ingest.js';
import { fold, suppress, truncate } from '../src/server/metrics/math.js';
import { breakdownReport, seriesReport } from '../src/server/metrics/read.js';
import { MetricConfigError, parseBoards, parseRegistry, type MetricRegistry } from '../src/server/metrics/registry.js';
import { createSite, getSite, invalidateSites, issueServerKey, type Site } from '../src/server/sites.js';

const TOKEN = 'test-admin-token-0123456789';
const H = 3_600_000;
const D = 86_400_000;

const REGISTRY = {
  api_cost_usd: { label: 'API spend', unit: 'usd', kind: 'sum', grain: 'hour', dims: { model: {}, feature: { values: ['chat', 'search', 'titles'] } } },
  active_users: { label: 'Active users', unit: 'count', kind: 'gauge', grain: 'day', dims: { role: { values: ['member', 'admin', 'guest', 'owner'] } }, k: 5 },
  signups: { label: 'Signups', unit: 'count', kind: 'sum', grain: 'day', dims: { plan: { values: ['free', 'team', 'business', 'trial'] } }, k: 5 },
  queue_depth: { label: 'Queue depth', unit: 'count', kind: 'gauge', grain: 'hour' },
  errors: { label: 'Errors', unit: 'count', kind: 'sum', grain: 'hour' },
};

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
  await defineMetrics(db, 'app', { metrics: REGISTRY, signal_kinds: { deploy_guard: { label: 'Deploy guard' }, cost_guard: { label: 'Cost guard' } } });
  await setBoards(db, 'app', [
    { id: 'usage', label: 'Usage', panels: [{ type: 'stat', metric: 'active_users' }, { type: 'stacked', metric: 'signups', by: 'plan' }, { type: 'signals' }] },
  ]);
});

afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`DELETE FROM metric_points; DELETE FROM signals; DELETE FROM alert_rules; DELETE FROM alert_moments; DELETE FROM alert_subjects; DELETE FROM alert_deliveries`);
});

async function app(): Promise<Site> {
  invalidateSites(db);
  return (await getSite(db, 'app'))!;
}

function post(kind: 'metrics' | 'signals', body: unknown, auth: string | null = key, extra = '') {
  return collect(
    new Request(`https://dossier.example/api/collect?kind=${kind}${extra}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );
}

function read(route: string, params: Record<string, string> = {}, opts: { site?: string; auth?: boolean } = {}) {
  const q = new URLSearchParams({ api: route, site: opts.site ?? 'app', ...params });
  return admin(new Request(`https://dossier.example/api/admin?${q}`, { headers: opts.auth === false ? {} : { authorization: `Bearer ${TOKEN}` } }));
}

const iso = (t: number) => new Date(t).toISOString();

describe('registry and boards', () => {
  test('rejects bad metric definitions with the path of the problem', () => {
    const bad = (m: unknown, re: RegExp) => expect(() => parseRegistry(m)).toThrow(re);
    bad({ 'Bad Name': {} }, /metrics\.Bad Name: metric names/);
    bad({ x: { unit: 'euros' } }, /metrics\.x\.unit: must be one of count, usd/);
    bad({ x: { kind: 'counter' } }, /metrics\.x\.kind/);
    bad({ x: { grain: 'minute' } }, /metrics\.x\.grain: must be one of hour, day/);
    bad({ x: { unit: 'usd', k: 5 } }, /k applies to count metrics only/);
    bad({ x: { k: 2.5 } }, /metrics\.x\.k: must be a whole number/);
    bad({ x: { dims: { a: {}, b: {}, c: {}, d: {}, e: {} } } }, /at most 4 dimensions/);
    bad({ x: { dims: { role: { values: ['Has Space'] } } } }, /values\[0\]/);
    bad('{not json', /not valid JSON/);
    expect(parseRegistry({ x: {} }).x).toEqual({ label: 'x', unit: 'count', kind: 'sum', grain: 'day', dims: {}, k: 0 });
  });

  test('boards are checked against the registry', () => {
    const reg = parseRegistry(REGISTRY);
    const bad = (panel: unknown, re: RegExp) => expect(() => parseBoards([{ id: 'b', label: 'B', panels: [panel] }], reg)).toThrow(re);
    bad({ type: 'line', metric: 'nope' }, /"nope" is not in the metric registry/);
    bad({ type: 'line', metric: 'signups', by: 'country' }, /"country" is not a dimension of signups \(dims: plan\)/);
    bad({ type: 'stacked', metric: 'signups' }, /a stacked panel needs "by"/);
    bad({ type: 'bar', metric: 'signups', by: 'plan' }, /use "stacked"/);
    bad({ type: 'stat', metric: 'active_users', agg: 'sum' }, /gauges are never summed across time/);
    bad({ type: 'stat', metric: 'errors', thresholds: { warn: 10, critical: 5 } }, /critical must be at least warn/);
    bad({ type: 'analytics', query: 'analytics.secret' }, /query: must be one of analytics.pulse, analytics.funnels/);
    bad({ type: 'analytics', query: 'analytics.pulse', block: 'everything' }, /block: must be one of activity/);
    bad({ type: 'signals', metric: 'errors' }, /metric: does not apply to signals panels/);
    expect(() => parseBoards([{ id: 'a', label: 'A', panels: [{ type: 'signals' }] }, { id: 'a', label: 'A2', panels: [{ type: 'signals' }] }])).toThrow(/duplicate board id/);
    const ok = parseBoards({ boards: [{ id: 'ok', label: 'OK', panels: [{ type: 'analytics', query: 'analytics.funnels' }] }] }, reg);
    expect(ok[0]!.panels[0]).toEqual({ type: 'analytics', query: 'analytics.funnels', block: 'funnel' });
  });

  test('boards set via the config API refuses panels that do not fit the registry', async () => {
    await expect(setBoards(db, 'app', [{ id: 'x', label: 'X', panels: [{ type: 'line', metric: 'unknown_metric' }] }])).rejects.toBeInstanceOf(MetricConfigError);
    // A registry change that breaks the stored boards is reported, not silently accepted.
    const r = await defineMetrics(db, 'app', { errors: REGISTRY.errors }, { dryRun: true });
    expect(r.warnings[0]).toMatch(/existing boards no longer validate: .*active_users/);
  });
});

describe('ingest validation', () => {
  const reg = parseRegistry(REGISTRY) as MetricRegistry;
  const now = Date.UTC(2026, 11, 13, 15, 30);
  const one = (p: Record<string, unknown>, mode?: string) => parseMetricPoints({ ...(mode ? { mode } : {}), points: [{ at: iso(now - H), value: 1, ...p }] }, reg, 'UTC', now);

  test('only registered metrics, dims and values; numbers finite; batches bounded', () => {
    expect(one({ metric: 'nope' })).toMatchObject({ ok: false, error: expect.stringMatching(/"nope" is not registered/) });
    expect(one({ metric: 'errors', dims: { host: 'x' } })).toMatchObject({ ok: false, error: expect.stringMatching(/dims.host is not a dimension of errors \(it has none\)/) });
    expect(one({ metric: 'signups', dims: {} })).toMatchObject({ ok: false, error: expect.stringMatching(/dims.plan is required/) });
    expect(one({ metric: 'signups', dims: { plan: 'enterprise' } })).toMatchObject({ ok: false, error: expect.stringMatching(/must be one of free, team/) });
    // Free text and ids never pass a dimension without a value list.
    for (const model of ['Some Model', 'user@example.com', 'x'.repeat(65), '']) {
      expect(one({ metric: 'api_cost_usd', dims: { model, feature: 'chat' } }).ok).toBe(false);
    }
    expect(one({ metric: 'api_cost_usd', dims: { model: 'm-1.5:fast', feature: 'chat' } }).ok).toBe(true);
    for (const value of [NaN, Infinity, -Infinity, '3', null, 1e16]) expect(one({ metric: 'errors', value }).ok).toBe(false);
    expect(one({ metric: 'signups', dims: { plan: 'free' }, value: -1 })).toMatchObject({ ok: false, error: expect.stringMatching(/must not be negative/) });
    expect(one({ metric: 'errors', at: iso(now + 10 * 60_000) })).toMatchObject({ ok: false, error: expect.stringMatching(/future/) });
    expect(one({ metric: 'errors', at: 'yesterday' }).ok).toBe(false);
    expect(one({ metric: 'errors' }, 'replace')).toMatchObject({ ok: false, error: 'mode must be "set" or "add"' });
    const many = Array.from({ length: METRIC_LIMITS.points + 1 }, () => ({ metric: 'errors', at: iso(now), value: 1 }));
    expect(parseMetricPoints({ points: many }, reg, 'UTC', now)).toMatchObject({ ok: false, error: expect.stringMatching(/at most 1000 points/) });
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
    const set = parseMetricPoints({ points: pts }, reg, 'UTC', t + H);
    const add = parseMetricPoints({ mode: 'add', points: pts }, reg, 'UTC', t + H);
    expect(set.ok && set.value.points.map((p) => p.value)).toEqual([5]);
    expect(add.ok && add.value.points.map((p) => p.value)).toEqual([7]);
  });

  test('signals: registered kinds, bounded host-written titles, http links', () => {
    const kinds = { deploy_guard: { label: 'Deploy guard' } };
    expect(parseSignals({ kind: 'other', severity: 'warn', title: 'x' }, kinds).ok).toBe(false);
    expect(parseSignals({ kind: 'deploy_guard', severity: 'loud', title: 'x' }, kinds).ok).toBe(false);
    expect(parseSignals({ kind: 'deploy_guard', title: 'x'.repeat(121) }, kinds)).toMatchObject({ ok: false, error: 'title must be at most 120 characters' });
    expect(parseSignals({ kind: 'deploy_guard', title: 'x', link: 'javascript:alert(1)' }, kinds).ok).toBe(false);
    const ok = parseSignals({ kind: 'deploy_guard', title: 'Rollback\n\tstarted', count: 2 }, kinds);
    expect(ok.ok && ok.value[0]).toMatchObject({ title: 'Rollback started', severity: 'info', count: 2 });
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
    expect((await post('signals', { kind: 'deploy_guard', title: 'x' }, plainKey)).status).toBe(404);
    expect((await post('metrics', 'x'.repeat(METRIC_LIMITS.bodyBytes + 10))).status).toBe(413);
    const bad = await post('metrics', { points: [{ metric: 'errors', at: iso(Date.now()), value: 'many' }] });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: 'points[0]: value must be a finite number' });
    // A rejected batch stores nothing, even its valid points.
    await post('metrics', { points: [{ metric: 'errors', at: iso(Date.now()), value: 1 }, { metric: 'nope', at: iso(Date.now()), value: 1 }] });
    expect((await db.query(`SELECT 1 FROM metric_points`)).rows).toHaveLength(0);
  });

  test('set is idempotent, add increments, and set replaces again', async () => {
    const at = iso(Date.now() - 30 * 60_000);
    const p = (value: number) => ({ metric: 'api_cost_usd', at, value, dims: { model: 'm1', feature: 'chat' } });
    const value = async () => (await db.query<{ value: number }>(`SELECT value FROM metric_points WHERE metric = 'api_cost_usd'`)).rows.map((r) => Number(r.value));
    expect((await post('metrics', { points: [p(1.25)] })).status).toBe(200);
    expect(await (await post('metrics', { mode: 'set', points: [p(1.25)] })).json()).toMatchObject({ ok: true, mode: 'set', points: 1 });
    expect(await value()).toEqual([1.25]);
    await post('metrics', { mode: 'add', points: [p(0.5)] });
    await post('metrics', { mode: 'add', points: [p(0.5)] });
    expect(await value()).toEqual([2.25]);
    await post('metrics', { points: [p(4)] });
    expect(await value()).toEqual([4]);
  });

  test('a dimension without a value list is capped per bucket', async () => {
    const at = iso(Date.now());
    const pts = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ metric: 'api_cost_usd', at, value: 1, dims: { model: `m${from + i}`, feature: 'chat' } }));
    expect((await post('metrics', { points: pts(0, 400) })).status).toBe(200);
    const over = await post('metrics', { points: pts(400, 101) });
    expect(over.status).toBe(400);
    expect((await over.json()).error).toMatch(/more than 500 dimension combinations/);
    // Rewriting existing cells is always fine.
    expect((await post('metrics', { points: pts(0, 400) })).status).toBe(200);
  });

  test('signals: stored, listed newest first, and a key makes resends idempotent', async () => {
    expect((await post('signals', { kind: 'deploy_guard', severity: 'warn', title: 'Canary held', key: 'canary-42', at: iso(Date.now() - H) })).status).toBe(200);
    await post('signals', { kind: 'deploy_guard', severity: 'critical', title: 'Canary rolled back', key: 'canary-42', at: iso(Date.now() - H) });
    await post('signals', { signals: [{ kind: 'cost_guard', title: 'Daily cap reached', count: 3 }] });
    const res = await read('signals.list', { range: '7d' });
    expect(res.status).toBe(200);
    const { signals } = (await res.json()) as { signals: Array<{ kind: string; title: string; severity: string; label: string }> };
    expect(signals.map((s) => [s.kind, s.title, s.severity])).toEqual([['cost_guard', 'Daily cap reached', 'info'], ['deploy_guard', 'Canary rolled back', 'critical']]);
    expect(signals[1]!.label).toBe('Deploy guard');
    const only = await (await read('signals.list', { range: '7d', kinds: 'cost_guard' })).json();
    expect(only.signals).toHaveLength(1);
  });
});

async function seed(points: Array<{ metric: string; at: number; value: number; dims?: Record<string, string> }>) {
  for (const p of points) {
    await db.query(`INSERT INTO metric_points (site_id, metric, bucket, dims_key, dims, value) VALUES ('app', $1, $2, $3, $4::jsonb, $5)`, [
      p.metric,
      iso(p.at),
      Object.entries(p.dims ?? {}).sort().map(([k, v]) => `${k}=${v}`).join('|'),
      JSON.stringify(p.dims ?? {}),
      p.value,
    ]);
  }
}

describe('series and breakdown math', () => {
  const NOW = new Date(Date.UTC(2026, 11, 13, 15, 30));
  const day = (n: number) => Date.UTC(2026, 11, 13) - n * D;

  test('fold: sums add across buckets, gauges take last / avg / max and are never added across time', () => {
    const keys = ['a', 'b'];
    const cells = [
      { bucket: 1, v: '', value: 10 },
      { bucket: 2, v: '', value: 30 },
      { bucket: 3, v: '', value: 5 },
    ];
    const keyOf = (b: number) => (b < 3 ? 'a' : 'b');
    const sum = fold({ kind: 'sum' }, cells, keys, keyOf, undefined, ['']);
    expect(sum.series.get('')).toEqual([40, 5]);
    expect(sum.range.get('')).toBe(45);
    expect(fold({ kind: 'sum' }, cells, keys, keyOf, 'avg', ['']).range.get('')).toBe(22.5);
    expect(fold({ kind: 'sum' }, cells, keys, keyOf, 'max', ['']).range.get('')).toBe(40);
    expect(fold({ kind: 'sum' }, cells, keys, keyOf, 'last', ['']).range.get('')).toBe(5);
    const last = fold({ kind: 'gauge' }, cells, keys, keyOf, undefined, ['']);
    expect(last.series.get('')).toEqual([30, 5]);
    expect(last.range.get('')).toBe(5);
    expect(fold({ kind: 'gauge' }, cells, keys, keyOf, 'avg', ['']).range.get('')).toBe(15);
    expect(fold({ kind: 'gauge' }, cells, keys, keyOf, 'max', ['']).series.get('')).toEqual([30, 5]);
    // A gauge display bucket without data is a gap, not a zero.
    expect(fold({ kind: 'gauge' }, cells, ['a', 'b', 'c'], (b) => (b < 3 ? 'a' : 'b'), undefined, ['']).series.get('')).toEqual([30, 5, null]);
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
    expect(r.total).toEqual([0, 0, 0, 0, 10, 0, 7]);
    expect(r.stat).toEqual({ value: 17, previous: 6 });
    expect(r.previous!.total).toEqual([0, 0, 0, 0, 0, 6, 0]);
    const today = await seriesReport(db, await app(), { metric: 'errors', range: 'today' }, NOW);
    expect(today.hourly).toBe(true);
    expect(today.total.slice(0, 10)).toEqual([0, 0, 3, 0, 0, 0, 0, 0, 0, 4]);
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
  test('cells below k fold; a lone small cell pulls the next smallest in so totals cannot be subtracted', () => {
    expect(suppress([100, 30, 8], 5)).toEqual({ shown: [100, 30, 8], folded: null, foldedCount: 0, total: 138 });
    // Without the rule, total 153 - 100 - 50 would reveal the 3. With it, 3 and 50 fold together.
    const s = suppress([100, 3, 50], 5);
    expect(s).toEqual({ shown: [100, null, null], folded: 53, foldedCount: 2, total: 153 });
    expect(s.total! - (s.shown[0] ?? 0)).toBe(s.folded);
    // Two small cells that add up to k or more fold on their own.
    expect(suppress([40, 2, 3], 5)).toEqual({ shown: [40, null, null], folded: 5, foldedCount: 2, total: 45 });
    // Two small cells below k together: the next smallest joins.
    expect(suppress([40, 1, 2, 9], 5)).toEqual({ shown: [40, null, null, null], folded: 12, foldedCount: 3, total: 52 });
    // Everything small: nothing (not even the total) is published.
    expect(suppress([1, 2], 5)).toEqual({ shown: [null, null], folded: null, foldedCount: 2, total: null });
    expect(suppress([0, 0], 5).total).toBe(0);
    expect(suppress([2, 1], 0).shown).toEqual([2, 1]);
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
    expect(b.folded).toEqual({ count: 2, value: 15 });
    expect(b.total).toBe(55);
    expect(b.total! - b.rows.reduce((a, r) => a + (r.current ?? 0), 0)).toBe(b.folded!.value);
    expect(JSON.stringify(b)).not.toMatch(/"current":3\b/);
    const s = await seriesReport(db, await app(), { metric: 'signups', by: 'plan', range: '7d' }, NOW);
    const col = s.keys.indexOf('2026-12-12');
    expect(s.series.map((x) => [x.value, x.values[col]])).toEqual([['free', 40], ['team', null], ['business', null], ['_fewer', 15]]);
    expect(s.suppressed).toBe(true);

    // A gauge snapshot below k is withheld; the admin JSON never carries it.
    await seed([{ metric: 'active_users', at: d, value: 2, dims: { role: 'owner' } }]);
    const res = await read('metrics.series', { metric: 'active_users', range: '7d' });
    const json = (await res.json()) as { total: Array<number | null>; stat: { value: number | null } };
    expect(json.total.filter((x) => x !== null)).toEqual([]);
    expect(json.stat.value).toBeNull();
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
    expect(await metricMoments(spy, plain, [{ type: 'metric', metric: 'errors', op: 'above', value: 1 }], Date.now())).toEqual([]);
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
});
