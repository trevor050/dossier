import {truncateFixture} from './reset-prospect-events.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbInboxBackend, runInbox } from '../src/cli/inbox-command.js';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { groupItems, inboxList, visitSource, type InboxDetail, type InboxList } from '../src/server/admin/inbox.js';
import { CHAT_LINES_PER_MINUTE, createCollectHandler } from '../src/server/collect.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { isUnverifiedReply, onInboxMessage, parseMessage, parseMessages, storeMessage, toInboxMessage, type InboxEvent } from '../src/server/messages.js';
import { migrate } from '../src/server/migrations.js';
import { storedEventType } from '../src/server/validate.js';
import { clearTeamMemo } from '../src/server/network.js';
import { deleteVisitors, getSettings, pruneExpired } from '../src/server/retention.js';
import { createSite, getSite, invalidateSites, issueServerKey, updateSite } from '../src/server/sites.js';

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
  delete process.env.DOSSIER_NOTIFY_URL;
  db = await createPgliteDb();
  await migrate(db);
  collect = createCollectHandler({ db });
  admin = createAdminHandler({ db });
  await createSite(db, { id: 'shop', hosts: ['shop.example'], settings: { chat_capture: true } });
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
  await db.exec(`DELETE FROM events; DELETE FROM sessions; DELETE FROM messages; DELETE FROM message_threads`);
  clearSaltCache();
  clearTeamMemo();
});

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
let ipCounter = 1;
/** A fresh documentation-range address per use, so per-network rate limits never carry between tests. */
const freshIp = () => `198.51.100.${ipCounter++ % 250}`;

function browser(origin: string, body: Record<string, unknown>, ip: string, query = '') {
  return collect(
    new Request(`https://${COLLECTOR}/api/collect${query}`, {
      method: 'POST',
      headers: { host: COLLECTOR, origin, 'user-agent': UA, 'accept-language': 'en-US' },
      body: JSON.stringify(body),
    }),
    { ip },
  );
}

/** A browser visit: one request per page load (as the tracker sends them), the form submit on the last page. */
async function visit(
  sid: string,
  pages: string[],
  ip: string,
  opts: { startedSecondsAgo?: number; formSubmitSecondsAgo?: number; origin?: string; referrer?: string; activeSeconds?: number } = {},
) {
  const started = opts.startedSecondsAgo ?? 300;
  const step = Math.floor(started / (pages.length + 1));
  let res: Response | null = null;
  for (const [i, p] of pages.entries()) {
    const last = i === pages.length - 1;
    res = await browser(
      opts.origin ?? 'https://shop.example',
      {
        vid: `v-${sid}`,
        sid,
        page: p,
        referrer: i === 0 ? opts.referrer : undefined,
        events: [
          { type: 'visit', ts: ago(started - i * step), seq: i * 10, data: { path: p } },
          ...(last && opts.formSubmitSecondsAgo != null ? [{ type: 'form_submit', ts: ago(opts.formSubmitSecondsAgo), seq: i * 10 + 1 }] : []),
        ],
        ...(last && opts.activeSeconds != null
          ? { summary: { pageview_id: `pv-${sid}`, seq: 1, started_at: ago(started), active_seconds: opts.activeSeconds, session_seconds: started, pages } }
          : {}),
      },
      ip,
    );
  }
  return res!;
}

function post(body: unknown, key: string | null = shopKey, query = '?kind=message') {
  return collect(
    new Request(`https://${COLLECTOR}/api/collect${query}`, {
      method: 'POST',
      headers: { host: COLLECTOR, 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
    }),
    { ip: '10.0.0.1' },
  );
}

type Posted = { ok: boolean; messages: Array<{ id: string; session_id: string | null; joined_by: string | null; staff: boolean; duplicate: boolean }> };
const posted = async (body: unknown, key: string | null = shopKey) => (await (await post(body, key)).json()) as Posted;

function chat(body: Record<string, unknown>, ip: string, origin = 'https://shop.example') {
  return browser(origin, { event: 'message', from: 'visitor', ts: new Date().toISOString(), ...body }, ip, '?kind=chat');
}

function api<T>(route: string, params: Record<string, string> = {}, site = 'shop'): Promise<T> {
  const qs = new URLSearchParams({ api: route, site, ...params });
  return admin(new Request(`https://${COLLECTOR}/api/admin?${qs}`, { headers: { authorization: `Bearer ${TOKEN}` } })).then(async (r) => {
    const body = (await r.json()) as T & { error?: string };
    if (!r.ok) throw Object.assign(new Error(body.error ?? String(r.status)), { status: r.status });
    return body;
  });
}

function adminPost(route: string, body: unknown, site = 'shop', handler = admin) {
  return handler(
    new Request(`https://${COLLECTOR}/api/admin?api=${route}&site=${site}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', origin: `https://${COLLECTOR}`, host: COLLECTOR },
      body: JSON.stringify(body),
    }),
  );
}

const form = (over: Record<string, unknown> = {}) => ({
  kind: 'form',
  topic: 'quote',
  topic_label: 'A quote',
  subject: 'Quote request from Example School District',
  name: 'Pat Example',
  email: 'pat@example.org',
  org: 'Example School District',
  phone: '(555) 010-0142',
  body: 'Hello,\nCan someone call me about a quote?\n\nThanks, Pat',
  page: 'https://shop.example/contact',
  delivery: 'sent',
  provider: 'resend',
  ...over,
});

// ---- validation ---------------------------------------------------------------

