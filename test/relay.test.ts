import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createRelay } from '../src/relay.js';
import { loadVisits } from '../src/server/analytics/visits.js';
import { encodeIpOrg, resetIpOrg } from '../src/server/asn.js';
import { cookielessIds, createCollectHandler } from '../src/server/collect.js';
import { clearSaltCache, utcDay } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { createLink } from '../src/server/links.js';
import { migrate } from '../src/server/migrations.js';
import { networkHash } from '../src/server/network.js';
import { pathRejections } from '../src/server/paths.js';
import { createSite, issueServerKey, updateSite } from '../src/server/sites.js';
import { LIMITS } from '../src/server/validate.js';

const IP = '203.0.113.67';
const PREFIX = '203.0.113.0/24';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const endpoint = 'https://collector.example/api/collect';
const paths = { allow: ['/', '/public/**'], deny: ['/public/private/**'] };
const track = (page = '/public/start') => ({ vid: 'client-vid', sid: 'client-sid', page, events: [{ type: 'visit', seq: 1, ts: new Date().toISOString() }] });
const ids = (seed: string) => ({ vid: `cl_${seed.repeat(24)}`, sid: `cs_${seed.repeat(24)}`, net: `nh_${seed.repeat(22)}` });
const envelope = (seed: string, body = track()) => ({ site: 'relay', ids: ids(seed), enrich: { prefix: PREFIX }, ua: UA, lang: 'en-US', body });

let db: Db;
let collect: ReturnType<typeof createCollectHandler>;
let key: string;
let browserKey: string;
let asnDir: string;
const savedAsn = process.env.DOSSIER_ASN_DATA;

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  collect = createCollectHandler({ db });
  await createSite(db, { id: 'relay', hosts: ['relay.example'], settings: { ingest: 'relay', paths, chat_capture: true, ip_storage: 'full' } });
  await createSite(db, { id: 'browser', hosts: ['browser.example'], settings: { paths, chat_capture: true } });
  await createLink(db, 'relay', { label: 'Existing Link' });
  key = await issueServerKey(db, 'relay');
  browserKey = await issueServerKey(db, 'browser');
  asnDir = await mkdtemp(join(tmpdir(), 'dossier-relay-'));
  const table = join(asnDir, 'asn.bin');
  // Only the masked address matches. Looking up the request IP or the visitor IP would miss.
  await writeFile(table, encodeIpOrg([{ start: '203.0.113.0', end: '203.0.113.0', asn: 64542, name: 'Example Network' }]));
  process.env.DOSSIER_ASN_DATA = table;
  resetIpOrg();
});

afterAll(async () => {
  if (savedAsn === undefined) delete process.env.DOSSIER_ASN_DATA;
  else process.env.DOSSIER_ASN_DATA = savedAsn;
  resetIpOrg();
  clearSaltCache();
  if (asnDir) await rm(asnDir, { recursive: true, force: true });
  await db?.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function post(query: string, body: unknown, options: { key?: string; origin?: string; handler?: typeof collect } = {}) {
  return (options.handler ?? collect)(new Request(`${endpoint}${query}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: {
      'user-agent': 'ServiceAgent/1.0', 'accept-language': 'de', 'cf-ray': 'proxy', 'cf-ipcountry': 'DE',
      ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
      ...(options.origin ? { origin: `https://${options.origin}` } : {}),
    },
  }), { ip: '192.0.2.33' });
}

