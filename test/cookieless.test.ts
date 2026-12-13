import {truncateFixture} from './reset-prospect-events.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createCollectHandler } from '../src/server/collect.js';
import { parseGoals } from '../src/server/config.js';
import { clearSaltCache, cookielessSid, cookielessVid, dailySalt } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import * as enrich from '../src/server/enrich.js';
import { storedIp, truncateIp } from '../src/server/ipstore.js';
import { createLink } from '../src/server/links.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, updateSite } from '../src/server/sites.js';

const HOST = 'site.example';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let db: Db;
let collect: ReturnType<typeof createCollectHandler>;
let n = 0;

beforeAll(async () => {
  process.env.DOSSIER_PTR = '1'; // on, to prove cookieless visits skip it anyway
  delete process.env.IPINFO_TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  collect = createCollectHandler({ db });
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, identity_edges, session_ips, dossier_salts, ptr_cache CASCADE`);
  clearSaltCache();
  delete process.env.DOSSIER_IP_STORAGE;
});

function post(body: unknown, opts: { ip?: string; ua?: string; geo?: Record<string, string> } = {}) {
  return collect(
    new Request(`https://${HOST}/api/collect`, {
      method: 'POST',
      headers: { host: HOST, origin: `https://${HOST}`, 'user-agent': opts.ua ?? UA, 'accept-language': 'en-US', ...opts.geo },
      body: JSON.stringify(body),
    }),
    { ip: opts.ip ?? '203.0.113.77' },
  );
}

/** A cookieless page load: the browser invents throwaway ids every time. */
const pageLoad = (page: string, extra: Record<string, unknown> = {}) => ({
  vid: `mem-vid-${++n}`,
  sid: `mem-sid-${n}`,
  scid: `would-be-cookie-${n}`,
  fpid: `would-be-fingerprint-${n}`,
  cookieless: true,
  page,
  events: [{ type: 'visit', ts: new Date().toISOString(), seq: 0, data: { path: page } }],
  ...extra,
});

describe('truncateIp', () => {
  it('keeps the /24 of IPv4 and the /48 of IPv6', () => {
    expect(truncateIp('203.0.113.77')).toBe('203.0.113.0');
    expect(truncateIp('2001:db8:85a3:1234:5678:8a2e:370:7334')).toBe('2001:db8:85a3::');
    expect(truncateIp('2001:db8::1')).toBe('2001:db8:0::');
    expect(truncateIp('::ffff:198.51.100.9')).toBe('0:0:0::');
    expect(truncateIp('::1')).toBe('0:0:0::');
    expect(truncateIp('999.1.1.1')).toBeNull();
    expect(truncateIp('not-an-ip')).toBeNull();
  });

  it('applies the storage policy', () => {
    expect(storedIp('203.0.113.77', 'full')).toBe('203.0.113.77');
    expect(storedIp('203.0.113.77', 'truncated')).toBe('203.0.113.0');
    expect(storedIp('203.0.113.77', 'none')).toBeNull();
    expect(storedIp(null, 'full')).toBeNull();
  });
});

