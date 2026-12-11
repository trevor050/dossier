import {truncateFixture} from './reset-prospect-events.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OutreachEvent } from '../src/outreach/index.js';
import { actions, segments, visits } from '../src/server/analytics/explore.js';
import { loadSegment, overview, type ReportOpts } from '../src/server/analytics/report.js';
import { prospectLens } from '../src/server/analytics/prospects.js';
import { getConfig } from '../src/server/config.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { invalidateOutreach, outreachModel } from '../src/server/outreach/model.js';
import { importSends } from '../src/server/outreach/sends.js';
import { createSite, getSite, invalidateSites, siteConfig, type Site } from '../src/server/sites.js';
import { storeEvents } from './outreach/store-helpers.js';

// The "Target buyers" lens. Every name, town and network is invented.
//   Morrisville School District: on a consumer ISP, credited by a confident town match (the
//     Morris School District shape: Cablevision Lightpath, Morristown NJ, a counted ~70% match).
//   Twinford: two prospects in one town, so a visit there is ambiguous and not credited.
//   Example Regional School District: a k12-named network, a target with no outreach at all.
//   Example Cable from Elsewhere: nobody.

let db: Db;
let site: Site;
const H = 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: 'lens', hosts: ['lens.example'], settings: { timezone: 'America/New_York', target_segments: 'k12,gov', home_region: 'US:NJ|New Jersey', campaign_pages: '/procurement' } });
});
afterAll(() => db.close());

async function seed(withSends = true) {
  await truncateFixture(db,`TRUNCATE visitors, links, sends, campaigns CASCADE`);
  await db.exec(`DELETE FROM events`);
  invalidateOutreach(db);
  invalidateSites(db);
  const now = Date.now();
  if (withSends) {
    await importSends(db, 'lens', {
      filename: 'wave.csv',
      csv: [
        'email,name,org,campaign,sent_at,towns,domains',
        `it@morrisville.example,Pat,Morrisville School District,wave,${iso(now - 48 * H)},Morrisville,morrisville.example`,
        `a@twinford-boe.example,Ann,Twinford Board of Education,wave,${iso(now - 48 * H)},Twinford,`,
        `b@twinford-twp.example,Bo,Twinford Township,wave,${iso(now - 48 * H)},Twinford,`,
      ].join('\n'),
    });
  }
  const ev = (msAgo: number, f: Partial<OutreachEvent>): OutreachEvent => ({ ts: iso(now - msAgo), k: 'view', p: '/', c: 'US', bot: false, ...f });
  await storeEvents(db, 'lens', [
    ev(2 * H, { s: 'morris', n: 'nh_m', p: '/contact', org: 'Example Cable Lightpath LLC', city: 'Morrisville', rg: 'NJ' }),
    ev(2 * H - 60_000, { s: 'morris', n: 'nh_m', p: '/about', org: 'Example Cable Lightpath LLC', city: 'Morrisville', rg: 'NJ' }),
    ev(2 * H - 120_000, { s: 'morris', n: 'nh_m', p: '/procurement', org: 'Example Cable Lightpath LLC', city: 'Morrisville', rg: 'NJ' }),
    ev(3 * H, { s: 'twin', n: 'nh_t', p: '/procurement', org: 'Example Cable LLC', city: 'Twinford', rg: 'NJ' }),
    ev(4 * H, { s: 'k12net', n: 'nh_k', org: 'Example Regional School District', city: 'Elsewhere', rg: 'NJ' }),
    ev(5 * H, { s: 'home', n: 'nh_h', org: 'Example Cable LLC', city: 'Elsewhere', rg: 'NJ' }),
    // An unattached server lookup of the prospect's own domain from an unnamed network: an outreach unit, not a visit.
    ev(1 * H, { k: 'lookup', n: 'nh_lookup', d: 'morrisville.example', o: 'ok' }),
  ]);
  site = (await getSite(db, 'lens'))!;
}

const opts = (over: Partial<ReportOpts> = {}): ReportOpts => ({
  siteId: 'lens', site, config: siteConfig(getConfig(), site), range: '7d', host: null, includeBots: false, includeStaff: false,
  quality: 'all', segment: 'target', ...over,
});
const q = () => ({ siteId: 'lens', from: new Date(Date.now() - 7 * 24 * H), to: new Date(), includeBots: false, includeStaff: false, host: null, goals: [], ownHosts: site.hosts });

describe('Target buyers lens', () => {
  beforeEach(() => seed());

  it('credits a counted outreach match on a consumer ISP; not an ambiguous candidate; a k12-named network still counts', async () => {
    const model = await outreachModel(db, site);
    expect(model.records.find((r) => r.sid === 'morris')).toMatchObject({ status: 'matched', tier: 'town' });
    expect(model.records.find((r) => r.sid === 'twin')).toMatchObject({ status: 'ambiguous' });
    const lens = await prospectLens(db, site);
    expect(lens.sids.get('morris')).toEqual({ pid: expect.any(String), label: 'Morrisville School District' });
    expect(lens.sids.has('twin')).toBe(false);
    const { visits: target } = await loadSegment(db, opts(), q());
    expect(target.map((v) => v.sid).sort()).toEqual(['k12net', 'morris']);
    expect(target.find((v) => v.sid === 'morris')!.who).toBe('isp');
  });

  it('applies everywhere the segment filter runs: overview KPIs, visit stories, segment comparison', async () => {
    expect((await overview(db, opts())).kpis.visits).toBe(2);
    const v = await visits(db, opts());
    const morris = v.stories.find((s) => s.sid === 'morris')!;
    // The Who list shows the organization, with the network as its note.
    expect(morris.who).toMatchObject({ name: 'Morrisville School District', prospect: 'Morrisville School District', org: 'Example Cable Lightpath LLC' });
    const seg = await segments(db, { ...opts(), segment: null });
    expect(seg.rows.find((r) => r.key === 'target')?.visits).toBe(2);
    expect(seg.rows.find((r) => r.key === 'isp')?.visits).toBe(3);
  });

  it('the actions explorer counts unattached events from a network outreach credited', async () => {
    const list = (await actions(db, { ...opts(), type: 'lookup' })).types;
    expect(list.find((t) => t.type === 'lookup')).toMatchObject({ unattached: 1 });
    const none = (await actions(db, { ...opts({ segment: 'gov' }), type: 'lookup' })).types;
    expect(none.find((t) => t.type === 'lookup')).toBeUndefined();
  });

  it('a site without outreach sends builds no model and keeps the name-based lens', async () => {
    await seed(false);
    expect((await prospectLens(db, site)).sids.size).toBe(0);
    const { visits: target } = await loadSegment(db, opts(), q());
    expect(target.map((v) => v.sid)).toEqual(['k12net']);
  });
});
