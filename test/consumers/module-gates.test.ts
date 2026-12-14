// Module gates on shared paths: alert retries and detection, Today's tasks, the recorder asset,
// per-site dashboard flags and the beacon-log importer.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAdminHandler } from '../../src/server/admin/handler.js';
import { runAlerts, saveRule } from '../../src/server/alerts/engine.js';
import { createSite, updateSite } from '../../src/server/sites.js';
import { importBeaconLog } from '../../src/import/beacon-log.js';
import { getSettings, pruneExpired } from '../../src/server/retention.js';
import { ADMIN_TOKEN, startConsumer, type Harness } from './harness.js';
import { businessSite, personalSite } from './fixtures.js';

const OUTREACH = /\b(sends|send_manifest_rows|prospect_events)\b/i;
const REPLAY = /\breplay_events\b/i;
const TASKS = /\btask_state\b/i;
const INBOX = /\b(messages|message_threads)\b/i;

/** A recent session (kept by retention) with a replay chunk past every retention window. */
async function oldReplay(h: Harness, siteId: string, sid: string) {
  await h.db.query(`INSERT INTO visitors (vid, site_id) VALUES ($1, $2)`, [`v-${sid}`, siteId]);
  await h.db.query(`INSERT INTO sessions (sid, vid, started_at, page, site_id) VALUES ($1, $2, NOW(), '/', $3)`, [sid, `v-${sid}`, siteId]);
  await h.db.query(
    `INSERT INTO replay_events (sid, vid, chunk_seq, events, bytes, site_id, ts) VALUES ($1, $2, 0, '[]'::jsonb, 2, $3, NOW() - interval '400 days')`,
    [sid, `v-${sid}`, siteId],
  );
}

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('module gates on shared paths', () => {
  it('sends no alert retries for a site whose alerts module was turned off', async () => {
    h = await startConsumer(businessSite);
    await saveRule(h.db, h.site.id, {
      id: 'retry',
      shadow: false,
      spec: { triggers: [{ type: 'inbox_form' }], actions: [{ id: 'd', type: 'discord', url_env: 'DOSSIER_ALERT_DISCORD_URL' }] },
    });
    await h.db.query(
      `INSERT INTO alert_deliveries (site_id, rule_id, delivery_group, title, body, channel, channel_type, payload, mode, status, next_attempt_at)
       VALUES ($1, 'retry', 'gate-test', 'title', 'body', 'd', 'discord', $2::jsonb, 'live', 'failed', NOW() - interval '1 minute')`,
      [h.site.id, JSON.stringify({ type: 'discord', detail: 'full', done: 0, bodies: [{ content: 'example' }] })],
    );
    await updateSite(h.db, h.site.id, { settings: { modules: { alerts: false } } });
    // Another site keeps alerts on, so the pass itself runs.
    await createSite(h.db, { id: 'other-shop', hosts: ['other-shop.example'], settings: { preset: 'business' } });
    const fetch = vi.fn(async () => ({ ok: true, status: 204, headers: { get: () => null }, text: async () => '' }));
    const result = await runAlerts(h.db, { mode: 'on', fetch, env: { DOSSIER_ALERT_DISCORD_URL: 'https://notify.example/hook' } });
    expect({ retried: result.retried, sent: fetch.mock.calls.length }).toEqual({ retried: 0, sent: 0 });
  });

  it('alert detection reads no outreach or inbox table when those modules are off', async () => {
    h = await startConsumer(personalSite);
    await updateSite(h.db, h.site.id, { settings: { modules: { alerts: true } } });
    await saveRule(h.db, h.site.id, { id: 'intent', spec: { triggers: [{ type: 'intent' }, { type: 'inbox_form' }], actions: [] } });
    h.queries.length = 0;
    await runAlerts(h.db, { siteId: h.site.id, mode: 'shadow' });
    expect(h.queries.filter((q) => OUTREACH.test(q) || INBOX.test(q))).toEqual([]);
  });

  for (const [off, table] of [['inbox', INBOX], ['outreach', OUTREACH]] as const) {
    it(`tasks read no ${off} table when ${off} is off`, async () => {
      h = await startConsumer(businessSite);
      await updateSite(h.db, h.site.id, { settings: { modules: { [off]: false } } });
      h.queries.length = 0;
      expect((await h.api('tasks')).status).toBe(200);
      expect(h.queries.filter((q) => table.test(q))).toEqual([]);
    });
  }

  it('background retention leaves the tables of modules that are off everywhere alone', async () => {
    h = await startConsumer(personalSite);
    await oldReplay(h, h.site.id, 'old-replay-1');
    h.queries.length = 0;
    const result = await pruneExpired(h.db, await getSettings(h.db), 100);
    expect(result.replay_chunks).toBe(0);
    expect(h.queries.filter((q) => REPLAY.test(q) || TASKS.test(q) || OUTREACH.test(q) || INBOX.test(q))).toEqual([]);
    // An explicit prune (`dossier prune`, the admin action) still clears what was left from when it was on.
    expect((await pruneExpired(h.db, await getSettings(h.db), 100, { offModules: true })).replay_chunks).toBe(1);
  });

  it('background retention cleans a module table when any site has the module on', async () => {
    h = await startConsumer(businessSite);
    // The business preset has replay off; a second site uses it.
    await createSite(h.db, { id: 'replay-site', hosts: ['replay-site.example'], settings: { modules: { replay: true } } });
    await oldReplay(h, 'replay-site', 'old-replay-2');
    h.queries.length = 0;
    const result = await pruneExpired(h.db, await getSettings(h.db), 100);
    expect(result.replay_chunks).toBe(1);
    expect(h.queries.some((q) => TASKS.test(q))).toBe(true); // business has outreach and inbox: tasks are kept clean
  });

  it('keeps the recorder 404 for a replay-off site when another site uses relay', async () => {
    h = await startConsumer(personalSite);
    expect((await h.asset('recorder')).status).toBe(404);
    await createSite(h.db, { id: 'relay-app', hosts: ['relay-app.example'], settings: { preset: 'product' } });
    expect((await h.asset('recorder')).status).toBe(404);
  });

  it('an explicit instance dashboard preset wins over the site preset', async () => {
    h = await startConsumer(businessSite);
    const handler = createAdminHandler({ db: h.db, dashboard: { preset: 'analytics' } });
    const res = await handler(new Request(`https://dossier.example/api/admin?site=${h.site.id}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }));
    const html = await res.text();
    expect(/dossier-dashboard-preset" content="([^"]*)"/.exec(html)?.[1]).toBe('analytics');
    expect(/dossier-dashboard-outreach" content="([^"]*)"/.exec(html)?.[1]).toBe('false');
    expect(/dossier-dashboard-inbox" content="([^"]*)"/.exec(html)?.[1]).toBe('false');
  });

  it('the beacon-log importer refuses inbox lines for an inbox-off site and stores nothing', async () => {
    h = await startConsumer(personalSite);
    const line = JSON.stringify({ id: 'gate-line', kind: 'form', ts: new Date().toISOString(), message: 'example' });
    await expect(importBeaconLog(h.db, h.site, { visits: '', inbox: `${line}\n` }, null)).rejects.toThrow(/inbox module is off/);
    const { rows } = await h.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM messages`);
    expect(rows[0]!.n).toBe(0);
  });
});
