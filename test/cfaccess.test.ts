import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { AccessError, JwksCache, verifyAccessJwt, type AccessConfig } from '../src/server/cfaccess.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { clearTeamMemo } from '../src/server/network.js';

/** Everything runs on locally generated keys; the JWKS "fetch" never touches the network. */

const TEAM = 'acme.cloudflareaccess.com';
const AUD = 'aud-tag-1234567890';
const config: AccessConfig = { teamDomain: TEAM, audiences: [AUD], allowedEmails: [] };

function keypair(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

const keyA = keypair('key-a');
const keyB = keypair('key-b');
const stranger = keypair('key-a'); // same kid, different key: a forgery

function sign(claims: Record<string, unknown>, key: { kid: string; privateKey: KeyObject }, header: Record<string, unknown> = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = createSign('RSA-SHA256').update(`${h}.${p}`).sign(key.privateKey).toString('base64url');
  return `${h}.${p}.${s}`;
}

const now = () => Math.floor(Date.now() / 1000);
const claims = (extra: Record<string, unknown> = {}) => ({
  iss: `https://${TEAM}`,
  aud: [AUD],
  email: 'Ops@Example.com',
  sub: 'user-1',
  iat: now() - 10,
  nbf: now() - 10,
  exp: now() + 600,
  ...extra,
});

/** A JWKS cache whose "network" is a list we control, counting fetches. */
function fakeJwks(keys: () => unknown[]) {
  const calls: string[] = [];
  const cache = new JwksCache(async (url) => {
    calls.push(url);
    return { ok: true, status: 200, json: async () => ({ keys: keys() }) };
  });
  return { cache, calls };
}

describe('verifyAccessJwt', () => {
  it('accepts a valid token and returns the identity', async () => {
    const { cache, calls } = fakeJwks(() => [keyA.jwk]);
    const id = await verifyAccessJwt(sign(claims(), keyA), config, cache);
    expect(id).toEqual({ email: 'ops@example.com', sub: 'user-1', serviceToken: false });
    expect(calls).toEqual([`https://${TEAM}/cdn-cgi/access/certs`]);
    // Cached: a second verification does not refetch.
    await verifyAccessJwt(sign(claims(), keyA), config, cache);
    expect(calls).toHaveLength(1);
  });

  it('rejects forgeries, wrong audience or issuer, and expired or early tokens', async () => {
    const { cache } = fakeJwks(() => [keyA.jwk]);
    const reject = (token: string, cfg = config) => expect(verifyAccessJwt(token, cfg, cache)).rejects.toBeInstanceOf(AccessError);
    await reject(sign(claims(), stranger));
    await reject(sign(claims({ aud: ['someone-else'] }), keyA));
    await reject(sign(claims({ iss: 'https://evil.cloudflareaccess.com' }), keyA));
    await reject(sign(claims({ exp: now() - 120 }), keyA));
    await reject(sign(claims({ nbf: now() + 300 }), keyA));
    await reject(sign(claims(), keyA, { alg: 'HS256' }));
    await reject(sign(claims(), keyA, { alg: 'none' }));
    await reject('not.a.jwt');
    await reject(`${sign(claims(), keyA)}x`);
    // Tampered payload with the original signature.
    const [h, , s] = sign(claims(), keyA).split('.');
    await reject(`${h}.${Buffer.from(JSON.stringify(claims({ email: 'boss@example.com' }))).toString('base64url')}.${s}`);
    await reject(sign(claims(), keyA), { ...config, audiences: [] });
  });

  it('refetches keys when Cloudflare rotates them, at most every 30 seconds', async () => {
    let published = [keyA.jwk];
    const { cache, calls } = fakeJwks(() => published);
    const t0 = Date.now();
    await verifyAccessJwt(sign(claims(), keyA), config, cache, t0);
    published = [keyA.jwk, keyB.jwk];
    // Unknown kid right after a fetch: no refetch yet (a forged kid cannot hammer Cloudflare).
    await expect(verifyAccessJwt(sign(claims(), keyB), config, cache, t0 + 1000)).rejects.toThrow(/unknown signing key/);
    expect(calls).toHaveLength(1);
    await expect(verifyAccessJwt(sign(claims(), keyB), config, cache, t0 + 31_000)).resolves.toMatchObject({ sub: 'user-1' });
    expect(calls).toHaveLength(2);
  });

  it('applies the email allowlist (addresses and @domains)', async () => {
    const { cache } = fakeJwks(() => [keyA.jwk]);
    const allow = (allowedEmails: string[]) => ({ ...config, allowedEmails });
    await expect(verifyAccessJwt(sign(claims(), keyA), allow(['ops@example.com']), cache)).resolves.toBeTruthy();
    await expect(verifyAccessJwt(sign(claims(), keyA), allow(['@example.com']), cache)).resolves.toBeTruthy();
    await expect(verifyAccessJwt(sign(claims(), keyA), allow(['someone@example.com']), cache)).rejects.toThrow(/not allowed/);
    // Service tokens carry no email, so an allowlist refuses them.
    const service = sign(claims({ email: undefined, common_name: 'svc.access' }), keyA);
    await expect(verifyAccessJwt(service, config, cache)).resolves.toMatchObject({ serviceToken: true, email: null });
    await expect(verifyAccessJwt(service, allow(['@example.com']), cache)).rejects.toThrow(/no email/);
  });
});

describe('dashboard with DOSSIER_AUTH=cloudflare-access', () => {
  let db: Db;
  const TOKEN = 'test-admin-token-0123456789';
  const { cache } = fakeJwks(() => [keyA.jwk]);
  const saved = { ...process.env };

  beforeAll(async () => {
    db = await createPgliteDb();
    await migrate(db);
  });
  afterAll(async () => {
    await db.close();
  });
  afterEach(() => {
    for (const k of ['DOSSIER_AUTH', 'DOSSIER_CF_TEAM_DOMAIN', 'DOSSIER_CF_AUD', 'DOSSIER_ADMIN_EMAILS', 'DOSSIER_ADMIN_TOKEN']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const configure = (auth: string, token?: string) => {
    process.env.DOSSIER_AUTH = auth;
    process.env.DOSSIER_CF_TEAM_DOMAIN = `https://${TEAM}/`;
    process.env.DOSSIER_CF_AUD = AUD;
    if (token) process.env.DOSSIER_ADMIN_TOKEN = token;
    else delete process.env.DOSSIER_ADMIN_TOKEN;
  };
  const get = (route: string, headers: Record<string, string> = {}, ip = '203.0.113.200') =>
    createAdminHandler({ db, jwks: cache })(new Request(`https://dash.example/api/admin?api=${route}`, { headers: { host: 'dash.example', ...headers } }), { ip });

  it('requires a verified Access token and ignores the admin token', async () => {
    configure('cloudflare-access', TOKEN);
    expect((await get('overview')).status).toBe(401);
    expect((await get('overview', { authorization: `Bearer ${TOKEN}` })).status).toBe(401);
    expect((await get('overview', { 'cf-access-jwt-assertion': sign(claims(), stranger) })).status).toBe(403);
    expect((await get('overview', { 'cf-access-jwt-assertion': sign(claims(), keyA) })).status).toBe(200);
    const status = (await (await get('status', { 'cf-access-jwt-assertion': sign(claims(), keyA) })).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ authed: true, auth_via: 'access', email: 'ops@example.com', auth_modes: ['cloudflare-access'], team_exclusion: true });
    const login = await createAdminHandler({ db, jwks: cache })(
      new Request('https://dash.example/api/admin?api=login', {
        method: 'POST',
        headers: { host: 'dash.example', origin: 'https://dash.example' },
        body: JSON.stringify({ token: TOKEN }),
      }),
    );
    expect(login.status).toBe(403);
  });

  it('marks the network of an Access-authenticated request as team for the day', async () => {
    configure('cloudflare-access');
    clearSaltCache();
    clearTeamMemo();
    await db.exec(`TRUNCATE team_networks, dossier_salts`);
    await get('overview', { 'cf-access-jwt-assertion': sign(claims(), keyA) }, '203.0.113.201');
    const { rows } = await db.query<{ source: string }>(`SELECT source FROM team_networks`);
    expect(rows).toEqual([{ source: 'access' }]);
  });

  it('accepts either method when both are enabled', async () => {
    configure('token,cloudflare-access', TOKEN);
    expect((await get('overview', { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await get('overview', { 'cf-access-jwt-assertion': sign(claims(), keyA) })).status).toBe(200);
    // A bad Access token does not lock out a valid admin token.
    expect((await get('overview', { 'cf-access-jwt-assertion': 'garbage', authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await get('overview')).status).toBe(401);
  });

  it('refuses to start trusting Access without a team domain and audience', async () => {
    process.env.DOSSIER_AUTH = 'cloudflare-access';
    delete process.env.DOSSIER_CF_TEAM_DOMAIN;
    delete process.env.DOSSIER_CF_AUD;
    expect((await get('overview', { 'cf-access-jwt-assertion': sign(claims(), keyA) })).status).toBe(503);
  });

  it('keeps token auth as the default', async () => {
    delete process.env.DOSSIER_AUTH;
    process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
    expect((await get('overview', { 'cf-access-jwt-assertion': sign(claims(), keyA) })).status).toBe(401);
    expect((await get('overview', { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });
});
