import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { buildPayload, sendPayload, type FetchFn } from '../src/server/alerts/channels.js';
import { installPreset, presetRules } from '../src/server/alerts/defaults.js';
import { detectMoments } from '../src/server/alerts/detect.js';
import { listDeliveries, runAlerts, saveRule, testRule, type DeliveryRow } from '../src/server/alerts/engine.js';
import { chunks, clean, md, ntfyCap } from '../src/server/alerts/escape.js';
import { parseSpec, SpecError, type RuleSpec } from '../src/server/alerts/spec.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { storeMessage, parseMessage } from '../src/server/messages.js';
import { migrate } from '../src/server/migrations.js';
import { invalidateOutreach } from '../src/server/outreach/model.js';
import { importSends } from '../src/server/outreach/sends.js';
import { createSite, getSite, invalidateSites, type Site } from '../src/server/sites.js';
import { writeVisit, type SyntheticVisit } from '../src/demo/visit-writer.js';

const TOKEN = 'test-admin-token-0123456789';
const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 9, 17); // 12:00 ET
const ENV = { DOSSIER_ALERT_DISCORD_URL: 'https://discord.com/api/webhooks/1/secret-hook', DOSSIER_ALERT_NTFY_URL: 'https://ntfy.sh/secret-topic' };
let db: Db;

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  delete process.env.DOSSIER_NOTIFY_URL;
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, {
    id: 'acme',
    hosts: ['acme.example', 'demo.acme.example'],
    settings: { timezone: 'America/New_York', sender_check_page: '/contacted', home_countries: 'US', target_segments: 'k12,gov' },
  });
});

afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`TRUNCATE visitors, links, sends, campaigns CASCADE`);
  await db.exec(`DELETE FROM events; DELETE FROM sessions; DELETE FROM messages; DELETE FROM message_threads;
    DELETE FROM alert_rules; DELETE FROM alert_moments; DELETE FROM alert_subjects; DELETE FROM alert_deliveries`);
  invalidateOutreach(db);
});

async function site(): Promise<Site> {
  invalidateSites(db);
  return (await getSite(db, 'acme'))!;
}

const CHANNELS = [
  { id: 'discord', type: 'discord' as const, url_env: 'DOSSIER_ALERT_DISCORD_URL' },
  { id: 'ntfy', type: 'ntfy' as const, url_env: 'DOSSIER_ALERT_NTFY_URL' },
];

async function rule(id: string, spec: Partial<RuleSpec> & Pick<RuleSpec, 'triggers'>, opts: { shadow?: boolean; started?: boolean } = {}) {
  await saveRule(db, 'acme', { id, spec: { actions: CHANNELS, ...spec }, shadow: opts.shadow ?? true });
  // Pretend the rule has been running for a while (no backfill pass) unless a test checks backfill.
  if (opts.started !== false) await db.query(`UPDATE alert_rules SET started_at = $1 WHERE id = $2`, [new Date(NOW - 24 * H).toISOString(), id]);
}

let sidN = 0;
async function visit(v: Partial<SyntheticVisit> & { start: Date }, net?: string): Promise<string> {
  const sid = v.sid ?? `sess_${++sidN}_${Math.random().toString(36).slice(2, 8)}`;
  await writeVisit(db, 'acme', { sid, vid: `vid_${sid}`, host: 'acme.example', pages: [{ path: '/', at: 0, active: 20 }], geo: { country: 'US' }, ...v });
  if (net) await db.query(`UPDATE sessions SET net_hash = $2 WHERE sid = $1`, [sid, net]);
  return sid;
}

async function form(fields: Record<string, unknown>, now = NOW) {
  const r = parseMessage({ kind: 'form', ts: new Date(now - 60_000).toISOString(), ...fields }, now);
  if (!r.ok) throw new Error(r.error);
  return storeMessage(db, await site(), r.value, { source: 'server' });
}

async function chat(fields: Record<string, unknown>, source: 'server' | 'browser' = 'server') {
  const r = parseMessage({ kind: 'chat', ...fields }, NOW);
  if (!r.ok) throw new Error(r.error);
  return storeMessage(db, await site(), r.value, { source });
}

async function sends(rows: string[]) {
  await importSends(db, 'acme', { filename: '2026-12-01-wave.csv', csv: ['token,email,name,org,domains,sent_at', ...rows].join('\n') });
  invalidateOutreach(db);
}