describe('cookieless visits', () => {
  it('group one person browsing several pages into one visitor and one session', async () => {
    expect((await post(pageLoad('/'))).status).toBe(204);
    expect((await post(pageLoad('/work'))).status).toBe(204);
    expect((await post(pageLoad('/contact'))).status).toBe(204);

    const { rows: visitors } = await db.query<{ vid: string; cookieless: boolean; first_ip: string | null; ptr: string | null }>(
      `SELECT vid, cookieless, first_ip, ptr FROM visitors`,
    );
    expect(visitors).toHaveLength(1);
    expect(visitors[0]!.vid).toMatch(/^cl_/);
    expect(visitors[0]!.cookieless).toBe(true);
    expect(visitors[0]!.first_ip).toBe('203.0.113.0');
    expect(visitors[0]!.ptr).toBeNull();

    const { rows: sessions } = await db.query<{ sid: string; ip: string; session_cookie_id: string | null; fingerprint_id: string | null; cookieless: boolean }>(
      `SELECT sid, ip, session_cookie_id, fingerprint_id, cookieless FROM sessions`,
    );
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ ip: '203.0.113.0', session_cookie_id: null, fingerprint_id: null, cookieless: true });
    const { rows: events } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM events WHERE sid = $1`, [sessions[0]!.sid]);
    expect(events[0]!.n).toBe(3);

    // No identity edges (nothing to merge with a named person), no PTR lookups, only truncated IPs anywhere.
    expect((await db.query(`SELECT 1 FROM identity_edges`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT 1 FROM ptr_cache`)).rows).toHaveLength(0);
    const { rows: ips } = await db.query<{ ip: string }>(`SELECT ip FROM session_ips`);
    expect(ips.map((r) => r.ip)).toEqual(['203.0.113.0']);
  });

  it('separates people on different networks or browsers', async () => {
    await post(pageLoad('/'), { ip: '198.51.100.1' });
    await post(pageLoad('/'), { ip: '198.51.100.2' }); // same /24, different address: still a different person
    await post(pageLoad('/'), { ip: '198.51.100.1', ua: UA.replace('131', '130') });
    const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM visitors`);
    expect(rows[0]!.n).toBe(3);
  });

  it('starts a new session after 30 minutes without activity', async () => {
    await post(pageLoad('/'));
    const { rows } = await db.query<{ vid: string; sid: string }>(`SELECT vid, sid FROM sessions`);
    const { vid, sid } = rows[0]!;
    expect(await cookielessSid(db, vid)).toBe(sid);
    await db.query(`UPDATE sessions SET updated_at = NOW() - INTERVAL '31 minutes'`);
    const later = new Date(Date.now() + 31 * 60_000);
    const next = await cookielessSid(db, vid, later);
    expect(next).not.toBe(sid);
    expect(await cookielessSid(db, vid, later)).toBe(next); // racing requests agree on the new id
  });

  it('keeps a link tag sent in the URL on the session', async () => {
    await db.query(`INSERT INTO links (id, slug, label) VALUES ('abc1234', 'someone', 'Someone')`);
    await post(pageLoad('/', { ref_tag: 'someone' }));
    await post(pageLoad('/work'));
    const { rows } = await db.query<{ link_id: string }>(`SELECT link_id FROM sessions`);
    expect(rows).toEqual([{ link_id: 'abc1234' }]);
  });

  it('rotates the salt every UTC day and deletes salts older than yesterday', async () => {
    await db.query(`INSERT INTO dossier_salts (day, salt) VALUES ('2026-03-01', 'old-a'), ('2026-03-02', 'old-b'), ('2026-03-04', 'yesterday')`);
    const today = await dailySalt(db, new Date('2026-03-05T12:00:00Z'));
    expect(await dailySalt(db, new Date('2026-03-05T23:59:00Z'))).toBe(today);
    const { rows } = await db.query<{ day: string }>(`SELECT to_char(day, 'YYYY-MM-DD') AS day FROM dossier_salts ORDER BY day`);
    expect(rows.map((r) => r.day)).toEqual(['2026-03-04', '2026-03-05']);
    clearSaltCache();
    const tomorrow = await dailySalt(db, new Date('2026-03-06T00:00:01Z'));
    expect(tomorrow).not.toBe(today);
    expect(cookielessVid(today, HOST, '203.0.113.77', UA)).not.toBe(cookielessVid(tomorrow, HOST, '203.0.113.77', UA));
    expect(cookielessVid(today, HOST, '203.0.113.77', UA)).not.toBe(cookielessVid(today, 'other.example', '203.0.113.77', UA));
  });

  it('never stores more than a truncated IP, even when the operator asks for full', async () => {
    process.env.DOSSIER_IP_STORAGE = 'full';
    await post(pageLoad('/'));
    const { rows } = await db.query<{ ip: string }>(`SELECT ip FROM sessions`);
    expect(rows[0]!.ip).toBe('203.0.113.0');
  });

  it('stores no IP at all with DOSSIER_IP_STORAGE=none', async () => {
    process.env.DOSSIER_IP_STORAGE = 'none';
    await post(pageLoad('/'));
    const { rows } = await db.query<{ ip: string | null; first_ip: string | null }>(
      `SELECT s.ip, v.first_ip FROM sessions s JOIN visitors v USING (vid)`,
    );
    expect(rows[0]).toEqual({ ip: null, first_ip: null });
    expect((await db.query(`SELECT 1 FROM session_ips`)).rows).toHaveLength(0);
  });
});

describe('DOSSIER_IP_STORAGE for regular visits', () => {
  const regular = (vid: string) => ({
    vid,
    sid: `${vid}-session`,
    scid: `${vid}-cookie`,
    page: '/',
    events: [{ type: 'visit', ts: new Date().toISOString(), seq: 0 }],
  });

  it('full keeps the address (the default)', async () => {
    process.env.DOSSIER_PTR = '0';
    await post(regular('visitor-full'));
    const { rows } = await db.query<{ ip: string }>(`SELECT ip FROM sessions`);
    expect(rows[0]!.ip).toBe('203.0.113.77');
    process.env.DOSSIER_PTR = '1';
  });

  it('truncated reduces it everywhere, identity nodes included, and skips reverse DNS', async () => {
    process.env.DOSSIER_IP_STORAGE = 'truncated';
    await post(regular('visitor-trunc'));
    const { rows } = await db.query<{ ip: string; first_ip: string; last_ip: string; ptr: string | null }>(
      `SELECT s.ip, v.first_ip, v.last_ip, s.ptr FROM sessions s JOIN visitors v USING (vid)`,
    );
    expect(rows[0]).toEqual({ ip: '203.0.113.0', first_ip: '203.0.113.0', last_ip: '203.0.113.0', ptr: null });
    expect((await db.query<{ ip: string }>(`SELECT ip FROM session_ips`)).rows).toEqual([{ ip: '203.0.113.0' }]);
    const { rows: edges } = await db.query<{ a: string; b: string }>(`SELECT a, b FROM identity_edges`);
    expect(edges.length).toBeGreaterThan(0);
    expect(JSON.stringify(edges)).not.toContain('203.0.113.77');
    expect(JSON.stringify(edges)).toContain('ipua:203.0.113.0|');
    expect((await db.query(`SELECT 1 FROM ptr_cache`)).rows).toHaveLength(0);
  });

  it('none stores no address and builds no IP edges', async () => {
    process.env.DOSSIER_IP_STORAGE = 'none';
    await post(regular('visitor-none'));
    const { rows } = await db.query<{ ip: string | null }>(`SELECT ip FROM sessions`);
    expect(rows[0]!.ip).toBeNull();
    const { rows: edges } = await db.query<{ kind: string }>(`SELECT kind FROM identity_edges`);
    expect(edges.map((e) => e.kind)).toEqual(['vid_scid']);
  });
});

describe('link notifications', () => {
  type Call = { url: string; init: RequestInit };
  let calls: Call[];

  beforeEach(async () => {
    calls = [];
    process.env.DOSSIER_NOTIFY_URL = 'https://ntfy.sh/dossier-test-topic';
    process.env.DOSSIER_PUBLIC_URL = 'https://site.example';
    delete process.env.DOSSIER_NOTIFY_RETURN_HOURS;
    process.env.DOSSIER_PTR = '0';
    await db.query(`INSERT INTO links (id, slug, label) VALUES ('k7m2xq4', 'recruiter', 'Acme recruiter')`);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response('ok', { status: 200 });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.DOSSIER_NOTIFY_URL;
    delete process.env.DOSSIER_PUBLIC_URL;
  });

  const tagged = (sid: string, extra: Record<string, unknown> = {}) => ({
    vid: `vid-${sid}`,
    sid,
    scid: `cookie-${sid}`,
    ref_tag: 'recruiter',
    page: '/work',
    events: [{ type: 'visit', ts: new Date().toISOString(), seq: 0 }],
    ...extra,
  });
  const geo = { 'x-vercel-ip-country': 'US', 'x-vercel-ip-city': 'Boston', 'x-vercel-ip-country-region': 'MA' };

  it('sends one ntfy notice the first time a link is opened, with location, device and a dashboard link', async () => {
    await post(tagged('session-one'), { geo });
    await post(tagged('session-one')); // the same visit continuing
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://ntfy.sh/dossier-test-topic');
    const headers = init.headers as Record<string, string>;
    expect(headers.title).toBe('Acme recruiter opened your link');
    expect(headers.tags).toBe('eyes');
    expect(headers.click).toBe('https://site.example/api/admin#/p/vid-session-one');
    expect(String(init.body)).toContain('Page: /work');
    expect(String(init.body)).toContain('Location: Boston, MA, US');
    expect(String(init.body)).toContain('Device: Chrome on macOS (desktop)');
    const { rows } = await db.query<{ kind: string; sent_at: unknown; error: string | null }>(`SELECT kind, sent_at, error FROM link_notices`);
    expect(rows).toEqual([{ kind: 'first', sent_at: expect.anything(), error: null }]);
  });

  it('stays quiet for another tab soon after, and notifies a return after the quiet gap', async () => {
    await post(tagged('tab-one'));
    await post(tagged('tab-two'));
    expect(calls).toHaveLength(1);
    await db.query(`UPDATE sessions SET updated_at = NOW() - INTERVAL '7 hours'`);
    await post(tagged('next-day'));
    expect(calls).toHaveLength(2);
    expect((calls[1]!.init.headers as Record<string, string>).title).toBe('Acme recruiter is back');
    expect(String(calls[1]!.init.body)).toContain('Last seen: 7 hours ago');
  });

  it('can be limited to first opens', async () => {
    process.env.DOSSIER_NOTIFY_RETURN_HOURS = '0';
    await post(tagged('first-only-a'));
    await db.query(`UPDATE sessions SET updated_at = NOW() - INTERVAL '30 days'`);
    await post(tagged('first-only-b'));
    expect(calls).toHaveLength(1);
  });

  it('ignores bots', async () => {
    await post(tagged('robot'), { ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
    expect(calls).toHaveLength(0);
  });

  it('announces a first open once even when two sessions race', async () => {
    await Promise.all([post(tagged('race-a')), post(tagged('race-b'))]);
    expect(calls).toHaveLength(1);
  });

  it('formats Discord and generic JSON webhooks', async () => {
    process.env.DOSSIER_NOTIFY_URL = 'https://discord.com/api/webhooks/123/abc, https://hooks.example/dossier';
    await post(tagged('formats'), { geo });
    expect(calls.map((c) => c.url).sort()).toEqual(['https://discord.com/api/webhooks/123/abc', 'https://hooks.example/dossier']);
    const discord = JSON.parse(String(calls.find((c) => c.url.includes('discord'))!.init.body));
    expect(discord.embeds[0]).toMatchObject({ title: 'Acme recruiter opened your link', url: 'https://site.example/api/admin#/p/vid-formats' });
    const generic = JSON.parse(String(calls.find((c) => c.url.includes('hooks.example'))!.init.body));
    expect(generic).toMatchObject({
      type: 'link.opened',
      link: { id: 'k7m2xq4', slug: 'recruiter', label: 'Acme recruiter' },
      visit: { sid: 'formats', page: '/work', location: { city: 'Boston', country: 'US' }, device: { browser: 'Chrome', os: 'macOS' } },
      dashboard_url: 'https://site.example/api/admin#/p/vid-formats',
    });
  });

  it('records a failed send without failing the request', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect((await post(tagged('fails-to-send'))).status).toBe(204);
    const { rows } = await db.query<{ sent_at: unknown; error: string }>(`SELECT sent_at, error FROM link_notices`);
    expect(rows[0]).toEqual({ sent_at: null, error: 'ntfy.sh: HTTP 500' });
  });

  it('hands the send to waitUntil when the platform provides one', async () => {
    const kept: Promise<unknown>[] = [];
    const res = await collect(
      new Request(`https://${HOST}/api/collect`, {
        method: 'POST',
        headers: { host: HOST, origin: `https://${HOST}`, 'user-agent': UA, 'accept-language': 'en-US' },
        body: JSON.stringify(tagged('deferred')),
      }),
      { ip: '203.0.113.5', waitUntil: (p) => kept.push(p) },
    );
    expect(res.status).toBe(204);
    expect(kept).toHaveLength(1);
    await Promise.all(kept);
    expect(calls).toHaveLength(1);
  });
});

