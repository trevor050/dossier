import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { DEMO_METRICS_SITE, seedMetricsDemo } from '../src/demo/metrics-seed.js';
import { parseBoardsDoc, parseMetricsFile } from '../src/server/metrics/registry.js';

const TOKEN = 'test-admin-token-0123456789';
let db: Db;
let admin: ReturnType<typeof createAdminHandler>;

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  await seedMetricsDemo(db);
  admin = createAdminHandler({ db });
}, 60_000);

afterAll(() => db.close());

async function read(route: string, params: Record<string, string | undefined> = {}) {
  const q = new URLSearchParams({ api: route, site: DEMO_METRICS_SITE });
  for (const [k, v] of Object.entries(params)) if (v) q.set(k, v);
  const res = await admin(new Request(`https://dossier.example/api/admin?${q}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
  return { status: res.status, body: (await res.json()) as any };
}

describe('metrics demo seed', () => {
  test('lists its boards on the site and serves every panel for every range', async () => {
    const sites = await read('sites');
    const site = sites.body.sites.find((s: { id: string }) => s.id === DEMO_METRICS_SITE);
    expect(site.boards.map((b: { id: string }) => b.id)).toEqual(['growth', 'reliability', 'costs']);
    const { body } = await read('boards');
    expect(body.version).toBe(1);
    for (const range of ['today', '7d', '30d', '90d', 'all']) {
      for (const board of body.boards) {
        for (const p of board.panels) {
          if (p.type === 'signals' || p.type === 'analytics') continue;
          const route = p.type === 'breakdown' ? 'metrics.breakdown' : 'metrics.series';
          const r = await read(route, { metric: p.metric, by: p.type === 'stat' ? undefined : p.by, agg: p.agg, range });
          expect(r.status, `${board.id}/${p.metric}/${range}`).toBe(200);
        }
      }
    }
    const signals = await read('signals.list', { range: '30d' });
    expect(signals.status).toBe(200);
    expect(signals.body.signals.some((s: { kind: string; severity: string }) => s.kind === 'incident' && s.severity === 'critical')).toBe(true);
    // Conditions: the failover opened and resolved; the cost guard re-opened and is open now.
    const conditions = signals.body.signals.filter((s: { state: string | null }) => s.state);
    // The demo site has k metrics, so producer keys are not returned (titles come from templates).
    expect(conditions.map((s: { key: string | null; kind: string; state: string; reopens: number }) => [s.kind, s.key, s.state, s.reopens])).toEqual([
      ['guard', null, 'open', 1],
      ['incident', null, 'resolved', 0],
    ]);
    expect(signals.body.open).toBe(1);
  });

  test('has data in the charts and folds small export formats', async () => {
    const signups = await read('metrics.series', { metric: 'signups', by: 'channel', range: '30d' });
    expect(signups.body.stat.value).toBeGreaterThan(500);
    expect(signups.body.series.length).toBeGreaterThanOrEqual(3);
    const exports = await read('metrics.breakdown', { metric: 'exports', by: 'format', range: '30d' });
    // Rare formats (one export a day at most, so at most one contributor a day) never show on their
    // own; complementary suppression may pull the next smallest format into the fold with them.
    const shown = exports.body.rows.map((r: { value: string }) => r.value);
    expect(shown.slice(0, 2)).toEqual(['pdf', 'docx']);
    expect(shown).not.toContain('epub');
    expect(shown).not.toContain('html');
    expect(exports.body.suppressed).toBe(true);
    expect(exports.body.folded.count).toBeGreaterThanOrEqual(1);
    // Every day of the demo has data: no gaps in a 30-day chart.
    expect(signups.body.total.every((v: number | null) => v !== null)).toBe(true);
    expect(signups.body.metric.last_received_at).not.toBeNull();
    // The storage job missed two days: gaps, not zeros.
    const storage = await read('metrics.series', { metric: 'storage_bytes', range: '30d' });
    expect(storage.body.missing.filter(Boolean)).toHaveLength(2);
    expect(storage.body.total.filter((v: number | null) => v === 0)).toEqual([]);
    const latency = await read('metrics.series', { metric: 'p95_latency_ms', agg: 'max', range: '30d' });
    expect(Math.max(...latency.body.total.filter((v: number | null) => v != null))).toBeGreaterThan(800);
  });
});

describe('example configs', () => {
  const dir = join(import.meta.dirname, '..', 'examples', 'metrics');
  for (const example of readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    test(`${example.name} validates`, () => {
      const file = (name: string) => JSON.parse(readFileSync(join(dir, example.name, name), 'utf8'));
      // Strict (write) parsing, as `dossier metrics define` and `dossier boards set` do.
      const { metrics, signal_kinds } = parseMetricsFile(file('metrics.json'));
      expect(Object.keys(metrics ?? {}).length).toBeGreaterThan(3);
      expect(parseBoardsDoc(file('boards.json'), 'write', metrics, signal_kinds ?? {}).boards.length).toBeGreaterThan(0);
    });
  }
});