const run = (o: { now?: number; fetch?: FetchFn; env?: Record<string, string> } = {}) =>
  runAlerts(db, { now: o.now ?? NOW, env: { ...ENV, ...o.env }, fetch: o.fetch ?? noFetch, dashboard: 'https://dash.example/api/admin' });
const noFetch: FetchFn = async () => {
  throw new Error('network must not be used');
};
const deliveries = async (rule?: string) => (await listDeliveries(db, 'acme', { rule, limit: 500 })).reverse();
const groupsOf = (ds: DeliveryRow[]) => [...new Set(ds.map((d) => d.delivery_group))];

describe('escaping', () => {
  test('mentions, markdown and control characters from visitor text are neutralized', () => {
    const evil = '@everyone hi <@&123> <@456> <#789> [click](https://evil.example) **bold** `x` ‮reversed\u0007';
    const out = md(evil);
    expect(out).not.toMatch(/@everyone\b/);
    expect(out).toContain('@​everyone');
    expect(out).toContain('\\<@&123\\>');
    expect(out).toContain('\\<@456\\>');
    expect(out).toContain('\\[click\\](https://evil.example)');
    expect(out).toContain('\\*\\*bold\\*\\*');
    expect(out).not.toMatch(/[‮\u0007]/);
    expect(clean('@HERE now')).toBe('@​HERE now');
  });

  test('chunks split on lines, hard-split long lines without stranding an escape, ntfy caps by bytes', () => {
    const parts = chunks(['a'.repeat(1500), 'b'.repeat(1500), 'c'.repeat(10)].join('\n'));
    expect(parts.map((p) => p.length)).toEqual([1500, 1511]);
    const long = chunks(`${'x'.repeat(1989)}\\*rest`);
    expect(long[0]!.endsWith('\\')).toBe(false);
    expect(long.every((p) => p.length <= 1990)).toBe(true);
    const capped = ntfyCap('é'.repeat(3000));
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(3900);
    expect(capped).toMatch(/full text in the portal\)$/);
  });

  test('a discord payload never allows mentions and never stores the URL', () => {
    const msg = { title: 'T', full: '@everyone', discord: md('@everyone <@&1>'), minimal: 'm', link: 'https://x', urgent: true, kind: 'form' as const };
    const p = buildPayload(CHANNELS[0]!, msg, ENV);
    expect(p.bodies[0]).toMatchObject({ allowed_mentions: { parse: [] } });
    expect(JSON.stringify(p)).not.toContain('secret-hook');
    const n = buildPayload(CHANNELS[1]!, msg, ENV);
    expect(n.detail).toBe('minimal'); // public ntfy.sh topic
    expect(JSON.stringify(n)).not.toContain('secret-topic');
  });
});

describe('spec validation', () => {
  test('rejects secrets in specs, unknown triggers and a dedupe window shorter than the moment window', () => {
    expect(() => parseSpec({ triggers: [{ type: 'inbox_form' }], actions: [{ id: 'd', type: 'discord', url_env: 'DATABASE_URL' }] })).toThrow(SpecError);
    expect(() => parseSpec({ triggers: [{ type: 'nope' }] })).toThrow(/triggers\[0\]/);
    expect(() => parseSpec({ triggers: [{ type: 'server_event' }] })).toThrow(/needs events/);
    expect(() => parseSpec({ triggers: [{ type: 'inbox_form' }], dedupe_days: 1, window_hours: 48 })).toThrow(/dedupe_days/);
    expect(() => parseSpec({ triggers: [{ type: 'intent', cta: '(' }] })).toThrow(/regex/);
    const ok = parseSpec({ triggers: [{ type: 'inbox_form' }], unknown: 1 });
    expect(ok).toMatchObject({ throttle_minutes: 30, hold_seconds: 90, dedupe_days: 8, actions: [] });
    for (const r of presetRules('aentech')) expect(parseSpec(r.spec)).toEqual(r.spec);
  });
});