describe('message validation', () => {
  it('accepts a form, keeps line breaks, splits a page URL into path and host', () => {
    const r = parseMessage(form({ fields: { role: 'IT director', seats: 40, consent: true, nested: { a: 1 } } }));
    expect(r).toMatchObject({
      ok: true,
      value: {
        kind: 'form',
        from: 'visitor',
        body: 'Hello,\nCan someone call me about a quote?\n\nThanks, Pat',
        page: '/contact',
        host: 'shop.example',
        delivery: 'sent',
        fields: { role: 'IT director', seats: 40, consent: true, nested: '{"a":1}' },
      },
    });
  });

  it('strips control characters and caps every length', () => {
    const r = parseMessage(form({ name: `Pat\u0000\u0007 Example${'x'.repeat(500)}`, body: `a\u0001b\r\nc${'y'.repeat(30_000)}`, subject: 's'.repeat(400) }));
    if (!r.ok) throw new Error(r.error);
    expect(r.value.name!.startsWith('Pat Example')).toBe(true);
    expect(r.value.name!.length).toBe(200);
    expect(r.value.body!.startsWith('ab\nc')).toBe(true);
    expect(r.value.body!.length).toBe(20_000);
    expect(r.value.subject!.length).toBe(300);
  });

  it('rejects wrong types, unknown kinds and deliveries, empty messages, bad ids and pages', () => {
    expect(parseMessage('nope')).toMatchObject({ ok: false });
    expect(parseMessage(form({ kind: 'sms' }))).toMatchObject({ ok: false, error: expect.stringContaining('kind') });
    expect(parseMessage(form({ delivery: 'maybe' }))).toMatchObject({ ok: false, error: expect.stringContaining('delivery') });
    expect(parseMessage(form({ name: 42 }))).toMatchObject({ ok: false, error: expect.stringContaining('name') });
    expect(parseMessage(form({ fields: [1, 2] }))).toMatchObject({ ok: false });
    expect(parseMessage(form({ staff: 'yes' }))).toMatchObject({ ok: false });
    expect(parseMessage(form({ from: 'admin' }))).toMatchObject({ ok: false });
    expect(parseMessage(form({ sid: 'x' }))).toMatchObject({ ok: false });
    expect(parseMessage(form({ id: 'has spaces' }))).toMatchObject({ ok: false });
    expect(parseMessage(form({ ip: 'not-an-ip' }))).toMatchObject({ ok: false });
    expect(parseMessage(form({ page: 'javascript:alert(1)' }))).toMatchObject({ ok: false });
    expect(parseMessage(form({ ts: ago(8 * 86400) }))).toMatchObject({ ok: false });
    expect(parseMessage({ kind: 'form', topic: 'quote' })).toMatchObject({ ok: false, error: expect.stringContaining('needs') });
    expect(parseMessage({ kind: 'chat', body: 'hi' })).toMatchObject({ ok: false, error: expect.stringContaining('thread') });
  });

  it("maps the inbox log's mailto_fallback to not_sent and ignores delivery on chats", () => {
    expect(parseMessage(form({ delivery: 'mailto_fallback' }))).toMatchObject({ ok: true, value: { delivery: 'not_sent' } });
    expect(parseMessage({ kind: 'chat', thread: 'conv-1', body: 'hi', delivery: 'sent' })).toMatchObject({ ok: true, value: { delivery: null } });
  });

  it('fills contact columns from same-meaning fields, and a chat thread from its sid', () => {
    const r = parseMessage({ kind: 'chat', sid: 'session-abc', from: 'form', fields: { 'Your name': 'Robin', 'E-mail': 'r@example.org', School: 'Maple Park', Phone: '555' } });
    expect(r).toMatchObject({ ok: true, value: { thread: 'session-abc', name: 'Robin', email: 'r@example.org', org: 'Maple Park', phone: '555', from: 'form' } });
    // An organization name is not a person's name.
    expect(parseMessage({ kind: 'form', fields: { 'Organization name': 'Town of X' } })).toMatchObject({ ok: true, value: { name: null, org: 'Town of X' } });
  });

  it('takes a batch or a single object, bounded', () => {
    expect(parseMessages({ messages: [form(), form()] })).toMatchObject({ ok: true, value: [{}, {}] });
    expect(parseMessages(form())).toMatchObject({ ok: true, value: [{ kind: 'form' }] });
    expect(parseMessages({ messages: [form(), { kind: 'x' }] })).toEqual({ ok: false, error: expect.stringContaining('messages[1]') });
    expect(parseMessages({ messages: Array.from({ length: 51 }, () => form()) })).toMatchObject({ ok: false });
    expect(parseMessages({ messages: [] })).toMatchObject({ ok: false });
  });
});

// ---- server ingest -----------------------------------------------------------------

