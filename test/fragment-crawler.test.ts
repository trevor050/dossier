import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadVisits, likelyFragmentCrawler, NO_SIGNALS, tierOf, type Visit } from '../src/server/analytics/visits.js';
import { overview, quality, type ReportOpts } from '../src/server/analytics/report.js';
import { siteReport } from '../src/server/dashboard/site-report.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, siteConfig, type Site } from '../src/server/sites.js';
import { getConfig } from '../src/server/config.js';
import { writeVisit } from '../src/demo/visit-writer.js';

const view = (path: string, ts: number, active: number | null = 1) => ({ path, ts, active, scroll: 0, sections: null });
const sample = (): Visit => ({
  isBot: false, conversions: new Map(), who: 'unknown', geo: { country: null, region: null, city: null },
  interactions: 0, signals: { ...NO_SIGNALS }, engaged: 2, network: null,
  views: [view('/work%23alpha', 1000), view('/work%23beta', 2000)],
} as unknown as Visit);

describe('encoded-fragment crawl evidence', () => {
  it('classifies rapid distinct fragments with a reviewable reason', () => {
    const [tier, reason] = tierOf(sample(), []);
    expect(tier).toBe('automated');
    expect(reason).toContain('encoded-fragment');
  });
  it('abstains for plausible human activity, conversion, and missing or slow timing', () => {
    const v = sample();
    for (const change of [
      { views: [...v.views, view('/article', 3000, 95)] },
      { engaged: 10 },
      { interactions: 1 }, { signals: { ...NO_SIGNALS, inputs: 1 } },
      { signals: { ...NO_SIGNALS, implausible: 1 } },
      { conversions: new Map([['contact', { ts: 1, page: '/contact' }]]) },
      { views: [view('/work%23alpha', 1000, null), view('/work%23beta', 2000)] },
      { views: [view('/work%23alpha', 1000, 4), view('/work%23beta', 2000)] },
      { views: [view('/work%23alpha', 1000), view('/work%23beta', 7000)] },
      { views: [view('/work%23alpha', 1000), { ...view('/work%23beta', 2000), scroll: 5 }] },
      { views: [view('/work%23alpha', 1000), view('/work%23alpha', 2000)] },
      { views: [view('/work%23alpha', 1000), view('/other%23beta', 2000)] },
      { views: [view('/', 1000), view('/research', 2000), view('/sitemap.xml', 3000)] },
      { views: [view('/work#alpha', 1000), view('/work#beta', 2000)] },
    ]) expect(likelyFragmentCrawler({ ...v, ...change } as Visit)).toBe(false);
  });
});

describe('historical and future report classification', () => {
  let db: Db, site: Site, opts: ReportOpts;
  beforeAll(async () => {
    db = await createPgliteDb(); await migrate(db);
    site = await createSite(db, { id: 'fragment-test', hosts: ['example.test'] });
    const start = new Date(Date.now() - 3600000);
    const paths = [
      { path: '/', at: 0, active: 0 }, { path: '/contact', at: 1, active: 0 },
      { path: '/work%23alpha', at: 2, active: 0 }, { path: '/work%23beta', at: 3, active: 2 },
    ];
    await writeVisit(db, site.id, { sid: 'crawl-0001', vid: 'visit-0001', start, pages: paths });
    await writeVisit(db, site.id, { sid: 'human-0001', vid: 'visit-0002', start, pages: paths,
      events: [{ at: 3.5, type: 'click_target', data: { label: 'Contact' } }] });
    opts = { siteId: site.id, site, config: siteConfig(getConfig(), site), range: '90d', host: null, includeBots: false, includeStaff: false, now: new Date() };
  });
  afterAll(async () => { await db.close(); });
  it('flows through both dashboards and retains reasons in all-quality population', async () => {
    expect((await overview(db, opts)).kpis.visits).toBe(1);
    expect((await overview(db, { ...opts, quality: 'all' })).kpis.visits).toBe(2);
    expect((await siteReport(db, opts)).total).toBe(1);
    const population = (await quality(db, opts)).population;
    expect(population.tiers).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'automated', visits: 1, reasons: expect.arrayContaining([expect.objectContaining({ reason: expect.stringContaining('encoded-fragment') })]) })]));
  });
  it('does not depend on requested event details', async () => {
    const q = { siteId: site.id, from: new Date(Date.now() - 86400000), to: new Date(), includeBots: false, includeStaff: false, host: null, goals: [], ownHosts: site.hosts };
    const a = await loadVisits(db, q), b = await loadVisits(db, { ...q, clicks: true, eventTypes: ['form_start'] });
    expect(a.visits.map(v => [v.sid, v.tier])).toEqual(b.visits.map(v => [v.sid, v.tier]));
  });
});