describe('inbox triggers', () => {
  test('a form alerts once per channel with its text; a failed email gets the loud headline', async () => {
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0 });
    await form({ name: 'Pat <@&999>', email: 'pat@school.example', body: 'We need help @everyone', delivery: 'send_failed', topic: 'contact', id: 'line-1' });
    let s = await run();
    expect(s.sites[0]!.rules[0]).toMatchObject({ messages: 1, moments: 1 });
    const ds = await deliveries();
    expect(ds.map((d) => [d.channel, d.status, d.mode])).toEqual([['discord', 'shadow', 'shadow'], ['ntfy', 'shadow', 'shadow']]);
    expect(ds[0]!.moment_keys).toEqual(['msg:line-1']);
    expect(ds[0]!.title).toMatch(/^EMAIL NOT DELIVERED: New contact/);
    const discord = JSON.stringify(ds[0]!.payload);
    expect(discord).toContain('We need help @\u200beveryone');
    expect(discord).toContain('\\\\<@&999\\\\>');
    expect(ds[1]!.body).not.toContain('pat@school.example'); // ntfy.sh gets the minimal text
    s = await run({ now: NOW + 60_000 });
    expect(s.sites[0]!.rules[0]!.messages).toBe(0);
    expect(await deliveries()).toHaveLength(2);
  });

  test('chat lines are batched per conversation; our own replies alone never ping; browser operator lines are marked unverified', async () => {
    await rule('chats', { triggers: [{ type: 'inbox_chat' }], throttle_minutes: 0, hold_seconds: 0, actions: [CHANNELS[0]!] });
    await chat({ thread: 'th_1', from: 'bot', body: 'Hi! How can we help?', ts: new Date(NOW - 50_000).toISOString() });
    await run();
    expect(await deliveries()).toHaveLength(0);
    const skipped = await db.query(`SELECT how FROM alert_moments`);
    expect(skipped.rows).toEqual([{ how: 'skipped' }]);

    await chat({ thread: 'th_1', from: 'visitor', body: 'Do you work with schools?', ts: new Date(NOW - 40_000).toISOString() });
    await chat({ thread: 'th_1', from: 'visitor', body: 'We are in NJ', ts: new Date(NOW - 30_000).toISOString() });
    await run({ now: NOW + 1000 });
    let ds = await deliveries();
    expect(ds).toHaveLength(1);
    expect(ds[0]!.title).toBe('New chat');
    expect(ds[0]!.body).toContain('Do you work with schools?');
    expect(ds[0]!.body).toContain('We are in NJ');
    expect(ds[0]!.body).not.toContain('How can we help'); // already handled

    await chat({ thread: 'th_1', from: 'operator', body: 'Yes we do', ts: new Date(NOW + 2000).toISOString() }, 'browser');
    await chat({ thread: 'th_1', from: 'visitor', body: 'Great', ts: new Date(NOW + 3000).toISOString() });
    await run({ now: NOW + 5000 });
    ds = await deliveries();
    expect(ds).toHaveLength(2);
    expect(ds[1]!.title).toBe('Chat message');
    expect(ds[1]!.body).toContain('Operator (via browser, unverified): Yes we do');
  });

  test('conditions: staff tests are tagged (or excluded), verified filters browser lines, demo hosts are tagged', async () => {
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0, conditions: { exclude_hosts: ['demo.acme.example'], exclude_hosts_mode: 'tag' } });
    await rule('verified-chats', { triggers: [{ type: 'inbox_chat' }], throttle_minutes: 0, hold_seconds: 0, conditions: { verified: true } });
    const m = await form({ name: 'Team', email: 'me@acme.example', body: 'test', id: 'st-1' });
    await db.query(`UPDATE messages SET staff = true, host = 'demo.acme.example' WHERE id = $1`, [m.message.id]);
    await chat({ thread: 'th_b', from: 'visitor', body: 'from a browser', ts: new Date(NOW - 10_000).toISOString() }, 'browser');
    await run();
    const ds = await deliveries();
    expect(ds.map((d) => d.rule_id)).toEqual(['forms', 'forms']);
    expect(ds[0]!.title).toBe('[staff test] [demo] New form submission');
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0, conditions: { staff: 'exclude' } });
    await form({ name: 'Team2', body: 'x', id: 'st-2' });
    await db.query(`UPDATE messages SET staff = true WHERE external_id = 'st-2'`);
    await run({ now: NOW + 1000 });
    expect(await deliveries()).toHaveLength(2);
  });
});