describe('server ingest (?kind=message)', () => {
  it('requires the site server key; a browser can never post forms', async () => {
    expect((await post(form(), null)).status).toBe(401);
    expect((await post(form(), 'dsk_not-a-real-key')).status).toBe(401);
    expect((await post(form(), shopKey, '?kind=message&site=blog')).status).toBe(403);
    // A browser-style request with an allowed Origin but no key.
    const res = await browser('https://shop.example', form(), freshIp(), '?kind=message');
    expect(res.status).toBe(401);
    expect((await db.query(`SELECT 1 FROM messages`)).rows).toEqual([]);
  });

  it('answers 400 for invalid messages and 413 for oversized bodies', async () => {
    expect((await post({ messages: [{ kind: 'nope' }] })).status).toBe(400);
    expect((await post({ messages: [form()], pad: 'x'.repeat(300_000) })).status).toBe(413);
  });

  it('stores every field of a form for the key\'s site', async () => {
    const res = await posted(form({ fields: { role: 'IT director' }, city: 'Hamilton', region: 'NJ', country: 'US' }));
    expect(res.ok).toBe(true);
    const { rows } = await db.query<Record<string, unknown>>(`SELECT * FROM messages`);
    expect(rows).toHaveLength(1);
    const m = toInboxMessage(rows[0]!);
    expect(m).toMatchObject({
      site_id: 'shop',
      kind: 'form',
      from: 'visitor',
      topic: 'quote',
      topic_label: 'A quote',
      name: 'Pat Example',
      email: 'pat@example.org',
      org: 'Example School District',
      phone: '(555) 010-0142',
      fields: { role: 'IT director' },
      page: '/contact',
      host: 'shop.example',
      delivery: 'sent',
      provider: 'resend',
      staff: false,
      city: 'Hamilton',
      region: 'NJ',
      country: 'US',
      source: 'server',
    });
    expect(m.id).toMatch(/^msg_/);
    // The IP given to the API is never stored.
    expect(JSON.stringify(rows)).not.toContain('10.0.0.1');
  });

  it('never stores the same external id twice', async () => {
    const first = await posted(form({ id: 'line-uuid-1' }));
    const again = await posted(form({ id: 'line-uuid-1', subject: 'changed' }));
    expect(again.messages[0]).toMatchObject({ id: first.messages[0]!.id, duplicate: true });
    expect((await db.query(`SELECT 1 FROM messages`)).rows).toHaveLength(1);
    // Ids are per site.
    await posted(form({ id: 'line-uuid-1' }), blogKey);
    expect((await db.query(`SELECT 1 FROM messages`)).rows).toHaveLength(2);
  });

  it('joins a form to the session that just submitted it (form rule), never one of another site', async () => {
    const ip = freshIp();
    await visit('reader-only-1', ['/contact'], ip, { startedSecondsAgo: 200 });
    await visit('submitter-1', ['/', '/contact'], ip, { startedSecondsAgo: 400, formSubmitSecondsAgo: 20 });
    const res = await posted(form({ ip }));
    expect(res.messages[0]).toMatchObject({ session_id: 'submitter-1', joined_by: 'form' });
    const blog = await posted(form({ ip }), blogKey);
    expect(blog.messages[0]).toMatchObject({ session_id: null, joined_by: null });
  });

  it('joins by sid when the backend knows it, and keeps the visitor id', async () => {
    await visit('known-sid-1', ['/pricing'], freshIp());
    const res = await posted(form({ sid: 'known-sid-1' }));
    expect(res.messages[0]).toMatchObject({ session_id: 'known-sid-1', joined_by: 'sid' });
    const { rows } = await db.query<{ visitor_id: string }>(`SELECT visitor_id FROM messages`);
    expect(rows[0]!.visitor_id).toBe('v-known-sid-1');
  });

  it('leaves a message unattached when its IP\'s day salt is gone, instead of joining on page and time alone', async () => {
    // A visit three days ago: that day's network salt no longer exists.
    await db.exec(`
      INSERT INTO visitors (vid, display_name, site_id) VALUES ('v-old-net-1', 'Old', 'shop');
      INSERT INTO sessions (sid, vid, started_at, page, site_id) VALUES ('old-net-1', 'v-old-net-1', NOW() - INTERVAL '3 days' - INTERVAL '5 minutes', '/pricing', 'shop');
      INSERT INTO events (sid, vid, ts, type, page, site_id) VALUES ('old-net-1', 'v-old-net-1', NOW() - INTERVAL '3 days' - INTERVAL '4 minutes', 'visit', '/pricing', 'shop');`);
    const ts = new Date(Date.now() - 3 * 86_400_000).toISOString();
    // With an IP there is no network to compare: never attached.
    expect((await posted(form({ ip: freshIp(), page: '/pricing', ts }))).messages[0]).toMatchObject({ session_id: null, joined_by: null });
    // Without one, the unambiguous page rule still applies (control).
    expect((await posted(form({ page: '/pricing', ts }))).messages[0]).toMatchObject({ session_id: 'old-net-1', joined_by: 'page' });
  });

  it('never attaches a backfilled chat line to its thread\'s session when that session started after the line', async () => {
    await visit('thread-later-1', ['/'], freshIp(), { startedSecondsAgo: 60 });
    await posted({ kind: 'chat', thread: 'conv-late', body: 'joined', sid: 'thread-later-1', ts: ago(30) });
    // A line from before the session existed (a backend backfilling history) does not inherit it.
    expect((await posted({ kind: 'chat', thread: 'conv-late', body: 'earlier', ts: ago(600) })).messages[0]).toMatchObject({ session_id: null, joined_by: null });
    expect((await posted({ kind: 'chat', thread: 'conv-late', body: 'later', ts: ago(10) })).messages[0]).toMatchObject({ session_id: 'thread-later-1', joined_by: 'thread' });
  });

  it('never attaches to a named session that started after the message', async () => {
    await visit('later-session-1', ['/'], freshIp(), { startedSecondsAgo: 60 });
    expect((await posted(form({ sid: 'later-session-1', ts: ago(600) }))).messages[0]).toMatchObject({ session_id: null });
    expect((await posted(form({ sid: 'later-session-1', ts: ago(30) }))).messages[0]).toMatchObject({ session_id: 'later-session-1', joined_by: 'sid' });
  });

  it('copies place and network from the joined session when the backend sends none', async () => {
    const ip = freshIp();
    await db.query(`SELECT 1`);
    await visit('placed-1', ['/contact'], ip, { formSubmitSecondsAgo: 10 });
    await db.query(`UPDATE sessions SET geo = '{"city":"Trenton","region":"NJ","country":"US"}'::jsonb, ipinfo = '{"org":"AS0000 Example Net"}'::jsonb WHERE sid = 'placed-1'`);
    await posted(form({ ip }));
    const { rows } = await db.query<Record<string, unknown>>(`SELECT city, region, country, network_org FROM messages`);
    expect(rows[0]).toEqual({ city: 'Trenton', region: 'NJ', country: 'US', network_org: 'AS0000 Example Net' });
  });

  it('marks staff: the flag, a team session, a team site and a team network', async () => {
    expect((await posted(form({ staff: true }))).messages[0]!.staff).toBe(true);

    const teamIp = freshIp();
    await visit('team-visit-1', ['/'], teamIp, { origin: 'https://staff.shop.example' });
    // Same network on the shop site: its session is staff, and so is a form posted from it.
    await visit('team-shop-1', ['/contact'], teamIp, { formSubmitSecondsAgo: 10 });
    expect((await posted(form({ ip: teamIp }))).messages[0]).toMatchObject({ session_id: 'team-shop-1', staff: true });
    // Unjoined, but the network is a team network today.
    expect((await posted(form({ ip: teamIp, page: '/never-seen' }))).messages[0]).toMatchObject({ staff: true });

    const staffKey = await issueServerKey(db, 'staff');
    expect((await posted(form(), staffKey)).messages[0]!.staff).toBe(true);
    expect((await posted(form({ ip: freshIp() }))).messages[0]!.staff).toBe(false);
  });

  it('announces every stored message to onInboxMessage listeners; a failing listener changes nothing', async () => {
    const seen: InboxEvent[] = [];
    const offA = onInboxMessage((e) => void seen.push(e));
    const offB = onInboxMessage(() => {
      throw new Error('listener bug');
    });
    try {
      const res = await post(form());
      expect(res.status).toBe(200);
      await posted({ messages: [{ kind: 'chat', thread: 'conv-hook', body: 'first' }, { kind: 'chat', thread: 'conv-hook', from: 'operator', body: 'reply' }] });
      await posted(form({ id: 'dup-hook' }));
      await posted(form({ id: 'dup-hook' })); // duplicate: not announced again
    } finally {
      offA();
      offB();
    }
    expect(seen.map((e) => [e.site.id, e.message.kind, e.message.from, e.newThread])).toEqual([
      ['shop', 'form', 'visitor', true],
      ['shop', 'chat', 'visitor', true],
      ['shop', 'chat', 'operator', false],
      ['shop', 'form', 'visitor', true],
    ]);
    expect(seen[0]!.message.body).toContain('Can someone call me');
  });
});

// ---- browser chat capture ------------------------------------------------------------

