import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { writeVisit } from '../src/demo/visit-writer.js';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite } from '../src/server/sites.js';
import { defineMetrics, setBoards } from '../src/server/metrics/config.js';
import { storeSignals } from '../src/server/metrics/ingest.js';
import { hashReadToken, issueReadToken, lookupReadToken, revokeReadToken } from '../src/server/read-token.js';

let db: Db;
let admin: ReturnType<typeof createAdminHandler>;
let token: string;
const oldAuth = process.env.DOSSIER_AUTH;
const oldAdmin = process.env.DOSSIER_ADMIN_TOKEN;

beforeAll(async () => {
  process.env.DOSSIER_AUTH = 'cloudflare-access';
  process.env.DOSSIER_ADMIN_TOKEN = 'test-admin-token-0123456789';
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'alpha', name: 'Alpha', hosts: ['alpha.example'] });
  await createSite(db, { id: 'beta', name: 'Beta', hosts: ['beta.example'] });
  token = await issueReadToken(db, 'alpha', 'embed host');
  admin = createAdminHandler({ db });
});
afterAll(async () => {
  if (oldAuth === undefined) delete process.env.DOSSIER_AUTH; else process.env.DOSSIER_AUTH = oldAuth;
  if (oldAdmin === undefined) delete process.env.DOSSIER_ADMIN_TOKEN; else process.env.DOSSIER_ADMIN_TOKEN = oldAdmin;
  await db.close();
});
function call(api: string, method = 'GET', site?: string, extra: Record<string,string> = {}, params: Record<string, string> = {}) {
  const url = new URL('https://dossier.example/api/admin');
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (api) url.searchParams.set('api', api);
  if (site !== undefined) url.searchParams.set('site', site);
  return admin(new Request(url, { method, headers: { authorization: `Bearer ${token}`, ...extra } }));
}