describe('visit triggers', () => {
  const T = (min: number) => new Date(NOW - min * 60_000);

  test('first use of an email link and a return on a later day; a visit waits until it settles', async () => {
    await sends(['abcd1234,pat@district.example,Pat Doe,Springfield School District,district.example,2026-12-07 09:00']);
    await rule('leads', { triggers: [{ type: 'link_first' }, { type: 'link_return' }], actions: [CHANNELS[0]!] });
    await visit({ start: new Date(NOW - 30_000), linkId: 'abcd1234', pages: [{ path: '/packages', at: 0, active: 40, scroll: 80 }] });
    await run();
    expect(await deliveries()).toHaveLength(0); // not settled (90 s)
    await run({ now: NOW + 70_000 });
    let ds = await deliveries();
    expect(ds).toHaveLength(1);
    expect(ds[0]!.moment_keys).toEqual(['first:abcd1234']);
    expect(ds[0]!.title).toBe('Email link opened');
    expect(ds[0]!.body).toMatch(/^Pat Doe, Springfield School District: email link opened, landed on \/packages/);
    expect(ds[0]!.body).toContain('Prospect: ');

    const next = NOW + 26 * H;
    await visit({ start: new Date(next - 5 * 60_000), linkId: 'abcd1234', pages: [{ path: '/', at: 0, active: 30 }] });
    await run({ now: next });
    ds = await deliveries();
    expect(ds).toHaveLength(2);
    expect(ds[1]!.moment_keys).toEqual(['return:abcd1234:2026-12-10']);
  });

  test('mail scanners (three links from one network within minutes) never count as link opens', async () => {
    await sends([
      'aaaa1111,a@one.example,A,One,one.example,2026-12-07 09:00',
      'bbbb2222,b@two.example,B,Two,two.example,2026-12-07 09:00',
      'cccc3333,c@three.example,C,Three,three.example,2026-12-07 09:00',
    ]);
    for (const [i, tok] of ['aaaa1111', 'bbbb2222', 'cccc3333'].entries()) {
      await visit({ start: T(30 - i), linkId: tok, pages: [{ path: '/', at: 0, active: 0 }] }, 'nh_scanner');
    }
    const { moments } = await detectMoments(db, await site(), { now: NOW });
    expect(moments.filter((m) => m.kind === 'first')).toEqual([]);
  });

  test('sender checks are never throttled and name possible prospects', async () => {
    await rule('leads', { triggers: [{ type: 'sender_check' }, { type: 'intent' }], actions: [CHANNELS[0]!] });
    const a = await visit({ start: T(20), pages: [{ path: '/contacted', at: 0, active: 15 }], events: [{ at: 5, type: 'form_submit', data: { form: 'sender-check' } }] }, 'nh_x');
    await run();
    await visit({ start: T(10), pages: [{ path: '/contacted', at: 0, active: 15 }] }, 'nh_x');
    await run({ now: NOW + 1000 });
    const ds = await deliveries();
    expect(ds).toHaveLength(2);
    expect(ds[0]!.moment_keys).toEqual([`verify:${a}`]);
    expect(ds[0]!.body).toContain('opened /contacted to check our email and used the sender check');
  });

  test('target organization intent: one digest per subject, throttled 30 minutes, then the pending moments ride together', async () => {
    await rule('leads', { triggers: [{ type: 'intent' }], actions: [CHANNELS[0]!] });
    const org = 'Springfield Township Public Schools';
    const s1 = await visit({
      start: T(20), org, asn: 64500,
      pages: [{ path: '/', at: 0, active: 10 }, { path: '/packages', at: 20, active: 30, spa: true }],
      events: [{ at: 40, type: 'click_link', data: { host: 'tel', path: '+16095550100', label: 'Call us' } }],
    });
    await run();
    let ds = await deliveries();
    expect(ds).toHaveLength(1);
    expect(ds[0]!.subject).toBe('org:springfield township public schools');
    expect(ds[0]!.moment_keys.sort()).toEqual([`intent:${s1}:click:tel:+16095550100`, `intent:${s1}:view:/packages`]);
    expect(ds[0]!.body).toMatch(/^Someone at Springfield Township Public Schools viewed \/packages/);
    expect(ds[0]!.body).toContain('clicked to call +16095550100');

    const s2 = await visit({ start: T(5), org, asn: 64500, pages: [{ path: '/procurement', at: 0, active: 30 }] });
    await run({ now: NOW + 2 * 60_000 });
    expect(await deliveries()).toHaveLength(1); // throttled
    await run({ now: NOW + 31 * 60_000 });
    ds = await deliveries();
    expect(ds).toHaveLength(2);
    expect(ds[1]!.moment_keys).toEqual([`intent:${s2}:view:/procurement`]);
  });

  test('own-domain scan after a confirmed send is urgent; a domain of nobody we wrote to is research', async () => {
    await sends(['abcd1234,pat@district.example,Pat Doe,Springfield School District,district.example,2026-12-07 09:00']);
    await rule('leads', { triggers: [{ type: 'own_scan' }, { type: 'intent' }, { type: 'link_first' }], actions: [CHANNELS[0]!] });
    const sid = await visit({
      start: T(15), linkId: 'abcd1234', pages: [{ path: '/scan', at: 0, active: 60 }],
      events: [{ at: 10, type: 'scan', data: { event: 'domain_searched', domain: 'district.example' } }, { at: 20, type: 'scan', data: { event: 'domain_searched', domain: 'random.example' } }],
    });
    const { moments } = await detectMoments(db, await site(), { now: NOW });
    const own = moments.find((m) => m.key === `ownscan:${sid}`);
    expect(own).toMatchObject({ kind: 'ownscan', urgent: true, subject: 'p:' + own!.subject.slice(2) });
    expect(moments.some((m) => m.label.includes('random.example') && m.kind === 'ownscan')).toBe(false);
    await run();
    const ds = await deliveries();
    expect(ds).toHaveLength(1);
    expect(ds[0]!.title).toBe('Prospect domain scanned');
    expect(ds[0]!.urgent).toBe(true);
  });

  test('a tokenless visit from a prospect\'s network is a likely visit; one that fits two prospects equally credits nobody', async () => {
    await sends([
      'abcd1234,pat@springfieldschools.example,Pat Doe,Springfield Public Schools,springfieldschools.example,2026-12-07 09:00',
      'efgh5678,lee@shelbyville.example,Lee Roe,Shelbyville Township,shelbyville.example,2026-12-07 09:00',
      'ijkl9012,kim@shelbyville-boe.example,Kim Poe,Shelbyville Township,shelbyville-boe.example,2026-12-07 09:00',
    ]);
    await rule('leads', { triggers: [{ type: 'prospect_likely' }, { type: 'prospect_ambiguous' }], actions: [CHANNELS[0]!] });
    const a = await visit({ start: T(20), org: 'Springfield Public Schools', asn: 64501, pages: [{ path: '/packages', at: 0, active: 40 }] });
    const b = await visit({ start: T(15), org: 'Shelbyville Township', asn: 64502, pages: [{ path: '/', at: 0, active: 40 }] });
    const { moments } = await detectMoments(db, await site(), { now: NOW });
    const likely = moments.find((m) => m.kind === 'likely');
    expect(likely?.key).toMatch(new RegExp(`^likely:${a}:`));
    expect(likely?.label).toMatch(/^likely visit without a link \(confidence \d+%/);
    expect(moments.find((m) => m.kind === 'ambiguous')?.key).toBe(`ambiguous:${b}`);
    await run();
    const ds = await deliveries();
    expect(ds.map((d) => d.title).sort()).toEqual(['Ambiguous prospect visit', 'Likely prospect visit']);
    expect(ds.find((d) => d.kind === 'likely')!.body).toMatch(/^Pat Doe, Springfield Public Schools: likely visit/);
    expect(ds.find((d) => d.kind === 'ambiguous')!.body).toContain('Lee Roe');
  });

  test('contact and visit-log chat only ride along with a named lead, never urgent', async () => {
    await sends(['abcd1234,pat@district.example,Pat Doe,Springfield School District,district.example,2026-12-07 09:00']);
    const leads = presetRules('aentech').find((r) => r.id === 'leads')!.spec;
    await rule('leads', { ...leads, actions: [CHANNELS[0]!] });
    await visit({ start: T(30), pages: [{ path: '/contact', at: 0, active: 20 }], events: [{ at: 10, type: 'contact', data: { topic: 'general' }, server: true }, { at: 12, type: 'chat_start' }] });
    const named = await visit({
      start: T(20), linkId: 'abcd1234', pages: [{ path: '/', at: 0, active: 20 }],
      events: [{ at: 10, type: 'contact', data: { topic: 'quote' }, server: true }],
    });
    await run();
    const ds = await deliveries();
    expect(ds).toHaveLength(1);
    expect(ds[0]!.subject).toMatch(/^p:/);
    expect(ds[0]!.urgent).toBe(false);
    expect(ds[0]!.moment_keys.sort()).toEqual([expect.stringMatching(/^contact:/), 'first:abcd1234']);
    expect(ds[0]!.body).toContain('sent the contact form (quote)');
    expect(named).toBeTruthy();
  });

  test('custom server events by type and fields', async () => {
    await rule('big-deal', { triggers: [{ type: 'server_event', events: ['quote_*'], props: ['tier=enterprise'] }], throttle_minutes: 0, actions: [CHANNELS[0]!] });
    await visit({ start: T(10), events: [{ at: 5, type: 'quote_requested', data: { tier: 'enterprise', value: '40 seats' }, server: true }, { at: 6, type: 'quote_requested', data: { tier: 'basic' }, server: true }] });
    await run();
    const ds = await deliveries();
    expect(ds).toHaveLength(1);
    expect(ds[0]!.body).toContain('quote requested (40 seats)');
  });

  test('backfill: a new rule does not replay history', async () => {
    await rule('checks', { triggers: [{ type: 'sender_check' }], actions: [CHANNELS[0]!] }, { started: false });
    await visit({ start: T(120), pages: [{ path: '/contacted', at: 0, active: 15 }] });
    const recent = await visit({ start: T(5), pages: [{ path: '/contacted', at: 0, active: 15 }] });
    const s = await run();
    expect(s.sites[0]!.rules[0]).toMatchObject({ backfilled: 1, messages: 1 });
    expect((await deliveries())[0]!.moment_keys).toEqual([`verify:${recent}`]);
  });

  test('quiet aggregation waits for a subject to go quiet', async () => {
    await rule('checks', { triggers: [{ type: 'sender_check' }], actions: [CHANNELS[0]!], quiet_seconds: 300, hold_seconds: 0 });
    await visit({ start: new Date(NOW - 60_000), pages: [{ path: '/contacted', at: 0, active: 15 }] });
    expect((await run()).sites[0]!.rules[0]!.waiting).toBe(1);
    await run({ now: NOW + 5 * 60_000 });
    expect(await deliveries()).toHaveLength(1);
  });
});

describe('delivery', () => {
  test('live: a failed channel is retried alone with backoff, a delivered one is never repeated', async () => {
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0 }, { shadow: false });
    await form({ name: 'Pat', body: 'hello', id: 'line-9' });
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let ntfyFails = 1;
    const fetchFn: FetchFn = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      const fail = url.startsWith('https://ntfy.sh') && ntfyFails-- > 0;
      return { ok: !fail, status: fail ? 502 : 204, headers: { get: () => null }, text: async () => (fail ? 'bad gateway' : '') };
    };
    await run({ fetch: fetchFn });
    let ds = await deliveries();
    expect(ds.map((d) => [d.channel, d.status, d.attempts])).toEqual([['discord', 'sent', 1], ['ntfy', 'failed', 1]]);
    expect(ds[1]!.last_error).toBe('HTTP 502 bad gateway');
    expect(calls.map((c) => c.url)).toEqual(['https://discord.com/api/webhooks/1/secret-hook', 'https://ntfy.sh/']);
    expect(calls[1]!.body.topic).toBe('secret-topic');

    await run({ now: NOW + 30_000, fetch: fetchFn });
    expect(calls).toHaveLength(2); // not due yet (1 minute backoff)
    await run({ now: NOW + 61_000, fetch: fetchFn });
    ds = await deliveries();
    expect(ds.map((d) => d.status)).toEqual(['sent', 'sent']);
    expect(calls.map((c) => c.url)).toEqual(['https://discord.com/api/webhooks/1/secret-hook', 'https://ntfy.sh/', 'https://ntfy.sh/']);
    const stored = JSON.stringify(await db.query(`SELECT * FROM alert_deliveries`));
    expect(stored).not.toContain('secret-hook');
    expect(stored).not.toContain('secret-topic');
  });

  test('errors are redacted and permanent failures stop retrying; long Discord messages resume after the delivered pieces', async () => {
    const action = { id: 'd', type: 'discord' as const, url_env: 'DOSSIER_ALERT_DISCORD_URL' };
    const payload = { type: 'discord' as const, detail: 'full' as const, done: 0, bodies: [{ content: 'one' }, { content: 'two' }] };
    let n = 0;
    const flaky: FetchFn = async (url) => {
      n++;
      if (n === 2) throw new Error(`connect ECONNREFUSED ${url}`);
      return { ok: true, status: 204, headers: { get: () => null }, text: async () => '' };
    };
    const r1 = await sendPayload(action, payload, ENV, flaky);
    expect(r1).toMatchObject({ ok: false, done: 1, permanent: false });
    expect(JSON.stringify(r1)).not.toContain('secret-hook');
    const r2 = await sendPayload(action, { ...payload, done: 1 }, ENV, flaky);
    expect(r2).toEqual({ ok: true });
    expect(n).toBe(3);
    const gone: FetchFn = async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => 'Unknown Webhook' });
    expect(await sendPayload(action, payload, ENV, gone)).toMatchObject({ ok: false, permanent: true });
    expect(await sendPayload(action, payload, {}, gone)).toMatchObject({ ok: false, error: 'DOSSIER_ALERT_DISCORD_URL is not set to an http(s) URL' });
  });

  test('DOSSIER_ALERTS=shadow keeps live rules from sending; off skips evaluation', async () => {
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0 }, { shadow: false });
    await form({ name: 'Pat', body: 'hello', id: 'line-10' });
    expect((await run({ env: { DOSSIER_ALERTS: 'off' } })).sites).toEqual([]);
    await run({ env: { DOSSIER_ALERTS: 'shadow' } });
    expect((await deliveries()).map((d) => d.status)).toEqual(['shadow', 'shadow']);
  });

  test('concurrent passes claim each moment once', async () => {
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0 });
    await form({ name: 'Pat', body: 'hello', id: 'line-11' });
    await Promise.all([run(), run(), run()]);
    expect(groupsOf(await deliveries())).toHaveLength(1);
  });
});

