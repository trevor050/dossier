import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as explore from '../src/server/analytics/explore.js';
import { isInteractionEvent, loadVisits, tierOf, type Visit } from '../src/server/analytics/visits.js';
import { getConfig } from '../src/server/config.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, getSite, siteConfig } from '../src/server/sites.js';
import { writeVisit, type SyntheticVisit } from '../src/demo/visit-writer.js';

/**
 * Parity: the loader aggregates conversions and interaction counts in SQL. This test keeps
 * the straightforward derivation (read every event row, walk it in JavaScript) as the
 * reference, and checks both agree on conversions (keys, first time), interaction counts
 * and quality tiers over every event type, goal configuration, and bot/team mix.
 */

let db: Db;
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

const EVERY_EVENT: NonNullable<SyntheticVisit['events']> = [
  { at: 1, type: 'click_link', data: { host: 'tel', path: '+15551230000' } },
  { at: 2, type: 'click_link', data: { host: 'mailto', path: 'team@example.com' } },
  { at: 3, type: 'click_target', data: { target: 'call', host: 'tel', path: '+15551230000' } },
  { at: 4, type: 'click_link', data: { host: 'partner.example', path: '/x' } },
  { at: 5, type: 'click_target', data: { label: 'Open' } },
  { at: 6, type: 'form_start', data: { form: 'contact' } },
  { at: 7, type: 'form_invalid', data: { form: 'contact', field: 'email' } },
  { at: 8, type: 'form_submit', data: { form: 'contact' } },
  { at: 9, type: 'form_other', data: { form: 'contact' } },
  { at: 10, type: 'scan_lookup', data: { grade: 'C' } },
  { at: 11, type: 'contact_sent', data: {} },
  { at: 12, type: 'contact_sent', data: {} },
  { at: 13, type: 'web_vitals', data: { lcp: 1000 } },
];

const VISITS: SyntheticVisit[] = [
  { sid: 'parity-all', vid: 'parity-v1', start: ago(40), pages: [{ path: '/', at: 0, active: 20 }], events: EVERY_EVENT },
  { sid: 'parity-silent', vid: 'parity-v2', start: ago(39), geo: { country: 'DE' }, pages: [{ path: '/', at: 0 }], events: [{ at: 2, type: 'form_invalid', data: { form: 'contact' } }] },
  { sid: 'parity-contacts', vid: 'parity-v3', start: ago(38), pages: [{ path: '/', at: 0, active: 5 }], events: EVERY_EVENT.slice(0, 3) },
  { sid: 'parity-bot', vid: 'parity-v4', start: ago(37), isBot: true, pages: [{ path: '/', at: 0 }], events: EVERY_EVENT.slice(0, 6) },
  { sid: 'parity-team', vid: 'parity-v5', start: ago(36), staff: true, pages: [{ path: '/', at: 0, active: 8 }], events: EVERY_EVENT },
  { sid: 'parity-empty', vid: 'parity-v6', start: ago(35), pages: [{ path: '/', at: 0 }] },
];

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'parity', hosts: ['parity.example'], settings: { home_countries: 'US' } });
  for (const v of VISITS) await writeVisit(db, 'parity', v);
  // A team-marked event on a customer visit: excluded unless team traffic is included.
  await db.query(`INSERT INTO events (sid, vid, ts, type, data, site_id, staff, source) VALUES ('parity-contacts', 'parity-v3', $1, 'contact_sent', '{}'::jsonb, 'parity', true, 'server')`, [
    ago(37.9).toISOString(),
  ]);
  await db.query(`INSERT INTO events (sid, vid, ts, type, data, site_id, staff, source) VALUES ('parity-contacts', 'parity-v3', $1, 'form_invalid', '{}'::jsonb, 'parity', true, 'browser')`, [
    ago(37.8).toISOString(),
  ]);
});

afterAll(async () => {
  await db.close();
});

/** Reference: every eligible event row, folded in JavaScript the way the loader used to. */
async function reference(sids: string[], goals: string[], includeStaff: boolean) {
  const { rows } = await db.query<{ sid: string; ts: Date | string; type: string; data: Record<string, unknown> | null }>(
    `SELECT sid, ts, type, data FROM events WHERE sid = ANY($1::text[]) AND ts <= $2::timestamptz AND ($3::boolean OR staff = false) ORDER BY ts, id`,
    [sids, now.toISOString(), includeStaff],
  );
  const out = new Map<string, { conversions: Map<string, number>; interactions: number }>(sids.map((s) => [s, { conversions: new Map(), interactions: 0 }]));
  for (const r of rows) {
    const x = out.get(r.sid)!;
    const ts = new Date(r.ts).getTime();
    if (goals.includes(r.type) && !x.conversions.has(r.type)) x.conversions.set(r.type, ts);
    const host = typeof r.data?.host === 'string' ? r.data.host : null;
    if ((r.type === 'click_link' || r.type === 'click_target') && (host === 'tel' || host === 'mailto') && !x.conversions.has(host)) x.conversions.set(host, ts);
    if (isInteractionEvent(r.type)) x.interactions++;
  }
  return out;
}

