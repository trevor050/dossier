import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import type { FetchFn } from '../src/server/alerts/channels.js';
import { runAlerts, saveRule } from '../src/server/alerts/engine.js';
import { configKey, parseSpec } from '../src/server/alerts/spec.js';
import { createPgDb, createPgliteDb, type Db } from '../src/server/db.js';
import { defineMetrics } from '../src/server/metrics/config.js';
import { storeSignals, type SignalInput } from '../src/server/metrics/ingest.js';
import { migrate } from '../src/server/migrations.js';
import { issueReadToken } from '../src/server/read-token.js';
import { createSite } from '../src/server/sites.js';

/**
 * Regression tests for the final review of the metrics module, run on PGlite and, with
 * DOSSIER_TEST_PG, on real Postgres: metric condition episodes per rule, signal alert claims
 * stored by earlier builds, delayed keyed-marker retries, and stored titles on k-protected sites.
 * Registered by alerts.test.ts, so CI's postgres job runs the Postgres variants with its
 * `alerts.test.ts -t "Postgres"` step.
 */

const H = 3_600_000;
const D = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 15, 10);
const TOKEN = 'test-admin-token-0123456789';
const iso = (t: number) => new Date(t).toISOString();
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);
const noFetch = (async () => new Response(null)) as unknown as FetchFn;

const METRICS = { errors: { label: 'Errors', unit: 'count', kind: 'sum', grain: 'hour' } };
const FREE_KINDS = { incident: { label: 'Incident' }, deploy: { label: 'Deploy' } };
const TEMPLATE_KINDS = {
  cost_guard: { label: 'Cost guard', title: 'Daily cap {what}', fields: { what: { values: ['reached', 'reached_again'], labels: { reached_again: 'reached again' } } } },
  jobs: { label: 'Jobs', title: '{n} jobs failed', fields: { n: { type: 'number' } } },
};

