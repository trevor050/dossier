// Consumer contract: a self-hosted B2B site (cookieless, inbox, outreach, alerts, team exclusion).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runAlerts } from '../../src/server/alerts/engine.js';
import { markTeamNetwork, networkHash } from '../../src/server/network.js';
import { issueReadToken } from '../../src/server/read-token.js';
import { businessSite as fixture } from './fixtures.js';
import { checkContract, expectNoOffModuleQueries, startConsumer, visitBody, type Harness } from './harness.js';

let h: Harness;
const VISITOR_IP = '198.51.100.31';
const TEAM_IP = '203.0.113.32';

beforeAll(async () => {
  h = await startConsumer(fixture);
});
afterAll(async () => {
  await h.close();
});

const formVisit = (sid: string) =>
  visitBody(sid, '/contact', {
    cookieless: true,
    events: [
      { type: 'visit', seq: 0, ts: new Date().toISOString(), data: { path: '/contact', title: 'Contact' } },
      { type: 'form_start', seq: 1, ts: new Date().toISOString(), data: { form: 'contact', engaged_ms: 9000 } },
      { type: 'form_submit', seq: 2, ts: new Date().toISOString(), data: { form: 'contact' } },
    ],
  });

describe(`consumer: ${fixture.name}`, () => {
  it('gets the business preset: cookieless with chat capture by default', () => {
    expect(h.site.settings).toMatchObject({ preset: 'business', persist: 'none', chat_capture: true });
  });

  it('ingests its traffic: cookieless visits, a form message, a chat line, and team visits kept apart', async () => {
    const from = h.queries.length;
    expect((await h.browser(formVisit('trade-visit-1'), { ip: VISITOR_IP })).status).toBe(204);

    // The site's backend posts the form submission with its server key.
    const form = await h.server('message', {
      messages: [{ kind: 'form', topic: 'quote', subject: 'Quote request', name: 'Pat Example', email: 'pat@example.org', body: 'Please call me.', page: 'https://trade.example/contact', ts: new Date().toISOString() }],
    });
    expect(form.status).toBe(200);
    expect(await form.json()).toMatchObject({ ok: true });

    // The chat widget's text, captured by the tracker.
    const { rows: [visit] } = await h.raw.query<{ sid: string; vid: string }>(`SELECT sid, vid FROM sessions WHERE site_id = 'trade' LIMIT 1`);
    const chat = await h.browser(
      { vid: visit!.vid, sid: visit!.sid, cookieless: true, event: 'message', from: 'visitor', text: 'Do you ship abroad?', page: '/contact', ts: new Date().toISOString() },
      { ip: VISITOR_IP, query: '?kind=chat' },
    );
    expect(chat.status).toBe(204);

    // Team exclusion: a network marked as team for today.
    await markTeamNetwork(h.db, (await networkHash(h.db, TEAM_IP))!, 'test');
    expect((await h.browser(formVisit('trade-team-1'), { ip: TEAM_IP })).status).toBe(204);
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('runs its outreach and alerts', async () => {
    const from = h.queries.length;
    const upsert = await h.api('prospect.upsert', {}, {
      method: 'POST',
      body: { email: 'buyer@example.org', wave: 'Wave 1', name: 'Example Buyer', org: 'Example Org', stage: 'Sent', sent_at: new Date(Date.now() - 86_400_000).toISOString(), arm: 'A' },
    });
    expect(upsert.status, await upsert.clone().text()).toBe(200);
    const sends = await h.json<{ sends: Array<{ email: string }> }>('sends');
    expect(sends.sends.map((x) => x.email)).toEqual(['buyer@example.org']);
    await h.json('prospects', { range: '30d' });

    expect((await h.api('alert_preset', {}, { method: 'POST', body: { preset: 'visit-log' } })).status).toBe(200);
    const alerts = await h.json<{ rules: unknown[] }>('alerts');
    expect(alerts.rules.length).toBeGreaterThan(0);
    const run = await runAlerts(h.db, { siteId: h.site.id, mode: 'shadow', fetch: async () => new Response(null) });
    expect(run.sites.map((s) => s.site)).toContain(h.site.id);
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('loads its dashboard: inbox, outreach and team-excluded analytics', async () => {
    const from = h.queries.length;
    const inbox = await h.json<{ items: Array<{ kind: string }> }>('inbox');
    expect(inbox.items.map((i) => i.kind).sort()).toEqual(['chat', 'form']);
    const humans = await h.json<{ kpis: { visits: number } }>('analytics.overview', { range: '7d', qt: 'all' });
    const withTeam = await h.json<{ kpis: { visits: number } }>('analytics.overview', { range: '7d', qt: 'all', staff: '1' });
    expect([humans.kpis.visits, withTeam.kpis.visits]).toEqual([1, 2]);
    await checkContract(h, fixture);
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('does not accept what it does not use: replay and read tokens', async () => {
    const from = h.queries.length;
    expect((await h.browser({ vid: 'v-trade-visit-1', sid: 'trade-visit-1', chunk_seq: 0, events: [{ type: 2 }] }, { query: '?kind=replay' })).status).toBe(404);
    expect((await h.asset('recorder')).status).toBe(404);
    const token = await issueReadToken(h.db, h.site.id, 'stray embed');
    expect((await h.api('analytics.overview', {}, { token })).status).toBe(404);
    expectNoOffModuleQueries(h, fixture, from);
  });
});
