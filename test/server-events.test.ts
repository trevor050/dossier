import {truncateFixture} from './reset-prospect-events.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { createCollectHandler } from '../src/server/collect.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { joinSession, pagePath } from '../src/server/join.js';
import { migrate } from '../src/server/migrations.js';
import { clearTeamMemo, networkHash, networkOf } from '../src/server/network.js';
import { parseServerEvents } from '../src/server/server-events.js';
import { createSite, hashServerKey, issueServerKey } from '../src/server/sites.js';

const TOKEN = 'test-admin-token-0123456789';
const COLLECTOR = 'dossier.example';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let db: Db;
let collect: ReturnType<typeof createCollectHandler>;
let admin: ReturnType<typeof createAdminHandler>;
let shopKey: string;
let blogKey: string;

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  process.env.DOSSIER_PTR = '0';
  delete process.env.IPINFO_TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  collect = createCollectHandler({ db });
  admin = createAdminHandler({ db });
  await createSite(db, { id: 'shop', hosts: ['shop.example'] });
  await createSite(db, { id: 'blog', hosts: ['blog.example'] });
  await createSite(db, { id: 'staff', hosts: ['staff.shop.example'], settings: { team: true } });
  shopKey = await issueServerKey(db, 'shop');
  blogKey = await issueServerKey(db, 'blog');
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, identity_edges, session_ips, dossier_salts, team_networks CASCADE`);
  await db.exec(`DELETE FROM events`);
  clearSaltCache();
  clearTeamMemo();
});

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

function browser(origin: string, body: Record<string, unknown>, ip: string) {
  return collect(
    new Request(`https://${COLLECTOR}/api/collect`, {
      method: 'POST',
      headers: { host: COLLECTOR, origin, 'user-agent': UA, 'accept-language': 'en-US' },
      body: JSON.stringify(body),
    }),
    { ip },
  );
}

/** A browser visit to `page` that started `startedSecondsAgo` ago, with optional extra events. */
function visitPage(sid: string, page: string, ip: string, opts: { startedSecondsAgo?: number; events?: Array<[string, number]>; origin?: string } = {}) {
  const started = opts.startedSecondsAgo ?? 300;
  return browser(
    opts.origin ?? 'https://shop.example',
    {
      vid: `v-${sid}`,
      sid,
      page,
      events: [
        { type: 'visit', ts: ago(started), seq: 0, data: { path: page } },
        ...(opts.events ?? []).map(([type, secondsAgo], i) => ({ type, ts: ago(secondsAgo), seq: i + 1 })),
      ],
    },
    ip,
  );
}