for (const engine of ['PGlite', ...(process.env.DOSSIER_TEST_PG ? ['Postgres'] : [])]) {
  describe(`metric alert episodes and stored signal identities (${engine})`, () => {
    let db: Db;
    const prefix = `ep${Date.now().toString(36)}${engine === 'PGlite' ? 'l' : 'p'}`;
    let n = 0;

    beforeAll(async () => {
      process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
      db = engine === 'PGlite' ? await createPgliteDb() : createPgDb(process.env.DOSSIER_TEST_PG!);
      await migrate(db);
    });
    afterAll(() => db.close());

    async function site(opts: { k?: boolean } = {}): Promise<string> {
      const id = `${prefix}-${++n}`;
      await createSite(db, { id, hosts: [`${id}.example`], settings: { timezone: 'UTC' } });
      const metrics = opts.k ? { ...METRICS, editors: { label: 'Editors', unit: 'count', kind: 'sum', grain: 'hour', k: 3 } } : METRICS;
      await defineMetrics(db, id, { version: 1, metrics, signal_kinds: opts.k ? TEMPLATE_KINDS : FREE_KINDS });
      return id;
    }
    async function rule(siteId: string, id: string, trigger: Record<string, unknown>, extra: Record<string, unknown> = {}, startedAt: number | null = NOW - 10 * D) {
      await saveRule(db, siteId, { id, shadow: true, spec: { triggers: [trigger], actions: [], throttle_minutes: 0, hold_seconds: 0, ...extra } });
      if (startedAt !== null) await db.query(`UPDATE alert_rules SET started_at = $3 WHERE site_id = $1 AND id = $2`, [siteId, id, iso(startedAt)]);
    }
    const run = (siteId: string, now: number) => runAlerts(db, { now, env: {}, fetch: noFetch, siteId });
    const delivered = async (siteId: string) =>
      (await db.query<{ rule_id: string; body: string }>(`SELECT rule_id, body FROM alert_deliveries WHERE site_id = $1 ORDER BY id`, [siteId])).rows;
    const lastReceipt = (siteId: string, at: number) =>
      db.query(
        `INSERT INTO metric_sources (site_id, metric, source, last_received_at) VALUES ($1, 'errors', 'default', $2)
         ON CONFLICT (site_id, metric, source) DO UPDATE SET last_received_at = EXCLUDED.last_received_at`,
        [siteId, iso(at)],
      );

    test('a silence delivers once per rule across a four-day evaluator outage with a two-day dedupe, and again after new data', async () => {
      const s = await site();
      await rule(s, 'silence', { type: 'metric_stale', metric: 'errors', minutes: 60 }, { window_hours: 24, dedupe_days: 2 });
      await lastReceipt(s, NOW - 2 * H);
      await run(s, NOW);
      expect((await delivered(s)).map((d) => d.rule_id)).toEqual(['silence']);
      // The evaluator is down for four days; the handled record (two-day dedupe) is pruned meanwhile.
      await run(s, NOW + 4 * D);
      expect((await db.query(`SELECT 1 FROM alert_moments WHERE site_id = $1`, [s])).rows).toHaveLength(0);
      await run(s, NOW + 4 * D + 5 * 60_000);
      await run(s, NOW + 5 * D);
      expect(await delivered(s)).toHaveLength(1);
      // New data ends the silence; the next silence is a new episode and delivers.
      await lastReceipt(s, NOW + 5 * D + 10 * 60_000);
      await run(s, NOW + 5 * D + 20 * 60_000);
      expect(await delivered(s)).toHaveLength(1);
      await run(s, NOW + 5 * D + 2 * H);
      expect(await delivered(s)).toHaveLength(2);
    });

    test('a rule added for a silence another rule has observed for three days delivers', async () => {
      const s = await site();
      await rule(s, 'first', { type: 'metric_stale', metric: 'errors', minutes: 60 });
      await lastReceipt(s, NOW - 3 * D - 2 * H);
      for (const t of [NOW - 3 * D, NOW - D, NOW]) await run(s, t);
      expect((await delivered(s)).map((d) => d.rule_id)).toEqual(['first']);
      // A new rule (first evaluation, backfill pending) observes the silence itself.
      await rule(s, 'later', { type: 'metric_stale', metric: 'errors', minutes: 60, severity: 'critical' }, {}, null);
      await run(s, NOW + 60_000);
      await run(s, NOW + H);
      expect((await delivered(s)).map((d) => d.rule_id)).toEqual(['first', 'later']);
    });

    test('a rule added during a threshold breach another rule observed earlier in the window delivers', async () => {
      const s = await site();
      const breach = { type: 'metric', metric: 'errors', op: 'above', value: 10, window_minutes: 1440 };
      await rule(s, 'first', breach);
      await db.query(
        `INSERT INTO metric_points (site_id, metric, bucket, dims_key, source, dims, value) VALUES ($1, 'errors', $2, '', 'default', '{}'::jsonb, 30)`,
        [s, iso(Date.UTC(2026, 11, 13, 14))],
      );
      await run(s, NOW);
      await rule(s, 'later', { ...breach, severity: 'critical' }, {}, null);
      await run(s, NOW + 3 * H);
      await run(s, NOW + 4 * H);
      expect((await delivered(s)).map((d) => d.rule_id)).toEqual(['first', 'later']);
    });

    test('signal alerts handled under the pre-hash keys of an earlier build are not delivered again', async () => {
      const s = await site();
      const trigger = { type: 'signal', resolve: true };
      await rule(s, 'signals', trigger, {}, NOW - D);
      const sig = (x: Partial<SignalInput>): SignalInput => ({ at: NOW - 2 * H, kind: 'incident', severity: 'warn', title: 'Checkout errors', count: null, link: null, key: null, state: null, ...x });
      await storeSignals(db, s, [sig({ key: 'acct:7', state: 'open' }), sig({ at: NOW - H, kind: 'deploy', title: 'Release 9', key: 'release-9' })]);
      // As an earlier build claimed them: the producer key raw where the hash now is.
      const tag = short(configKey(parseSpec({ triggers: [trigger] }).triggers[0]!));
      await db.query(
        `INSERT INTO alert_moments (site_id, rule_id, key, at, how) VALUES ($1, 'signals', $2, $4, 'shadow'), ($1, 'signals', $3, $5, 'shadow')`,
        [s, `signal:${tag}:open:incident:acct:7:0`, `signal:${tag}:deploy:release-9:${NOW - H}`, iso(NOW - 2 * H), iso(NOW - H)],
      );
      await run(s, NOW);
      expect(await delivered(s)).toEqual([]);
      // What happens next still delivers.
      await storeSignals(db, s, [sig({ at: NOW + 60_000, key: 'acct:7', state: 'resolved', title: null, severity: null })]);
      await run(s, NOW + 2 * 60_000);
      const out = await delivered(s);
      expect(out).toHaveLength(1);
      expect(out[0]!.body).toContain('Incident: Checkout errors resolved');
    });

    test('a delayed retry of an older keyed marker keeps the newer title and adds no transition', async () => {
      const s = await site();
      const marker = (at: number, title: string): SignalInput => ({ at, kind: 'deploy', severity: 'info', title, count: null, link: null, key: 'release-9', state: null });
      await storeSignals(db, s, [marker(NOW - 2 * H, 'Canary held')]);
      await storeSignals(db, s, [marker(NOW - H, 'Canary rolled back')]);
      // The first request's retry arrives late.
      await storeSignals(db, s, [marker(NOW - 2 * H, 'Canary held')]);
      const shown = async () => (await db.query<{ title: string; at: Date | string }>(`SELECT title, at FROM signals WHERE site_id = $1`, [s])).rows.map((r) => [r.title, iso(new Date(r.at).getTime())]);
      const transitions = async () => (await db.query<{ title: string }>(`SELECT title FROM signal_transitions WHERE site_id = $1 ORDER BY at`, [s])).rows.map((r) => r.title);
      expect(await shown()).toEqual([['Canary rolled back', iso(NOW - H)]]);
      expect(await transitions()).toEqual(['Canary held', 'Canary rolled back']);
      // An older occurrence not seen before is logged (alerts see it) but does not replace the marker.
      await storeSignals(db, s, [marker(NOW - 3 * H, 'Canary started')]);
      await storeSignals(db, s, [marker(NOW - 3 * H, 'Canary started')]);
      expect(await shown()).toEqual([['Canary rolled back', iso(NOW - H)]]);
      expect(await transitions()).toEqual(['Canary started', 'Canary held', 'Canary rolled back']);
    });

    test('titles stored by earlier builds are replaced by the kind label in signals.list and alerts on k-protected sites', async () => {
      const s = await site({ k: true });
      const now = Date.now();
      // Rows as earlier builds left them (migration 22 copied their titles into the log): a resolve
      // titled with its producer key, beside titles the registry writes.
      const rows: Array<[string, string, string | null, string | null]> = [
        ['cost_guard', 'jane.doe-example.com', 'jane.doe-example.com', 'resolved'],
        ['cost_guard', 'Daily cap reached again', 'cap-2', 'open'],
        ['jobs', '1,234.5 jobs failed', null, null],
        ['jobs', 'Cost guard', null, null],
      ];
      for (const [i, [kind, title, key, state]] of rows.entries()) {
        const at = iso(now - (4 - i) * 60_000);
        const { rows: ids } = await db.query<{ id: number }>(
          `INSERT INTO signals (site_id, at, kind, severity, title, key, state, resolved_at) VALUES ($1, $2, $3, 'warn', $4, $5, $6, CASE WHEN $6 = 'resolved' THEN $2::timestamptz END) RETURNING id`,
          [s, at, kind, title, key, state],
        );
        await db.query(`INSERT INTO signal_transitions (site_id, signal_id, kind, key, state, at, severity, title) VALUES ($1, $2, $3, $4, $5, $6, 'warn', $7)`, [s, ids[0]!.id, kind, key, state, at, title]);
      }
      const admin = createAdminHandler({ db });
      const reader = await issueReadToken(db, s, 'embed host');
      for (const auth of [TOKEN, reader]) {
        const res = await admin(new Request(`https://dossier.example/api/admin?api=signals.list&site=${s}&range=7d`, { headers: { authorization: `Bearer ${auth}` } }));
        expect(res.status).toBe(200);
        const body = (await res.json()) as { signals: Array<{ kind: string; title: string; key: string | null }> };
        expect(body.signals.map((x) => [x.kind, x.title]).sort()).toEqual([
          ['cost_guard', 'Cost guard'],
          ['cost_guard', 'Daily cap reached again'],
          ['jobs', '1,234.5 jobs failed'],
          ['jobs', 'Jobs'],
        ]);
        expect(JSON.stringify(body)).not.toContain('jane');
      }
      await rule(s, 'signals', { type: 'signal', resolve: true }, {}, now - D);
      await run(s, now);
      const bodies = (await delivered(s)).map((d) => d.body).join('\n');
      expect(bodies).toContain('Cost guard: Cost guard resolved');
      expect(bodies).toContain('Jobs: 1,234.5 jobs failed');
      expect(bodies).not.toContain('jane');
    });
  });
}
