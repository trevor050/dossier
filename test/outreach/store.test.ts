import {truncateFixture} from '../reset-prospect-events.js';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Book, staffNetworks } from '../../src/outreach/index.js';
import type { Attribution, OutreachEvent, OutreachMap } from '../../src/outreach/index.js';
import { createAdminHandler } from '../../src/server/admin/handler.js';
import { createPgliteDb, type Db } from '../../src/server/db.js';
import { migrate } from '../../src/server/migrations.js';
import { buildOutreachModel, invalidateOutreach } from '../../src/server/outreach/model.js';
import { bookFromSends, importSends, listSends } from '../../src/server/outreach/sends.js';
import { accountDetail, accounts, campaigns, hot, prospectDetail, prospects } from '../../src/server/outreach/views.js';
import { createSite, getSite, invalidateSites, updateSite, type Site } from '../../src/server/sites.js';
import { ARM_SEGMENTS, at, BOOK_OPTIONS, ev, fixture, manifest, manifestName, OWN_DOMAINS, STAFF_HOST } from './helpers.js';
import { storeEvents } from './store-helpers.js';

const TOKEN = 'test-admin-token-0123456789';
let db: Db;
const NOW = Date.UTC(2026, 11, 10, 12);
const ALL = { from: -Infinity, to: Infinity };

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'acme', hosts: ['acme.example'] });
  await createSite(db, { id: 'other', hosts: ['other.example'] });
});

afterAll(() => db.close());

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, sends, campaigns CASCADE`);
  await db.exec(`DELETE FROM events`);
  invalidateOutreach(db);
});

async function site(id = 'acme'): Promise<Site> {
  invalidateSites(db);
  return (await getSite(db, id))!;
}

/** outreach.json entries as an importable CSV with a token column (planned 09:00 ET on the `sent` date). */
function outreachCsv(map: OutreachMap): string {
  const rows = Object.entries(map).map(([token, o]) =>
    [token, o.email ?? '', o.name ?? '', o.org ?? '', o.title ?? '', o.campaign ?? '', o.segment ?? '', o.sent ? `${o.sent} 09:00` : '']
      .map((v) => `"${String(v).replace(/"/g, '""')}"`)
      .join(','),
  );
  return ['token,email,name,org,title,campaign,segment,planned_at', ...rows].join('\n');
}

const fixtureMap = () => JSON.parse(fixture('outreach.json')) as OutreachMap;
const fixtureEvents = () =>
  fixture('visits.jsonl')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as OutreachEvent);

async function importFixtures(siteId = 'acme') {
  const m = await importSends(db, siteId, { filename: manifestName, csv: fixture(manifestName) });
  const o = await importSends(db, siteId, { filename: 'outreach.json.csv', csv: outreachCsv(fixtureMap()) });
  return { m, o };
}

/** Attribution keyed by email so pids (link codes vs email hashes) do not matter. */
function byEmail(book: Book, result: Attribution) {
  const out: Record<string, unknown> = {};
  for (const [pid, a] of Object.entries(result.by_prospect)) {
    const p = book.byPid.get(pid)!;
    const { last: _last, sends, ...rest } = a;
    out[p.email || pid] = { ...rest, sends: Object.values(sends).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y))) };
  }
  return out;
}

