import {truncateFixture} from './reset-prospect-events.js';
// Metric alert episodes and stored signal identities: PGlite always, and real Postgres in CI's
// `alerts.test.ts -t "Postgres"` step (the suite's describe names end with the engine).
import './metric-alert-episodes.suite.js';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { buildPayload, redact, secretParts, sendPayload, type FetchFn } from '../src/server/alerts/channels.js';
import { installPreset, presetFor, presetRules } from '../src/server/alerts/defaults.js';
import { detectMoments } from '../src/server/alerts/detect.js';
import { listDeliveries, runAlerts, saveRule, testRule, type DeliveryRow } from '../src/server/alerts/engine.js';
import { chunks, clean, md, ntfyCap } from '../src/server/alerts/escape.js';
import { parseSpec, SpecError, type RuleSpec } from '../src/server/alerts/spec.js';
import { createPgDb, createPgliteDb, type Db } from '../src/server/db.js';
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
  await createSite(db, { id: 'other', hosts: ['other.example'] });
});

afterAll(() => db.close());

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, sends, campaigns CASCADE`);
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
    for (const r of presetRules('visit-log')) expect(parseSpec(r.spec)).toEqual(r.spec);
    for (const r of presetRules('visit-log', ['staff.example.test'])) expect(r.spec.conditions?.exclude_hosts).toEqual(['staff.example.test', 'localhost', '127.0.0.1']);
    expect(presetFor('aentech')).toBe('visit-log');
    expect(presetFor('nope')).toBeNull();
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
    const org = 'Glenbrook Township Public Schools';
    const s1 = await visit({
      start: T(20), org, asn: 64500,
      pages: [{ path: '/', at: 0, active: 10 }, { path: '/packages', at: 20, active: 30, spa: true }],
      events: [{ at: 40, type: 'click_link', data: { host: 'tel', path: '+16095550100', label: 'Call us' } }],
    });
    await run();
    let ds = await deliveries();
    expect(ds).toHaveLength(1);
    expect(ds[0]!.subject).toBe('org:glenbrook township public schools');
    expect(ds[0]!.moment_keys.sort()).toEqual([`intent:${s1}:click:tel:+16095550100`, `intent:${s1}:view:/packages`]);
    expect(ds[0]!.body).toMatch(/^Someone at Glenbrook Township Public Schools viewed \/packages/);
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
    const leads = presetRules('visit-log').find((r) => r.id === 'leads')!.spec;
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
    expect(ds[1]!.last_error).toBe('HTTP 502: bad gateway');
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

  test('install the visit-log preset (shadow), list rules without secret values, test-send to the log', async () => {
    process.env.DOSSIER_ALERT_DISCORD_URL = 'https://discord.com/api/webhooks/1/very-secret';
    try {
      const res = await call('alert_preset', { preset: 'visit-log' });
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
    await installPreset(db, 'acme', 'visit-log');
    const r = await testRule(db, await site(), 'leads', { now: NOW, env: ENV });
    expect(r.sample).toBe(true);
    expect(r.deliveries[0]!.body).toMatch(/Nothing in the last 24 h matched it yet/);
  });
});

// ---- review fixes (PR #12) -----------------------------------------------------------------

const failing = (status = 502, body = 'bad gateway'): FetchFn => async () => ({ ok: false, status, headers: { get: () => null }, text: async () => body });
const okFetch: FetchFn = async () => ({ ok: true, status: 204, headers: { get: () => null }, text: async () => '' });

describe('review fixes', () => {
  const T = (min: number) => new Date(NOW - min * 60_000);

  test('P1-1: a queued retry follows the rule as it is now: shadowed becomes a shadow entry, disabled is cancelled, global shadow wins', async () => {
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0, actions: [CHANNELS[0]!] }, { shadow: false });
    await form({ name: 'A', body: 'one', id: 'r1-a' });
    await run({ fetch: failing() });
    expect((await deliveries()).map((d) => d.status)).toEqual(['failed']);
    await saveRule(db, 'acme', { id: 'forms', shadow: true });
    let calls = 0;
    const counting: FetchFn = async (...a) => (calls++, okFetch(...a));
    await run({ now: NOW + 2 * 60_000, fetch: counting });
    expect(calls).toBe(0);
    expect((await deliveries()).map((d) => [d.status, d.mode])).toEqual([['shadow', 'shadow']]);

    await saveRule(db, 'acme', { id: 'forms', shadow: false });
    await form({ name: 'B', body: 'two', id: 'r1-b' }, NOW + 3 * 60_000);
    await run({ now: NOW + 3 * 60_000, fetch: failing() });
    await saveRule(db, 'acme', { id: 'forms', enabled: false });
    await run({ now: NOW + 6 * 60_000, fetch: counting });
    expect(calls).toBe(0);
    const ds = await deliveries();
    expect(ds[1]).toMatchObject({ status: 'cancelled', last_error: 'rule disabled before sending', next_attempt_at: null });

    await saveRule(db, 'acme', { id: 'forms', enabled: true });
    await form({ name: 'C', body: 'three', id: 'r1-c' }, NOW + 7 * 60_000);
    await run({ now: NOW + 7 * 60_000, fetch: failing() });
    await run({ now: NOW + 10 * 60_000, fetch: counting, env: { DOSSIER_ALERTS: 'shadow' } });
    expect(calls).toBe(0);
    expect((await deliveries())[2]).toMatchObject({ status: 'shadow', mode: 'shadow' });
  });

  test('P1-2: secrets echoed by the server (topic, webhook id and token, bearer token) never reach the stored error, even across the length cut', async () => {
    const env = { DOSSIER_ALERT_NTFY_URL: 'https://ntfy.example/alerts-topic-7f3a9', DOSSIER_ALERT_NTFY_TOKEN: 'tk_supersecrettoken', DOSSIER_ALERT_DISCORD_URL: 'https://discord.com/api/webhooks/123456789/AbCdEfGhIjKlMnOp' };
    const ntfy = { id: 'n', type: 'ntfy' as const, url_env: 'DOSSIER_ALERT_NTFY_URL', token_env: 'DOSSIER_ALERT_NTFY_TOKEN' };
    const payload = { type: 'ntfy' as const, detail: 'full' as const, done: 0, bodies: [{ message: 'x' }] };
    const echo = `${'x'.repeat(110)} unknown topic ALERTS-TOPIC-7F3A9 for token tk_supersecrettoken (${'y'.repeat(50)})`;
    const r = await sendPayload(ntfy, payload, env, failing(400, echo));
    expect(r.ok).toBe(false);
    const err = (r as { error: string }).error;
    expect(err.startsWith('HTTP 400: ')).toBe(true);
    expect(err.length).toBeLessThanOrEqual(140);
    for (const part of ['alerts-topic', 'ALERTS-TOPIC', 'supersecret', 'tk_super', '7f3a9', '7F3A9']) expect(err).not.toContain(part);

    const discord = { id: 'd', type: 'discord' as const, url_env: 'DOSSIER_ALERT_DISCORD_URL' };
    const thrown: FetchFn = async () => {
      throw new Error('connect ECONNREFUSED discord.com/api/webhooks/123456789/AbCdEfGhIjKlMnOp and token AbCdEfGhIjKlMnOp');
    };
    const r2 = await sendPayload(discord, { ...payload, type: 'discord' }, env, thrown);
    const err2 = (r2 as { error: string }).error;
    expect(err2.startsWith('network error: ')).toBe(true);
    expect(err2).not.toMatch(/123456789|AbCdEf/);
    // A secret cut in half by truncation is redacted first, then cut.
    const parts = secretParts(env.DOSSIER_ALERT_NTFY_URL, env.DOSSIER_ALERT_NTFY_TOKEN);
    expect(redact(`${'z'.repeat(150)}alerts-topic-7f3a9`, parts, 160)).not.toContain('alerts-t');
  });

  test('P1-3: a run scoped to one site never touches another site\'s retries', async () => {
    await saveRule(db, 'other', { id: 'other-forms', shadow: false, spec: { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0, actions: [CHANNELS[0]!] } });
    await db.query(`UPDATE alert_rules SET started_at = $1 WHERE site_id = 'other'`, [new Date(NOW - 24 * H).toISOString()]);
    invalidateSites(db);
    const other = (await getSite(db, 'other'))!;
    const r = parseMessage({ kind: 'form', ts: new Date(NOW - 60_000).toISOString(), name: 'O', body: 'other site', id: 'other-1' }, NOW);
    if (!r.ok) throw new Error(r.error);
    await storeMessage(db, other, r.value, { source: 'server' });
    await runAlerts(db, { now: NOW, env: ENV, fetch: failing(), siteId: 'other', dashboard: '' });
    const before = (await listDeliveries(db, 'other'))[0]!;
    expect(before).toMatchObject({ status: 'failed', attempts: 1 });
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0 });
    await runAlerts(db, { now: NOW + 5 * 60_000, env: ENV, fetch: okFetch, siteId: 'acme', dashboard: '' });
    expect((await listDeliveries(db, 'other'))[0]).toMatchObject({ status: 'failed', attempts: 1 });
    await runAlerts(db, { now: NOW + 5 * 60_000, env: ENV, fetch: okFetch, siteId: 'other', dashboard: '' });
    expect((await listDeliveries(db, 'other'))[0]).toMatchObject({ status: 'sent', attempts: 2 });
    await db.exec(`DELETE FROM alert_rules WHERE site_id = 'other'`);
  });

  test('P2-4: a crash after claiming moments rolls back: nothing is lost, the next pass sends it', async () => {
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0 });
    await form({ name: 'A', body: 'crash', id: 'p24' });
    let boom = true;
    const wrap = (inner: Db): Db => ({
      query: (text, params) => {
        if (boom && /INSERT INTO alert_deliveries/.test(text)) {
          boom = false;
          return Promise.reject(new Error('process died'));
        }
        return inner.query(text, params);
      },
      exec: (sql) => inner.exec(sql),
      close: async () => {},
    });
    const crashing: Db = { ...wrap(db), transaction: (fn) => db.transaction!((tx) => fn(wrap(tx))) };
    await runAlerts(crashing, { now: NOW, env: ENV, fetch: noFetch, dashboard: '' });
    expect(await deliveries()).toHaveLength(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM alert_moments`)).rows[0]).toEqual({ n: 0 });
    await run({ now: NOW + 1000 });
    expect((await deliveries()).map((d) => d.moment_keys)).toEqual([['msg:p24'], ['msg:p24']]);
  });

  test('P2-5: each rule only gets moments made with its own trigger options', async () => {
    await rule('pricing', { triggers: [{ type: 'intent', pages: ['/pricing'] }, { type: 'server_event', events: ['quote_*'] }], throttle_minutes: 0, actions: [CHANNELS[0]!] });
    await rule('careers', { triggers: [{ type: 'intent', pages: ['/careers'], cta: 'apply now' }, { type: 'server_event', events: ['signup'] }], throttle_minutes: 0, actions: [CHANNELS[0]!] });
    const sid = await visit({
      start: T(20), org: 'Glenbrook Township Public Schools', asn: 64500,
      pages: [{ path: '/pricing', at: 0, active: 20 }, { path: '/careers', at: 30, active: 20, spa: true }],
      events: [
        { at: 40, type: 'click_target', data: { label: 'Apply now' } },
        { at: 50, type: 'quote_requested', data: { tier: 'x' }, server: true },
        { at: 55, type: 'signup', data: {}, server: true },
      ],
    });
    await run();
    const keys = (r: string) => [...new Set((deliveriesSync.get(r) ?? []).flatMap((d) => d.moment_keys))].sort();
    const ds = await deliveries();
    const deliveriesSync = new Map<string, DeliveryRow[]>();
    for (const d of ds) deliveriesSync.set(d.rule_id, [...(deliveriesSync.get(d.rule_id) ?? []), d]);
    expect(keys('pricing')).toEqual([expect.stringMatching(/^event:quote_requested:/), `intent:${sid}:view:/pricing`]);
    expect(keys('careers')).toEqual([expect.stringMatching(/^event:signup:/), `intent:${sid}:click:Apply now`, `intent:${sid}:view:/careers`]);
  });

  test('P2-6: Discord text is escaped in every field, in full, minimal and digest payloads, and links stay intact', async () => {
    const evil = '@everyone <@&42> <#9> [x](https://evil.example) # Heading ```code``` *b* ~s~ |sp| > q';
    await sends([`abcd1234,pat@district.example,"Pat ${evil}","Org ${evil}",district.example,2026-12-07 09:00`]);
    await rule('forms', { triggers: [{ type: 'inbox_form' }], throttle_minutes: 0, hold_seconds: 0, actions: [CHANNELS[0]!, { id: 'dmin', type: 'discord', url_env: 'DOSSIER_ALERT_DISCORD_URL', detail: 'minimal' }] });
    await rule('leads', { triggers: [{ type: 'intent' }], actions: [CHANNELS[0]!, { id: 'dmin', type: 'discord', url_env: 'DOSSIER_ALERT_DISCORD_URL', detail: 'minimal' }] });
    const m = await form({
      name: evil, org: evil, email: 'pat@district.example', phone: evil, subject: evil, body: `${evil}\n# second ${evil}`, topic: 'contact', topic_label: evil, page: `/x${evil}`,
      fields: { role: evil, need: evil, orgType: evil, campaign: evil, source: evil },
      id: 'p26',
    });
    await db.query(`UPDATE messages SET network_org = $2, city = $2, region = $2 WHERE id = $1`, [m.message.id, evil]);
    await visit({ start: T(20), org: `Glenbrook Township Public Schools ${evil}`, referrer: `https://ref.example/${evil}`, pages: [{ path: `/packages`, at: 0, active: 30 }] });
    await run();
    const ds = (await deliveries()).filter((d) => d.channel_type === 'discord');
    expect(ds.map((d) => `${d.rule_id}/${d.channel}`).sort()).toEqual(['forms/discord', 'forms/dmin', 'leads/discord', 'leads/dmin']);
    for (const d of ds) {
      for (const body of d.payload!.bodies) {
        const content = String(body.content);
        expect(body.allowed_mentions).toEqual({ parse: [] });
        for (const line of content.split('\n')) {
          if (/^https:\/\/dash\.example\/\S+$/.test(line)) continue; // our own link, left intact
          expect(line, `${d.rule_id}/${d.channel}: ${line}`).not.toMatch(/(^|[^\\])(\]\(|<@|<#|```|@everyone)/);
          expect(line).not.toMatch(/^#/);
        }
      }
      // Pieces of one message are sent in order; the link line ends the message.
      expect(d.payload!.bodies.map((b) => String(b.content)).join('\n')).toMatch(/\nhttps:\/\/dash\.example\/api\/admin#site=acme&t=[^\s]*$/);
    }
    // The prospect line (our records, names from a manifest) is escaped too.
    expect(String(ds.find((d) => d.rule_id === 'forms' && d.channel === 'discord')!.payload!.bodies.map((b) => b.content).join('\n'))).toContain('Prospect: Pat @\u200beveryone \\<@&42\\>');
  });

  async function throttleRace(target: Db, siteId: string) {
    await saveRule(target, siteId, { id: 'race', shadow: true, spec: { triggers: [{ type: 'intent' }], throttle_minutes: 30, hold_seconds: 90, actions: [CHANNELS[0]!] } });
    await target.query(`UPDATE alert_rules SET started_at = $2 WHERE site_id = $1 AND id = 'race'`, [siteId, new Date(NOW - 24 * H).toISOString()]);
    const org = 'Glenbrook Township Public Schools';
    const write = (sid: string, start: Date, path: string) =>
      writeVisit(target, siteId, { sid, vid: `vid_${sid}`, host: null, start, org, asn: 64500, geo: { country: 'US' }, pages: [{ path, at: 0, active: 30 }] });
    await write(`race_a_${siteId}`, new Date(NOW - 10 * 60_000), '/packages');
    await write(`race_b_${siteId}`, new Date(NOW - 85_000), '/procurement'); // settles only for the later runners
    invalidateSites(target);
    // Eight overlapping passes, some seeing one moment, some two: the subject must get one message.
    await Promise.all([0, 10, 0, 10, 20, 0, 30, 20].map((s) => runAlerts(target, { now: NOW + s * 1000, env: ENV, fetch: noFetch, siteId, dashboard: '' })));
    const { rows } = await target.query<{ n: number }>(`SELECT count(DISTINCT delivery_group)::int AS n FROM alert_deliveries WHERE site_id = $1 AND rule_id = 'race'`, [siteId]);
    return rows[0]!.n;
  }

  test('P2-7: concurrent passes serialize per rule and subject (PGlite)', async () => {
    expect(await throttleRace(db, 'acme')).toBe(1);
  });

  test.skipIf(!process.env.DOSSIER_TEST_PG)('P2-7: concurrent passes serialize per rule and subject (Postgres, DOSSIER_TEST_PG)', async () => {
    const pg = createPgDb(process.env.DOSSIER_TEST_PG!, { DOSSIER_DB_POOL_MAX: '8' } as NodeJS.ProcessEnv);
    try {
      await migrate(pg);
      await pg.exec(`DELETE FROM alert_deliveries; DELETE FROM alert_moments; DELETE FROM alert_subjects; DELETE FROM alert_rules;
        DELETE FROM events; DELETE FROM session_pages; DELETE FROM sessions; DELETE FROM visitors WHERE site_id = 'pgrace'`);
      await pg.query(`INSERT INTO sites (id, name, hosts, settings) VALUES ('pgrace', 'pgrace', '{}', $1::jsonb) ON CONFLICT (id) DO NOTHING`, [
        JSON.stringify({ timezone: 'America/New_York', target_segments: 'k12,gov' }),
      ]);
      expect(await throttleRace(pg, 'pgrace')).toBe(1);
    } finally {
      await pg.close();
    }
  });
});