describe('chat capture (?kind=chat)', () => {
  it('stores nothing on a site without chat_capture', async () => {
    const ip = freshIp();
    await visit('blog-chat-1', ['/'], ip, { origin: 'https://blog.example' });
    const res = await chat({ vid: 'v-blog-chat-1', sid: 'blog-chat-1', text: 'Hello?' }, ip, 'https://blog.example');
    expect(res.status).toBe(204);
    expect((await db.query(`SELECT 1 FROM messages`)).rows).toEqual([]);
  });

  it('stores visitor lines in the session thread, joined to that session, with the pre-chat form', async () => {
    const ip = freshIp();
    await visit('chat-session-1', ['/', '/packages'], ip);
    expect((await chat({ vid: 'v-chat-session-1', sid: 'chat-session-1', event: 'form', fields: { name: 'Robin Tech', email: 'robin@example.org', school: 'Maple Park' }, page: '/packages' }, ip)).status).toBe(204);
    expect((await chat({ vid: 'v-chat-session-1', sid: 'chat-session-1', text: 'Do you do district-wide MFA?\nThanks', page: '/packages' }, ip)).status).toBe(204);
    expect((await chat({ vid: 'v-chat-session-1', sid: 'chat-session-1', from: 'operator', text: 'Yes. Want a call?' }, ip)).status).toBe(204);
    const { rows } = await db.query<Record<string, unknown>>(`SELECT * FROM messages ORDER BY created_at, id`);
    const msgs = rows.map(toInboxMessage);
    expect(msgs.map((m) => [m.kind, m.from, m.thread, m.session_id, m.source])).toEqual([
      ['chat', 'form', 'chat-session-1', 'chat-session-1', 'browser'],
      ['chat', 'visitor', 'chat-session-1', 'chat-session-1', 'browser'],
      ['chat', 'operator', 'chat-session-1', 'chat-session-1', 'browser'],
    ]);
    expect(msgs[0]).toMatchObject({ name: 'Robin Tech', email: 'robin@example.org', org: 'Maple Park', host: 'shop.example' });
    expect(msgs[1]!.body).toBe('Do you do district-wide MFA?\nThanks');
    // The operator line keeps its role but is marked as captured in a browser: unverified.
    expect(msgs.map(isUnverifiedReply)).toEqual([false, false, true]);
    expect(JSON.stringify(rows)).not.toContain(ip);
  });

  it('tells listeners which lines are verified: server-key lines are, browser-captured ones are not', async () => {
    const seen: InboxEvent[] = [];
    const off = onInboxMessage((e) => void seen.push(e));
    try {
      const ip = freshIp();
      await visit('verify-1', ['/'], ip);
      await chat({ vid: 'v-verify-1', sid: 'verify-1', from: 'operator', text: 'browser says operator' }, ip);
      await posted({ kind: 'chat', thread: 'verify-1', from: 'operator', body: 'server says operator' });
    } finally {
      off();
    }
    expect(seen.map((e) => [e.message.body, e.message.source, e.verified, isUnverifiedReply(e.message)])).toEqual([
      ['browser says operator', 'browser', false, true],
      ['server says operator', 'server', true, false],
    ]);
  });

  it('lets a browser add only to its own conversations', async () => {
    const [ipA, ipB] = [freshIp(), freshIp()];
    await visit('owner-a', ['/'], ipA);
    await visit('intruder-b', ['/'], ipB);
    expect((await chat({ vid: 'v-owner-a', sid: 'owner-a', thread: 'widget-77', text: 'mine' }, ipA)).status).toBe(204);
    // Another visitor cannot append to it, nor post into another session's default thread.
    expect((await chat({ vid: 'v-intruder-b', sid: 'intruder-b', thread: 'widget-77', from: 'operator', text: 'fake reply' }, ipB)).status).toBe(409);
    expect((await chat({ vid: 'v-intruder-b', sid: 'intruder-b', thread: 'owner-a', from: 'operator', text: 'fake reply' }, ipB)).status).toBe(409);
    // The owner continues, also from a later session of the same visitor.
    expect((await chat({ vid: 'v-owner-a', sid: 'owner-a', thread: 'widget-77', text: 'still me' }, ipA)).status).toBe(204);
    await browser('https://shop.example', { vid: 'v-owner-a', sid: 'owner-a-2', page: '/', events: [{ type: 'visit', ts: ago(5), seq: 0 }] }, ipA);
    expect((await chat({ vid: 'v-owner-a', sid: 'owner-a-2', thread: 'widget-77', text: 'new tab' }, ipA)).status).toBe(204);
    const { rows } = await db.query<{ body: string; session_id: string }>(`SELECT body, session_id FROM messages ORDER BY seq`);
    expect(rows).toEqual([
      { body: 'mine', session_id: 'owner-a' },
      { body: 'still me', session_id: 'owner-a' },
      { body: 'new tab', session_id: 'owner-a-2' },
    ]);
    // A thread a backend started (not joined to this visitor) is not the browser's to append to.
    await posted({ kind: 'chat', thread: 'server-thread-1', body: 'from the backend' });
    expect((await chat({ vid: 'v-owner-a', sid: 'owner-a', thread: 'server-thread-1', text: 'hijack' }, ipA)).status).toBe(409);
  });

  it('binds a conversation started before the session was stored to that session, not to its network', async () => {
    const [ip, other] = [freshIp(), freshIp()];
    // The first lines arrive before the visitor's session exists.
    expect((await chat({ vid: 'v-early-1', sid: 'early-session-1', thread: 'early-conv', text: 'first' }, ip)).status).toBe(204);
    expect((await db.query(`SELECT owner_sid, owner_vid, source FROM message_threads`)).rows).toEqual([
      { owner_sid: 'early-session-1', owner_vid: null, source: 'browser' },
    ]);
    // Someone else on the same network cannot continue it; the claimed session can, from any network.
    expect((await chat({ vid: 'v-early-2', sid: 'early-session-2', thread: 'early-conv', text: 'same network, other visitor' }, ip)).status).toBe(409);
    await visit('early-session-1', ['/'], ip);
    expect((await chat({ vid: 'v-early-1', sid: 'early-session-1', thread: 'early-conv', text: 'from my phone' }, other)).status).toBe(204);
    // Once the session exists the claim carries the visitor, so the visitor's next session continues too.
    expect((await db.query(`SELECT owner_sid, owner_vid FROM message_threads`)).rows).toEqual([{ owner_sid: 'early-session-1', owner_vid: 'v-early-session-1' }]);
    await browser('https://shop.example', { vid: 'v-early-session-1', sid: 'early-session-1b', page: '/', events: [{ type: 'visit', ts: ago(5), seq: 0 }] }, other);
    expect((await chat({ vid: 'v-early-session-1', sid: 'early-session-1b', thread: 'early-conv', text: 'next day' }, other)).status).toBe(204);
    expect((await db.query(`SELECT body FROM messages ORDER BY seq`)).rows.map((r) => (r as { body: string }).body)).toEqual(['first', 'from my phone', 'next day']);
  });

  it('lets exactly one of two concurrent first writers claim a conversation', async () => {
    for (let round = 0; round < 5; round++) {
      const [ipA, ipB] = [freshIp(), freshIp()];
      await visit(`racer-a-${round}`, ['/'], ipA);
      await visit(`racer-b-${round}`, ['/'], ipB);
      const thread = `race-thread-${round}`;
      const statuses = await Promise.all([
        chat({ vid: `v-racer-a-${round}`, sid: `racer-a-${round}`, thread, text: 'a' }, ipA),
        chat({ vid: `v-racer-b-${round}`, sid: `racer-b-${round}`, thread, from: 'operator', text: 'b' }, ipB),
      ]).then((r) => r.map((x) => x.status).sort());
      expect(statuses).toEqual([204, 409]);
      const { rows } = await db.query<{ n: number; sessions: number }>(
        `SELECT COUNT(*)::int AS n, COUNT(DISTINCT session_id)::int AS sessions FROM messages WHERE thread = $1`,
        [thread],
      );
      expect(rows[0]).toEqual({ n: 1, sessions: 1 });
    }
  });

  it('uses the widget conversation id as the thread when given', async () => {
    const ip = freshIp();
    await visit('chat-session-2', ['/'], ip);
    await chat({ vid: 'v-chat-session-2', sid: 'chat-session-2', thread: 'widget-conv-9', text: 'hi' }, ip);
    const { rows } = await db.query<{ thread: string; session_id: string }>(`SELECT thread, session_id FROM messages`);
    expect(rows).toEqual([{ thread: 'widget-conv-9', session_id: 'chat-session-2' }]);
  });

  it('never trusts a cookieless browser\'s own ids: the line joins the derived session', async () => {
    const ip = freshIp();
    await browser('https://shop.example', { vid: 'mem-vid-x1', sid: 'mem-sid-x1', cookieless: true, page: '/', events: [{ type: 'visit', ts: ago(30), seq: 0 }] }, ip);
    const { rows: s } = await db.query<{ sid: string }>(`SELECT sid FROM sessions`);
    expect(s[0]!.sid).toMatch(/^cs_/);
    await chat({ vid: 'mem-vid-x1', sid: 'mem-sid-x1', cookieless: true, text: 'cookieless hello' }, ip);
    const { rows } = await db.query<{ session_id: string; thread: string }>(`SELECT session_id, thread FROM messages`);
    expect(rows).toEqual([{ session_id: s[0]!.sid, thread: s[0]!.sid }]);
  });

  it('marks lines from a team session as staff', async () => {
    const ip = freshIp();
    await visit('team-visit-2', ['/'], ip, { origin: 'https://staff.shop.example' });
    await visit('team-chat-2', ['/'], ip);
    await chat({ vid: 'v-team-chat-2', sid: 'team-chat-2', text: 'testing the widget' }, ip);
    const { rows } = await db.query<{ staff: boolean }>(`SELECT staff FROM messages`);
    expect(rows).toEqual([{ staff: true }]);
  });

  it(`limits stored lines to ${CHAT_LINES_PER_MINUTE} per minute per network`, async () => {
    const ip = freshIp();
    await visit('chatty-1', ['/'], ip);
    const statuses: number[] = [];
    for (let i = 0; i < CHAT_LINES_PER_MINUTE + 3; i++) statuses.push((await chat({ vid: 'v-chatty-1', sid: 'chatty-1', text: `line ${i}` }, ip)).status);
    expect(statuses.filter((s) => s === 204)).toHaveLength(CHAT_LINES_PER_MINUTE);
    expect(statuses.slice(-3)).toEqual([429, 429, 429]);
    expect((await db.query(`SELECT 1 FROM messages`)).rows).toHaveLength(CHAT_LINES_PER_MINUTE);
    // Another network is unaffected.
    const other = freshIp();
    await visit('chatty-2', ['/'], other);
    expect((await chat({ vid: 'v-chatty-2', sid: 'chatty-2', text: 'hi' }, other)).status).toBe(204);
  });

  it('stores the tracker\'s chat widget events as the chat_* types the chat funnel reads', async () => {
    const ip = freshIp();
    const ev = (event: string, extra: Record<string, unknown> = {}, i = 0) => ({ type: 'chat', ts: ago(60 - i), seq: 10 + i, data: { event, ...extra } });
    await browser(
      'https://shop.example',
      {
        vid: 'v-funnel-1',
        sid: 'funnel-1',
        page: '/',
        events: [
          { type: 'visit', ts: ago(90), seq: 0, data: { path: '/' } },
          ev('click', { engaged_ms: 1200 }, 1),
          ev('ready', { ms: 800 }, 2),
          ev('open', {}, 3),
          ev('start', {}, 4),
          ev('message', { from: 'visitor' }, 5),
          ev('message', { from: 'bot' }, 6),
          ev('message', { from: 'operator' }, 7),
          ev('fail', { reason: 'timeout' }, 8),
          ev('form', {}, 9),
          ev('nonsense', {}, 10),
        ],
      },
      ip,
    );
    const { rows } = await db.query<{ type: string; data: Record<string, unknown> }>(`SELECT type, data FROM events WHERE sid = 'funnel-1' ORDER BY seq`);
    expect(rows.map((r) => r.type)).toEqual([
      'visit',
      'chat_click',
      'chat_ready',
      'chat_open',
      'chat_start',
      'chat_message',
      'chat_reply',
      'chat_reply',
      'chat_fail',
      'chat_form',
      'chat',
    ]);
    expect(rows[2]!.data).toEqual({ event: 'ready', ms: 800 });
    expect(storedEventType('click_target', { event: 'click' })).toBe('click_target');
    expect(storedEventType('chat', null)).toBe('chat');
  });

  it('turns on and off with the site setting', async () => {
    await updateSite(db, 'shop', { settings: { chat_capture: null } });
    invalidateSites(db);
    try {
      const ip = freshIp();
      await visit('toggle-1', ['/'], ip);
      await chat({ vid: 'v-toggle-1', sid: 'toggle-1', text: 'hi' }, ip);
      expect((await db.query(`SELECT 1 FROM messages`)).rows).toEqual([]);
      expect((await getSite(db, 'shop'))!.settings.chat_capture).toBeUndefined();
    } finally {
      await updateSite(db, 'shop', { settings: { chat_capture: true } });
      invalidateSites(db);
    }
  });
});