describe('import', () => {
  test('manifest rows become campaigns, sends and links, idempotently', async () => {
    const { m, o } = await importFixtures();
    expect(m).toMatchObject({ rows: 13, created: 12, updated: 0, unchanged: 0 });
    expect(m.skipped).toEqual([{ row: 10, reason: 'no email and no token' }]);
    expect(m.campaigns.sort()).toEqual(['DIRECT-1A', 'K12-A-Offer', 'K12-B-Signal', 'SMB-A-Email', 'TOWN-PILOT']);
    expect(o.created).toBe(7);
    expect(o.links.map((l) => l.token).sort()).toEqual(Object.keys(fixtureMap()).sort());

    const again = await importFixtures();
    expect(again.m).toMatchObject({ created: 0, updated: 0, unchanged: 12 });
    expect(again.o).toMatchObject({ created: 0, updated: 0, unchanged: 7 });
    expect(again.m.links.map((l) => l.token)).toEqual(m.links.map((l) => l.token));

    const changed = fixture(manifestName).replace('2026-12-09 10:20,,,,,Shares', '2026-12-09 10:20,,yes,,,Shares');
    const third = await importSends(db, 'acme', { filename: manifestName, csv: changed });
    expect(third).toMatchObject({ created: 0, updated: 1, unchanged: 11 });
    const sends = await listSends(db, 'acme');
    expect(sends.find((s) => s.org === 'Wexley Public Schools')?.replied).toBe(true);
    const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM links WHERE site_id = 'acme'`);
    expect(rows[0]!.n).toBe(19);
  });

  test('flexible columns: first/last, company, campaign, towns, domains, token', async () => {
    const csv = [
      'First Name,Last Name,Work Email,Company,Campaign,Segment,Towns,Website,Code,Sent At',
      'Ada,Lovelace,ada@engine.example,Analytical Engines LLC,spring,Business,Halden;Ostry,www.engine.example,ada0001,2026-12-01T10:00:00Z',
    ].join('\n');
    const r = await importSends(db, 'acme', { filename: 'spring.csv', csv });
    expect(r.created).toBe(1);
    const [s] = await listSends(db, 'acme');
    expect(s).toMatchObject({
      name: 'Ada Lovelace', email: 'ada@engine.example', org: 'Analytical Engines LLC', campaign: 'spring', segment: 'business',
      towns: ['Halden', 'Ostry'], domains: ['engine.example'], link_id: 'ada0001', sent_at: '2026-12-01T10:00:00.000Z',
    });
    const book = bookFromSends(await listSends(db, 'acme'));
    expect(book.prospects[0]!.places).toEqual(new Set(['halden', 'ostry']));
    expect(book.byToken.get('ada0001')?.email).toBe('ada@engine.example');
  });

  test('a token that belongs to another site is refused', async () => {
    await importSends(db, 'other', { filename: 'x.csv', csv: 'email,token\nx@y.example,tok12345' });
    const r = await importSends(db, 'acme', { filename: 'x.csv', csv: 'email,token\nz@y.example,tok12345' });
    expect(r.created).toBe(0);
    expect(r.skipped[0]!.reason).toMatch(/another site/);
  });

  test('stored sends build the same prospects as the reference loader', async () => {
    await importSends(db, 'acme', { filename: manifestName, csv: fixture(manifestName) });
    const mine = bookFromSends(await listSends(db, 'acme'), { ownDomains: OWN_DOMAINS, armSegments: ARM_SEGMENTS });
    const ref = Book.load({}, [manifest()], { ownDomains: OWN_DOMAINS, armSegments: ARM_SEGMENTS });
    const strip = (b: Book) =>
      b.prospects
        .map((p) => {
          const { pid: _pid, token: _token, tokens: _tokens, ...rest } = p.toDict();
          return rest;
        })
        .sort((a, b) => a.email.localeCompare(b.email));
    expect(strip(mine)).toEqual(strip(ref));
  });
});

describe('attribution on stored events', () => {
  test('matches the matcher run directly on the same events (fixture log)', async () => {
    await importFixtures();
    // Outreach settings a sender like this would configure.
    await updateSite(db, 'acme', {
      settings: {
        campaign_pages: '/k12-offer,/towns-offer,/contacted,/scan,/packages,/procurement',
        own_domains: 'ourco.example,ourco-mail.example,ourco-tech.example',
        home_region: 'US:NJ|New Jersey',
        arm_segments: 'K12:school,TOWN:town,SMB:business,PARTNER:business',
        k12_networks: 'EduNet',
      },
    });
    const events = fixtureEvents();
    const staff = staffNetworks(events, [STAFF_HOST]);
    await storeEvents(db, 'acme', events, { staffKeys: staff, links: new Set(Object.keys(fixtureMap())) });

    const ref = Book.load(fixtureMap(), [manifest()], BOOK_OPTIONS);
    const expected = byEmail(ref, ref.attributeAll(events));
    const model = await buildOutreachModel({ db, site: await site(), now: NOW });
    const mine = byEmail(model.book, model.book.attributeAll(await reloadEvents(model)));
    expect(mine).toEqual(expected);
    expect(Object.keys(expected).length).toBeGreaterThan(2);
  });

  test('scenarios: token, own-domain scan, org, unconfirmed, team and bot traffic', async () => {
    await importFixtures();
    const tokens = new Set(Object.keys(fixtureMap()));
    const harlow = (await listSends(db, 'acme')).find((s) => s.org === 'Harlow Twp')!;
    await storeEvents(
      db,
      'acme',
      [
        // A tokened visit to the contact page, then a contact form sent by the backend.
        ev(at(9, 15), { s: 'sess-token', n: 'nh_a', p: '/towns-offer', q: `o=h7t2pq4c`, city: 'Larkspur', rg: 'NJ' }),
        ev(at(9, 15, 2), { s: 'sess-token', n: 'nh_a', p: '/contact' }),
        ev(at(9, 15, 5), { k: 'contact', s: 'sess-token', n: 'nh_a', p: '/contact', e: 'general' }),
        // A scan of Fernbrook's own domain from an unattached server event, after the send.
        ev(at(9, 16), { k: 'lookup', n: 'nh_b', d: 'portal.fernbrook-sd.example', norg: 'Some ISP' }),
        // A visit from Harlow's own network organization (no token).
        ev(at(9, 17), { s: 'sess-org', n: 'nh_c', p: '/', org: 'AS64512 Harlow Township' }),
        ev(at(9, 17, 1), { s: 'sess-org', n: 'nh_c', p: '/contacted', org: 'AS64512 Harlow Township' }),
        // Tarrow's send is only planned: the visit is "not counted, send not confirmed".
        ev(at(9, 18), { s: 'sess-planned', n: 'nh_d', p: '/', org: 'Tarrow Borough School District' }),
        // Team and bot sessions with a token never count.
        ev(at(9, 19), { s: 'sess-team', n: 'nh_e', p: '/', q: 'o=k3m9x2ab', staff: true }),
        ev(at(9, 20), { s: 'sess-bot', n: 'nh_f', p: '/', q: 'o=r5w8n3vd', bot: true }),
        // A consumer ISP visitor and a target org with no prospect.
        ev(at(9, 21), { s: 'sess-isp', n: 'nh_g', p: '/', org: 'AS7922 Comcast Cable Communications, LLC' }),
        ev(at(9, 22), { s: 'sess-acct', n: 'nh_h', p: '/pricing', org: 'AS64999 Brindle County Library' }),
      ],
      { links: tokens },
    );
    await updateSite(db, 'acme', { settings: { sender_check_page: '/contacted', intent_pages: '/pricing=15,/contact=10' } });
    const model = await buildOutreachModel({ db, site: await site(), now: NOW });

    const p = prospects(model, ALL);
    const byOrg = Object.fromEntries(p.prospects.map((r) => [r.org, r]));
    expect(byOrg['Township of Larkspur']!.confidence).toBeGreaterThanOrEqual(0.99);
    expect(byOrg['Township of Larkspur']).toMatchObject({ link_opened: true, conv: ['contact'], intent: 3 });
    expect(byOrg['Township of Larkspur']!.reasons[0]).toContain('their link was opened');
    expect(byOrg['Fernbrook School District']?.confidence).toBeGreaterThanOrEqual(0.95);
    expect(byOrg['Harlow Twp']).toMatchObject({ confidence: 0.85, sender_check: true, link_opened: false });
    expect(byOrg['Glenhurst Public Schools']).toBeUndefined();
    expect(byOrg['Ruiz Law LLC']).toBeUndefined();
    expect(p.not_counted).toEqual([
      expect.objectContaining({ why: 'unconfirmed', candidates: [expect.objectContaining({ label: 'Lee Marsh, Tarrow Borough School District' })] }),
    ]);

    // Lead score: /towns-offer (+1 other), /contact (+10), contact (+40), engaged 30 s (+1).
    expect(byOrg['Township of Larkspur']!.score).toBe(52);

    const detail = prospectDetail(model, byOrg['Township of Larkspur']!.pid)!;
    expect(detail.visits[0]!.timeline.map((t) => t.text)).toEqual(['Viewed /towns-offer', 'Viewed /contact', 'Contact: contact from /contact']);
    expect(detail.sends).toHaveLength(1);

    const c = campaigns(model, ALL);
    expect(c.totals).toMatchObject({ sent: 11, planned_unconfirmed: 8, sender_checks: 1, sender_checks_matched: 1, link_visits: 1, matched_prospects: 3 });
    const pilot = c.rollups.arm.find((r) => r.key === 'TOWN-PILOT')!;
    expect(pilot).toMatchObject({ sent: 2, inferred_visited_prospects: 1, sender_checks: 1, small_n: true });
    // Ground truth equals the reference rollup on the same manifest.
    const ref = Book.load(fixtureMap(), [manifest()]).rollup({}, 'arm');
    for (const r of ref) {
      const row = c.rollups.arm.find((x) => x.key === r.arm)!;
      expect([row.sent, row.bounced, row.replied, row.calls_booked]).toEqual([r.sent, r.bounced, r.replied, r.calls_booked]);
    }

    const a = accounts(model, ALL);
    const orgs = a.accounts.map((x) => x.org);
    expect(orgs).toContain('Harlow Township');
    expect(orgs).toContain('Brindle County Library');
    expect(orgs).not.toContain('Comcast Cable Communications, LLC');
    expect(a.accounts.find((x) => x.org === 'Harlow Township')).toMatchObject({ target: true, asn: 64512, prospects: [{ label: 'Jamie Reyes, Harlow Twp' }] });
    expect(a.kinds['consumer ISP']).toBe(1);
    expect(accountDetail(model, 'Harlow Township', 64512)?.visits).toHaveLength(1);

    const h = hot(model);
    expect(h.items.map((i) => i.who)).toEqual(expect.arrayContaining(['Bob Smith', 'Jamie Reyes', 'Brindle County Library']));
    expect(h.sender_checks.day).toBe(1);
    expect(harlow.link_id).toBeTruthy();
  });
});

async function reloadEvents(model: Awaited<ReturnType<typeof buildOutreachModel>>) {
  const { loadOutreachEvents, loadSessions } = await import('../../src/server/outreach/adapter.js');
  const since = new Date(model.generated - 400 * 86_400_000);
  const sessions = await loadSessions(db, 'acme', since);
  return loadOutreachEvents(db, 'acme', sessions, { since });
}

describe('admin API', () => {
  const call = (path: string, init: RequestInit = {}) =>
    createAdminHandler({ db })(
      new Request(`https://dash.example/api/admin${path}`, {
        ...init,
        headers: { authorization: `Bearer ${TOKEN}`, origin: 'https://dash.example', host: 'dash.example', 'content-type': 'application/json', ...init.headers },
      }),
    );

  test('native prospect API is authenticated, site-scoped, CSRF-checked and audits the trusted actor',async()=>{
    const body={email:'api@example.test',wave:'Native wave',stage:'Replied'};
    const post=(route:string,value:unknown,headers:Record<string,string>={})=>call(`?api=${route}&site=acme`,{method:'POST',body:JSON.stringify(value),headers});
    expect((await post('prospect.upsert',body,{authorization:'Bearer wrong'})).status).toBe(401);
    expect((await post('prospect.upsert',body,{origin:'https://evil.example'})).status).toBe(403);
    const response=await post('prospect.upsert',body);expect(response.status).toBe(200);
    const result=await response.json() as {send_id:number};
    expect((await post('prospect.set',{send_id:result.send_id,waiting_on:'Prospect',next_step:'Wait for signature'})).status).toBe(200);
    expect((await post('prospect.note',{send_id:result.send_id,text:'Private dated API note',at:'2026-12-01T10:00:00Z'})).status).toBe(200);
    expect((await post('prospect.set',{send_id:result.send_id,stage:'Bogus'})).status).toBe(400);
    expect((await call('?api=prospect.set&site=other',{method:'POST',body:JSON.stringify({send_id:result.send_id,stage:'Won'})})).status).toBe(404);
    const events=(await db.query('SELECT actor,source FROM prospect_events WHERE site_id=$1 AND send_id=$2',['acme',result.send_id])).rows;
    expect(events.length).toBeGreaterThan(0);expect(events.every(e=>e.actor==='token'&&e.source==='api')).toBe(true);
  });

  test('import, list, views and send updates are site scoped', async () => {
    const res = await call('?api=outreach_import&site=acme', { method: 'POST', body: JSON.stringify({ filename: manifestName, csv: fixture(manifestName) }) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { created: number }).created).toBe(12);
    const sends = (await (await call('?api=sends&site=acme')).json()) as { sends: Array<{ id: number; org: string }> };
    expect(sends.sends).toHaveLength(12);
    expect(((await (await call('?api=sends&site=other')).json()) as { sends: unknown[] }).sends).toHaveLength(0);

    for (const route of ['prospects', 'campaigns', 'accounts', 'hot']) {
      const r = await call(`?api=${route}&site=acme&days=30`);
      expect(r.status, route).toBe(200);
    }
    const campaigns = (await (await call('?api=campaigns&site=acme&days=3650')).json()) as { totals: { sent: number } };
    expect(campaigns.totals.sent).toBe(11);

    const tarrow = sends.sends.find((s) => s.org.startsWith('Tarrow'))!;
    const upd = await call('?api=send&site=acme', { method: 'POST', body: JSON.stringify({ id: tarrow.id, sent_at: '2026-12-09T15:15:00Z' }) });
    expect(upd.status).toBe(200);
    const after = (await (await call('?api=campaigns&site=acme&days=3650')).json()) as { totals: { sent: number } };
    expect(after.totals.sent).toBe(12);
    expect((await call('?api=send&site=other', { method: 'POST', body: JSON.stringify({ id: tarrow.id, bounced: true }) })).status).toBe(404);
    expect((await call('?api=prospect&site=acme&id=nope')).status).toBe(404);
  });

  test('outreach links stay off the Links list', async () => {
    await importSends(db, 'acme', { filename: manifestName, csv: fixture(manifestName) });
    const overview = (await (await call('?api=overview&site=acme')).json()) as { links: unknown[]; outreach_links: number };
    expect(overview.links).toHaveLength(0);
    expect(overview.outreach_links).toBe(12);
  });
});