function server(body: unknown, key: string | null = shopKey, query = '?kind=server') {
  return collect(
    new Request(`https://${COLLECTOR}/api/collect${query}`, {
      method: 'POST',
      headers: { host: COLLECTOR, 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
    }),
    { ip: '10.0.0.1' },
  );
}

type Stored = { ok: boolean; events: Array<{ id: number; sid: string | null; joined: string | null; staff: boolean }> };

describe('server key auth', () => {
  it('requires a valid key and stores only its hash', async () => {
    expect((await server({ events: [{ name: 'x_event' }] }, null)).status).toBe(401);
    expect((await server({ events: [{ name: 'x_event' }] }, 'dsk_not-a-real-key')).status).toBe(401);
    expect((await server({ events: [{ name: 'x_event' }] }, shopKey, '?kind=server&site=blog')).status).toBe(403);
    const { rows } = await db.query<{ server_key_hash: string }>(`SELECT server_key_hash FROM sites WHERE id = 'shop'`);
    expect(rows[0]!.server_key_hash).toBe(hashServerKey(shopKey));
    expect(JSON.stringify(rows)).not.toContain(shopKey);
  });

  it('rotating a key revokes the old one', async () => {
    await createSite(db, { id: 'rotating' });
    const first = await issueServerKey(db, 'rotating');
    expect((await server({ events: [{ name: 'ping_event' }] }, first)).status).toBe(200);
    const second = await issueServerKey(db, 'rotating');
    expect((await server({ events: [{ name: 'ping_event' }] }, first)).status).toBe(401);
    expect((await server({ events: [{ name: 'ping_event' }] }, second)).status).toBe(200);
  });

  it('never answers a browser preflight with CORS', async () => {
    const res = await collect(new Request(`https://${COLLECTOR}/api/collect?kind=server`, { method: 'OPTIONS', headers: { origin: 'https://shop.example' } }));
    expect(res.status).toBe(405);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('validation', () => {
  it('rejects bad batches with the index of the bad event', () => {
    expect(parseServerEvents({})).toMatchObject({ ok: false });
    expect(parseServerEvents({ events: [{ name: 'ok_event' }, { name: '1bad' }] })).toEqual({ ok: false, error: expect.stringContaining('events[1]') });
    expect(parseServerEvents({ events: [{ name: 'a_event', ip: 'not-an-ip' }] })).toMatchObject({ ok: false });
    expect(parseServerEvents({ events: [{ name: 'a_event', sid: 'x' }] })).toMatchObject({ ok: false });
    expect(parseServerEvents({ events: [{ name: 'a_event', ts: ago(8 * 86400) }] })).toMatchObject({ ok: false });
    expect(parseServerEvents({ events: [{ name: 'a_event', props: { big: 'x'.repeat(5000) } }] })).toMatchObject({ ok: false });
    expect(parseServerEvents({ events: Array.from({ length: 101 }, () => ({ name: 'a_event' })) })).toMatchObject({ ok: false });
    const ok = parseServerEvents({ events: [{ name: 'a_event', page: 'https://shop.example/contact?x=1', ip: '::ffff:192.0.2.1', staff: true }] });
    expect(ok).toMatchObject({ ok: true, value: [{ name: 'a_event', page: '/contact?x=1', ip: '192.0.2.1', staff: true }] });
  });

  it('answers 400 for invalid JSON or events and 413 for oversized bodies', async () => {
    expect((await server({ events: [{ name: '' }] })).status).toBe(400);
    expect((await server({ events: [{ name: 'a_event', props: { pad: 'x'.repeat(3000) } }], pad: 'y'.repeat(300_000) })).status).toBe(413);
  });
});

describe('session join', () => {
  it('attaches an event with a known sid of the same site, never another site', async () => {
    await visitPage('known-session-1', '/contact', '192.0.2.10');
    const res = (await (await server({ events: [{ name: 'payment', sid: 'known-session-1', props: { amount: 20 } }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: 'known-session-1', joined: 'sid' });
    const blog = (await (await server({ events: [{ name: 'payment', sid: 'known-session-1', page: '/nowhere' }] }, blogKey)).json()) as Stored;
    expect(blog.events[0]).toMatchObject({ sid: null, joined: null });
    const { rows } = await db.query<{ source: string; data: unknown; site_id: string; event_count: number }>(
      `SELECT e.source, e.data, e.site_id, s.event_count FROM events e JOIN sessions s ON s.sid = e.sid WHERE e.type = 'payment'`,
    );
    expect(rows).toEqual([{ source: 'server', data: { amount: 20 }, site_id: 'shop', event_count: 2 }]);
  });

  it('prefers a session that submitted a form within 120 s on the same network', async () => {
    const ip = '192.0.2.20';
    await visitPage('page-only-sess', '/contact', ip, { startedSecondsAgo: 200 });
    await visitPage('form-submitter', '/contact', ip, { startedSecondsAgo: 400, events: [['form_submit', 30]] });
    const res = (await (await server({ events: [{ name: 'form_delivered', page: '/contact', ip }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: 'form-submitter', joined: 'form' });
  });

  it('ignores a form submit older than 120 s and falls back to the page rule', async () => {
    const ip = '192.0.2.21';
    await visitPage('stale-form-sess', '/contact', ip, { startedSecondsAgo: 600, events: [['form_submit', 300]] });
    const res = (await (await server({ events: [{ name: 'form_delivered', page: '/contact', ip }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: 'stale-form-sess', joined: 'page' });
  });

  it('joins by page within 30 minutes, never a session from another network, page or later start', async () => {
    const ip = '192.0.2.30';
    await visitPage('other-network', '/pricing', '192.0.2.31');
    await visitPage('other-page', '/about', ip);
    await visitPage('too-old', '/pricing', ip, { startedSecondsAgo: 45 * 60 });
    let res = (await (await server({ events: [{ name: 'quote_requested', page: '/pricing', ip }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: null, joined: null });

    await visitPage('right-one', '/pricing?ref=x', ip, { startedSecondsAgo: 600 });
    res = (await (await server({ events: [{ name: 'quote_requested', page: '/pricing', ip }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: 'right-one', joined: 'page' });

    // An event from before the session started never joins it.
    const later = '192.0.2.32';
    await visitPage('starts-later', '/pricing', later, { startedSecondsAgo: 600 });
    res = (await (await server({ events: [{ name: 'quote_requested', page: '/pricing', ip: later, ts: ago(20 * 60) }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: null });
  });

  it('without an IP joins only an unambiguous page match', async () => {
    await visitPage('lonely-visit', '/rare-page', '192.0.2.40');
    let res = (await (await server({ events: [{ name: 'lookup', page: '/rare-page' }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: 'lonely-visit', joined: 'page' });
    await visitPage('second-visit', '/rare-page', '192.0.2.41');
    res = (await (await server({ events: [{ name: 'lookup', page: '/rare-page' }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: null, joined: null });
    // No page and no network: nothing to match on.
    res = (await (await server({ events: [{ name: 'lookup' }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: null });
  });

  it('skips bots', async () => {
    await browser('https://shop.example', { vid: 'bot-visitor-1', sid: 'bot-session-1', page: '/contact', events: [{ type: 'visit', ts: ago(60), seq: 0 }], client: { webdriver: true } }, '192.0.2.50');
    const res = (await (await server({ events: [{ name: 'form_delivered', page: '/contact', ip: '192.0.2.50' }] })).json()) as Stored;
    expect(res.events[0]).toMatchObject({ sid: null });
  });

  it('exposes the join helper for reuse', async () => {
    const ip = '192.0.2.60';
    await visitPage('helper-session', '/signup', ip);
    const hash = await networkHash(db, ip);
    expect(await joinSession(db, { siteId: 'shop', ts: new Date(), page: '/signup', netHashes: [hash!] })).toMatchObject({
      sid: 'helper-session',
      rule: 'page',
    });
    expect(await joinSession(db, { siteId: 'blog', ts: new Date(), page: '/signup', netHashes: [hash!] })).toBeNull();
    expect(pagePath('/a/b/?x=1#y')).toBe('/a/b');
    expect(pagePath('/')).toBe('/');
  });

  it('stores unattached events with the site and shows attached ones in the session view', async () => {
    await visitPage('view-session', '/contact', '192.0.2.70');
    await server({ events: [{ name: 'form_delivered', sid: 'view-session' }, { name: 'orphan_event', page: '/x' }] });
    const orphan = await db.query<{ sid: string | null; vid: string | null; site_id: string; source: string }>(
      `SELECT sid, vid, site_id, source FROM events WHERE type = 'orphan_event'`,
    );
    expect(orphan.rows).toEqual([{ sid: null, vid: null, site_id: 'shop', source: 'server' }]);
    const res = await admin(
      new Request(`https://${COLLECTOR}/api/admin?api=session&sid=view-session&site=shop`, { headers: { authorization: `Bearer ${TOKEN}` } }),
    );
    const data = (await res.json()) as { events: Array<{ type: string; source?: string }> };
    expect(data.events.find((e) => e.type === 'form_delivered')).toMatchObject({ source: 'server' });
  });
});

describe('team networks', () => {
  it('hashes full IPv4 and the /64 of IPv6', () => {
    expect(networkOf('192.0.2.1')).toBe('192.0.2.1');
    expect(networkOf('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(networkOf('2001:db8:1:2:bbbb::9')).toBe('2001:db8:1:2::/64');
    expect(networkOf('garbage')).toBeNull();
  });

  it('marks a network that loads a team site, retroactively for the day, on every site', async () => {
    const office = '198.51.100.7';
    await visitPage('office-before', '/', office);
    await visitPage('public-person', '/', '198.51.100.8');
    await visitPage('staff-demo', '/', office, { origin: 'https://staff.shop.example' });
    await visitPage('office-after', '/pricing', office, { origin: 'https://blog.example' });

    const { rows } = await db.query<{ sid: string; staff: boolean; site_id: string }>(`SELECT sid, staff, site_id FROM sessions ORDER BY sid`);
    expect(Object.fromEntries(rows.map((r) => [r.sid, r.staff]))).toEqual({
      'office-after': true,
      'office-before': true,
      'public-person': false,
      'staff-demo': true,
    });
    const events = await db.query<{ staff: boolean }>(`SELECT DISTINCT staff FROM events WHERE sid = 'office-before'`);
    expect(events.rows).toEqual([{ staff: true }]);
    const team = await db.query<{ source: string }>(`SELECT source FROM team_networks`);
    expect(team.rows).toEqual([{ source: 'site:staff' }]);
    expect(JSON.stringify(team.rows)).not.toContain(office);

    // Views leave team traffic out by default and say how much they hid.
    const get = (params: string) =>
      admin(new Request(`https://${COLLECTOR}/api/admin?api=overview&site=shop&days=30${params}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
    const hidden = (await (await get('')).json()) as { people: Array<{ vids: string[] }>; hidden_staff_sessions: number };
    expect(hidden.people.map((p) => p.vids[0])).toEqual(['v-public-person']);
    expect(hidden.hidden_staff_sessions).toBe(1);
    const all = (await (await get('&staff=1')).json()) as { people: unknown[] };
    expect(all.people).toHaveLength(2);
  });

  it('flags server events from team networks or marked staff', async () => {
    const office = '198.51.100.9';
    await visitPage('staff-visit', '/', office, { origin: 'https://staff.shop.example' });
    const res = (await (await server({ events: [{ name: 'lookup', ip: office }, { name: 'lookup', staff: true }, { name: 'lookup' }] })).json()) as Stored;
    expect(res.events.map((e) => e.staff)).toEqual([true, true, false]);
  });

  it('does not let bots on a team site mark their network', async () => {
    await browser('https://staff.shop.example', { vid: 'crawler-visitor', sid: 'crawler-session', page: '/', events: [], client: { webdriver: true } }, '198.51.100.10');
    expect((await db.query(`SELECT 1 FROM team_networks`)).rows).toHaveLength(0);
  });
});
