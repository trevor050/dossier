import {truncateFixture} from '../reset-prospect-events.js';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { parseWhen } from '../../src/outreach/manifest.js';
import { createPgliteDb, type Db } from '../../src/server/db.js';
import { migrate } from '../../src/server/migrations.js';
import {
  AttioClient,
  AttioListSync,
  planPush,
  type AttioAttribute,
  type AttioEntry,
  type AttioRecord,
  type AttioThread,
  type Fetch,
} from '../../src/server/outreach/attio.js';
import { crmAnalytics, syncFromCrm } from '../../src/server/outreach/crm.js';
import { buildOutreachModel, invalidateOutreach } from '../../src/server/outreach/model.js';
import { importSends, listSends, type SendRow } from '../../src/server/outreach/sends.js';
import { campaigns, prospectDetail, rollupSends, sendAnalytics, type SendAnalytics } from '../../src/server/outreach/views.js';
import type { ProspectAttribution } from '../../src/outreach/index.js';
import { createSite, getSite, invalidateSites, updateSite, type Site } from '../../src/server/sites.js';
import { at, ev, fixture } from './helpers.js';
import { storeEvents } from './store-helpers.js';

const TOKEN = 'attio-test-token-do-not-print-0123456789';
const LIST = 'wave_test';
const SOURCE = `attio:${LIST}`;
let db: Db;

const load = <T>(name: string): T => JSON.parse(fixture(`attio/${name}`)) as T;

type Call = { method: string; path: string; body: any };

/** An in-memory Attio: list entries, people, companies, list attributes, threads, members. */
function fakeAttio(opts: { rateLimitOnce?: boolean; entries?: AttioEntry[]; attributes?: AttioAttribute[] } = {}) {
  const entries: AttioEntry[] = opts.entries ?? load<AttioEntry[]>('entries.json');
  const people = load<AttioRecord[]>('people.json');
  const companies = load<AttioRecord[]>('companies.json');
  const attributes: AttioAttribute[] = opts.attributes ?? load<AttioAttribute[]>('attributes.json');
  const threads = load<Record<string, AttioThread[]>>('threads.json');
  const members = load<unknown[]>('members.json');
  const calls: Call[] = [];
  let limited = false;
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    status,
    headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
    text: async () => JSON.stringify(body),
  });
  const page = <T>(rows: T[], body: any) => rows.slice(body?.offset ?? 0, (body?.offset ?? 0) + (body?.limit ?? 500));
  const fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname + u.search, body });
    if (init.headers.Authorization !== `Bearer ${TOKEN}`) return reply(401, { message: 'invalid token' });
    if (opts.rateLimitOnce && !limited) {
      limited = true;
      return reply(429, { status_code: 429, code: 'rate_limit_exceeded' }, { 'retry-after': new Date(Date.now() + 1000).toUTCString() });
    }
    const p = u.pathname;
    if (init.method === 'POST' && p === `/v2/lists/${LIST}/entries/query`) return reply(200, { data: page(entries, body) });
    if (init.method === 'POST' && p.startsWith('/v2/objects/')) {
      const ids: string[] = body.filter.record_id.$in;
      const rows = (p.includes('/people/') ? people : companies).filter((r) => ids.includes(r.id.record_id));
      return reply(200, { data: page(rows, body) });
    }
    if (init.method === 'GET' && p === `/v2/lists/${LIST}/attributes`) return reply(200, { data: attributes });
    if (init.method === 'POST' && p === `/v2/lists/${LIST}/attributes`) {
      attributes.push({ ...body.data, is_archived: false });
      return reply(200, { data: body.data });
    }
    if (init.method === 'PATCH' && p.startsWith(`/v2/lists/${LIST}/entries/`)) {
      const entry = entries.find((e) => e.id.entry_id === p.split('/').pop())!;
      for (const [slug, value] of Object.entries(body.data.entry_values as Record<string, unknown>)) {
        const type = attributes.find((a) => a.api_slug === slug)!.type;
        entry.entry_values[slug] = Array.isArray(value) && !value.length ? [] : [{ active_until: null, value, attribute_type: type }];
      }
      return reply(200, { data: entry });
    }
    if (init.method === 'GET' && p === '/v2/threads') {
      const all = threads[u.searchParams.get('entry_id') ?? ''] ?? [];
      return reply(200, { data: page(all, { offset: Number(u.searchParams.get('offset')), limit: Number(u.searchParams.get('limit')) }) });
    }
    if (init.method === 'GET' && p === '/v2/workspace_members') return reply(200, { data: members });
    return reply(404, { message: `no route ${init.method} ${p}` });
  };
  const sleeps: number[] = [];
  const client = new AttioClient({ token: TOKEN, fetch, minGapMs: 0, sleep: async (ms) => void sleeps.push(ms) });
  const sync = () => new AttioListSync({ client, listSlug: LIST });
  return { client, sync, calls, sleeps, entries, attributes };
}

async function site(id = 'acme'): Promise<Site> {
  invalidateSites(db);
  return (await getSite(db, id))!;
}

const byEmail = async (email: string): Promise<SendRow> => (await listSends(db, 'acme')).find((s) => s.email === email)!;

