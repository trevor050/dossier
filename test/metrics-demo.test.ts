import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { DEMO_METRICS_SITE, seedMetricsDemo } from '../src/demo/metrics-seed.js';
import { splitMetricsFile } from '../src/server/metrics/config.js';
import { parseBoards, parseRegistry, parseSignalKinds } from '../src/server/metrics/registry.js';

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
  });

  test('has data in the charts and folds small export formats', async () => {
    const signups = await read('metrics.series', { metric: 'signups', by: 'channel', range: '30d' });
    expect(signups.body.stat.value).toBeGreaterThan(500);
    expect(signups.body.series.length).toBeGreaterThanOrEqual(3);
    const exports = await read('metrics.breakdown', { metric: 'exports', by: 'format', range: '30d' });
    expect(exports.body.rows.map((r: { value: string }) => r.value)).toEqual(['pdf', 'docx', 'markdown']);
    expect(exports.body.suppressed).toBe(true);
    expect(exports.body.folded.count).toBeGreaterThanOrEqual(1);
    const latency = await read('metrics.series', { metric: 'p95_latency_ms', agg: 'max', range: '30d' });
    expect(Math.max(...latency.body.total.filter((v: number | null) => v != null))).toBeGreaterThan(800);
  });
});

describe('example configs', () => {
  const dir = join(import.meta.dirname, '..', 'examples', 'metrics');
  for (const example of readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    test(`${example.name} validates`, () => {
      const file = (name: string) => JSON.parse(readFileSync(join(dir, example.name, name), 'utf8'));
      const { metrics, signal_kinds } = splitMetricsFile(file('metrics.json'));
      const registry = parseRegistry(metrics);
      const kinds = parseSignalKinds(signal_kinds ?? {});
      expect(Object.keys(registry).length).toBeGreaterThan(3);
      expect(parseBoards(file('boards.json'), registry, kinds).length).toBeGreaterThan(0);
    });
  }
});
