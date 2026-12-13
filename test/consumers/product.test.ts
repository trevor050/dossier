// Consumer contract: a product with a backend and signed-in users (relay ingest with a host salt,
// read token for the embed, metrics and boards).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRelay } from '../../src/relay.js';
import { issueReadToken } from '../../src/server/read-token.js';
import { createSite, issueServerKey, updateSite } from '../../src/server/sites.js';
import { productSite as fixture } from './fixtures.js';
import { ADMIN_TOKEN, checkContract, COLLECTOR, expectNoOffModuleQueries, MODULE_TABLES, startConsumer, UA, visitBody, type Harness } from './harness.js';

let h: Harness;
let readToken: string;
const salt = Buffer.alloc(32, 7);

beforeAll(async () => {
  h = await startConsumer(fixture);
  readToken = await issueReadToken(h.db, h.site.id, 'product workspace');
});
afterAll(async () => {
  await h.close();
});

function relay() {
  return createRelay({
    url: `https://${COLLECTOR}/api/collect`,
    serverKey: h.serverKey,
    site: h.site.id,
    // The host keeps its own daily salt; Dossier never sees it.
    dailySalt: async () => salt,
    paths: { allow: ['/', '/pricing', '/blog/**'], deny: ['/app/**'] },
    fetch: (input: RequestInfo | URL, init?: RequestInit) => h.collect(new Request(input, init)),
  });
}

describe(`consumer: ${fixture.name}`, () => {
  it('gets the product preset: relay ingest', () => {
    expect(h.site.settings).toMatchObject({ preset: 'product', ingest: 'relay' });
  });

  it('ingests its traffic through the host backend only; signed-in pages never leave the host', async () => {
    const from = h.queries.length;
    const r = relay();
    const visitor = { ip: '198.51.100.41', userAgent: UA, acceptLanguage: 'en-US' };
    expect(await r.forward(JSON.stringify(visitBody('app-visit-1', '/pricing', { cookieless: true })), visitor)).toEqual({ sent: true });
    expect(await r.forward(JSON.stringify(visitBody('app-visit-2', '/blog/launch', { cookieless: true })), { ...visitor, ip: '198.51.100.42' })).toEqual({ sent: true });
    expect(await r.forward(JSON.stringify(visitBody('app-signed-in', '/app/dashboard', { cookieless: true })), visitor)).toMatchObject({ sent: false, reason: 'path' });
    // Browsers cannot post to a relay site directly.
    expect((await h.browser(visitBody('app-direct', '/pricing', { cookieless: true }))).status).toBe(403);

    const { rows } = await h.raw.query<{ vid: string; ip: string | null; page: string }>(`SELECT vid, ip, page FROM sessions WHERE site_id = 'app' ORDER BY started_at`);
    expect(rows.map((s) => s.page).sort()).toEqual(['/blog/launch', '/pricing']);
    for (const s of rows) {
      expect(s.vid).toMatch(/^cl_/);
      expect(s.ip).toBeNull();
    }
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('serves its embedding host through a read token: analytics only', async () => {
    const from = h.queries.length;
    for (const route of ['analytics.site', 'analytics.overview', 'analytics.visits', 'sites', 'deploys']) {
      expect((await h.api(route, { range: '7d', qt: 'all' }, { token: readToken })).status, route).toBe(200);
    }
    const site = await h.json<{ summary: { visits: number } }>('analytics.site', { range: '7d', qt: 'all' }, { token: readToken });
    expect(site.summary.visits).toBe(2);
    // Read tokens never reach anything else, module or not.
    for (const route of ['links', 'inbox', 'prospects', 'settings']) expect((await h.api(route, {}, { token: readToken })).status, route).toBe(403);
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('loads its dashboard with only its modules', async () => {
    const from = h.queries.length;
    await checkContract(h, fixture);
    // Inbox messages are off for this product (its backend sends aggregates, not people).
    expect((await h.server('message', { messages: [{ kind: 'form', body: 'x', page: '/pricing' }] })).status).toBe(404);
    // Relay sites refuse identifying browser assets outright (403, relay ingest rule).
    expect((await h.asset('recorder')).status).toBe(403);
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('turning the embed module off removes its read-token API', async () => {
    const other = await createSite(h.db, { id: 'app-noembed', hosts: ['noembed.example'], settings: { preset: 'product', modules: { embed: false } } });
    await issueServerKey(h.db, other.id);
    const token = await issueReadToken(h.db, other.id, 'stray');
    const res = await h.admin(new Request(`https://${COLLECTOR}/api/admin?api=analytics.site&site=${other.id}`, { headers: { authorization: `Bearer ${token}` } }));
    expect(res.status).toBe(404);
  });

  describe('metrics and boards', () => {
    const metrics = { version: 1, metrics: { active_accounts: { label: 'Active accounts', unit: 'count', kind: 'gauge', grain: 'day' } } };
    const boards = { version: 1, boards: [{ id: 'usage', label: 'Usage', panels: [{ type: 'stat', metric: 'active_accounts', agg: 'last' }] }] };

    it('accepts its metrics and shows its boards to the embedding host', async () => {
      await updateSite(h.db, h.site.id, { settings: { metrics, boards } });
      const res = await h.server('metrics', { mode: 'set', points: [{ metric: 'active_accounts', at: new Date().toISOString(), value: 12 }] });
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await h.api('metrics.registry', {}, { token: readToken })).status).toBe(200);
      expect((await h.api('boards', {}, { token: readToken })).status).toBe(200);
      const status = await h.statusSite();
      expect((status as unknown as { boards: Array<{ id: string }> }).boards.map((b) => b.id)).toEqual(['usage']);
    });

    it('a site with the metrics module off has no metric ingest, routes or boards', async () => {
      await updateSite(h.db, h.site.id, { settings: { modules: { metrics: false } } });
      expect((await h.server('metrics', { mode: 'set', points: [{ metric: 'active_accounts', at: new Date().toISOString(), value: 3 }] })).status).toBe(404);
      for (const route of ['metrics.registry', 'boards']) expect((await h.api(route)).status, route).toBe(404);
      const status = await h.statusSite();
      expect((status as unknown as { boards: unknown[] }).boards).toEqual([]);
      await updateSite(h.db, h.site.id, { settings: { modules: null } });
    });

    it('a 0.5.1 site gets the module only once it defines metrics, signal kinds or boards', async () => {
      const legacy = await createSite(h.db, { id: 'app-legacy', hosts: ['legacy.example'], settings: {} });
      const get = (route: string) =>
        h.admin(new Request(`https://${COLLECTOR}/api/admin?api=${route}&site=${legacy.id}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}`, host: COLLECTOR } }));
      const from = h.queries.length;
      for (const route of ['metrics.registry', 'signals.list', 'boards']) expect((await get(route)).status, route).toBe(404);
      expect((await get('analytics.site')).status).toBe(200);
      expect(h.queries.slice(from).filter((q) => MODULE_TABLES.metrics!.test(q))).toEqual([]);

      await updateSite(h.db, legacy.id, { settings: { metrics } });
      expect((await get('metrics.registry')).status).toBe(200);
    });
  });
});