/** A send manifest for the same people (campaign = arm, as in a CSV manifest). */
const manifestCsv = (rows: string[]) => ['token,email,name,org,arm,planned_at,sent_at,towns,domains', ...rows].join('\n');
const WAVE1 = manifestCsv([
  'patlink1,pat@brindle.example,Pat Doe,Brindle SD,ARM-A,2026-12-09T13:00:00Z,2026-12-09T13:00:00Z,Brindle,brindle-k12.example',
  'kimlink2,kim@ostry.example,Kim Roe,Ostry Twp,ARM-A,2026-12-09T13:05:00Z,2026-12-09T13:05:00Z,Ostry,',
  'leelink3,lee@tarrow.example,Lee Marsh,Tarrow Boro,ARM-B,2026-12-09T13:10:00Z,,Tarrow,',
  'zedlink4,zed@other.example,Zed Other,Other Org,ARM-A,2026-12-09T13:15:00Z,2026-12-09T13:15:00Z,,',
]);

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'acme', hosts: ['acme.example'], settings: { non_cold_arms: 'RFP-SPEC-REQUEST' } });
});

afterAll(() => db.close());

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, sends, campaigns CASCADE`);
  await db.exec(`DELETE FROM events`);
  invalidateOutreach(db);
});

describe('Attio pull', () => {
  test('maps stages, times, people and companies; outcomes stay sticky; re-runs change nothing; comments become CRM notes', async () => {
    const attio = fakeAttio();
    const first = await syncFromCrm(db, 'acme', attio.sync());
    expect(first).toMatchObject({ rows: 9, created: 8, updated: 0, skipped: [{ row: 9, reason: 'no email and no token' }] });
    expect(first.warnings).toEqual([{ row: 4, reason: expect.stringMatching(/stage "Sent" but no sent time/) }]);
    expect(first.links).toEqual([]); // Attio has no link codes and none are invented

    const pat = await byEmail('pat@brindle.example');
    expect(pat).toMatchObject({
      manifest: SOURCE, external_id: 'e0000001-0000-4000-8000-000000000001', campaign: 'Wave 1 (Dec 9)', arm: 'ARM-A', send_order: '1',
      name: 'Pat Doe', title: 'Business Administrator', org: 'Brindle Schools', sender: 'pat.sender@sender.example',
      stage: 'Door 2 (wants free check)', door2: true, replied: true, door1: false, call_booked: false, link_id: null,
      hook: 'Spoofing gap on the district domain', sent_at: '2026-12-09T13:00:00.000Z', planned_at: '2026-12-09T13:00:00.000Z',
    });
    expect(pat.domains.sort()).toEqual(['brindle-schools.example', 'brindle.example']);
    expect(await byEmail('lee@tarrow.example')).toMatchObject({ excluded: true, sent_at: null, stage: 'Excluded (do not contact)' });
    // Lead 0: no scheduled send, only a send date: planned at the default send window of that day.
    expect(await byEmail('sam@readfield.example')).toMatchObject({ send_order: '0', sent_at: null, planned_at: parseWhen('', '2026-12-08')!.toISOString(), sender: '' });
    expect(await byEmail('ana@wavetwo.example')).toMatchObject({ campaign: 'Wave 2 (Dec 10)', stage: 'Drafted', sent_at: null, planned_at: '2026-12-10T13:00:00.000Z' });
    expect(await byEmail('joe@six.example')).toMatchObject({ replied: true, stage: 'Not interested' });
    expect(await byEmail('ola@seven.example')).toMatchObject({ opted_out: true, replied: false });
    expect(await byEmail('bo@eight.example')).toMatchObject({ bounced: true });
    expect((await byEmail('kim@ostry.example')).crm_notes).toEqual([
      { id: 'c-1', at: '2026-12-09T15:47:00.000Z', author: 'Robin Example', text: 'Auto-reply: contact moved on; retarget Touch 2.', resolved: false },
      { id: 'c-2', at: '2026-12-09T15:50:00.000Z', author: 'api-token', text: 'Checked, new contact not verified yet.', resolved: true },
    ]);
    // Comments never become outcomes.
    expect(await byEmail('kim@ostry.example')).toMatchObject({ replied: false, notes: '' });

    const again = await syncFromCrm(db, 'acme', attio.sync());
    expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 8 });

    // Door 2 -> Call booked keeps Door 2.
    (attio.entries[0]!.entry_values.stage![1] as any).status.title = 'Call booked';
    await syncFromCrm(db, 'acme', attio.sync());
    expect(await byEmail('pat@brindle.example')).toMatchObject({ stage: 'Call booked', door2: true, call_booked: true, replied: true });
    expect(await listSends(db, 'acme')).toHaveLength(8);
  });

  test("a first sync takes over the manifest's rows: same ids and links, no duplicates; re-importing the manifest stays merged", async () => {
    const imported = await importSends(db, 'acme', { filename: '2026-12-09-wave1.csv', csv: WAVE1 });
    expect(imported.created).toBe(4);
    const before = new Map((await listSends(db, 'acme')).map((s) => [s.email, s]));

    const attio = fakeAttio();
    const res = await syncFromCrm(db, 'acme', attio.sync());
    expect(res).toMatchObject({ created: 5, adopted: 3 });
    const sends = await listSends(db, 'acme');
    expect(sends).toHaveLength(9); // 8 Attio people + the manifest-only contact
    const pat = sends.find((s) => s.email === 'pat@brindle.example')!;
    expect(pat).toMatchObject({ id: before.get('pat@brindle.example')!.id, link_id: 'patlink1', manifest: SOURCE, door2: true, towns: ['Brindle'], campaign: 'Wave 1 (Dec 9)', arm: 'ARM-A' });
    expect(pat.domains.sort()).toEqual(['brindle-k12.example', 'brindle-schools.example', 'brindle.example']);
    expect(sends.find((s) => s.email === 'lee@tarrow.example')).toMatchObject({ link_id: 'leelink3', excluded: true, manifest: SOURCE });
    expect(sends.find((s) => s.email === 'zed@other.example')).toMatchObject({ manifest: '2026-12-09-wave1', external_id: null });

    // The manifest again: its rows are now the CRM's; they are updated, never duplicated.
    const again = await importSends(db, 'acme', { filename: '2026-12-09-wave1.csv', csv: WAVE1 });
    // Through the stored association (no second guess): enrich only, nothing new claimed.
    expect(again).toMatchObject({ created: 0, adopted: 0, skipped: [] });
    expect(await listSends(db, 'acme')).toHaveLength(9);
    expect(await byEmail('pat@brindle.example')).toMatchObject({ manifest: SOURCE, external_id: 'e0000001-0000-4000-8000-000000000001', door2: true });
    expect(await syncFromCrm(db, 'acme', attio.sync())).toMatchObject({ created: 0, adopted: 0 });
    expect(await listSends(db, 'acme')).toHaveLength(9);
  });

  test('a manifest imported after the CRM fills in the link of the CRM send instead of adding one', async () => {
    const attio = fakeAttio();
    await syncFromCrm(db, 'acme', attio.sync());
    const ana = await byEmail('ana@wavetwo.example');
    expect(ana.link_id).toBeNull();
    const csv = manifestCsv([
      'analink9,ana@wavetwo.example,Ana Ruiz,Wavetwo District,ARM-B,2026-12-10T13:00:00Z,,Wavetown,',
      // Same person and arm planned a week later: another send, not this one.
      'anaweek2,ana@wavetwo.example,Ana Ruiz,Wavetwo District,ARM-C,2026-12-17T13:00:00Z,,,',
    ]);
    const res = await importSends(db, 'acme', { filename: '2026-12-10-wave2.csv', csv });
    expect(res).toMatchObject({ adopted: 1 });
    const anas = (await listSends(db, 'acme')).filter((s) => s.email === 'ana@wavetwo.example');
    expect(anas.find((s) => s.id === ana.id)).toMatchObject({ link_id: 'analink9', manifest: SOURCE, towns: ['Wavetown'], stage: 'Drafted', campaign: 'Wave 2 (Dec 10)' });
    // A week later is another wave: its own send, not this one.
    expect(anas).toHaveLength(2);
    expect(anas.find((s) => s.id !== ana.id)).toMatchObject({ link_id: 'anaweek2', manifest: '2026-12-10-wave2', external_id: null });
    expect(await syncFromCrm(db, 'acme', attio.sync())).toMatchObject({ created: 0 });
    expect((await byEmail('ana@wavetwo.example')).link_id).toBeTruthy();
  });

  test('joins on email + wave (or the send slot), never on lead number or arm; a manifest never rewrites the CRM wave or arm', async () => {
    // Manifest: send_order is only the time slot (differs from Attio's lead numbers); Kim's arm was changed in Attio later.
    const csv = [
      'token,email,arm,send_order,planned_at,towns',
      'kimlink2,kim@ostry.example,ARM-B,17,2026-12-09T13:05:00Z,Ostry',
      // Same contact, a later wave: outside the 12 h slot and another campaign, so not this send.
      'kimlater,kim@ostry.example,ARM-C,4,2026-12-12T13:05:00Z,',
    ].join('\n');
    await importSends(db, 'acme', { filename: 'slots.csv', csv });
    const attio = fakeAttio();
    const res = await syncFromCrm(db, 'acme', attio.sync());
    expect(res.adopted).toBe(1);
    const kims = (await listSends(db, 'acme')).filter((s) => s.email === 'kim@ostry.example');
    expect(kims).toHaveLength(2);
    expect(kims.find((s) => s.link_id === 'kimlink2')).toMatchObject({ manifest: SOURCE, campaign: 'Wave 1 (Dec 9)', arm: 'ARM-A', send_order: '2', towns: ['Ostry'] });
    expect(kims.find((s) => s.link_id === 'kimlater')).toMatchObject({ manifest: 'slots', external_id: null });

    // A manifest naming the wave as its campaign joins without send times, and keeps the CRM's arm and slot.
    const wave2 = 'token,email,campaign,arm,send_order\nanalink9,ana@wavetwo.example,Wave 2 (Dec 10),ARM-Z,9';
    expect(await importSends(db, 'acme', { filename: 'wave2.csv', csv: wave2 })).toMatchObject({ created: 0, adopted: 1 });
    expect(await byEmail('ana@wavetwo.example')).toMatchObject({ link_id: 'analink9', campaign: 'Wave 2 (Dec 10)', arm: 'ARM-B', send_order: '101', manifest: SOURCE });

    // Linked rows stay linked by entry id: a changed email in Attio updates the same send.
    const before = await byEmail('joe@six.example');
    const entry = attio.entries.find((e) => e.parent_record_id === 'p6')!;
    const sync = attio.sync();
    const records = await sync.pull();
    const joe = records.find((r) => r.externalId === entry.id.entry_id)!;
    joe.email = 'joe.new@six.example';
    await syncFromCrm(db, 'acme', { source: SOURCE, links: 'existing', pull: async () => records });
    const after = (await listSends(db, 'acme')).find((s) => s.external_id === entry.id.entry_id)!;
    expect(after).toMatchObject({ id: before.id, email: 'joe.new@six.example' });
  });

  test('two equally good candidates join nothing', async () => {
    const csv = ['email,arm,planned_at', 'pat@brindle.example,X1,2026-12-09T12:00:00Z', 'pat@brindle.example,X2,2026-12-09T14:00:00Z'].join('\n');
    await importSends(db, 'acme', { filename: 'tie.csv', csv });
    const res = await syncFromCrm(db, 'acme', fakeAttio().sync());
    expect(res.warnings).toContainEqual({ row: 1, reason: expect.stringMatching(/matches several sends/) });
    expect((await listSends(db, 'acme')).filter((s) => s.email === 'pat@brindle.example')).toHaveLength(3);
  });
});

describe('Campaign rollups', () => {
  const ALL = { from: -Infinity, to: Infinity };

  test('per wave and per arm within wave; non-cold arms are shown and matched but out of the rates', async () => {
    const attio = fakeAttio();
    // A spec request to a buyer: sent, replied, arm RFP-SPEC-REQUEST.
    const sam = attio.entries[3]!;
    (sam.entry_values.arm![0] as any).option.title = 'RFP-SPEC-REQUEST';
    sam.entry_values.sent_at = [{ active_until: null, value: '2026-12-08T21:41:16.000000000Z', attribute_type: 'timestamp' }];
    (sam.entry_values.stage![0] as any).status.title = 'Replied';
    await syncFromCrm(db, 'acme', attio.sync());
    invalidateOutreach(db);
    const model = await buildOutreachModel({ db, site: await site(), now: Date.UTC(2026, 11, 10, 12) });
    const c = campaigns(model, ALL);
    const wave1 = c.rollups.campaign.find((r) => r.key === 'Wave 1 (Dec 9)')!;
    // Sent: pat, kim, joe, ola, bo (confirmed) + sam (non-cold). Bounced: bo. Replied: pat (door 2), joe (not interested), sam.
    expect(wave1).toMatchObject({ sent: 6, non_cold: 1, bounced: 1, replied: 3, rate_base: 4, reply_rate: 0.5 });
    expect(c.rollups.campaign.find((r) => r.key === 'Wave 2 (Dec 10)')).toMatchObject({ sent: 0, planned_unconfirmed: 1 });
    expect(c.rollups.campaign_arm.map((r) => r.key)).toEqual(
      expect.arrayContaining(['Wave 1 (Dec 9) · ARM-A', 'Wave 1 (Dec 9) · ARM-B', 'Wave 1 (Dec 9) · RFP-SPEC-REQUEST', 'Wave 2 (Dec 10) · ARM-B']),
    );
    expect(c.rollups.campaign_arm.find((r) => r.key === 'Wave 1 (Dec 9) · RFP-SPEC-REQUEST')).toMatchObject({ sent: 1, non_cold: 1, rate_base: 0, reply_rate: 0 });
    expect(c.totals.non_cold).toBe(1);
    expect(prospectDetail(model, model.book.prospects.find((p) => p.email === 'sam@readfield.example')!.pid)!.sends[0]).toMatchObject({ cold: false });
    expect(sendAnalytics(model).find((r) => r.email === 'sam@readfield.example')).toMatchObject({ cold: false, send_status: 'sent' });

    // The site can say otherwise: '-' = every arm is cold.
    await updateSite(db, 'acme', { settings: { non_cold_arms: '-' } });
    const all = campaigns(await buildOutreachModel({ db, site: await site(), now: Date.UTC(2026, 11, 10, 12) }), ALL);
    expect(all.rollups.campaign.find((r) => r.key === 'Wave 1 (Dec 9)')).toMatchObject({ non_cold: 0, rate_base: 5, reply_rate: 0.6 });
    await updateSite(db, 'acme', { settings: { non_cold_arms: 'RFP-SPEC-REQUEST' } });
  });

  test('without non-cold arms the rollup equals the reference Book.rollup', async () => {
    await importSends(db, 'acme', { filename: '2026-12-09-wave1.csv', csv: WAVE1 });
    await syncFromCrm(db, 'acme', fakeAttio().sync());
    await storeEvents(db, 'acme', [ev(at(9, 15), { s: 'sess-pat-9', n: 'nh_a', p: '/', q: 'o=patlink1' })], { links: new Set(['patlink1']) });
    await updateSite(db, 'acme', { settings: { non_cold_arms: '-' } });
    invalidateOutreach(db);
    const model = await buildOutreachModel({ db, site: await site(), now: Date.UTC(2026, 11, 10, 12) });
    const attribution: Record<string, ProspectAttribution> = {};
    for (const r of model.records) {
      if (r.status !== 'matched' || !r.pid || !r.sendKey) continue;
      const a = (attribution[r.pid] ??= { inferred_visits: 0, inferred_converted: false, link_opened: false, best: 0, last: null, reasons: [], forwarded_suspect: false, forwarded_reasons: [], sends: {} });
      a.sends[r.sendKey] = { inferred_visits: 1, inferred_converted: r.converted, link_opened: r.linkOpened };
    }
    for (const by of ['arm', 'sender', 'sender_domain', 'campaign', 'segment'] as const) {
      const ref = model.book.rollup(attribution, by).map(({ [by]: key, ...rest }) => ({ key, ...rest }));
      const mine = rollupSends(model, attribution, by).map(({ non_cold: _n, cold_sent: _c, rate_base: _b, ...rest }) => rest);
      expect(mine).toEqual(ref);
    }
    expect(rollupSends(model, attribution, 'campaign').find((r) => r.key === 'Wave 1 (Dec 9)')!.inferred_link_opens).toBe(1);
    await updateSite(db, 'acme', { settings: { non_cold_arms: 'RFP-SPEC-REQUEST' } });
  });

  test('a visit through a ?o= code takes wave, arm, sender and recipient from its send (no UTMs needed)', async () => {
    await importSends(db, 'acme', { filename: '2026-12-09-wave1.csv', csv: WAVE1 });
    await syncFromCrm(db, 'acme', fakeAttio().sync());
    await storeEvents(db, 'acme', [ev(at(9, 15), { s: 'sess-kim-1', n: 'nh_k', p: '/', q: 'o=kimlink2' })], { links: new Set(['kimlink2']) });
    invalidateOutreach(db);
    const model = await buildOutreachModel({ db, site: await site(), now: Date.UTC(2026, 11, 10, 12) });
    const rec = model.records.find((r) => r.sid === 'sess-kim-1')!;
    expect(rec).toMatchObject({ status: 'matched', tier: 'token', linkOpened: true });
    const send = model.sendIndex.get(rec.sendKey!)!;
    expect(send).toMatchObject({ send: { campaign: 'Wave 1 (Dec 9)', arm: 'ARM-A', sender: 'kim.sender@sender.example' } });
    expect(send.prospect.email).toBe('kim@ostry.example');
    const row = campaigns(model, ALL).rollups.campaign_arm.find((r) => r.key === 'Wave 1 (Dec 9) · ARM-A')!;
    expect(row).toMatchObject({ inferred_visited_prospects: 1, inferred_link_opens: 1 });
  });
});

describe('Attio client', () => {
  test('waits out a 429 (Retry-After) and pages through limit/offset results', async () => {
    const attio = fakeAttio({ rateLimitOnce: true });
    const rows = await attio.client.queryAll<AttioEntry>(`/v2/lists/${LIST}/entries/query`, {}, 4);
    expect(rows).toHaveLength(9);
    expect(attio.sleeps.length).toBe(1);
    expect(attio.sleeps[0]).toBeGreaterThanOrEqual(250);
    expect(attio.client.retries).toBe(1);
    expect(attio.calls.filter((c) => c.path.endsWith('/entries/query')).map((c) => c.body.offset)).toEqual([0, 0, 4, 8]);
  });

  test('errors never carry the token', async () => {
    const echo: Fetch = async () => ({ status: 400, headers: { get: () => null }, text: async () => JSON.stringify({ message: `bad header Bearer ${TOKEN}` }) });
    const client = new AttioClient({ token: TOKEN, fetch: echo, minGapMs: 0, sleep: async () => {} });
    const err = await client.request('GET', '/v2/self').catch((e: Error) => e);
    expect(String(err)).toContain('[redacted]');
    expect(String(err)).not.toContain(TOKEN);
    const down: Fetch = async () => {
      throw new Error(`connect failed for ${TOKEN}`);
    };
    const err2 = await new AttioClient({ token: TOKEN, fetch: down, minGapMs: 0, attempts: 2, sleep: async () => {} }).request('GET', '/v2/self').catch((e: Error) => e);
    expect(String(err2)).not.toContain(TOKEN);
  });
});

describe('Attio push', () => {
  async function credited() {
    await importSends(db, 'acme', { filename: '2026-12-09-wave1.csv', csv: WAVE1 });
    const attio = fakeAttio();
    await syncFromCrm(db, 'acme', attio.sync());
    await storeEvents(db, 'acme', [
      ev(at(9, 15), { s: 'sess-pat-1', n: 'nh_a', p: '/', q: 'o=patlink1' }),
      ev(at(9, 15, 30), { s: 'sess-pat-1', n: 'nh_a', p: '/contact' }),
      ev(at(9, 15, 40), { k: 'contact', s: 'sess-pat-1', n: 'nh_a', p: '/contact', e: 'general' }),
    ], { links: new Set(['patlink1']) });
    invalidateOutreach(db);
    return { attio, rows: await crmAnalytics(db, await site(), SOURCE) };
  }

  test('dry run: per-entry diff of Dossier attributes only, nothing written', async () => {
    const { attio, rows } = await credited();
    const pat = rows.find((r) => r.email === 'pat@brindle.example')!;
    expect(pat).toMatchObject({ visits: 1, link_opens: 1, match_tier: 'token', checked_our_email: false });
    // Kim has a stale value from an earlier push: the plan clears it.
    attio.entries[1]!.entry_values.dossier_visits = [{ active_until: null, value: 3, attribute_type: 'number' }];
    const sync = attio.sync();
    await sync.pull();
    const written = attio.calls.length;
    const plan = await sync.plan(rows);
    expect(attio.calls.slice(written).every((c) => c.method === 'GET' || c.path.endsWith('/query'))).toBe(true);
    expect(plan.missing_attributes).toEqual([
      'dossier_last_visit', 'dossier_visits', 'dossier_signal', 'dossier_sender_check', 'dossier_link_opens', 'dossier_conversions',
    ]);
    expect(plan.with_signal).toBe(1);
    expect(plan.changes).toHaveLength(2);
    const patChange = plan.changes.find((c) => c.entry_id === pat.external_id)!;
    expect(patChange).toMatchObject({ lead_number: '1', org: 'Brindle Schools' });
    expect(patChange.changes).toMatchObject({
      dossier_visits: { from: null, to: 1 },
      dossier_link_opens: { from: null, to: 1 },
      dossier_signal: { from: null, to: expect.stringMatching(/^tracked link, \d+%$/) },
      dossier_last_visit: { from: null, to: pat.last_visit },
      dossier_conversions: { from: null, to: 'contact' },
    });
    expect(plan.changes.find((c) => c.lead_number === '2')!.changes).toEqual({ dossier_visits: { from: 3, to: null } });
    for (const c of plan.changes) for (const k of Object.keys(c.changes)) expect(k).toMatch(/^dossier_/);
    // No visitor detail beyond what the entry already shows.
    expect(JSON.stringify(plan)).not.toMatch(/nh_a|sess-pat|patlink1/);
  });

  test('apply creates the missing attributes, writes only them, and converges', async () => {
    const { attio, rows } = await credited();
    const res = await attio.sync().push(rows);
    expect(res).toMatchObject({ updated: 1, failed: [] });
    expect(res.created).toHaveLength(6);
    const patches = attio.calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(Object.keys(patches[0]!.body.data.entry_values).every((k) => k.startsWith('dossier_'))).toBe(true);
    const created = attio.calls.filter((c) => c.method === 'POST' && c.path === `/v2/lists/${LIST}/attributes`).map((c) => c.body.data);
    expect(created.map((a) => a.title)).toContain('Site: visits since send');
    const after = await attio.sync().plan(rows);
    expect(after).toMatchObject({ missing_attributes: [], changes: [] });
  });

  test('an attribute with a Dossier slug but another type is never written', () => {
    const entries = load<AttioEntry[]>('entries.json');
    const row = { external_id: entries[0]!.id.entry_id, visits: 2, last_visit: '2026-12-09T15:00:00.000Z', match_tier: 'org', match_confidence: 0.7,
      checked_our_email: true, link_opens: 0, conversions: [], send_status: 'sent' } as unknown as SendAnalytics;
    const plan = planPush({ source: SOURCE, list: LIST, rows: [row], entries, attributes: [{ api_slug: 'dossier_visits', title: 'Mine', type: 'text' }] });
    expect(plan.conflicting_attributes).toEqual(['dossier_visits']);
    expect(plan.changes[0]!.changes.dossier_visits).toBeUndefined();
    expect(plan.changes[0]!.changes).toMatchObject({ dossier_signal: { to: 'their network, 70%' }, dossier_sender_check: { from: null, to: true } });
  });
});

describe('review fixes (#13)', () => {
  test('P1: distinct entries for the same person, wave and arm stay distinct sends', async () => {
    const attio = fakeAttio();
    const later = structuredClone(attio.entries[1]!); // Kim, Wave 1, ARM-A, sent
    later.id.entry_id = 'e00000aa-0000-4000-8000-0000000000aa';
    (later.entry_values.stage![0] as any).status.title = 'Drafted';
    later.entry_values.sent_at = [];
    later.entry_values.scheduled_send = [{ active_until: null, value: '2026-12-17T13:00:00.000000000Z', attribute_type: 'timestamp' }];
    attio.entries.push(later);
    const res = await syncFromCrm(db, 'acme', attio.sync());
    expect(res.created).toBe(9);
    const kims = (await listSends(db, 'acme')).filter((s) => s.email === 'kim@ostry.example');
    expect(kims).toHaveLength(2);
    expect(kims.find((k) => k.external_id === 'e0000002-0000-4000-8000-000000000002')).toMatchObject({ stage: 'Sent', sent_at: '2026-12-09T13:05:00.000Z' });
    expect(kims.find((k) => k.external_id === later.id.entry_id)).toMatchObject({ stage: 'Drafted', sent_at: null, planned_at: '2026-12-17T13:00:00.000Z' });
    expect(await syncFromCrm(db, 'acme', attio.sync())).toMatchObject({ created: 0, updated: 0, unchanged: 9 });
  });

  test('P2: a thread with more comments than the list endpoint embeds is read in full', async () => {
    const attio = fakeAttio();
    const comment = (i: number) => ({ id: { comment_id: `c${i}` }, created_at: new Date(Date.UTC(2026, 11, 9, 10, 0, i)).toISOString(), content_plaintext: `note ${i}`, author: { type: 'system' } });
    const all = Array.from({ length: 300 }, (_, i) => comment(i));
    const listed = { id: { thread_id: 'big' }, comments: all.slice(0, 80), has_more_comments: true };
    const base = (attio.client as any).fetchFn as Fetch;
    (attio.client as any).fetchFn = (async (url, init) => {
      const u = new URL(url);
      const reply = (body: unknown) => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) });
      if (u.pathname === '/v2/threads' && u.searchParams.get('entry_id') === 'e0000001-0000-4000-8000-000000000001') return reply({ data: [listed] });
      if (u.pathname === '/v2/threads/big') {
        const start = Number(u.searchParams.get('cursor') ?? 0);
        const next = start + 250 < all.length ? String(start + 250) : null;
        return reply({ data: { id: { thread_id: 'big' }, comments: all.slice(start, start + 250) }, pagination: { next_cursor: next } });
      }
      return base(url, init);
    }) as Fetch;
    const sync = attio.sync();
    await syncFromCrm(db, 'acme', sync);
    expect(sync.report.comments).toBe(302);
    const notes = (await byEmail('pat@brindle.example')).crm_notes;
    expect(notes).toHaveLength(50); // the latest 50 are kept
    expect(notes.at(-1)!.id).toBe('c299');
  });

  test('P2: excluded and unlinked entries get their old Dossier values cleared', async () => {
    const attio = fakeAttio();
    await syncFromCrm(db, 'acme', attio.sync());
    const stale = [{ active_until: null, value: 3, attribute_type: 'number' }];
    attio.entries[2]!.entry_values.dossier_visits = stale; // Lee: excluded
    attio.entries[8]!.entry_values.dossier_visits = stale; // no email: never a send
    invalidateOutreach(db);
    const rows = await crmAnalytics(db, await site(), SOURCE);
    expect(rows.find((r) => r.email === 'lee@tarrow.example')).toMatchObject({ send_status: 'excluded', visits: 0 });
    const plan = await attio.sync().plan(rows);
    expect(plan.cleared_unlinked).toBe(1);
    expect(plan.changes.map((c) => [c.lead_number, c.changes.dossier_visits]).sort()).toEqual([
      ['3', { from: 3, to: null }],
      ['9', { from: 3, to: null }],
    ]);
  });

  test('P2: an unreadable success response never echoes its body', async () => {
    const bad: Fetch = async () => ({ status: 200, headers: { get: () => null }, text: async () => `<html>${TOKEN} secret page` });
    const err = await new AttioClient({ token: TOKEN, fetch: bad, minGapMs: 0, sleep: async () => {} }).request('GET', '/v2/self').catch((e: Error) => e);
    expect(String(err)).toMatch(/unreadable response/);
    expect(String(err)).not.toMatch(/secret|html/);
    expect(String(err)).not.toContain(TOKEN);
  });
});

describe('re-check fixes (#13 @9d2c67d)', () => {
  const rec = (id: string, campaign: string, arm: string, h: number, sent = true) => ({
    externalId: id, email: 'pat@example.test', campaign, arm, stage: sent ? 'Sent' : 'Drafted',
    planned: new Date(Date.UTC(2026, 11, 9, h)), sent: sent ? new Date(Date.UTC(2026, 11, 9, h)) : null,
  });
  const crm = (records: ReturnType<typeof rec>[]) => syncFromCrm(db, 'acme', { source: SOURCE, links: 'existing', pull: async () => records });
  const csv = (token: string, campaign: string, arm: string, h: number, extra = '') =>
    `token,email,campaign,arm,planned_at,sent_at,replied,hook,sender\n${token},pat@example.test,${campaign},${arm},2026-12-09T${String(h).padStart(2, '0')}:00:00Z,${extra}`;
  const links = async () => Object.fromEntries((await listSends(db, 'acme')).filter((s) => s.external_id).map((s) => [s.external_id, s.link_id]));

  test('P1-a: the match is made once; re-imports after arm changes never swap link codes between waves', async () => {
    const first = [rec('e1', 'Wave1', 'A', 9), rec('e2', 'Wave2', 'B', 15)];
    await crm(first);
    const m1 = csv('tokenone', 'LegacyA', 'A', 9);
    const m2 = csv('tokentwo', 'LegacyB', 'B', 15);
    await importSends(db, 'acme', { filename: 'm1.csv', csv: m1 });
    await importSends(db, 'acme', { filename: 'm2.csv', csv: m2 });
    expect(await links()).toEqual({ e1: 'tokenone', e2: 'tokentwo' });
    first[0]!.arm = 'B';
    first[1]!.arm = 'A';
    await crm(first);
    await importSends(db, 'acme', { filename: 'm1.csv', csv: m1 });
    await importSends(db, 'acme', { filename: 'm2.csv', csv: m2 });
    expect(await links()).toEqual({ e1: 'tokenone', e2: 'tokentwo' });
  });

  test('P1-a: the exact send slot beats the arm; both import orders link the same way', async () => {
    const crossed = [rec('e1', 'Wave1', 'B', 9), rec('e2', 'Wave2', 'A', 15)];
    const m1 = csv('tokenone', 'LegacyA', 'A', 9);
    const m2 = csv('tokentwo', 'LegacyB', 'B', 15);
    await importSends(db, 'acme', { filename: 'm1.csv', csv: m1 });
    await importSends(db, 'acme', { filename: 'm2.csv', csv: m2 });
    await crm(crossed);
    const manifestFirst = await links();
    await truncateFixture(db,`TRUNCATE visitors, links, sends, campaigns CASCADE`);
    await crm(crossed);
    await importSends(db, 'acme', { filename: 'm1.csv', csv: m1 });
    await importSends(db, 'acme', { filename: 'm2.csv', csv: m2 });
    expect(await links()).toEqual(manifestFirst);
    expect(manifestFirst).toEqual({ e1: 'tokenone', e2: 'tokentwo' });
  });

  test('P1-a: one manifest row <-> one send; a second row never takes over a claimed send; a different code is skipped', async () => {
    await crm([rec('only', 'Wave1', 'A', 9)]);
    const res = await importSends(db, 'acme', {
      filename: 'two-waves.csv',
      csv: 'token,email,campaign,arm,planned_at\nfirsttok,pat@example.test,Wave1,A,2026-12-09T09:00:00Z\nsecondtk,pat@example.test,Wave2,A,2026-12-09T15:00:00Z',
    });
    expect(res).toMatchObject({ adopted: 1, created: 1 });
    const rows = await listSends(db, 'acme');
    expect(rows.find((r) => r.external_id === 'only')).toMatchObject({ link_id: 'firsttok' });
    expect(rows.find((r) => r.external_id === null)).toMatchObject({ link_id: 'secondtk', campaign: 'Wave2' });
    const { rows: claims } = await db.query<{ manifest: string; send_id: string }>(`SELECT manifest, send_id FROM send_manifest_rows`);
    expect(claims).toHaveLength(1);
    // The same manifest row later carrying another code: the CRM send keeps its code.
    const changed = await importSends(db, 'acme', { filename: 'two-waves.csv', csv: 'token,email,campaign,arm,planned_at\nothertok,pat@example.test,Wave1,A,2026-12-09T09:00:00Z' });
    expect(changed.skipped).toEqual([{ row: 2, reason: expect.stringMatching(/already has link firsttok/) }]);
    expect((await listSends(db, 'acme')).find((r) => r.external_id === 'only')).toMatchObject({ link_id: 'firsttok' });
    // A CRM entry never borrows another row's code either.
    // (Planned a week later: no manifest row is near it, so only the old same-campaign link reuse could give it one.)
    await crm([rec('only', 'Wave1', 'A', 9), { ...rec('second', 'Wave1', 'A', 9, false), planned: new Date(Date.UTC(2026, 11, 20, 9)) }]);
    expect((await listSends(db, 'acme')).find((r) => r.external_id === 'second')).toMatchObject({ link_id: null });
  });

  test('P1-b: a manifest only adds link, towns and domains to a CRM send; ground truth and empty fields stay', async () => {
    await crm([rec('draft', 'Wave1', 'A', 9, false)]);
    const body = 'token,email,campaign,arm,planned_at,sent_at,replied,hook,sender,towns,domains,name,stage\n'
      + 'tokendft,pat@example.test,Wave1,A,2026-12-09T09:00:00Z,2026-12-09T09:00:00Z,true,stale hook,old@example.test,Patville,pat-schools.example,Pat Q,Replied';
    await importSends(db, 'acme', { filename: 'stale.csv', csv: body });
    expect((await listSends(db, 'acme'))[0]).toMatchObject({
      external_id: 'draft', link_id: 'tokendft', towns: ['Patville'], domains: ['pat-schools.example'],
      stage: 'Drafted', sent_at: null, replied: false, hook: '', sender: '', name: '', campaign: 'Wave1', arm: 'A',
    });
  });

  test('P2: a send is cold or not by its own arm; a blank arm is cold everywhere', async () => {
    await crm([rec('cold-unknown', 'Wave1', '', 9), rec('noncold', 'Wave2', 'RFP-SPEC-REQUEST', 15)]);
    invalidateOutreach(db);
    const model = await buildOutreachModel({ db, site: await site(), now: Date.UTC(2026, 11, 10) });
    expect(sendAnalytics(model).find((r) => r.external_id === 'cold-unknown')).toMatchObject({ cold: true });
    const roll = campaigns(model, { from: -Infinity, to: Infinity }).rollups.campaign.find((r) => r.key === 'Wave1')!;
    expect(roll).toMatchObject({ sent: 1, non_cold: 0, rate_base: 1 });
    const pid = model.book.prospects.find((p) => p.email === 'pat@example.test')!.pid;
    const detail = prospectDetail(model, pid)!;
    expect(detail.sends.map((s) => [s.campaign, s.cold]).sort()).toEqual([['Wave1', true], ['Wave2', false]]);
  });
});