describe('goals', () => {
  const TOKEN = 'test-admin-token-0123456789';

  it('parses names with optional labels', () => {
    expect(parseGoals('contact_intent:Reached out, booked ,bad name,contact_intent:dup')).toEqual([
      { name: 'contact_intent', label: 'Reached out' },
      { name: 'booked', label: 'booked' },
    ]);
  });

  it('shows custom goal events on the link, the person and the visit', async () => {
    process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
    process.env.DOSSIER_GOALS = 'contact_intent:Reached out,booked';
    process.env.DOSSIER_PTR = '0';
    const admin = createAdminHandler({ db });
    const get = async (api: string, params: Record<string, string> = {}) =>
      (await admin(
        new Request(`https://${HOST}/api/admin?${new URLSearchParams({ api, ...params })}`, {
          headers: { host: HOST, authorization: `Bearer ${TOKEN}` },
        }),
      )).json() as Promise<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any

    await db.query(`INSERT INTO links (id, slug, label) VALUES ('g00dlnk', 'client', 'A client')`);
    const ts = new Date().toISOString();
    await post({
      vid: 'goal-visitor',
      sid: 'goal-session',
      scid: 'goal-cookie',
      ref_tag: 'client',
      page: '/',
      events: [
        { type: 'visit', ts, seq: 0 },
        { type: 'contact_intent', ts, seq: 1, data: { kind: 'email' } },
        { type: 'contact_intent', ts, seq: 2, data: { kind: 'booking' } },
        { type: 'download_resume', ts, seq: 3 },
      ],
    });

    const overview = await get('overview');
    const link = overview.links.find((l: { id: string }) => l.id === 'g00dlnk');
    expect(link.goals).toEqual([{ name: 'contact_intent', label: 'Reached out', count: 2, last_at: expect.any(String) }]);

    const person = await get('person', { id: 'goal-visitor' });
    expect(person.person.goals).toHaveLength(1);
    expect(person.sessions[0].goals[0]).toMatchObject({ name: 'contact_intent', count: 2 });

    const session = await get('session', { sid: 'goal-session' });
    expect(session.goals).toEqual([
      { name: 'contact_intent', label: 'Reached out' },
      { name: 'booked', label: 'booked' },
    ]);
    // Custom events, goal or not, are on the visit timeline.
    expect(session.events.map((e: { type: string }) => e.type)).toEqual(['visit', 'contact_intent', 'contact_intent', 'download_resume']);
    delete process.env.DOSSIER_GOALS;
  });
});