// ---- dashboard API ------------------------------------------------------------------

describe('inbox list', () => {
  it('lists forms and chat threads newest first, scoped to the site', async () => {
    await posted(form({ subject: 'Oldest', ts: ago(3 * 3600) }));
    await posted({ messages: [
      { kind: 'chat', thread: 'conv-a', from: 'bot', body: 'Hi! What can we help with?', ts: ago(2 * 3600) },
      { kind: 'chat', thread: 'conv-a', from: 'visitor', body: 'Do you do MFA?', ts: ago(2 * 3600 - 30), name: 'Robin' },
      { kind: 'chat', thread: 'conv-a', from: 'operator', body: 'Yes', ts: ago(60) },
    ] });
    await posted(form({ subject: 'Newest form', ts: ago(600) }));
    await posted(form({ subject: 'On the blog' }), blogKey);
    const data = await api<InboxList>('inbox');
    expect(data.items.map((i) => i.subject ?? i.key)).toEqual(['t:conv-a', 'Newest form', 'Oldest']);
    const thread = data.items[0]!;
    expect(thread).toMatchObject({ kind: 'chat', messages: 3, visitor_messages: 1, name: 'Robin', preview: 'Do you do MFA?', first_at: expect.any(String) });
    expect(data.stats).toMatchObject({ total: 3, chats: 1, forms: 2, new_24h: 3 });
    expect((await api<InboxList>('inbox', {}, 'blog')).items.map((i) => i.subject)).toEqual(['On the blog']);
  });

  it('hides team tests by default, counts them, and shows them on request or by deep link', async () => {
    await posted(form({ subject: 'Real one' }));
    const test = await posted(form({ subject: 'Team test', staff: true }));
    let data = await api<InboxList>('inbox');
    expect(data.items.map((i) => i.subject)).toEqual(['Real one']);
    expect(data.stats.staff).toBe(1);
    data = await api<InboxList>('inbox', { staff: '1' });
    expect(data.items.map((i) => i.subject)).toEqual(['Team test', 'Real one']);
    data = await api<InboxList>('inbox', { focus: `m:${test.messages[0]!.id}` });
    expect(data.items.map((i) => i.subject)).toEqual(['Team test', 'Real one']);
    expect(data.focus).toBe(`m:${test.messages[0]!.id}`);
  });

  it('filters by kind, delivery and topic, and counts what was not emailed', async () => {
    await posted(form({ subject: 'Sent', delivery: 'sent', topic: 'quote' }));
    await posted(form({ subject: 'Failed', delivery: 'send_failed', topic: 'support', topic_label: 'Current client' }));
    await posted(form({ subject: 'Fallback', delivery: 'mailto_fallback', topic: 'quote' }));
    await posted({ kind: 'chat', thread: 'conv-f', body: 'chat line' });
    const subjects = async (p: Record<string, string>) => (await api<InboxList>('inbox', p)).items.map((i) => i.subject ?? i.kind);
    expect(await subjects({ delivery: 'failed' })).toEqual(['Fallback', 'Failed']);
    expect(await subjects({ delivery: 'sent' })).toEqual(['Sent']);
    expect(await subjects({ kind: 'chat' })).toEqual(['chat']);
    expect(await subjects({ topic: 'support' })).toEqual(['Failed']);
    const data = await api<InboxList>('inbox');
    expect(data.stats.not_emailed).toBe(2);
    expect(data.topics).toEqual([
      { topic: 'quote', label: 'A quote', count: 2 },
      { topic: 'support', label: 'Current client', count: 1 },
    ]);
  });

  it('searches name, org, email, text and fields, including any line of a chat, safely', async () => {
    await posted(form({ subject: 'Alpha', name: 'Dana Example', org: 'Northfield Library', email: 'dana@north.example', body: 'about backups' }));
    await posted(form({ subject: 'Beta', fields: { district: 'Lakewood' }, body: 'nothing special' }));
    await posted({ messages: [{ kind: 'chat', thread: 'conv-s', body: 'hello' }, { kind: 'chat', thread: 'conv-s', from: 'operator', body: 'we offer 100% coverage' }] });
    const keys = async (q: string) => (await api<InboxList>('inbox', { q })).items.map((i) => i.subject ?? i.key);
    expect(await keys('northfield')).toEqual(['Alpha']);
    expect(await keys('DANA@NORTH')).toEqual(['Alpha']);
    expect(await keys('BACKUPS')).toEqual(['Alpha']);
    expect(await keys('lakewood')).toEqual(['Beta']);
    expect(await keys('100%')).toEqual(['t:conv-s']);
    expect(await keys('%')).toEqual(['t:conv-s']); // a literal percent sign, not a wildcard
    expect(await keys("'; DROP TABLE messages; --")).toEqual([]);
    expect((await db.query(`SELECT 1 FROM messages`)).rows.length).toBe(4);
  });

  it('pages at 60, lists all on request, and always includes a deep-linked item', async () => {
    const batch = Array.from({ length: 50 }, (_, i) => form({ subject: `Form ${i}`, ts: ago(1000 + i * 10) }));
    await posted({ messages: batch });
    const old = await posted({ messages: Array.from({ length: 20 }, (_, i) => form({ subject: `Old ${i}`, ts: ago(5000 + i * 10) })) });
    let data = await api<InboxList>('inbox');
    expect(data.items).toHaveLength(60);
    expect(data.matching).toBe(70);
    expect(data.next).toEqual(expect.any(String));
    const second = await api<InboxList>('inbox', { cursor: data.next! });
    expect(second.items.map((i) => i.subject)).toEqual(Array.from({ length: 10 }, (_, i) => `Old ${i + 10}`));
    expect(second.next).toBeNull();
    data = await api<InboxList>('inbox', { all: '1' });
    expect(data.items).toHaveLength(70);
    expect(data.next).toBeNull();
    // A deep-linked item beyond the page is fetched on its own and shown first.
    const last = old.messages[19]!.id;
    data = await api<InboxList>('inbox', { focus: last });
    expect(data.items).toHaveLength(61);
    expect(data.items[0]!.key).toBe(`m:${last}`);
  });

  it('pages items with the same timestamp exactly, across a seq digit boundary', async () => {
    // seq values 95..106: text ordering would put 100..106 before 95..99.
    await db.exec(`ALTER TABLE messages ALTER COLUMN seq RESTART WITH 95`);
    const ts = ago(60);
    await posted({ messages: Array.from({ length: 12 }, (_, i) => form({ subject: `Same ${i}`, ts })) });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: InboxList = await api<InboxList>('inbox', { limit: '3', ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((i) => i.subject!));
      cursor = page.next;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(4);
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => `Same ${11 - i}`));
  });

  it('pages, searches and deep-links across more than 10,000 messages (no scan cap)', async () => {
    await db.exec(`
      INSERT INTO messages (id, site_id, kind, subject, body, created_at)
      SELECT 'msg_bulk_' || g, 'shop', 'form', 'Bulk ' || g, CASE WHEN g = 1 THEN 'the oldest one mentions zebrafish' ELSE 'filler' END,
             NOW() - (g * INTERVAL '1 minute')
        FROM generate_series(1, 10050) AS g`);
    // The oldest row is the 10,050th newest: search and focus still find it.
    expect((await api<InboxList>('inbox', { q: 'zebrafish' })).items.map((i) => i.key)).toEqual(['m:msg_bulk_1']);
    const focused = await api<InboxList>('inbox', { focus: 'msg_bulk_1' });
    expect(focused.items[0]!.key).toBe('m:msg_bulk_1');
    expect(focused.stats.total).toBe(10050);
    // Keyset pages cover every item exactly once.
    const seen = new Set<string>();
    let cursor: string | null = null;
    do {
      const page: InboxList = await api<InboxList>('inbox', { limit: '1000', ...(cursor ? { cursor } : {}) });
      for (const i of page.items) seen.add(i.key);
      cursor = page.next;
    } while (cursor);
    expect(seen.size).toBe(10050);
  });

  it('badge counts items new in 24 hours, without team tests', async () => {
    await posted(form({ ts: ago(3 * 86400) }));
    await posted(form());
    await posted(form({ staff: true }));
    await posted({ messages: [{ kind: 'chat', thread: 'conv-b', body: 'a' }, { kind: 'chat', thread: 'conv-b', body: 'b' }] });
    expect(await api('inbox_badge')).toEqual({ new_24h: 2, total: 3 });
  });

  it('groups only what it is given (unit)', () => {
    const base = toInboxMessage({ id: 'msg_1', site_id: 'shop', kind: 'form', created_at: new Date().toISOString(), staff: false, source: 'server' });
    expect(groupItems([base])[0]).toMatchObject({ key: 'm:msg_1', messages: 1, preview: '' });
    expect(inboxList).toBeTypeOf('function');
  });
});