describe('admin API and presets', () => {
  const admin = () => createAdminHandler({ db });
  const call = (route: string, body?: unknown, query = '') =>
    admin()(
      new Request(`https://dossier.example/api/admin?api=${route}&site=acme${query}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', origin: 'https://dossier.example' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );

  test('install the AenTech preset (shadow), list rules without secret values, test-send to the log', async () => {
    process.env.DOSSIER_ALERT_DISCORD_URL = 'https://discord.com/api/webhooks/1/very-secret';
    try {
      const res = await call('alert_preset', { preset: 'aentech' });
      expect(res.status).toBe(200);
      const list = (await (await call('alerts')).json()) as { rules: Array<{ id: string; shadow: boolean }>; channels: Array<{ env: string; set: boolean }> };
      expect(list.rules.map((r) => [r.id, r.shadow])).toEqual([['inbox-forms', true], ['inbox-chats', true], ['leads', true]]);
      expect(list.channels).toEqual([
        { env: 'DOSSIER_ALERT_DISCORD_URL', set: true },
        { env: 'DOSSIER_ALERT_NTFY_TOKEN', set: false },
        { env: 'DOSSIER_ALERT_NTFY_URL', set: false },
      ]);
      expect(JSON.stringify(list)).not.toContain('very-secret');

      await form({ name: 'Pat', body: 'hello', id: 'line-12' }, Date.now());
      const t = (await (await call('alert_test', { id: 'inbox-forms' })).json()) as { deliveries: DeliveryRow[]; sample: boolean };
      expect(t.sample).toBe(false);
      expect(t.deliveries.map((d) => [d.mode, d.status])).toEqual([['test', 'test'], ['test', 'test']]);
      expect(t.deliveries[0]!.title).toBe('[test] New form submission');
      const log = (await (await call('alert_deliveries', undefined, '&mode=test')).json()) as { deliveries: DeliveryRow[] };
      expect(log.deliveries).toHaveLength(2);

      const bad = await call('alert_rule', { id: 'x', spec: { triggers: [{ type: 'inbox_form' }], actions: [{ id: 'a', type: 'webhook', url_env: 'HOME' }] } });
      expect(bad.status).toBe(400);
      const toggled = await call('alert_rule', { id: 'leads', enabled: false });
      expect(((await toggled.json()) as { rule: { enabled: boolean } }).rule.enabled).toBe(false);
      expect((await call('alert_rule', { id: 'leads', delete: true })).status).toBe(200);
    } finally {
      delete process.env.DOSSIER_ALERT_DISCORD_URL;
    }
  });

  test('a test-send with nothing to show logs a sample', async () => {
    await installPreset(db, 'acme', 'aentech');
    const r = await testRule(db, await site(), 'leads', { now: NOW, env: ENV });
    expect(r.sample).toBe(true);
    expect(r.deliveries[0]!.body).toMatch(/Nothing in the last 24 h matched it yet/);
  });
});
