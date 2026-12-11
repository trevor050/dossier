import {truncateFixture} from '../reset-prospect-events.js';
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
  await truncateFixture(db,`TRUNCATE visitors, links, sends, campaigns CASCADE`);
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

describe('re-check of the rulings', () => {
  async function siteWithRegion(id: string) {
    invalidateSites(db);
    if (!(await getSite(db, id))) {
      await createSite(db, { id, hosts: [`${id}.example`], settings: { home_region: 'US:NJ|New Jersey', campaign_pages: '/offer' } });
    }
    invalidateSites(db);
    return (await getSite(db, id))!;
  }

  test('A: migration 8 merges duplicate CRM records: one kept row, the rest superseded and out of every count', async () => {
    const fresh = await createPgliteDb();
    try {
      await migrate(fresh);
      await fresh.exec(`DROP INDEX idx_sends_external`);
      const { rows: c } = await fresh.query<{ id: string }>(`INSERT INTO campaigns (site_id, name) VALUES ('default', 'wave') RETURNING id`);
      // Three rows of one CRM record (an earlier draft keyed them by email) and one other record, all sent.
      const rows: Array<[string, string, string, Record<string, unknown>]> = [
        ['old1', 'dup-1', '2026-12-01', { door2: true, notes: 'asked for the free check' }],
        ['new', 'dup-1', '2026-12-03', { replied: true }],
        ['old2', 'dup-1', '2026-12-02', { call_booked: true, hook: 'scan result' }],
        ['other', 'rec-2', '2026-12-01', {}],
      ];
      for (const [key, ext, at, o] of rows) {
        await fresh.query(
          `INSERT INTO sends (site_id, campaign_id, manifest, send_key, email, arm, external_id, updated_at, sent_at, door2, replied, call_booked, notes, hook)
           VALUES ('default', $1, 'attio:w', $2, $2 || '@x.example', 'A', $3, $4, '2026-12-01T10:00:00Z', $5, $6, $7, $8, $9)`,
          [c[0]!.id, key, ext, at, o.door2 === true, o.replied === true, o.call_booked === true, String(o.notes ?? ''), String(o.hook ?? '')],
        );
      }
      await fresh.exec(`DELETE FROM dossier_migrations WHERE id = 8`);
      expect(await migrate(fresh)).toEqual(['8_outreach-campaigns-sends']);

      const all = await fresh.query<{ send_key: string; external_id: string; superseded_by: string | null }>(
        `SELECT send_key, external_id, superseded_by FROM sends ORDER BY send_key`,
      );
      const id = async (key: string) => (await fresh.query<{ id: string }>(`SELECT id FROM sends WHERE send_key = $1`, [key])).rows[0]!.id;
      const keep = await id('new');
      expect(all.rows).toEqual([
        { send_key: 'new', external_id: 'dup-1', superseded_by: null },
        { send_key: 'old1', external_id: 'dup-1', superseded_by: keep },
        { send_key: 'old2', external_id: 'dup-1', superseded_by: keep },
        { send_key: 'other', external_id: 'rec-2', superseded_by: null },
      ]);
      const active = await listSends(fresh, 'default');
      expect(active.map((s) => s.email).sort()).toEqual(['new@x.example', 'other@x.example']);
      expect(active.find((s) => s.external_id === 'dup-1')).toMatchObject({
        replied: true, door2: true, call_booked: true, notes: 'asked for the free check', hook: 'scan result',
      });
      const m = await buildOutreachModel({ db: fresh, site: (await getSite(fresh, 'default'))!, now: NOW });
      expect(campaigns(m, ALL).rollups.campaign).toEqual([expect.objectContaining({ key: 'wave', sent: 2, replied: 1, calls_booked: 1, door2: 1 })]);
      // The kept row is still found by its record id; a sync updates it, never a superseded copy.
      const again = await syncFromCrm(fresh, 'default', {
        source: 'attio:w',
        pull: async () => [{ externalId: 'dup-1', email: 'new@x.example', campaign: 'wave', arm: 'A', stage: 'Won', sent: new Date('2026-12-01T10:00:00Z') }],
      });
      expect(again).toMatchObject({ created: 0, skipped: [] });
      expect((await listSends(fresh, 'default')).length).toBe(2);
    } finally {
      await fresh.close();
    }
  });

  /** A fresh database whose sends table holds CRM duplicates, then migration 8 re-run over it. */
  async function migratedWithDuplicates(rows: Array<{ key: string; ext: string; updated: string; excluded?: boolean; door1?: boolean }>) {
    const fresh = await createPgliteDb();
    await migrate(fresh);
    await fresh.exec(`DROP INDEX idx_sends_external`);
    const { rows: c } = await fresh.query<{ id: string }>(`INSERT INTO campaigns (site_id, name) VALUES ('default', 'wave') RETURNING id`);
    for (const r of rows) {
      await fresh.query(
        `INSERT INTO sends (site_id, campaign_id, manifest, send_key, email, arm, external_id, updated_at, sent_at, excluded, door1)
         VALUES ('default', $1, 'attio:w', $2 || '@x.example|wave|a', $2 || '@x.example', 'A', $3, $4, '2026-12-01T10:00:00Z', $5, $6)`,
        [c[0]!.id, r.key, r.ext, r.updated, r.excluded === true, r.door1 === true],
      );
    }
    await fresh.exec(`DELETE FROM dossier_migrations WHERE id = 8`);
    await migrate(fresh);
    return fresh;
  }

  test("I: a sync that uses a superseded copy's email updates the keeper (the copy's key is an alias)", async () => {
    const fresh = await migratedWithDuplicates([
      { key: 'old', ext: 'dup-1', updated: '2026-12-01' },
      { key: 'new', ext: 'dup-1', updated: '2026-12-03' },
    ]);
    try {
      const result = await syncFromCrm(fresh, 'default', {
        source: 'attio:w',
        pull: async () => [{ externalId: 'dup-1', email: 'old@x.example', campaign: 'wave', arm: 'A', stage: 'Door 1', sent: new Date('2026-12-01T10:00:00Z') }],
      });
      expect(result).toMatchObject({ created: 0, updated: 1, skipped: [] });
      const active = await listSends(fresh, 'default');
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({ email: 'old@x.example', external_id: 'dup-1', door1: true, replied: true, stage: 'Door 1' });
      const { rows } = await fresh.query<{ send_key: string; superseded_by: string | null }>(`SELECT send_key, superseded_by FROM sends ORDER BY id`);
      // CRM rows are keyed by their entry id, so the keeper never needs the copy's email key back;
      // the copy keeps its old key as provenance.
      expect(rows[0]).toMatchObject({ send_key: 'old@x.example|wave|a' });
      expect(Number(rows[0]!.superseded_by)).toBe(active[0]!.id);
      expect(rows[1]).toMatchObject({ send_key: 'ext:dup-1', superseded_by: null });
    } finally {
      await fresh.close();
    }
  });

  test('J: an excluded duplicate makes the keeper excluded (sticky), so nothing counts as sent', async () => {
    const fresh = await migratedWithDuplicates([
      { key: 'old', ext: 'dup-1', updated: '2026-12-01', excluded: true },
      { key: 'new', ext: 'dup-1', updated: '2026-12-03' },
    ]);
    try {
      const { rows } = await fresh.query<{ email: string; excluded: boolean; superseded_by: string | null }>(`SELECT email, excluded, superseded_by FROM sends ORDER BY email`);
      expect(rows.find((r) => r.email === 'new@x.example')).toMatchObject({ excluded: true, superseded_by: null });
      const m = await buildOutreachModel({ db: fresh, site: (await getSite(fresh, 'default'))!, now: NOW });
      expect(campaigns(m, ALL).totals.sent).toBe(0);
      expect(campaigns(m, ALL).rollups.campaign.reduce((n, r) => n + r.sent, 0)).toBe(0);
    } finally {
      await fresh.close();
    }
  });

  test("B: a link opened before its own send is not evidence and never borrows the prospect's earlier send", async () => {
    await importSends(db, 'r', {
      filename: 'w.csv',
      csv: csv(['ann@x.example,Ann,Xylo LLC,wave,A,2026-12-01T10:00:00Z,,linkaaaa,', 'ann@x.example,Ann,Xylo LLC,wave,B,2026-12-10T10:00:00Z,,linkbbbb,']),
    });
    await storeEvents(db, 'r', [ev('09T10:00:00Z', { s: 'early-b', n: 'nh_b', q: 'o=linkbbbb' })], { links: new Set(['linkaaaa', 'linkbbbb']) });
    const m = await model();
    const r = m.records.find((x) => x.sid === 'early-b');
    expect(r?.status).not.toBe('matched');
    expect(sendAnalytics(m).every((s) => s.visits === 0)).toBe(true);
  });

  test("C: the selected send's own sent_at is the boundary; a conversion before it is context", async () => {
    await importSends(db, 'r', {
      filename: 'w.csv',
      csv: csv(['bo@ostry.example,Bo,Ostry Township,wave,A,2026-12-01T10:00:00Z,,,', 'bo@ostry.example,Bo,Ostry Township,wave,B,2026-12-09T15:00:00Z,,,']),
    });
    await storeEvents(db, 'r', [
      ev('09T13:59:00Z', { s: 'span-b', n: 'nh_c', p: '/contact', org: 'AS64501 Township of Ostry' }),
      ev('09T14:00:00Z', { k: 'form', e: 'submit', s: 'span-b', n: 'nh_c', p: '/contact', org: 'AS64501 Township of Ostry' }),
      ev('09T15:30:00Z', { s: 'span-b', n: 'nh_c', p: '/about', org: 'AS64501 Township of Ostry' }),
    ]);
    const m = await model();
    const r = m.records.find((x) => x.sid === 'span-b')!;
    expect(m.sendIndex.get(r.sendKey!)!.send.arm).toBe('B');
    expect(r).toMatchObject({ status: 'matched', converted: false, conv: [], pages: ['/about'] });
    expect(r.timeline!.map(([, text]) => text)).toContain('Submitted a form on /contact (before outreach)');
  });

  test("G: a newer send's weaker evidence never hides an older send's stronger tier", async () => {
    const site = await siteWithRegion('r4');
    await importSends(db, 'r4', {
      filename: 'w.csv',
      csv: [
        'email,name,org,campaign,arm,sent_at,towns,domains',
        'gus@g.example,Gus,Glenhurst Dental,wave,A,2026-12-08T10:00:00Z,Glenhurst,glen-dental.example',
        'gus@g.example,Gus,Glenhurst Dental,wave,B,2026-12-09T15:00:00Z,Glenhurst,glen-dental.example',
      ].join('\n'),
    });
    await storeEvents(db, 'r4', [
      ev('09T14:00:00Z', { k: 'scan', e: 'domain_searched', s: 'two-sends', n: 'nh_g', p: '/offer', d: 'mail.glen-dental.example', city: 'Glenhurst', rg: 'NJ' }),
      ev('09T16:00:00Z', { s: 'two-sends', n: 'nh_g', p: '/offer', city: 'Glenhurst', rg: 'NJ' }),
    ]);
    const m = await buildOutreachModel({ db, site, now: NOW });
    const r = m.records.find((x) => x.sid === 'two-sends')!;
    expect(r).toMatchObject({ status: 'matched', tier: 'scan', confidence: 0.95, scannedOwn: true });
    expect(m.sendIndex.get(r.sendKey!)!.send.arm).toBe('A');
  });

  test('H: an inferred send time is the link click, not the start of the visit', async () => {
    await importSends(db, 'r', { filename: 'w.csv', csv: csv(['hal@x.example,Hal,Xylo LLC,wave,A,,2026-12-09T10:00:00Z,linkhhhh,']) });
    await storeEvents(
      db,
      'r',
      [
        // The visit starts with a 404, then the tracked page view (the click) 20 minutes later.
        ev('09T11:00:00Z', { k: 'nf', s: 'late-click', n: 'nh_h', p: '/old-page' }),
        ev('09T11:20:00Z', { s: 'late-click', n: 'nh_h', p: '/', q: 'o=linkhhhh' }),
      ],
      { links: new Set(['linkhhhh']) },
    );
    const m = await model();
    const r = m.records.find((x) => x.sid === 'late-click')!;
    expect(r).toMatchObject({ status: 'matched', inferredSent: true });
    expect(r.inferredAt).toBe(Date.parse('2026-12-09T11:20:00Z'));
    expect(r.t0).toBe(Date.parse('2026-12-09T11:00:00Z'));
    const pid = m.book.byToken.get('linkhhhh')!.pid;
    expect(prospectDetail(m, pid)!.sends[0]!.sent_at_inferred).toBe(new Date(r.inferredAt!).toISOString());
    expect(sendAnalytics(m)[0]!.sent_at_inferred).toBe(new Date(r.inferredAt!).toISOString());
  });

  test('D: within the winning tier only its own signals rank; weaker evidence does not break the tie', async () => {
    const site = await siteWithRegion('r2');
    await importSends(db, 'r2', {
      filename: 'w.csv',
      csv: ['email,name,org,campaign,sent_at,towns', 'a@hp.example,A,Harbor Point Dental,wave,2026-12-09T10:00:00Z,Halden', 'b@hp2.example,B,Harbor Point Medical,wave,2026-12-09T10:00:00Z,'].join('\n'),
    });
    await storeEvents(db, 'r2', [ev('09T12:00:00Z', { s: 'tie', n: 'nh_d', p: '/offer', city: 'Halden', rg: 'NJ', org: 'AS64600 Harbor Point Health' })]);
    const m = await buildOutreachModel({ db, site, now: NOW });
    const r = m.records.find((x) => x.sid === 'tie')!;
    expect(r).toMatchObject({ status: 'ambiguous', tier: 'org' });
    expect(r.candidates.map((c) => c.confidence)).toEqual([0.6, 0.6]);
  });

  test('E: a recognized browser inherits the inferred send its link credited', async () => {
    await importSends(db, 'r', { filename: 'w.csv', csv: csv(['eve@x.example,Eve,Xylo LLC,wave,A,,2026-12-09T10:00:00Z,linkeeee,']) });
    const insert = async (sid: string, at: string, link: string | null) => {
      await db.query(`INSERT INTO visitors (vid, site_id) VALUES ('vid-eve', 'r') ON CONFLICT DO NOTHING`);
      await db.query(`INSERT INTO sessions (sid, vid, started_at, site_id, net_hash, link_id, page) VALUES ($1, 'vid-eve', $2, 'r', $3, $4, '/')`, [sid, at, `nh_${sid}`, link]);
      await db.query(`INSERT INTO events (sid, vid, ts, type, data, site_id, page) VALUES ($1, 'vid-eve', $2, 'visit', '{"path":"/"}', 'r', '/')`, [sid, at]);
    };
    await insert('eve-link', t('09T12:00:00Z'), 'linkeeee');
    await insert('eve-back', t('11T12:00:00Z'), null);
    const m = await model();
    const link = m.records.find((x) => x.sid === 'eve-link')!;
    const back = m.records.find((x) => x.sid === 'eve-back')!;
    expect(link).toMatchObject({ status: 'matched', tier: 'token', inferredSent: true });
    expect(back).toMatchObject({ status: 'matched', tier: 'recognized', inferredSent: true, sendKey: link.sendKey });
    expect(campaigns(m, ALL).rollups.campaign[0]).toMatchObject({ sent: 0, planned_unconfirmed: 1, inferred_sent: 1, inferred_visits: 0 });
  });

  test('F: a town-only visit that spans the send still finds the prospect, counting what came after', async () => {
    const site = await siteWithRegion('r3');
    await importSends(db, 'r3', { filename: 'w.csv', csv: ['email,name,org,campaign,sent_at,towns', 'fay@f.example,Fay,Fallow Dental,wave,2026-12-09T15:00:00Z,Fallow'].join('\n') });
    await storeEvents(db, 'r3', [
      ev('09T14:50:00Z', { s: 'span-town', n: 'nh_f', p: '/', city: 'Fallow', rg: 'NJ' }),
      ev('09T15:10:00Z', { s: 'span-town', n: 'nh_f', p: '/offer', city: 'Fallow', rg: 'NJ' }),
    ]);
    const m = await buildOutreachModel({ db, site, now: NOW });
    const r = m.records.find((x) => x.sid === 'span-town')!;
    expect(r).toMatchObject({ status: 'matched', tier: 'town', pages: ['/offer'] });
    expect(r.confidence).toBeGreaterThanOrEqual(0.6);
  });
});
