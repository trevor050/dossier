import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { OutreachEvent } from '../../src/outreach/index.js';
import { createPgliteDb, type Db } from '../../src/server/db.js';
import { migrate } from '../../src/server/migrations.js';
import { startOfDay } from '../../src/server/outreach/api.js';
import { syncFromCrm } from '../../src/server/outreach/crm.js';
import { buildOutreachModel, invalidateOutreach } from '../../src/server/outreach/model.js';
import { importSends, listSends } from '../../src/server/outreach/sends.js';
import { campaigns, prospectDetail, prospects, sendAnalytics } from '../../src/server/outreach/views.js';
import { createSite, getSite, invalidateSites } from '../../src/server/sites.js';
import { storeEvents } from './store-helpers.js';

/** Regression tests for the attribution rulings (review of PR #9). Synthetic data only. */

let db: Db;
const ALL = { from: -Infinity, to: Infinity };
const NOW = Date.UTC(2026, 11, 20);
const t = (iso: string) => `2026-12-${iso}`;
const ev = (ts: string, fields: Partial<OutreachEvent>): OutreachEvent => ({ ts: t(ts), k: 'view', p: '/', c: 'US', bot: false, ...fields });

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'r', hosts: ['r.example'] });
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`TRUNCATE visitors, links, sends, campaigns CASCADE`);
  await db.exec(`DELETE FROM events`);
  invalidateOutreach(db);
});

async function model() {
  invalidateSites(db);
  return buildOutreachModel({ db, site: (await getSite(db, 'r'))!, now: NOW });
}
const csv = (rows: string[]) => ['email,name,org,campaign,arm,sent_at,planned_at,token,domains', ...rows].join('\n');

describe('P1-1 distinct sends never share a visit', () => {
  test('same email and campaign, arms A and B, blank order: each gets its own link; a visit credits the latest send confirmed before it', async () => {
    await importSends(db, 'r', {
      filename: 'w.csv',
      csv: csv(['pat@brindle.example,Pat,Brindle Township,wave,A,2026-12-01T15:00:00Z,,,', 'pat@brindle.example,Pat,Brindle Township,wave,B,2026-12-05T15:00:00Z,,,']),
    });
    const [a, b] = (await listSends(db, 'r')).sort((x, y) => x.arm.localeCompare(y.arm));
    expect(a!.link_id).not.toBe(b!.link_id);
    await storeEvents(db, 'r', [
      ev('03T16:00:00Z', { s: 'between-a-b', n: 'nh_1', org: 'AS64500 Township of Brindle' }),
      ev('06T16:00:00Z', { s: 'after-b', n: 'nh_2', org: 'AS64500 Township of Brindle' }),
    ]);
    const m = await model();
    const keyOf = (sid: string) => m.records.find((r) => r.sid === sid)!.sendKey;
    expect(m.sendIndex.get(keyOf('between-a-b')!)!.row!.id).toBe(a!.id);
    expect(m.sendIndex.get(keyOf('after-b')!)!.row!.id).toBe(b!.id);
    const arms = campaigns(m, ALL).rollups.arm;
    expect(arms.find((r) => r.key === 'A')).toMatchObject({ inferred_visits: 1, inferred_visited_prospects: 1 });
    expect(arms.find((r) => r.key === 'B')).toMatchObject({ inferred_visits: 1, inferred_visited_prospects: 1 });
    const per = sendAnalytics(m);
    expect(per.find((r) => r.send_id === a!.id)?.visits).toBe(1);
    expect(per.find((r) => r.send_id === b!.id)?.visits).toBe(1);
  });
});

describe('P1-2 events before the send never credit', () => {
  test('an own-domain lookup the day before the send is context only', async () => {
    await importSends(db, 'r', { filename: 'w.csv', csv: csv(['ava@fern.example,Ava,Fernbrook District,wave,A,2026-12-09T15:00:00Z,,,fern-sd.example']) });
    await storeEvents(db, 'r', [ev('08T15:00:00Z', { k: 'lookup', n: 'nh_l', d: 'mail.fern-sd.example', p: '/scan' })]);
    const m = await model();
    expect(prospects(m, ALL).prospects).toEqual([]);
    expect(prospects(m, ALL).not_counted).toEqual([]);
    const pid = m.book.prospects[0]!.pid;
    const detail = prospectDetail(m, pid)!;
    expect(detail.visits).toEqual([]);
    expect(detail.before_outreach).toHaveLength(1);
    expect(detail.before_outreach[0]!.timeline[0]!.text).toMatch(/before outreach/);
    expect(campaigns(m, ALL).totals.matched_prospects).toBe(0);
  });

  test('a visit that spans the send counts only what happened after it', async () => {
    await importSends(db, 'r', { filename: 'w.csv', csv: csv(['kim@ostry.example,Kim,Ostry Township,wave,A,2026-12-09T15:00:00Z,,,']) });
    await storeEvents(db, 'r', [
      ev('09T14:50:00Z', { s: 'span', n: 'nh_s', p: '/pricing', org: 'AS64501 Township of Ostry' }),
      ev('09T15:10:00Z', { s: 'span', n: 'nh_s', p: '/about', org: 'AS64501 Township of Ostry' }),
    ]);
    const m = await model();
    const r = m.records.find((x) => x.sid === 'span')!;
    expect(r).toMatchObject({ status: 'matched', pages: ['/about'] });
    expect(r.timeline!.map(([, text]) => text)).toEqual(['Viewed /pricing (before outreach)', 'Viewed /about']);
  });
});