describe('link mode: tags the browser has not kept yet (link_pending)', () => {
  const pending = (tag: string) => ({
    vid: `pending-vid-${++n}`,
    sid: `pending-sid-${n}`,
    link_pending: true,
    ref_tag: tag,
    page: '/',
    events: [{ type: 'visit', ts: new Date().toISOString(), seq: 0, data: { path: '/' } }],
  });

  it('stores a registered link visit under the browser ids and answers link: true', async () => {
    const link = await createLink(db, 'default', { label: 'Recruiter' });
    const body = pending(link.slug);
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ link: true });
    const { rows } = await db.query<{ sid: string; cookieless: boolean; link_id: string }>(`SELECT sid, cookieless, link_id FROM sessions`);
    expect(rows).toEqual([{ sid: body.sid, cookieless: false, link_id: link.id }]);
  });

  it('keeps an unknown tag cookieless and answers link: false', async () => {
    const body = pending('made-up-tag');
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ link: false });
    const { rows } = await db.query<{ sid: string; vid: string; cookieless: boolean; ref_tag: string; ip: string | null }>(
      `SELECT sid, vid, cookieless, ref_tag, ip FROM sessions`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cookieless: true, ref_tag: 'made-up-tag' });
    expect(rows[0]!.sid).not.toBe(body.sid);
    expect(rows[0]!.vid.startsWith('cl_')).toBe(true);
    expect(rows[0]!.ip).toBe('203.0.113.0'); // truncated, like every cookieless visit
  });

  it('answers 204 with no body for ordinary requests', async () => {
    const res = await post(pageLoad('/'));
    expect(res.status).toBe(204);
  });
});