describe('relay identity and ingest', () => {
  it('matches native collector IDs with identical salts, inputs and a new session bucket', async () => {
    const now = new Date();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const salt = Buffer.alloc(32, 129);
    const encoded = salt.toString('base64url');
    await db.query('INSERT INTO dossier_salts(day, salt) VALUES ($1::date, $2)', [utcDay(now), encoded]);
    await db.query('INSERT INTO dossier_site_salts(site_id, day, salt) VALUES ($1, $2::date, $3), ($4, $2::date, $3)', ['_network', utcDay(now), encoded, 'browser']);
    clearSaltCache();
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    for (const [site, ip] of [['default', '192.0.2.22'], ['browser', '2001:db8:12:3456::abcd']] as const) {
      const relay = createRelay({ url: endpoint, site, serverKey: key, dailySalt: () => salt });
      const host = 'browser.example';
      expect(await relay.forward(JSON.stringify(track()), { host, ip, userAgent: UA, now })).toEqual({ sent: true });
      const wire = JSON.parse(String(fetch.mock.calls.at(-1)![1].body));
      const native = await cookielessIds(db, { id: site, name: site, hosts: [host], settings: {}, hasServerKey: false, createdAt: '' },
        new Request(endpoint, { headers: { origin: `https://${host}` } }), ip, UA);
      expect(wire.ids).toEqual({ ...native, net: await networkHash(db, ip, now) });
      const prefix = ip.includes(':') ? '2001:db8:12::/48' : '192.0.2.0/24';
      expect(wire.enrich).toEqual({ prefix });
    }
  });

  it.each([
    { state: 'active', gap: 4_000, continues: true },
    { state: 'expired', gap: 31 * 60_000, continues: false },
  ])('handles an $state cookieless session across midnight for native and relay ingestion', async ({ state, gap, continues }) => {
    const siteIds = [`rollover-${state}-native`, `rollover-${state}-relay`];
    const today = utcDay();
    const before = new Date(`${today}T23:59:58Z`);
    const after = new Date(before.getTime() + gap);
    const salts = new Map([[today, Buffer.alloc(32, 41)], [utcDay(after), Buffer.alloc(32, 42)]]);
    for (const id of siteIds) {
      await createSite(db, { id, hosts: [`${id}.example`], settings: { ip_storage: 'none', ingest: id === siteIds[1] ? 'relay' : 'browser' } });
    }
    const dailySalt = (day: string) => salts.get(day) ?? null;
    for (const [day, salt] of salts) {
      await db.query('INSERT INTO dossier_site_salts(site_id, day, salt) VALUES ($1, $2::date, $3)', [siteIds[0], day, salt.toString('base64url')]);
    }
    const serverKey = await issueServerKey(db, siteIds[1]!);
    const relay = createRelay({ url: endpoint, site: siteIds[1]!, serverKey, dailySalt });
    const fetch = vi.fn((url: URL, init: RequestInit) => collect(new Request(url, init)));
    vi.stubGlobal('fetch', fetch);
    vi.useFakeTimers({ toFake: ['Date'] });

    const ip = '198.51.100.68';
    const send = async (now: Date, seq: number) => {
      vi.setSystemTime(now);
      const body = JSON.stringify({ ...track('/'), cookieless: true, events: [{ type: 'visit', seq, ts: now.toISOString() }],
        summary: { pageview_id: 'rollover-pageview', seq, started_at: before.toISOString(), active_seconds: seq } });
      const native = await collect(new Request(endpoint, {
        method: 'POST', body, headers: { origin: `https://${siteIds[0]}.example`, 'user-agent': UA, 'accept-language': 'en-US' },
      }), { ip });
      expect(native.status).toBe(204);
      expect(await relay.forward(body, { ip, userAgent: UA, acceptLanguage: 'en-US', now, enrich: {} })).toEqual({ sent: true });
      return JSON.parse(String(fetch.mock.calls.at(-1)![1].body));
    };
    const sessions = async () => (await db.query<{ site_id: string; sid: string; vid: string; event_count: number; active_seconds: number }>(
      `SELECT site_id, sid, vid, event_count, active_seconds FROM sessions WHERE site_id=ANY($1::text[]) ORDER BY site_id, started_at`, [siteIds],
    )).rows;

    const yesterday = await send(before, 1);
    expect(yesterday.previousVid).toBeUndefined();
    const first = await sessions();
    expect(first.map((s) => s.site_id)).toEqual(siteIds);
    expect(yesterday.ids.vid).toBe(first[1]!.vid);
    // Use the same logical clock for last activity as the handlers' injected UTC time.
    await db.query(`UPDATE sessions SET updated_at=$1 WHERE site_id=ANY($2::text[])`, [before.toISOString(), siteIds]);
    const rollover = await send(after, 2);
    expect(rollover.previousVid).toBe(yesterday.ids.vid);
    expect(rollover.ids.vid).not.toBe(yesterday.ids.vid);
    expect(rollover.ids.net).not.toBe(yesterday.ids.net);
    if (continues) {
      expect(await sessions()).toEqual(first.map((s) => ({ ...s, event_count: 2, active_seconds: 2 })));
      await db.query(`UPDATE sessions SET updated_at=$1 WHERE site_id=ANY($2::text[])`, [after.toISOString(), siteIds]);
      await send(new Date(after.getTime() + 31 * 60_000), 3);
    }
    const resumed = await sessions();
    for (const original of first) {
      const rows = resumed.filter((s) => s.site_id === original.site_id);
      expect(rows).toHaveLength(2);
      const previous = rows.find((row) => row.sid === original.sid);
      const next = rows.find((row) => row.sid !== original.sid);
      expect(previous?.vid).toBe(original.vid);
      expect(next?.vid).toMatch(/^cl_/);
      expect(next?.vid).not.toBe(original.vid);
      if (original.site_id === siteIds[1]) expect(next?.vid).toBe(rollover.ids.vid);
    }
  });

  it('keeps an active relay page in the same session across a 30-minute bucket boundary', async () => {
    const boundary = Math.floor(Date.now() / 1_800_000) * 1_800_000;
    const before = new Date(boundary - 3000);
    const after = new Date(boundary + 4000);
    const fetch = vi.fn((url: URL, init: RequestInit) => collect(new Request(url, init)));
    vi.stubGlobal('fetch', fetch);
    vi.useFakeTimers({ toFake: ['Date'] });
    const relay = createRelay({ url: endpoint, site: 'relay', serverKey: key, dailySalt: () => Buffer.alloc(32, 99) });
    const page = '/public/bucket-boundary';
    const send = async (now: Date, seq: number) => {
      vi.setSystemTime(now);
      const body = { ...track(page), events: [{ type: 'pageview', seq, ts: now.toISOString(), data: { path: page, pvid: 'bucket-page' } }],
        summary: { pageview_id: 'bucket-page', seq, started_at: before.toISOString(), active_seconds: seq } };
      expect(await relay.forward(JSON.stringify(body), { ip: '198.51.100.93', userAgent: UA, now })).toEqual({ sent: true });
      return JSON.parse(String(fetch.mock.calls.at(-1)![1].body)).ids.sid;
    };
    const firstSid = await send(before, 1);
    await db.query('UPDATE sessions SET updated_at=$1 WHERE sid=$2', [before.toISOString(), firstSid]);
    expect(await send(after, 2)).not.toBe(firstSid);
    const { rows } = await db.query(`SELECT s.sid, s.active_seconds, COUNT(sp.pvid)::int AS pageviews
      FROM sessions s JOIN session_pages sp ON sp.sid=s.sid WHERE s.page=$1 GROUP BY s.sid`, [page]);
    expect(rows).toEqual([{ sid: firstSid, active_seconds: 2, pageviews: 1 }]);
    const { visits } = await loadVisits(db, { siteId: 'relay', from: new Date(before.getTime() - 1000), to: new Date(after.getTime() + 1000), includeBots: true,
      includeStaff: false, host: null, goals: [], ownHosts: [], onlySids: [firstSid] });
    expect(visits[0]?.views.map((view) => view.path)).toEqual([page]);
  });

  it('writes cookieless analytics with local ASN enrichment, uses forwarded UA, and never stores or logs IPs or prefixes', async () => {
    const logs = ['log', 'warn', 'error'].map((method) => vi.spyOn(console, method as 'log' | 'warn' | 'error').mockImplementation(() => {}));
    const rawFetch = vi.fn(() => Promise.reject(new Error('Unexpected third-party lookup')));
    vi.stubGlobal('fetch', rawFetch);
    const wire = { ...envelope('a'), ua: 'Googlebot/2.1', body: { ...track(), scid: 'foreign-cookie', fpid: 'foreign-fingerprint',
      ref_tag: 'existing-link', link_pending: true, ip: IP, summary: { active_seconds: 12, pageview_id: 'pvid-relay' } } };
    const response = await post('?kind=relay', wire, { key });
    expect(response.status, response.status === 500 ? await response.clone().text() : undefined).toBe(200);
    expect(await response.json()).toEqual({ link: false });
    // Repeat the same envelope just as an HTTP retry would.
    expect((await post('?kind=relay', wire, { key })).status).toBe(200);
    expect((await db.query('SELECT vid, first_ip, last_ip, ptr, first_fingerprint_id, first_ref_tag, cookieless FROM visitors WHERE vid=$1', [ids('a').vid])).rows)
      .toEqual([{ vid: ids('a').vid, first_ip: null, last_ip: null, ptr: null, first_fingerprint_id: null, first_ref_tag: null, cookieless: true }]);
    expect((await db.query(`SELECT sid, ip, ptr, user_agent, accept_language, is_bot, net_asn, net_org, net_hash, cookieless,
       session_cookie_id, fingerprint_id, link_id, ref_tag, geo, ipinfo, event_count, active_seconds FROM sessions WHERE sid=$1`, [ids('a').sid])).rows)
      .toEqual([{ sid: ids('a').sid, ip: null, ptr: null, user_agent: 'Googlebot/2.1', accept_language: 'en-US', is_bot: true,
        net_asn: 64542, net_org: 'Example Network', net_hash: ids('a').net, cookieless: true, session_cookie_id: null, fingerprint_id: null,
        link_id: null, ref_tag: null, geo: null, ipinfo: null, event_count: 1, active_seconds: 12 }]);
    for (const table of ['session_ips', 'identity_edges', 'link_notices']) expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    const tables = (await db.query<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname='public'`)).rows;
    for (const { tablename } of tables) {
      const safeTable = `"${tablename.replaceAll('"', '""')}"`;
      const found = await db.query(`SELECT 1 FROM ${safeTable} AS t WHERE to_jsonb(t)::text LIKE ANY($1::text[])`, [[`%${IP}%`, `%${PREFIX}%`, '%203.0.113.0%', '%192.0.2.33%']]);
      expect(found.rows, `leak in ${tablename}`).toEqual([]);
    }
    const broken = createCollectHandler({ db: { ...db, transaction: async () => { throw new Error(`diagnostic ${IP} ${PREFIX}`); } } });
    expect((await post('?kind=relay', envelope('b'), { key, handler: broken })).status).toBe(500);
    const logged = logs.flatMap((log) => log.mock.calls).flat().join('\n');
    expect(logged).toContain('Relay ingest failed');
    for (const value of [IP, PREFIX, '203.0.113.0', '192.0.2.33']) expect(logged).not.toContain(value);
    expect(rawFetch).not.toHaveBeenCalled();
  });

  it('classifies relayed headless traffic and encoded-fragment crawls like native visits', async () => {
    vi.stubGlobal('fetch', (url: URL, init: RequestInit) => collect(new Request(url, init)));
    const relay = createRelay({ url: endpoint, site: 'relay', serverKey: key, dailySalt: () => Buffer.alloc(32, 78) });
    const now = new Date();
    const from = new Date(now.getTime() - 60_000);
    const cases = [
      { ua: UA.replace('Chrome/', 'HeadlessChrome/'), ip: '198.51.100.57', pages: ['/public/headless'], tier: 'bot', reason: 'known bot user agent' },
      { ua: UA, ip: '198.51.100.58', pages: ['/public/crawl%23alpha', '/public/crawl%23beta'], tier: 'automated', reason: 'encoded-fragment' },
    ];
    for (const sample of cases) {
      for (const [i, page] of sample.pages.entries()) {
        const ts = new Date(from.getTime() + (20 + i) * 1000).toISOString();
        const body = JSON.stringify({
          ...track(page), cookieless: true, events: [{ type: 'visit', seq: i, ts }],
          summary: { pageview_id: `quality-page-${i}`, started_at: ts, active_seconds: 1, interactions: 0, max_scroll_pct: 0 },
        });
        const native = await collect(new Request(endpoint, {
          method: 'POST', body,
          headers: { origin: 'https://browser.example', 'user-agent': sample.ua, 'accept-language': 'en-US' },
        }), { ip: sample.ip });
        expect(native.status).toBe(204);
        expect(await relay.forward(body, { ip: sample.ip, userAgent: sample.ua, acceptLanguage: 'en-US', now })).toEqual({ sent: true });
      }

      const { rows } = await db.query<{ sid: string; site_id: string; is_bot: boolean; bot_score: number; bot_reasons: string }>(
        `SELECT sid, site_id, is_bot, bot_score, bot_reasons FROM sessions WHERE page=$1 ORDER BY site_id`, [sample.pages[0]],
      );
      expect(rows.map((row) => row.site_id)).toEqual(['browser', 'relay']);
      expect(rows.map((row) => row.is_bot)).toEqual(sample.tier === 'bot' ? [true, true] : [false, false]);
      expect(rows[1]).toMatchObject({ bot_score: rows[0]!.bot_score, bot_reasons: rows[0]!.bot_reasons });
      for (const { sid, site_id } of rows) {
        const { visits } = await loadVisits(db, {
          siteId: site_id, from, to: now, includeBots: true, includeStaff: false, host: null, goals: [], ownHosts: [], onlySids: [sid],
        });
        expect(visits).toMatchObject([{ tier: sample.tier, tierReason: expect.stringContaining(sample.reason) }]);
      }
    }
  });

  it('refuses relay key, site, id, prefix and session ownership mismatches', async () => {
    expect((await post('?kind=relay', envelope('b'))).status).toBe(401);
    expect((await post('?kind=relay', envelope('b'), { key: browserKey })).status).toBe(403);
    expect((await post('?kind=relay', { ...envelope('b'), site: 'browser' }, { key })).status).toBe(403);
    expect((await post('?kind=relay&site=browser', envelope('b'), { key })).status).toBe(403);
    for (const field of ['vid', 'sid', 'net']) {
      expect((await post('?kind=relay', { ...envelope('b'), ids: { ...ids('b'), [field]: 'browser-id' } }, { key })).status).toBe(400);
    }
    expect((await post('?kind=relay', { ...envelope('b'), enrich: { prefix: `${IP}/24` } }, { key })).status).toBe(400);
    expect((await post('?kind=relay', envelope('b'), { key })).status).toBe(204);
    expect((await post('?kind=relay', { ...envelope('c'), ids: { ...ids('c'), sid: ids('b').sid } }, { key })).status).toBe(403);
    expect((await db.query('SELECT sid FROM sessions WHERE sid=$1', [ids('c').sid])).rows).toEqual([]);
  });

  it('keeps pageview events and summaries joined through the SDK and strips chat capture fields', async () => {
    vi.stubGlobal('fetch', (url: URL, init: RequestInit) => collect(new Request(url, init)));
    const relay = createRelay({ url: endpoint, site: 'relay', serverKey: key, dailySalt: () => Buffer.alloc(32, 81) });
    const pvid = 'browser-pageview';
    const page = '/public/sdk';
    const input = {
      ...track(page), summary: { pageview_id: pvid, active_seconds: 10 },
      events: [{ type: 'pageview', data: { path: page, pvid } }, { type: 'chat', data: { event: 'message', from: 'visitor', text: 'private', fields: { name: 'private' } } },
        { type: 'custom', data: { userId: 'private-account', email: 'person@example.test', ip: IP } }],
    };
    expect(await relay.forward(JSON.stringify(input), { ip: IP, userAgent: UA, enrich: { asn: 64519, country: 'CA' } })).toEqual({ sent: true });
    const { rows } = await db.query<{ pvid: string; event_pvid: string; net_asn: number; geo: unknown }>(
      `SELECT sp.pvid, e.data->>'pvid' AS event_pvid, s.net_asn, s.geo
       FROM sessions s JOIN session_pages sp ON sp.sid=s.sid JOIN events e ON e.sid=s.sid WHERE s.page=$1 AND e.type='pageview'`, [page]);
    expect(rows).toEqual([{ pvid: expect.stringMatching(/^pv_/), event_pvid: rows[0]?.pvid, net_asn: 64519, geo: { country: 'CA', source: 'relay' } }]);
    expect(rows[0]!.pvid).not.toBe(pvid);
    const chat = (await db.query<{ data: unknown }>(`SELECT data FROM events WHERE page=$1 AND type='chat_message'`, [page])).rows;
    expect(chat).toEqual([{ data: { event: 'message', from: 'visitor' } }]);
    expect((await db.query(`SELECT data FROM events WHERE page=$1 AND type='custom'`, [page])).rows).toEqual([{ data: null }]);
    const direct = { ...track(page), events: [{ type: 'visit', seq: 1, ts: new Date().toISOString(), data: { title: 'person%40example.test' } }] };
    expect((await post('?kind=relay', envelope('e', direct), { key })).status).toBe(204);
    expect((await db.query(`SELECT data FROM events WHERE sid=$1`, [ids('e').sid])).rows).toEqual([{ data: { title: '[email]' } }]);
  });

  it('counts only new events toward the remaining event budget on a retry', async () => {
    vi.stubEnv('DOSSIER_MAX_EVENTS_PER_SESSION', '100');
    const seed = envelope('f');
    const ts = new Date().toISOString();
    const events = Array.from({ length: 99 }, (_, seq) => ({ type: 'visit', ts, seq }));
    expect((await post('?kind=relay', { ...seed, body: { ...seed.body, events } }, { key })).status).toBe(204);
    const retry = [events[0], { type: 'new_event', ts, seq: 99 }, { type: 'over_cap', ts, seq: 100 }];
    expect((await post('?kind=relay', { ...seed, body: { ...seed.body, events: retry } }, { key })).status).toBe(204);
    expect((await db.query(`SELECT type FROM events WHERE sid=$1 AND seq>=99`, [seed.ids.sid])).rows).toEqual([{ type: 'new_event' }]);
    expect((await db.query(`SELECT event_count FROM sessions WHERE sid=$1`, [seed.ids.sid])).rows).toEqual([{ event_count: 100 }]);
  });

  it('refuses browser beacons, replay, chat, and identifying assets for relay hosts', async () => {
    // An explicit native site must not route a relay hostname around the relay setting.
    vi.stubEnv('DOSSIER_ALLOWED_HOSTS', 'relay.example');
    for (const query of ['', '?kind=replay', '?kind=chat', '?site=default', '?site=relay']) {
      expect((await post(query, track(), { origin: 'relay.example' })).status, query).toBe(403);
    }
    for (const asset of ['fingerprint', 'recorder']) {
      for (const [query, headers] of [[`?asset=${asset}&site=relay`, {}], [`?asset=${asset}`, { referer: 'https://relay.example/' }]] as const) {
        expect((await collect(new Request(endpoint + query, { headers }))).status).toBe(403);
      }
      expect((await collect(new Request(`${endpoint}?asset=${asset}`, { headers: { referer: 'https://browser.example/' } }))).status).toBe(200);
    }
    expect((await collect(new Request(endpoint))).status).toBe(200);
  });

  it('serves identifying assets when there is no database connection', async () => {
    const offline = createCollectHandler({ db: { ...db, query: async () => { throw new Error('Database offline'); } } });
    for (const asset of ['fingerprint', 'recorder']) {
      const response = await offline(new Request(`${endpoint}?asset=${asset}`));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('javascript');
    }
  });

  it('drops same-host denied referrers and stores only allowed relay origins', async () => {
    vi.stubEnv('DOSSIER_PTR', '0');
    const cases = [
      ['h', 'https://relay.example/PUBLIC/PRIVATE;v=1/page?secret=one', null],
      ['i', 'https://relay.example/public/docs?secret=two#section', 'https://relay.example'],
      ['j', 'https://search.example/private?secret=three#section', 'https://search.example'],
    ] as const;
    for (const [seed, referrer, expected] of cases) {
      const body = { ...track(), referrer };
      expect((await post('?kind=relay', envelope(seed, body), { key })).status).toBe(204);
      expect((await db.query(`SELECT s.referrer, v.first_referrer, v.last_referrer FROM sessions s JOIN visitors v ON v.vid=s.vid WHERE s.sid=$1`, [ids(seed).sid])).rows)
        .toEqual([{ referrer: expected, first_referrer: expected, last_referrer: expected }]);
    }
    await updateSite(db, 'browser', { addHosts: ['*.alias.example:8443'] });
    for (const [index, host] of ['browser.example', 'docs.alias.example:8443'].entries()) {
      const native = { ...track('/public/referrer-test'), vid: `referrer-native-vid-${index}`, sid: `referrer-native-sid-${index}`,
        referrer: `https://${host}/PUBLIC/PRIVATE;v=1/page?secret=four` };
      expect((await post('', native, { origin: 'browser.example' })).status).toBe(204);
      expect((await db.query(`SELECT referrer FROM sessions WHERE sid=$1`, [native.sid])).rows).toEqual([{ referrer: null }]);
      expect((await db.query(`SELECT first_referrer FROM visitors WHERE vid=$1`, [native.vid])).rows).toEqual([{ first_referrer: null }]);
    }
  });

  it('requires default-site relay envelopes to carry a valid source host', async () => {
    await updateSite(db, 'default', { addHosts: ['default-relay.example'], settings: { ingest: 'relay' } });
    try {
      const defaultKey = await issueServerKey(db, 'default');
      const wire = { ...envelope('k'), site: 'default' };
      expect((await post('?kind=relay', wire, { key: defaultKey })).status).toBe(400);
      const unlisted = await post('?kind=relay', { ...wire, host: 'https://browser.example' }, { key: defaultKey });
      expect(unlisted.status).toBe(400);
      expect(await unlisted.json()).toEqual({ error: 'invalid', detail: 'host_not_allowed' });
      expect((await post('?kind=relay', { ...wire, host: 'https://default-relay.example:443' }, { key: defaultKey })).status).toBe(204);
      expect((await db.query(`SELECT host FROM sessions WHERE sid=$1`, [wire.ids.sid])).rows).toEqual([{ host: 'default-relay.example' }]);
    } finally {
      await updateSite(db, 'default', { removeHosts: ['default-relay.example'], settings: { ingest: null } });
    }
  });

  it('applies the configured limit per server key and caps the projected tracker payload', async () => {
    for (const id of ['limited-relay-a', 'limited-relay-b']) {
      await createSite(db, { id, settings: { ingest: 'relay' } });
    }
    const [firstKey, secondKey] = await Promise.all(['limited-relay-a', 'limited-relay-b'].map((id) => issueServerKey(db, id)));
    const wire = { ...envelope('l'), site: 'limited-relay-a' };
    vi.stubEnv('DOSSIER_RELAY_RATE_LIMIT', '1');
    expect((await post('?kind=relay', wire, { key: firstKey })).status).toBe(204);
    expect((await post('?kind=relay', wire, { key: firstKey })).status).toBe(429);
    expect((await post('?kind=relay', { ...envelope('m'), site: 'limited-relay-b' }, { key: secondKey })).status).toBe(204);
    vi.stubEnv('DOSSIER_RELAY_RATE_LIMIT', '6000');
    const oversized = { ...wire, body: { ...wire.body, summary: { sections: [{ key: 'section', label: 'a'.repeat(65_536), seconds: 1 }] } } };
    const projected = await post('?kind=relay', oversized, { key: firstKey });
    expect(projected.status).toBe(413);
    expect(await projected.json()).toEqual({ error: 'invalid', detail: 'body_size' });
    const envelopeTooLarge = await post('?kind=relay', { ...wire, discarded: 'x'.repeat(80_000) }, { key: firstKey });
    expect(envelopeTooLarge.status).toBe(413);
    expect(await envelopeTooLarge.json()).toEqual({ error: 'invalid', detail: 'envelope_size' });
  });

  it('accepts backend events and metadata-only messages, and requires opt-in for personal messages', async () => {
    const event = { name: 'contact_delivered', page: '/public/start' };
    expect((await post('?kind=server', { events: [{ ...event, ip: IP }] }, { key })).status).toBe(403);
    expect((await post('?kind=server', { events: [{ ...event, props: { address: PREFIX } }] }, { key })).status).toBe(403);
    expect(await (await post('?kind=server', { events: [event] }, { key })).json()).toMatchObject({ events: [{ id: expect.any(Number) }] });
    const message = { id: 'delivery-1', page: '/public/start', topic: 'pilot', delivery: 'sent' };
    expect(await (await post('?kind=message', message, { key })).json()).toMatchObject({ messages: [{ id: expect.any(String) }] });
    expect((await post('?kind=message', { ...message, id: 'delivery-2', email: 'example@example.test' }, { key })).status).toBe(403);
    await updateSite(db, 'relay', { settings: { relay_messages: true } });
    expect((await post('?kind=message', { ...message, id: 'delivery-2', body: 'Example message' }, { key })).status).toBe(200);
    expect((await post('?kind=message', { ...message, ip: IP }, { key })).status).toBe(403);
    expect((await post('?kind=message', { ...message, id: 'delivery-3', body: `Network address: ${IP}` }, { key })).status).toBe(403);
  });

  it('enforces allow and deny policy for all six ingest kinds', async () => {
    const denied = '/PUBLIC/Private;id=1/subpath?ignore=1';
    const allowed = '/public/page?ref=1';
    const browser = { origin: 'browser.example' };
    const keyed = { key: browserKey };
    const before = pathRejections();
    expect((await post('', track(denied), browser)).status).toBe(403);
    expect((await post('', { ...track(allowed), summary: { pages: [allowed, denied] } }, browser)).status).toBe(403);
    expect((await post('', track(allowed), browser)).status).toBe(204);
    const rr = { ...track(allowed), events: [{ type: 4, timestamp: Date.now(), data: { href: `https://browser.example${denied}` } }] };
    expect((await post('?kind=replay', rr, browser)).status).toBe(403);
    expect((await post('?kind=replay', { ...rr, events: [{ type: 2, timestamp: Date.now(), data: {} }] }, browser)).status).toBe(204);
    const chat = { ...track(denied), event: 'message', text: 'Example chat' };
    expect((await post('?kind=chat', chat, browser)).status).toBe(403);
    expect((await post('?kind=chat', { ...chat, page: allowed }, browser)).status).toBe(204);
    expect((await post('?kind=relay', envelope('d', track(denied)), { key })).status).toBe(403);
    expect((await post('?kind=relay', envelope('d', track(allowed)), { key })).status).toBe(204);
    const server = await (await post('?kind=server', { events: [{ name: 'denied', page: denied }, { name: 'allowed', page: allowed }] }, keyed)).json();
    expect(server.events).toHaveLength(1);
    expect(server.rejected).toBe(1);
    const messages = await (await post('?kind=message', { messages: [{ subject: 'denied', page: denied }, { subject: 'allowed', page: allowed }] }, keyed)).json();
    expect(messages.messages).toHaveLength(1);
    expect(messages.rejected).toBe(1);
    expect(pathRejections()).toEqual({ browser: before.browser + 2, replay: before.replay + 1, chat: before.chat + 1,
      relay: before.relay + 1, server: before.server + 1, message: before.message + 1 });
    expect((await db.query(`SELECT 1 FROM events WHERE type='denied'`)).rows).toEqual([]);
    expect((await db.query(`SELECT 1 FROM messages WHERE subject='denied'`)).rows).toEqual([]);
  });

  it('accepts records with no page when a deny-only policy is active', async () => {
    await updateSite(db, 'browser', { settings: { paths: { deny: ['/private/**'] } } });
    const options = { key: browserKey };
    const events = await (await post('?kind=server', { events: [{ name: 'no_page' }, { name: 'yes_page', page: '/' }] }, options)).json();
    expect(events.events).toHaveLength(2);
    expect(events.rejected).toBeUndefined();
    const messages = await (await post('?kind=message', { messages: [{ subject: 'No page' }, { subject: 'Has page', page: '/' }] }, options)).json();
    expect(messages.messages).toHaveLength(2);
    expect(messages.rejected).toBeUndefined();
  });

  it('accepts an independent IAM bearer and Dossier key for every server-key kind', async () => {
    const cases = [
      ['relay', envelope('w'), 204],
      ['server', { events: [{ name: 'iam_delivery' }] }, 200],
      ['message', { id: 'iam-delivery', topic: 'iam', delivery: 'sent' }, 200],
    ] as const;
    for (const [kind, body, status] of cases) {
      const submit = (headers: Record<string, string>) => collect(new Request(`${endpoint}?kind=${kind}`, {
        method: 'POST', body: JSON.stringify(body), headers,
      }));
      expect((await submit({ Authorization: 'Bearer google-id-token', 'X-Dossier-Key': key })).status, kind).toBe(status);
      expect((await submit({ 'X-Dossier-Key': key })).status, kind).toBe(status);
      expect((await submit({ Authorization: 'Bearer google-id-token' })).status, kind).toBe(401);
      expect((await submit({ Authorization: `Bearer ${key}`, 'X-Dossier-Key': 'wrong' })).status, kind).toBe(401);
    }

    // Stand in for Cloud Run's IAM gate while exercising the SDK against the real collector.
    const fetch: typeof globalThis.fetch = async (url, init) => {
      const request = new Request(url, init);
      if (request.headers.get('authorization') !== 'Bearer google-id-token') return new Response(null, { status: 401 });
      return collect(request);
    };
    const relay = createRelay({ url: endpoint, site: 'relay', serverKey: key, dailySalt: () => Buffer.alloc(32, 201),
      headers: () => ({ Authorization: 'Bearer google-id-token' }), fetch });
    expect(await relay.forward(JSON.stringify(track()), { ip: IP, userAgent: UA })).toEqual({ sent: true });
  });

  it('returns machine-readable JSON for distinct relay validation failures', async () => {
    const submit = (body: string) => collect(new Request(`${endpoint}?kind=relay`, {
      method: 'POST', body, headers: { 'X-Dossier-Key': key },
    }));
    const valid = envelope('v');
    const fixtures = [
      ['{ invalid-json', 'body_json'],
      ['[]', 'envelope'],
      [JSON.stringify({ ...valid, site: null }), 'site'],
      [JSON.stringify({ ...valid, ids: { ...valid.ids, vid: 'browser-vid' } }), 'ids'],
      [JSON.stringify({ ...valid, enrich: { prefix: `${IP}/24` } }), 'enrichment'],
      [JSON.stringify({ ...valid, host: 'https://relay.example/private' }), 'host'],
      [JSON.stringify({ ...valid, host: 'https://browser.example' }), 'host_not_allowed'],
      [JSON.stringify({ ...valid, previousVid: 'browser-vid' }), 'previous_vid'],
      [JSON.stringify({ ...valid, body: [] }), 'body_shape'],
      [JSON.stringify({ ...valid, body: { ...valid.body, events: Array(LIMITS.eventsPerRequest + 1).fill({ type: 'visit' }) } }), 'events_limit'],
    ] as const;
    for (const [body, detail] of fixtures) {
      const response = await submit(body);
      expect(response.status, detail).toBe(400);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toEqual({ error: 'invalid', detail });
    }
  });
});