describe('P1-3 a token on a planned send is an inferred send', () => {
  test('credits the visit but stays out of every denominator; weak tiers still need sent_at', async () => {
    await importSends(db, 'r', {
      filename: 'w.csv',
      csv: csv(['lee@tarrow.example,Lee,Tarrow Township,wave,A,,2026-12-09T15:00:00Z,tok00001,', 'jo@vale.example,Jo,Vale Township,wave,A,,2026-12-09T15:00:00Z,,']),
    });
    await storeEvents(
      db,
      'r',
      [
        ev('09T14:00:00Z', { s: 'too-early', n: 'nh_e', q: 'o=tok00001' }),
        ev('09T16:00:00Z', { s: 'token-after', n: 'nh_t', q: 'o=tok00001' }),
        ev('09T17:00:00Z', { s: 'org-only', n: 'nh_o', org: 'AS64502 Township of Vale' }),
      ],
      { links: new Set(['tok00001']) },
    );
    const m = await model();
    // A token used before its planned time is not a send: never credited (listed as not confirmed).
    expect(m.records.find((r) => r.sid === 'too-early')?.status).not.toBe('matched');
    expect(m.records.find((r) => r.sid === 'token-after')).toMatchObject({ status: 'matched', inferredSent: true, linkOpened: true });
    expect(m.records.find((r) => r.sid === 'org-only')).toMatchObject({ status: 'unconfirmed' });
    const row = campaigns(m, ALL).rollups.arm.find((r) => r.key === 'A')!;
    expect(row).toMatchObject({ sent: 0, planned_unconfirmed: 2, inferred_sent: 1, inferred_visited_prospects: 0, inferred_visits: 0 });
    expect(prospects(m, ALL).prospects[0]).toMatchObject({ org: 'Tarrow Township', inferred_sent: true });
    expect(sendAnalytics(m).find((s) => s.link === 'tok00001')).toMatchObject({ send_status: 'inferred_sent', sent_at_inferred: '2026-12-09T16:00:00.000Z' });
  });
});