describe('recognition and CRM sync', () => {
  test('a remembered browser that opened a link counts for that prospect later; a cookieless one does not', async () => {
    await importFixtures();
    const insert = async (sid: string, vid: string, hoursAfter: number, link: string | null, cookieless: boolean) => {
      const t = new Date(at(9, 15).getTime() + hoursAfter * 3_600_000);
      await db.query(`INSERT INTO visitors (vid, site_id) VALUES ($1, 'acme') ON CONFLICT DO NOTHING`, [vid]);
      await db.query(
        `INSERT INTO sessions (sid, vid, started_at, site_id, net_hash, link_id, cookieless, page, active_seconds) VALUES ($1, $2, $3, 'acme', $4, $5, $6, '/', 30)`,
        [sid, vid, t, `nh_${sid}`, link, cookieless],
      );
      await db.query(`INSERT INTO events (sid, vid, ts, type, data, site_id, page) VALUES ($1, $2, $3, 'visit', '{"path":"/pricing"}', 'acme', '/pricing')`, [sid, vid, t]);
    };
    // Harlow's send is confirmed (sent_at in the manifest).
    const harlow = (await listSends(db, 'acme')).find((s) => s.org === 'Harlow Twp')!;
    await insert('sess-link-1', 'vid-remembered', 0, harlow.link_id, false);
    await insert('sess-later-1', 'vid-remembered', 30, null, false);
    await insert('sess-link-2', 'vid-cookieless', 0, harlow.link_id, true);
    await insert('sess-later-2', 'vid-cookieless', 30, null, true);
    const model = await buildOutreachModel({ db, site: await site(), now: NOW });
    const later = model.records.find((r) => r.sid === 'sess-later-1')!;
    expect(later).toMatchObject({ status: 'matched', pid: harlow.link_id, confidence: 0.95, linkOpened: false });
    expect(later.reasons[0]).toMatch(/same browser that opened their link/);
    expect(later.sendKey).toBeTruthy();
    expect(model.records.find((r) => r.sid === 'sess-later-2')?.status ?? null).toBeNull();
    expect(prospects(model, ALL).prospects.find((p) => p.pid === harlow.link_id)?.visits).toBe(3);
  });

  test('CRM records upsert by email + campaign + arm; stages fill outcome columns and stay sticky', async () => {
    const { syncFromCrm } = await import('../../src/server/outreach/crm.js');
    const records = (stage: string, sent: Date | null) => [
      { externalId: 'entry-1', email: 'Pat@Example.org', name: 'Pat Doe', org: 'Brindle Schools', campaign: 'wave_1', arm: 'A', sender: 'me@sender.example', stage, sent, planned: at(8, 14) },
      { externalId: 'entry-2', email: 'kim@example.org', name: 'Kim Roe', org: 'Ostry Township', campaign: 'wave_1', arm: 'B', stage: 'Sent', sent: null },
    ];
    const crm = (stage: string, sent: Date | null) => ({ source: 'attio:wave_1', pull: async () => records(stage, sent) });
    const first = await syncFromCrm(db, 'acme', crm('Door 2', at(8, 15)));
    expect(first).toMatchObject({ created: 2, warnings: [{ row: 2, reason: expect.stringMatching(/no sent time/) }] });
    const second = await syncFromCrm(db, 'acme', crm('Call booked', at(8, 15)));
    expect(second).toMatchObject({ created: 0, updated: 1, unchanged: 1 });
    const pat = (await listSends(db, 'acme')).find((s) => s.email === 'pat@example.org')!;
    expect(pat).toMatchObject({ stage: 'Call booked', replied: true, door2: true, call_booked: true, door1: false, external_id: 'entry-1', sent_at: at(8, 15).toISOString() });

    const model = await buildOutreachModel({ db, site: await site(), now: NOW });
    const door2 = campaigns(model, ALL).rollups.arm.find((r) => r.key === 'A')!;
    expect(door2).toMatchObject({ sent: 1, replied: 1, door2: 1, calls_booked: 1 });
    expect(campaigns(model, ALL).rollups.arm.find((r) => r.key === 'B')).toMatchObject({ sent: 0, planned_unconfirmed: 1 });
    const { sendAnalytics } = await import('../../src/server/outreach/views.js');
    const rows = sendAnalytics(model);
    expect(rows.find((r) => r.external_id === 'entry-1')).toMatchObject({ source: 'attio:wave_1', visits: 0, lead_score: 0, hot: false, match_confidence: null });
  });

  test('excluded sends are never in a denominator', async () => {
    await importSends(db, 'acme', { filename: 'x.csv', csv: 'email,campaign,sent_at,stage\na@b.example,c1,2026-12-01T10:00:00Z,Excluded\nb@b.example,c1,2026-12-01T10:00:00Z,Sent' });
    const model = await buildOutreachModel({ db, site: await site(), now: NOW });
    expect(campaigns(model, ALL).totals.sent).toBe(1);
  });
});
