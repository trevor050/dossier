import { describe, expect, test } from 'vitest';
import { createPgDb, createPgliteDb, type Db } from '../../src/server/db.js';
import { migrate } from '../../src/server/migrations.js';
import { buildOutreachModel } from '../../src/server/outreach/model.js';
import { importSends } from '../../src/server/outreach/sends.js';
import { accounts, campaigns, hot, prospects } from '../../src/server/outreach/views.js';
import { createSite, getSite } from '../../src/server/sites.js';

/**
 * Attribution at scale: 300k stored events (about 43k sessions over 90 days, 400 sends).
 * Opt in: OUTREACH_BENCH=1 npx vitest run test/outreach/bench.test.ts
 * OUTREACH_BENCH_PG=postgres://... runs it on a real Postgres instead of PGlite.
 */
const run = Boolean(process.env.OUTREACH_BENCH);
const EVENTS = Number(process.env.OUTREACH_BENCH_EVENTS ?? 300_000);

describe.skipIf(!run)('outreach bench', () => {
  test(`model over ${EVENTS} events`, { timeout: 600_000 }, async () => {
    const db: Db = process.env.OUTREACH_BENCH_PG ? createPgDb(process.env.OUTREACH_BENCH_PG) : await createPgliteDb();
    try {
      if (process.env.OUTREACH_BENCH_PG) {
        await db.exec(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
      }
      await migrate(db);
      await createSite(db, {
        id: 'bench', hosts: ['bench.example'],
        settings: { sender_check_page: '/contacted', intent_pages: '/pricing=15,/contact=10,/services/*=5', campaign_pages: '/offer', home_region: 'US:NJ|New Jersey' },
      });
      const rows = ['email,name,org,campaign,arm,sender,towns,planned_at,sent_at'];
      for (let i = 0; i < 400; i++) {
        rows.push(`p${i}@org${i}.example,Person ${i},Township of Town${i},wave${i % 4},${i % 2 ? 'A' : 'B'},s${i % 3}@sender.example,Town${i},2026-09-01 09:00,${i % 10 ? '2026-09-01 09:05' : ''}`);
      }
      await importSends(db, 'bench', { filename: '2026-09-01-bench.csv', csv: rows.join('\n') });

      const sessions = Math.ceil(EVENTS / 7);
      const t0 = performance.now();
      await db.exec(`
        INSERT INTO visitors (vid, site_id) SELECT 'vbench' || g, 'bench' FROM generate_series(1, ${sessions}) g;
        INSERT INTO sessions (sid, vid, started_at, site_id, net_hash, link_id, ipinfo, geo, page, active_seconds, staff, is_bot)
        SELECT 'sbench' || g, 'vbench' || g, TIMESTAMPTZ '2026-09-02' + (g * INTERVAL '3 minutes'), 'bench', 'nh_' || (g % 9000),
               CASE WHEN g % 40 = 0 THEN (SELECT link_id FROM sends WHERE site_id = 'bench' ORDER BY id OFFSET (g / 40) % 400 LIMIT 1) END,
               jsonb_build_object('org', CASE g % 5 WHEN 0 THEN 'AS7922 Comcast Cable Communications, LLC' WHEN 1 THEN 'AS64' || (g % 700) || ' Township of Town' || (g % 700)
                                               WHEN 2 THEN 'AS21928 T-Mobile USA, Inc.' ELSE 'AS65' || (g % 1500) || ' Business ' || (g % 1500) || ' LLC' END),
               jsonb_build_object('city', 'Town' || (g % 900), 'region', 'NJ', 'country', 'US'),
               '/', (g % 300), g % 97 = 0, g % 53 = 0
          FROM generate_series(1, ${sessions}) g;
        INSERT INTO events (sid, vid, ts, type, data, site_id, page, source)
        SELECT 'sbench' || g, 'vbench' || g, TIMESTAMPTZ '2026-09-02' + (g * INTERVAL '3 minutes') + (k * INTERVAL '20 seconds'),
               CASE k WHEN 5 THEN 'form_start' WHEN 6 THEN 'chat' ELSE 'pageview' END,
               CASE k WHEN 6 THEN '{"event":"open"}'::jsonb
                      ELSE jsonb_build_object('path', (ARRAY['/', '/pricing', '/services/a', '/offer', '/contacted', '/contact', '/about'])[k + 1]) END,
               'bench', (ARRAY['/', '/pricing', '/services/a', '/offer', '/contacted', '/contact', '/about'])[k + 1], 'browser'
          FROM generate_series(1, ${sessions}) g, generate_series(0, 6) k
         WHERE (g * 7 + k) <= ${EVENTS};
      `);
      const seeded = performance.now() - t0;
      const { rows: n } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM events WHERE site_id = 'bench'`);
      const site = (await getSite(db, 'bench'))!;

      const runs: number[] = [];
      let model!: Awaited<ReturnType<typeof buildOutreachModel>>;
      for (let i = 0; i < 3; i++) {
        const t = performance.now();
        model = await buildOutreachModel({ db, site, now: Date.UTC(2026, 11, 1) });
        runs.push(Math.round(performance.now() - t));
      }
      const range = { from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 1) };
      const tv = performance.now();
      const p = prospects(model, range);
      const c = campaigns(model, range);
      const a = accounts(model, range);
      hot(model);
      const views = Math.round(performance.now() - tv);
      const heap = Math.round(process.memoryUsage().heapUsed / 1e6);
      console.log(JSON.stringify({ events: n[0]!.n, loaded: model.events, records: model.records.length, seededMs: Math.round(seeded), buildMs: runs, viewsMs: views, heapMB: heap,
        prospects: p.prospects.length, notCounted: p.not_counted.length, accounts: a.accounts.length, sent: c.totals.sent }));
      expect(model.records.length).toBeGreaterThan(0);
    } finally {
      await db.close();
    }
  });
});