describe('P1-4 one token, one contact', () => {
  test('an import that gives a token to a second contact is refused, naming the owner', async () => {
    const r = await importSends(db, 'r', {
      filename: 'w.csv',
      csv: csv(['a@x.example,A,X,wave,A,2026-12-01T10:00:00Z,,shared01,', 'b@x.example,B,X,wave,A,2026-12-01T10:00:00Z,,shared01,']),
    });
    expect(r.created).toBe(1);
    expect(r.skipped).toEqual([{ row: 3, reason: expect.stringMatching(/shared01 already belongs to a@x.example \(line 2/) }]);
    const later = await importSends(db, 'r', { filename: 'later.csv', csv: csv(['c@x.example,C,X,wave,A,2026-12-01T10:00:00Z,,shared01,']) });
    expect(later.skipped[0]!.reason).toMatch(/already belongs to a@x.example \(w/);
  });

  test('a token shared in stored data credits nobody', async () => {
    await importSends(db, 'r', { filename: 'w.csv', csv: csv(['a@x.example,A,Xylo LLC,wave,A,2026-12-01T10:00:00Z,,shared02,']) });
    const { rows } = await db.query<{ campaign_id: string }>(`SELECT campaign_id FROM sends LIMIT 1`);
    await db.query(
      `INSERT INTO sends (site_id, campaign_id, link_id, manifest, send_key, email, org, arm, sent_at) VALUES ('r', $1, 'shared02', 'other', 'b', 'b@x.example', 'Yarn LLC', 'A', '2026-12-01T10:00:00Z')`,
      [rows[0]!.campaign_id],
    );
    await storeEvents(db, 'r', [ev('02T10:00:00Z', { s: 'shared-visit', n: 'nh_x', q: 'o=shared02' })], { links: new Set(['shared02']) });
    const m = await model();
    expect(m.records.find((r) => r.sid === 'shared-visit')?.status ?? null).toBeNull();
    expect(m.book.prospects).toHaveLength(2);
  });
});

describe('P1-5 recognition abstains for a browser that opened several prospects\' links', () => {
  test('opened A then B, came back without a link: credits nobody', async () => {
    await importSends(db, 'r', {
      filename: 'w.csv',
      csv: csv(['a@a.example,A,Alpha LLC,wave,A,2026-12-01T10:00:00Z,,linka001,', 'b@b.example,B,Bravo LLC,wave,A,2026-12-01T10:00:00Z,,linkb001,']),
    });
    const insert = async (sid: string, at: string, link: string | null) => {
      await db.query(`INSERT INTO visitors (vid, site_id) VALUES ('vid-two-links', 'r') ON CONFLICT DO NOTHING`);
      await db.query(`INSERT INTO sessions (sid, vid, started_at, site_id, net_hash, link_id, page) VALUES ($1, 'vid-two-links', $2, 'r', $3, $4, '/')`, [sid, at, `nh_${sid}`, link]);
      await db.query(`INSERT INTO events (sid, vid, ts, type, data, site_id, page) VALUES ($1, 'vid-two-links', $2, 'visit', '{"path":"/"}', 'r', '/')`, [sid, at]);
    };
    await insert('open-a', t('02T10:00:00Z'), 'linka001');
    await insert('open-b', t('03T10:00:00Z'), 'linkb001');
    await insert('back', t('05T10:00:00Z'), null);
    const m = await model();
    expect(m.records.find((r) => r.sid === 'open-a')?.status).toBe('matched');
    expect(m.records.find((r) => r.sid === 'open-b')?.status).toBe('matched');
    expect(m.records.find((r) => r.sid === 'back')?.status ?? null).toBeNull();
  });
});

describe('P1-6 strict tier precedence', () => {
  test("a scan of A's own domain from B's network credits A", async () => {
    await importSends(db, 'r', {
      filename: 'w.csv',
      csv: csv(['a@alpha-sd.example,A,Alpha School District,wave,A,2026-12-01T10:00:00Z,,,', 'b@bravo.example,B,Bravo Township,wave,A,2026-12-01T10:00:00Z,,,']),
    });
    await storeEvents(db, 'r', [
      ev('02T10:00:00Z', { s: 'cross', n: 'nh_c', p: '/scan', org: 'AS64503 Township of Bravo' }),
      ev('02T10:01:00Z', { k: 'scan', e: 'domain_searched', s: 'cross', n: 'nh_c', d: 'mail.alpha-sd.example', org: 'AS64503 Township of Bravo' }),
    ]);
    const m = await model();
    const r = m.records.find((x) => x.sid === 'cross')!;
    expect(r).toMatchObject({ status: 'matched', tier: 'scan', scannedOwn: true });
    expect(m.book.byPid.get(r.pid!)!.org).toBe('Alpha School District');
  });
});

describe('P2-7 CRM records reconcile on their id', () => {
  test('an email change updates the same send', async () => {
    const crm = (email: string) => ({
      source: 'attio:wave',
      pull: async () => [{ externalId: 'entry-9', email, name: 'Sam', campaign: 'wave', arm: 'A', stage: 'Sent', sent: new Date('2026-12-01T10:00:00Z') }],
    });
    await syncFromCrm(db, 'r', crm('sam@old.example'));
    const second = await syncFromCrm(db, 'r', crm('sam@new.example'));
    expect(second).toMatchObject({ created: 0, updated: 1 });
    const sends = await listSends(db, 'r');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ email: 'sam@new.example', external_id: 'entry-9' });
  });
});

describe('P2-8 local midnight across DST', () => {
  test('America/New_York on the spring and fall transition days', () => {
    const ny = 'America/New_York';
    const day = (iso: string) => new Date(startOfDay(Date.parse(iso), ny)).toISOString();
    expect(day('2026-03-08T19:00:00Z')).toBe('2026-03-08T05:00:00.000Z'); // 3 PM EDT; the day began in EST
    expect(day('2026-03-08T05:30:00Z')).toBe('2026-03-08T05:00:00.000Z');
    expect(day('2026-11-01T20:00:00Z')).toBe('2026-11-01T04:00:00.000Z'); // 3 PM EST; the day began in EDT
    expect(day('2026-11-01T04:30:00Z')).toBe('2026-11-01T04:00:00.000Z');
    expect(day('2026-07-01T03:59:00Z')).toBe('2026-06-30T04:00:00.000Z');
    expect(new Date(startOfDay(Date.parse('2026-12-09T15:00:00Z'))).toISOString()).toBe('2026-12-09T00:00:00.000Z');
  });
});