const GOALS: Array<[string, string[]]> = [
  ['no goals', []],
  ['a click goal', ['click_link']],
  ['a form goal', ['form_submit', 'form_invalid']],
  ['a custom goal', ['scan_lookup', 'contact_sent']],
];

describe('SQL aggregation matches the event-by-event derivation', () => {
  for (const [name, goals] of GOALS) {
    for (const includeStaff of [false, true]) {
      for (const includeBots of [false, true]) {
        for (const eventTypes of [[], ['form_invalid', 'form_other', 'scan_lookup']]) {
          it(`${name}, team ${includeStaff ? 'in' : 'out'}, bots ${includeBots ? 'in' : 'out'}, ${eventTypes.length ? 'with' : 'without'} detail rows`, async () => {
            const { visits } = await loadVisits(db, {
              siteId: 'parity',
              from: ago(120),
              to: now,
              includeBots,
              includeStaff,
              host: null,
              goals: goals.map((g) => ({ name: g, label: g })),
              ownHosts: ['parity.example'],
              eventTypes,
              homeCountries: ['US'],
            });
            const ref = await reference(
              visits.map((v) => v.sid),
              goals,
              includeStaff,
            );
            for (const v of visits) {
              const r = ref.get(v.sid)!;
              const got = Object.fromEntries([...v.conversions.entries()].map(([k, c]) => [k, c.ts]));
              expect(got, `${v.sid} conversions`).toEqual(Object.fromEntries(r.conversions));
              // Page summaries add the tracker's own interaction counts (none in this fixture).
              expect(v.interactions, `${v.sid} interactions`).toBe(r.interactions);
              const conversions = new Map([...r.conversions.entries()].map(([k, ts]) => [k, { ts, page: '/' }]));
              const expected = tierOf({ ...v, interactions: r.interactions, conversions } as Visit, ['US']);
              expect(v.tier, `${v.sid} tier`).toBe(expected[0]);
            }
            const all = visits.find((v) => v.sid === 'parity-all');
            if (all && goals.includes('click_link')) expect([...all.conversions.keys()].sort()).toEqual(['click_link', 'mailto', 'tel']);
            if (all) expect(all.interactions).toBe(9);
          });
        }
      }
    }
  }

  it('a form_invalid-only visit from abroad is a person on every view (interaction evidence does not depend on the view)', async () => {
    const { visits } = await loadVisits(db, { siteId: 'parity', from: ago(120), to: now, includeBots: false, includeStaff: false, host: null, goals: [], ownHosts: [], homeCountries: ['US'] });
    expect(visits.find((v) => v.sid === 'parity-silent')).toMatchObject({ interactions: 1, tier: 'bounced' });
  });
});

describe('truncation from every load reaches the response (final re-check #3)', () => {
  it('Actions and Brief report partial results when the pre-range visits hit the detail cap', async () => {
    await createSite(db, { id: 'latecap', hosts: ['latecap.example'] });
    const site = (await getSite(db, 'latecap'))!;
    await writeVisit(db, 'latecap', {
      sid: 'latecap-visit',
      vid: 'latecap-v',
      start: ago(10),
      pages: [{ path: '/', at: 0, active: 30 }],
      events: [
        { at: 300, type: 'scan_lookup' },
        { at: 301, type: 'scan_lookup' },
        { at: 302, type: 'scan_lookup' },
      ],
    });
    // The visit starts before today's window (UTC) and scans inside it.
    await db.query(`UPDATE sessions SET started_at = date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 minute' WHERE sid = 'latecap-visit'`);
    await db.query(
      `UPDATE events SET ts = date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '1 minute' + (id || ' milliseconds')::interval WHERE sid = 'latecap-visit' AND type = 'scan_lookup'`,
    );
    const o = { siteId: 'latecap', site, config: siteConfig(getConfig(), site), range: 'today' as const, host: null, includeBots: false, includeStaff: false, now: new Date() };
    const full = await explore.actions(db, o);
    expect(full.window.truncated).toBe(false);
    expect(full.types.find((t) => t.type === 'scan_lookup')?.count).toBe(3);
    const capped = await explore.actions(db, { ...o, maxKeptEvents: 2 });
    expect(capped.window.truncated).toBe(true);
    const brief = await explore.brief(db, { ...o, maxKeptEvents: 2 });
    expect(brief.window.truncated).toBe(true);
    expect(brief.truncated).toBe(true);
  });
});