describe('chat capture (?kind=chat)', () => {
  const chat = (body: unknown) =>
    collect(
      new Request(`https://${HOST}/api/collect?kind=chat`, {
        method: 'POST',
        headers: { host: HOST, origin: `https://${HOST}`, 'user-agent': UA },
        body: JSON.stringify(body),
      }),
      { ip: '203.0.113.90' },
    );

  it('accepts a valid chat line and stores nothing while the site has chat capture off', async () => {
    const res = await chat({ vid: 'mem-vid-chat', sid: 'mem-sid-chat', cookieless: true, event: 'message', from: 'visitor', text: 'Hello there' });
    expect(res.status).toBe(204);
    expect((await db.query(`SELECT 1 FROM sessions`)).rows).toEqual([]);
    expect((await db.query(`SELECT 1 FROM events`)).rows).toEqual([]);
    expect((await db.query(`SELECT 1 FROM messages`)).rows).toEqual([]);
  });

  it('rejects malformed chat bodies', async () => {
    expect((await chat({ vid: 'mem-vid-chat', sid: 'mem-sid-chat', event: 'message' })).status).toBe(400); // nothing to capture
    expect((await chat({ vid: 'mem-vid-chat', sid: 'mem-sid-chat', event: 'shout', text: 'x' })).status).toBe(400);
    expect((await chat({ sid: 'mem-sid-chat', event: 'message', text: 'x' })).status).toBe(400);
  });
});