describe('site read tokens', () => {
  it('stores only a domain-separated hash and refuses accidental replacement', async () => {
    expect(token).toMatch(/^dsr_[A-Za-z0-9_-]{43}$/);
    const rows = (await db.query<{token_hash:string;label:string}>('SELECT token_hash,label FROM site_read_tokens WHERE site_id=$1', ['alpha'])).rows;
    expect(rows[0]).toEqual({ token_hash: hashReadToken(token), label: 'embed host' });
    expect(JSON.stringify(rows)).not.toContain(token);
    await expect(issueReadToken(db, 'alpha', 'another')).rejects.toThrow(/rotate/);
    expect(await lookupReadToken(db, token)).toEqual({ siteId: 'alpha', label: 'embed host' });
    await expect(issueReadToken(db, 'missing', 'test')).rejects.toThrow();
  });
  it('reads only its own site via GET and POST, including when site is omitted', async () => {
    for (const method of ['GET', 'POST']) {
      for (const route of ['sites', 'deploys', 'analytics.overview']) {
        const res = await call(route, method);
        expect(res.status, `${method} ${route}`).toBe(200);
        if (route === 'sites') expect((await res.json()).sites.map((s: {id:string}) => s.id)).toEqual(['alpha']);
      }
    }
    expect((await call('sites', 'GET', 'beta')).status).toBe(403);
    expect((await call('sites', 'GET', '')).status).toBe(403);
    expect((await call('sites', 'GET', 'alpha')).status).toBe(200);
    const dup = await admin(new Request('https://dossier.example/api/admin?api=sites&site=alpha&site=beta', {headers:{authorization:`Bearer ${token}`}}));
    expect(dup.status).toBe(403);
  });
  it('reads Pulse and its filtered visit drilldowns without crossing site boundaries', async () => {
    const start = new Date(Date.now() - 60_000);
    for (const [site, sid, campaign] of [
      ['alpha', 'alpha-match', 'pilot'], ['alpha', 'alpha-other', 'newsletter'], ['beta', 'beta-match', 'pilot'],
    ] as const) {
      await writeVisit(db, site, {
        sid, vid: `visitor-${sid}`, start, host: `${site}.example`, landing: `/pilot?utm_campaign=${campaign}`,
        org: 'Example Broadband', geo: { country: 'CA' },
        pages: [{ path: '/pilot', at: 0, active: 12, sections: [['details', 6]] }],
        events: [{ type: 'choose_plan', at: 5, data: { subject: 'starter' } }],
      });
    }
    const cohort = { range: 'all', campaign: 'pilot', network: 'Example Broadband', place: 'CA' };
    for (const method of ['GET', 'POST']) {
      const pulse = await call('analytics.pulse', method, undefined, {}, cohort);
      expect(pulse.status).toBe(200);
      expect(await pulse.json()).toMatchObject({ current: { visits: 1 }, sections: [{ key: 'details', visits: 1 }] });

      const filters = {
        ...cohort, pg: '/pilot', bucket: start.toISOString().slice(0, 13), hour: String(start.getUTCHours()),
        weekday: String((start.getUTCDay() + 6) % 7), action: 'choose_plan', subject: 'starter',
        area: 'details', tier: 'engaged', mode: 'engaged',
      };
      const visits = await call('analytics.visits', method, undefined, {}, filters);
      expect(visits.status).toBe(200);
      expect(await visits.json()).toMatchObject({ total: 1, stories: [{ sid: 'alpha-match' }] });
      const wrongSubject = await call('analytics.visits', method, undefined, {}, { ...filters, subject: 'other' });
      expect(await wrongSubject.json()).toMatchObject({ total: 0, stories: [] });

      expect((await call('analytics.pulse', method, 'beta', {}, cohort)).status).toBe(403);
      expect((await call('analytics.visits', method, 'beta', {}, filters)).status).toBe(403);
      const foreignVisit = await call('analytics.visits', method, undefined, {}, { range: 'all', sid: 'beta-match' });
      expect(await foreignVisit.json()).toMatchObject({ total: 0, selected: null, stories: [] });
    }
  });
  it('reads the metrics module of its own site only, after k-suppression', async () => {
    const metrics = {
      orders: { label: 'Orders', grain: 'day', k: 5, dims: { plan: { values: ['basic', 'pro'] } } },
    };
    const kinds = { deploy: { label: 'Deploy', title: 'Release {n}', fields: { n: { type: 'number' } } } };
    await defineMetrics(db, 'alpha', { version: 1, metrics, signal_kinds: kinds });
    await setBoards(db, 'alpha', { version: 1, boards: [{ id: 'sales', label: 'Sales', panels: [{ type: 'stat', metric: 'orders' }] }] });
    await defineMetrics(db, 'beta', { version: 1, metrics });
    const day = new Date(Date.now() - 3_600_000).toISOString();
    for (const [plan, value] of [['basic', 40], ['pro', 2]] as const) {
      await db.query(
        `INSERT INTO metric_points (site_id, metric, bucket, dims_key, source, dims, value, contributors) VALUES ('alpha', 'orders', date_trunc('day', $1::timestamptz), $2, 'default', $3::jsonb, $4::numeric, $4::int)`,
        [day, `plan=${plan}`, JSON.stringify({ plan }), value],
      );
    }
    await storeSignals(db, 'alpha', [{ at: Date.now() - 60_000, kind: 'deploy', severity: 'info', title: 'Release 7', count: null, link: null, key: null, state: null }]);
    const params = { metric: 'orders', range: '7d' };
    for (const method of ['GET', 'POST']) {
      for (const [route, extra] of [['metrics.registry', {}], ['metrics.series', params], ['metrics.breakdown', { ...params, by: 'plan' }], ['signals.list', { range: '7d' }], ['boards', {}]] as const) {
        const res = await call(route, method, undefined, {}, extra);
        expect(res.status, `${method} ${route}`).toBe(200);
        // The small plan (2 people) never reaches a read-token reader either.
        if (route === 'metrics.breakdown') expect(await res.json()).toMatchObject({ rows: [], folded: { count: 2, value: 42 }, suppressed: true });
      }
      expect((await call('metrics.series', method, 'beta', {}, params)).status).toBe(403);
    }
    const series = await (await call('metrics.series', 'GET', undefined, {}, { ...params, by: 'plan' })).json();
    expect(JSON.stringify(series.series)).not.toMatch(/"pro"|Pro/);
    // A site without the module answers 404 to its own read token.
    await setBoards(db, 'alpha', { version: 1, boards: [] });
    await defineMetrics(db, 'alpha', { version: 1, metrics: {}, signal_kinds: {} });
    expect((await call('metrics.registry')).status).toBe(404);
  });
  it('rejects all other routes, methods and alternate authentication, and audits the label', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const route of ['', 'status', 'login', 'logout', 'tasks', 'outreach.graph', 'prospects', 'sends', 'inbox', 'inbox_item', 'inbox_badge', 'settings', 'analytics.unknown', 'link']) {
        expect((await call(route, 'GET', undefined, {cookie:'dossier_session=anything'})).status, route).toBe(403);
      }
      expect((await call('sites', 'DELETE')).status).toBe(403);
      for (const route of ['task', 'delete', 'label', 'mark', 'prune', 'links', 'link', 'settings', 'inbox_delete', 'outreach_import', 'prospect.upsert', 'prospect.set', 'prospect.note']) {
        expect((await call(route, 'POST')).status, route).toBe(403);
      }
      const demo = createAdminHandler({ db, demo: true });
      for (const bearer of [token, 'dsr_invalid']) {
        const request = new Request('https://dossier.example/api/admin?api=task', {
          method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'cf-access-jwt-assertion': 'other-auth' },
        });
        expect((await demo(request)).status).toBe(403);
      }
      const asset = await admin(new Request('https://dossier.example/api/admin?asset=app.js&api=sites', { headers: { authorization: `Bearer ${token}` } }));
      expect(asset.status).toBe(403);
      expect(spy.mock.calls.map(x => x.join(' ')).join('\n')).toContain('read-token:embed host');
      expect((await db.query('SELECT * FROM team_networks')).rows).toHaveLength(0);
    } finally { spy.mockRestore(); }
  });
  it('rotates and revokes immediately', async () => {
    const original = token;
    token = await issueReadToken(db, 'alpha', 'new host', true);
    expect(await lookupReadToken(db, original)).toBeNull();
    expect((await call('sites')).status).toBe(200);
    expect(await revokeReadToken(db, 'alpha')).toBe(true);
    expect((await call('sites')).status).toBe(403);
    expect(await revokeReadToken(db, 'alpha')).toBe(false);
  });
});