describe('inbox item', () => {
  it('shows a form in full with the visit before it was sent', async () => {
    const ip = freshIp();
    await visit('detail-visit-1', ['/?utm_source=newsletter&utm_medium=email&utm_campaign=fall', '/packages', '/contact'], ip, {
      startedSecondsAgo: 600,
      formSubmitSecondsAgo: 15,
      activeSeconds: 337,
    });
    const res = await posted(form({ ip, fields: { role: 'IT director' } }));
    const d = await api<InboxDetail>('inbox_item', { key: `m:${res.messages[0]!.id}` });
    expect(d.item).toMatchObject({ kind: 'form', delivery: 'sent', joined: true });
    expect(d.messages[0]!.body).toBe('Hello,\nCan someone call me about a quote?\n\nThanks, Pat');
    expect(d.fields).toEqual({ role: 'IT director' });
    expect(d.visit).toMatchObject({
      sid: 'detail-visit-1',
      vid: 'v-detail-visit-1',
      landing: '/?utm_source=newsletter&utm_medium=email&utm_campaign=fall',
      source: 'Campaign · newsletter / email · fall',
      pages: ['/?utm_source=newsletter&utm_medium=email&utm_campaign=fall', '/packages', '/contact'],
      views: 3,
      engaged_seconds: 337,
      device: 'Chrome on macOS (desktop)',
    });
    // A bare message id works too.
    expect((await api<InboxDetail>('inbox_item', { key: res.messages[0]!.id })).item.key).toBe(`m:${res.messages[0]!.id}`);
  });

  it('shows a chat thread as a transcript; a line id opens its thread', async () => {
    const res = await posted({ messages: [
      { kind: 'chat', thread: 'conv-t', from: 'form', fields: { name: 'Robin', email: 'robin@example.org' }, ts: ago(300) },
      { kind: 'chat', thread: 'conv-t', from: 'visitor', body: 'Question?', ts: ago(200) },
      { kind: 'chat', thread: 'conv-t', from: 'operator', body: 'Answer.', ts: ago(100) },
    ] });
    const d = await api<InboxDetail>('inbox_item', { key: `m:${res.messages[2]!.id}` });
    expect(d.item).toMatchObject({ key: 't:conv-t', kind: 'chat', name: 'Robin', email: 'robin@example.org' });
    expect(d.messages.map((m) => [m.from, m.body])).toEqual([
      ['form', null],
      ['visitor', 'Question?'],
      ['operator', 'Answer.'],
    ]);
    expect(d.fields).toEqual({ name: 'Robin', email: 'robin@example.org' });
    expect(d.visit_missing).toBe('not_joined');
  });

  it('says when the visit behind a message was deleted by retention, and lists related messages', async () => {
    await visit('expiring-1', ['/contact'], freshIp());
    const a = await posted(form({ sid: 'expiring-1', subject: 'First' }));
    await posted(form({ subject: 'Second, same email', ts: ago(60) }));
    await db.query(`DELETE FROM sessions WHERE sid = 'expiring-1'`);
    const d = await api<InboxDetail>('inbox_item', { key: a.messages[0]!.id });
    expect(d.visit).toBeNull();
    expect(d.visit_missing).toBe('expired');
    expect(d.related.map((r) => r.subject)).toEqual(['Second, same email']);
  });

  it('answers 404 for unknown keys and keys of another site', async () => {
    const res = await posted(form(), blogKey);
    await expect(api('inbox_item', { key: 'm:msg_nope' })).rejects.toMatchObject({ status: 404 });
    await expect(api('inbox_item', { key: res.messages[0]!.id })).rejects.toMatchObject({ status: 404 });
    await expect(api('inbox_item', {})).rejects.toMatchObject({ status: 400 });
  });

  it('names where a visit came from', () => {
    expect(visitSource({ link_label: 'Colgate admissions', ref_tag: 'x', referrer: null, landing: '/' })).toBe('Link · Colgate admissions');
    expect(visitSource({ link_label: null, ref_tag: null, referrer: 'https://www.google.com/', landing: '/' })).toBe('Search · google.com');
    expect(visitSource({ link_label: null, ref_tag: null, referrer: 'https://www.linkedin.com/feed', landing: '/' })).toBe('Social · linkedin.com');
    expect(visitSource({ link_label: null, ref_tag: null, referrer: 'https://partner.example/page', landing: '/' })).toBe('Referral · partner.example');
    expect(visitSource({ link_label: null, ref_tag: null, referrer: null, landing: '/' })).toBe('Direct');
  });
});