describe('native site privacy policy', () => {
  beforeEach(async () => { await db.query(`TRUNCATE messages, message_threads`); });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await updateSite(db, 'default', { settings: { persist: null, respect_privacy_signals: null, chat_capture: null } });
  });

  const request = (kind: string, body: unknown, headers: Record<string, string> = {}) => collect(
    new Request(`https://${HOST}/api/collect${kind ? `?kind=${kind}` : ''}`, {
      method: 'POST', headers: { host: HOST, origin: `https://${HOST}`, 'user-agent': UA, ...headers }, body: JSON.stringify(body),
    }), { ip: '203.0.113.77' },
  );

  it('forces cookieless identity and blocks replay while retaining opted-in chat', async () => {
    process.env.DOSSIER_IP_STORAGE = 'full';
    vi.stubEnv('IPINFO_TOKEN', 'fake-token');
    const lookupIp = vi.spyOn(enrich, 'lookupIp').mockResolvedValue(null);
    const lookupPtr = vi.spyOn(enrich, 'lookupPtr').mockResolvedValue(null);
    await updateSite(db, 'default', { settings: { persist: 'none', chat_capture: true } });
    const body = pageLoad('/', { cookieless: false, link_pending: true, ref_tag: 'fake' });
    expect((await request('', body)).status).toBe(200);
    const { rows } = await db.query<{ sid: string; vid: string; ip: string; cookieless: boolean; session_cookie_id: string | null; fingerprint_id: string | null }>(`SELECT sid, vid, ip, cookieless, session_cookie_id, fingerprint_id FROM sessions`);
    expect(rows[0]).toMatchObject({ ip: '203.0.113.0', cookieless: true, session_cookie_id: null, fingerprint_id: null });
    expect(rows[0]!.sid).not.toBe(body.sid);
    expect((await db.query(`SELECT 1 FROM identity_edges`)).rows).toHaveLength(0);
    expect((await db.query(`SELECT 1 FROM ptr_cache`)).rows).toHaveLength(0);
    expect(lookupIp).not.toHaveBeenCalled();
    expect(lookupPtr).not.toHaveBeenCalled();
    expect((await request('replay', { vid: rows[0]!.vid, sid: rows[0]!.sid, chunk_seq: 0, events: [{ type: 2 }] })).status).toBe(204);
    expect((await db.query(`SELECT 1 FROM replay_events`)).rows).toHaveLength(0);
    expect((await request('chat', { vid: body.vid, sid: body.sid, event: 'message', text: 'Hello' })).status).toBe(204);
    const messages = await db.query<{ session_id: string }>(`SELECT session_id FROM messages`);
    expect(messages.rows[0]!.session_id).toBe(rows[0]!.sid);
  });

  it('only accepts persistent ids in link mode with a registered link or linked session', async () => {
    await updateSite(db, 'default', { settings: { persist: 'link' } });
    const forged = pageLoad('/', { cookieless: false, ref_tag: 'unregistered' });
    await request('', forged);
    expect((await db.query<{ sid: string }>(`SELECT sid FROM sessions`)).rows[0]!.sid).not.toBe(forged.sid);
    const link = await createLink(db, 'default', { label: 'Recruiter' });
    const linked = pageLoad('/', { cookieless: false, ref_tag: link.slug });
    await request('', linked);
    await request('', { ...linked, ref_tag: undefined });
    await request('', { ...linked, ref_tag: 'unregistered' });
    expect((await db.query(`SELECT 1 FROM sessions WHERE sid = $1 AND link_id = $2 AND cookieless = false`, [linked.sid, link.id])).rows).toHaveLength(1);
    expect((await db.query(`SELECT event_count FROM sessions WHERE sid = $1`, [linked.sid])).rows).toEqual([{ event_count: 2 }]);
    expect((await request('replay', { sid: forged.sid, vid: forged.vid, chunk_seq: 0, events: [{ type: 2 }] })).status).toBe(204);
    expect((await db.query(`SELECT 1 FROM replay_events`)).rows).toHaveLength(0);
  });

  it('keeps 0.3-style persistent IDs and full IP storage when no site persist ceiling is set', async () => {
    vi.spyOn(enrich, 'lookupPtr').mockResolvedValue(null);
    const body = pageLoad('/', { cookieless: undefined });
    expect((await request('', body)).status).toBe(204);
    expect((await db.query(`SELECT sid, vid, ip, cookieless FROM sessions`)).rows)
      .toEqual([{ sid: body.sid, vid: body.vid, ip: '203.0.113.77', cookieless: false }]);
  });

  it('does not let an explicit default alias weaken the origin owner policy', async () => {
    await createSite(db, { id: 'privacy-owner', hosts: [HOST], settings: { persist: 'none', respect_privacy_signals: true } });
    try {
      await updateSite(db, 'default', { settings: { respect_privacy_signals: false } });
      const body = pageLoad('/', { site: 'default', cookieless: false });
      expect((await request('', body, { 'sec-gpc': '1' })).status).toBe(204);
      expect((await db.query(`SELECT 1 FROM sessions`)).rows).toHaveLength(0);
      await request('', body);
      const { rows } = await db.query<{ sid: string; cookieless: boolean }>(`SELECT sid, cookieless FROM sessions`);
      expect(rows[0]).toMatchObject({ cookieless: true });
      expect(rows[0]!.sid).not.toBe(body.sid);
    } finally {
      await db.query(`DELETE FROM sites WHERE id = 'privacy-owner'`);
      // updateSite also invalidates the cached site list.
      await updateSite(db, 'default', { settings: { respect_privacy_signals: null } });
    }
  });

  it.each(['sec-gpc', 'dnt'])('honors %s for analytics and replay while accepting opted-in chat', async (header) => {
    await updateSite(db, 'default', { settings: { chat_capture: true } });
    const headers = { [header]: '1' };
    const body = pageLoad('/');
    expect((await request('', body, headers)).status).toBe(204);
    expect((await request('replay', { vid: body.vid, sid: body.sid, chunk_seq: 0, events: [{ type: 2 }] }, headers)).status).toBe(204);
    for (const table of ['visitors', 'sessions', 'events', 'messages', 'replay_events', 'dossier_salts']) {
      expect((await db.query(`SELECT 1 FROM ${table}`)).rows).toHaveLength(0);
    }
    expect((await request('chat', { vid: body.vid, sid: body.sid, event: 'message', text: 'I need help' }, headers)).status).toBe(204);
    expect((await db.query(`SELECT body FROM messages`)).rows).toEqual([{ body: 'I need help' }]);
    expect((await db.query(`SELECT 1 FROM sessions`)).rows).toHaveLength(0);
    await updateSite(db, 'default', { settings: { respect_privacy_signals: false } });
    expect((await request('', body, headers)).status).toBe(204);
    expect((await db.query(`SELECT 1 FROM sessions`)).rows).toHaveLength(1);
  });
});
