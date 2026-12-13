import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite } from '../src/server/sites.js';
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
function call(api: string, method = 'GET', site?: string, extra: Record<string,string> = {}) {
  const url = new URL('https://dossier.example/api/admin');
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
  it('rejects all other routes, methods and alternate authentication, and audits the label', async () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const route of ['', 'status', 'login', 'logout', 'tasks', 'outreach.graph', 'analytics.unknown', 'link']) {
        expect((await call(route, 'GET', undefined, {cookie:'dossier_session=anything'})).status, route).toBe(403);
      }
      expect((await call('sites', 'DELETE')).status).toBe(403);
      expect((await call('task', 'POST')).status).toBe(403);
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