describe('retention and deletion', () => {
  it('deletes one form, a whole chat thread, a visitor\'s or an email address\'s messages', async () => {
    const a = await posted(form({ subject: 'Delete me' }));
    await posted({ messages: [{ kind: 'chat', thread: 'conv-d', body: 'a' }, { kind: 'chat', thread: 'conv-d', body: 'b' }] });
    await visit('del-visitor-1', ['/'], freshIp());
    await posted(form({ sid: 'del-visitor-1', email: 'keep@example.org' }));
    await posted(form({ email: 'Gone@Example.org' }));
    await posted(form({ email: 'gone@example.org' }));
    await posted(form({ email: 'gone@example.org' }), blogKey);

    const del = async (body: unknown) => (await (await adminPost('inbox_delete', body)).json()) as { deleted?: number; error?: string };
    expect(await del({ key: a.messages[0]!.id })).toMatchObject({ deleted: 1 });
    expect(await del({ key: 't:conv-d' })).toMatchObject({ deleted: 2 });
    expect(await del({ visitor: 'v-del-visitor-1' })).toMatchObject({ deleted: 1 });
    expect(await del({ email: 'GONE@example.org' })).toMatchObject({ deleted: 2 });
    expect(await del({ key: 't:conv-d' })).toMatchObject({ error: 'not_found' });
    expect((await adminPost('inbox_delete', {})).status).toBe(400);
    // The blog's message with the same address is untouched.
    expect((await db.query(`SELECT site_id FROM messages`)).rows).toEqual([{ site_id: 'blog' }]);
  });

  it('deleting by email removes whole conversations and forms that name the address, atomically, with counts', async () => {
    // A chat whose pre-chat form gave the address; the team's replies carry no email at all.
    await posted({ messages: [
      { kind: 'chat', thread: 'conv-email', from: 'form', fields: { 'Email address': 'Robin@Example.org', Name: 'Robin' }, ts: ago(300) },
      { kind: 'chat', thread: 'conv-email', from: 'visitor', body: 'question', ts: ago(200) },
      { kind: 'chat', thread: 'conv-email', from: 'operator', body: 'answer', ts: ago(100) },
    ] });
    await posted(form({ email: 'robin@example.org', subject: 'column match' }));
    await posted(form({ email: null, name: 'Robin', fields: { contact: ' robin@example.org ' }, subject: 'field match' }));
    await posted(form({ email: 'someone@example.org', subject: 'keep' }));
    await posted({ kind: 'chat', thread: 'conv-other', body: 'mentions robin@example.org in text only' });
    const res = await adminPost('inbox_delete', { email: 'ROBIN@example.org' });
    expect(await res.json()).toMatchObject({ ok: true, messages: 5, forms: 2, chats: 1 });
    expect((await db.query(`SELECT subject, thread FROM messages ORDER BY seq`)).rows).toEqual([
      { subject: 'keep', thread: null },
      { subject: null, thread: 'conv-other' },
    ]);
    // The deleted conversation's owner record went with it.
    expect((await db.query(`SELECT thread FROM message_threads ORDER BY thread`)).rows).toEqual([{ thread: 'conv-other' }]);
  });

  it('deleting a visitor removes their whole conversations, including lines not joined to them', async () => {
    const ip = freshIp();
    await visit('conv-owner-1', ['/'], ip);
    // The team's greeting arrives first and joins nothing; the visitor's reply joins the session.
    await posted({ kind: 'chat', thread: 'conv-v', from: 'bot', body: 'Hi!', ts: ago(120) });
    await posted({ kind: 'chat', thread: 'conv-v', from: 'visitor', body: 'hello', sid: 'conv-owner-1', ts: ago(60) });
    const { rows: before } = await db.query<{ visitor_id: string | null }>(`SELECT visitor_id FROM messages ORDER BY seq`);
    expect(before).toEqual([{ visitor_id: null }, { visitor_id: 'v-conv-owner-1' }]);
    expect(await (await adminPost('inbox_delete', { visitor: 'v-conv-owner-1' })).json()).toMatchObject({ messages: 2, chats: 1, forms: 0 });

    await visit('conv-owner-2', ['/'], ip);
    await posted({ kind: 'chat', thread: 'conv-w', from: 'bot', body: 'Hi!', ts: ago(120) });
    await posted({ kind: 'chat', thread: 'conv-w', from: 'visitor', body: 'hello', sid: 'conv-owner-2', ts: ago(60) });
    expect((await deleteVisitors(db, ['v-conv-owner-2'])).messages).toBe(2);
    expect((await db.query(`SELECT 1 FROM messages`)).rows).toEqual([]);
  });

  it('deleting a visitor deletes their messages; retention never prunes messages', async () => {
    await visit('old-visit-1', ['/contact'], freshIp());
    await posted(form({ sid: 'old-visit-1', subject: 'joined' }));
    await posted(form({ subject: 'unjoined' }));
    // Everything ages past retention.
    await db.query(`UPDATE sessions SET started_at = NOW() - INTERVAL '3000 days'`);
    await db.query(`UPDATE messages SET created_at = NOW() - INTERVAL '3000 days'`);
    await pruneExpired(db, await getSettings(db), 1000);
    expect((await db.query(`SELECT 1 FROM sessions`)).rows).toEqual([]);
    expect((await db.query(`SELECT subject FROM messages ORDER BY subject`)).rows).toEqual([{ subject: 'joined' }, { subject: 'unjoined' }]);

    await visit('person-del-1', ['/'], freshIp());
    await posted(form({ sid: 'person-del-1', subject: 'from the person' }));
    const result = await deleteVisitors(db, ['v-person-del-1']);
    expect(result.messages).toBe(1);
    expect((await db.query(`SELECT subject FROM messages WHERE subject = 'from the person'`)).rows).toEqual([]);
  });

  it('refuses deletion in demo mode', async () => {
    const demo = createAdminHandler({ db, demo: true });
    const res = await posted(form());
    expect((await adminPost('inbox_delete', { key: res.messages[0]!.id }, 'shop', demo)).status).toBe(403);
  });
});

describe('dossier inbox (CLI)', () => {
  async function run(argv: string[]) {
    const lines: string[] = [];
    const code = await runInbox(dbInboxBackend(db, 'shop', false), argv, (l) => lines.push(l));
    return { code, out: lines.join('\n') };
  }

  it('lists, shows and removes', async () => {
    const ip = freshIp();
    await visit('cli-visit-1', ['/', '/contact'], ip, { formSubmitSecondsAgo: 5 });
    const res = await posted(form({ ip, delivery: 'send_failed' }));
    await posted(form({ subject: 'Team test', staff: true }));
    await posted({ messages: [{ kind: 'chat', thread: 'conv-cli', body: 'hello from chat' }, { kind: 'chat', thread: 'conv-cli', from: 'operator', body: 'hi back' }] });

    let r = await run(['list']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('2 in the inbox');
    expect(r.out).toContain('1 not emailed');
    expect(r.out).toContain('1 team tests hidden');
    expect(r.out).toContain('EMAIL FAILED');
    expect(r.out).toContain('t:conv-cli');
    expect(r.out).not.toContain('Team test');
    expect((await run(['list', '--staff'])).out).toContain('Team test');
    expect((await run(['list', '--kind', 'chat'])).out).not.toContain('Pat Example');

    r = await run(['show', res.messages[0]!.id]);
    expect(r.out).toContain('Can someone call me about a quote?');
    expect(r.out).toContain('Visit before sending');
    expect(r.out).toContain('/ -> /contact');
    r = await run(['show', 't:conv-cli']);
    expect(r.out).toMatch(/visitor: hello from chat[\s\S]*operator: hi back/);
    expect((await run(['show', 'm:nope'])).code).toBe(1);

    expect((await run(['rm', 't:conv-cli'])).out).toBe('Deleted 1 conversation (2 messages).');
    expect((await run(['rm', '--email', 'pat@example.org'])).out).toBe('Deleted 2 forms (2 messages).');
    expect((await run(['rm'])).code).toBe(1);
    expect((await run(['frobnicate'])).code).toBe(1);
  });
});

// Imported for its side effect of type-checking the full shape of storeMessage's options.
void storeMessage;
