import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import * as analytics from '../src/server/analytics/report.js';
import * as explore from '../src/server/analytics/explore.js';
import { attribute, normPath, ownHostMatcher } from '../src/server/analytics/channel.js';
import { buckets, dayKey, dayStart, hourKey, resolveWindow, validTimezone, wallClock } from '../src/server/analytics/range.js';
import { quantile } from '../src/server/analytics/stats.js';
import { getConfig } from '../src/server/config.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, getSite, siteConfig, type Site } from '../src/server/sites.js';
import { writeVisit, type SyntheticVisit } from '../src/demo/visit-writer.js';

const TOKEN = 'test-admin-token-0123456789';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

let db: Db;
let shop: Site;
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

const VISITS: SyntheticVisit[] = [
  {
    sid: 'visit-a1',
    vid: 'visitor-a',
    start: ago(60),
    host: 'shop.example',
    referrer: 'https://www.google.com/',
    org: 'Example Broadband',
    asn: 64500,
    geo: { city: 'Princeton', region: 'New Jersey', country: 'US' },
    pages: [
      { path: '/', at: 0, active: 20, scroll: 80, sections: [['hero', 10, 'Hero'], ['pricing', 8, 'Pricing'], ['faq', 2]] },
      { path: '/contact', at: 30, active: 15, scroll: 100 },
    ],
    events: [
      { at: 35, type: 'form_start', data: { form: 'contact', engaged_ms: 4000 } },
      { at: 50, type: 'form_submit', data: { form: 'contact' } },
      { at: 60, type: 'contact_sent', data: { topic: 'quote' } },
    ],
  },
  {
    sid: 'visit-b1',
    vid: 'visitor-b',
    start: ago(120),
    host: 'shop.example',
    pages: [{ path: '/', at: 0, active: 5, scroll: 20, sections: [['hero', 5, 'Hero']] }],
    events: [{ at: 6, type: 'web_vitals', data: { lcp: 1200, inp: 100, cls: 0.01, fcp: 900, ttfb: 200, path: '/' } }],
  },
  {
    sid: 'visit-c1',
    vid: 'visitor-b',
    start: ago(180),
    host: 'shop.example',
    referrer: 'https://news.ycombinator.com/item?id=1',
    pages: [
      { path: '/pricing', at: 0, active: 40, scroll: 100 },
      { path: '/', at: 50, active: 3, spa: true },
    ],
    events: [
      { at: 10, type: 'js_error', data: { message: 'TypeError: x is undefined', source: '/app.js', line: 3 } },
      { at: 45, type: 'click_link', data: { host: 'tel', path: '+1 (555) 123-4567' } },
      { at: 46, type: 'click_target', data: { target: 'pricing-cta', group: 'hero', host: 'shop.example', path: '/contact' } },
      { at: 47, type: 'click_link', data: { host: 'partner.example', path: '/docs' } },
      { at: 48, type: 'click_target', data: { label: 'Compare plans' } },
    ],
  },
  {
    sid: 'visit-d1',
    vid: 'visitor-d',
    start: ago(240),
    host: 'www.shop.example',
    ua: IPHONE,
    landing: '/?utm_source=newsletter&utm_medium=email&utm_campaign=dec',
    pages: [{ path: '/', at: 0 }],
    events: [{ at: 5, type: 'not_found', data: { path: '/old', referrer: 'internal' } }],
  },
  { sid: 'visit-e1', vid: 'visitor-e', start: ago(60), host: 'shop.example', isBot: true, pages: [{ path: '/robots-only', at: 0 }] },
  { sid: 'visit-f1', vid: 'visitor-f', start: ago(60), host: 'shop.example', staff: true, pages: [{ path: '/', at: 0, active: 9 }] },
  { sid: 'visit-g1', vid: 'visitor-g', start: ago(8 * 1440), host: 'shop.example', pages: [{ path: '/', at: 0, active: 9 }] },
  { sid: 'visit-h1', vid: 'visitor-h', start: ago(20 * 1440), host: 'shop.example', pages: [{ path: '/', at: 0, active: 9 }] },
];

beforeAll(async () => {
  process.env.DOSSIER_ADMIN_TOKEN = TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, {
    id: 'shop',
    name: 'Shop',
    hosts: ['shop.example', 'www.shop.example'],
    settings: {
      goals: 'contact_sent:Contact forms sent',
      timezone: 'America/New_York',
      funnels: [{ name: 'Pricing to contact', steps: [{ label: 'Pricing', page: '/pricing' }, { label: 'Sent', event: 'contact_sent' }] }],
    },
  });
  shop = (await getSite(db, 'shop'))!;
  for (const v of VISITS) await writeVisit(db, 'shop', v);
  // A contact form the backend accepted that matched no visit.
  await db.query(`INSERT INTO events (sid, vid, ts, type, data, site_id, source) VALUES (NULL, NULL, $1, 'contact_sent', '{}'::jsonb, 'shop', 'server')`, [
    ago(30).toISOString(),
  ]);
});

afterAll(async () => {
  await db.close();
});

const opts = (extra: Partial<analytics.ReportOpts> = {}): analytics.ReportOpts => ({
  siteId: 'shop',
  site: shop,
  config: siteConfig(getConfig(), shop),
  range: '7d',
  host: null,
  includeBots: false,
  includeStaff: false,
  // These tests check the arithmetic on every visit; the quality tiers have their own test.
  quality: 'all',
  now,
  ...extra,
});

describe('range', () => {
  it('reuses one formatter per timezone while keeping each timestamp’s actual offset', () => {
    const DateTimeFormat = Intl.DateTimeFormat;
    const format = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales, options) {
      return new DateTimeFormat(locales, options);
    });
    try {
      const london = 'Europe/London';
      const kathmandu = 'Asia/Kathmandu';
      const winter = Date.parse('2026-01-01T20:20:00Z');
      const summer = Date.parse('2026-06-01T20:20:00Z');
      expect(validTimezone(london)).toBe(london);
      expect(hourKey(winter, london)).toBe('2026-01-01T20');
      expect(hourKey(summer, london)).toBe('2026-06-01T21');
      expect(dayKey(winter, kathmandu)).toBe('2026-01-02');
      expect(hourKey(summer, kathmandu)).toBe('2026-06-02T02');
      expect(format).toHaveBeenCalledTimes(2);
    } finally {
      format.mockRestore();
    }
  });

  it('includes the final partial hour after a half-hour spring shift', () => {
    const from = new Date('2026-10-02T12:00:00Z');
    const now = new Date('2026-10-03T16:05:00Z');
    const w = resolveWindow('today', 'Australia/Lord_Howe', now, from);
    expect(buckets(w)).toEqual(['2026-10-04T00', '2026-10-04T01', '2026-10-04T02', '2026-10-04T03']);
  });

  it('starts days at local midnight and compares with the prior period of the same length', () => {
    const at = new Date('2026-03-08T15:00:00Z'); // DST starts in New York that day
    expect(dayStart('2026-03-08', 'America/New_York').toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(dayStart('2026-03-09', 'America/New_York').toISOString()).toBe('2026-03-09T04:00:00.000Z');
    expect(dayKey(new Date('2026-03-09T03:30:00Z'), 'America/New_York')).toBe('2026-03-08');
    const w = resolveWindow('7d', 'America/New_York', at, new Date('2026-01-01T00:00:00Z'));
    expect(w.from.toISOString()).toBe('2026-03-02T05:00:00.000Z');
    expect(w.prev?.from.toISOString()).toBe('2026-02-23T05:00:00.000Z');
    // Same local wall-clock time (11:00) on the prior period's last day, across the DST change (review P2 #8).
    expect(w.prev!.to.toISOString()).toBe('2026-03-01T16:00:00.000Z');
    const fall = resolveWindow('7d', 'America/New_York', new Date('2026-11-01T16:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    expect(fall.prev!.to.toISOString()).toBe('2026-10-25T15:00:00.000Z');
    const today = resolveWindow('today', 'America/New_York', at, new Date('2026-01-01T00:00:00Z'));
    expect(today.prev!.from.toISOString()).toBe('2026-03-07T05:00:00.000Z');
    expect(today.prev!.to.toISOString()).toBe('2026-03-07T16:00:00.000Z');
    // Skipped and repeated local times.
    expect(wallClock('2026-03-08', '02:30:00.000', 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(wallClock('2026-11-01', '01:30:00.000', 'America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(resolveWindow('7d', 'UTC', at, new Date('2026-03-01T00:00:00Z')).prev).toBeNull();
    expect(resolveWindow('all', 'Bad/Zone', at, null).tz).toBe('UTC');
  });
});

describe('attribution', () => {
  const own = ownHostMatcher(['shop.example']);
  const a = (page: string | null, referrer: string | null, linkLabel: string | null = null) => attribute({ page, referrer, linkLabel, isOwnHost: own });
  it('follows link > utm > click ids > referrer > ref params > direct', () => {
    expect(a('/?utm_source=x', 'https://google.com', 'Admissions').channel).toBe('Link');
    expect(a('/?utm_source=newsletter&utm_campaign=dec', null)).toMatchObject({ channel: 'Email', source: 'newsletter', campaign: { name: 'dec' } });
    expect(a('/?utm_source=google&utm_medium=cpc', null).channel).toBe('Paid');
    expect(a('/?gclid=abc', 'https://www.google.com/').channel).toBe('Paid');
    expect(a('/?fbclid=1', null)).toMatchObject({ channel: 'Social', source: 'facebook' });
    expect(a('/', 'https://www.google.co.uk/')).toMatchObject({ channel: 'Search', source: 'google' });
    expect(a('/', 'https://l.linkedin.com/')).toMatchObject({ channel: 'Social', source: 'linkedin' });
    expect(a('/', 'https://blog.shop.example/post')).toMatchObject({ channel: 'Internal' });
    expect(a('/', 'https://partner.example/')).toMatchObject({ channel: 'Referral', source: 'partner.example' });
    expect(a('/?ref=producthunt', null)).toMatchObject({ channel: 'Referral', source: 'producthunt' });
    expect(a('/', null)).toMatchObject({ channel: 'Direct', source: '(direct)' });
  });
  it('normalizes paths', () => {
    expect(normPath('/About/?x=1#y')).toBe('/about');
    expect(normPath('https://shop.example/a/b/')).toBe('/a/b');
    expect(normPath(null)).toBe('(unknown)');
    expect(quantile([1, 2, 3, 4], 0.75)).toBe(3);
  });
});

describe('site analytics', () => {
  it('overview: KPIs, comparison, conversions, channels, landing pages', async () => {
    const r = await analytics.overview(db, opts());
    expect(r.kpis).toMatchObject({ visits: 4, people: 3, pageviews: 6, median_engaged: 35, bounce_rate: 0.5, conversions: 3, conversion_rate: 0.5 });
    expect(r.prev).toMatchObject({ visits: 1 });
    expect(r.window.tz).toBe('America/New_York');
    expect(r.conversions).toEqual([
      { type: 'contact_sent', label: 'Contact forms sent', visits: 1, unattached: 1 },
      { type: 'tel', label: 'Phone clicks', visits: 1, unattached: 0 },
    ]);
    expect(Object.fromEntries(r.channels.map((c) => [c.channel, c.visits]))).toEqual({ Search: 1, Direct: 1, Social: 1, Email: 1 });
    expect(r.landing[0]).toMatchObject({ path: '/', entries: 3 });
    expect(r.trend.reduce((n, d) => n + d.visits, 0)).toBe(4);
    expect(r.trend).toHaveLength(7);
  });

  it('bots, team and host filters', async () => {
    expect((await analytics.overview(db, opts({ includeBots: true }))).kpis.visits).toBe(5);
    expect((await analytics.overview(db, opts({ includeStaff: true }))).kpis.visits).toBe(5);
    expect((await analytics.overview(db, opts({ host: 'www.shop.example' }))).kpis.visits).toBe(1);
    const all = await analytics.overview(db, opts({ range: 'all' }));
    expect(all.kpis.visits).toBe(6);
    expect(all.prev).toBeNull();
  });

  it('acquisition: sources, campaigns, landing pages', async () => {
    const r = await analytics.acquisition(db, opts());
    expect(r.sources.find((s) => s.source === 'google')).toMatchObject({ channel: 'Search', visits: 1, conversions: 1, conversion_rate: 1 });
    expect(r.campaigns).toEqual([expect.objectContaining({ campaign: 'dec', source: 'newsletter', medium: 'email', visits: 1 })]);
    expect(r.landing.find((l) => l.path === '/')).toMatchObject({ entries: 3, bounce_rate: 2 / 3 });
  });

  it('content: pages table and section attention in page order', async () => {
    const r = await analytics.content(db, opts());
    const home = r.pages.find((p) => p.path === '/')!;
    expect(home).toMatchObject({ views: 4, visits: 4, entries: 3, exits: 3, median_engaged: 5, assisted: 2 });
    expect(r.pages.find((p) => p.path === '/contact')).toMatchObject({ views: 1, conversions_here: 1, reached_75: 1 });
    expect(r.pages.find((p) => p.path === '/pricing')).toMatchObject({ conversions_here: 1, median_engaged: null });
    expect(r.section_page).toBe('/');
    expect(r.sections!.n).toBe(2);
    expect(r.sections!.sections.map((s) => [s.label, s.seen_share, s.change])).toEqual([
      ['Hero', 1, null],
      ['Pricing', 0.5, -0.5],
      ['faq', 0.5, 0],
    ]);
  });

  it('page drill-down: sources, next pages, clicks, scroll, vitals', async () => {
    const p = await analytics.page(db, { ...opts(), path: '/pricing' });
    expect(p.from).toEqual([{ key: 'Social · hacker news (entry)', visits: 1 }]);
    expect(p.next).toEqual([{ key: '/', visits: 1 }]);
    expect(p.clicks.map((c) => [c.type, c.target])).toEqual(
      expect.arrayContaining([
        ['phone', 'tel:+15551234567'],
        ['link', '/contact'],
        ['outbound', 'partner.example/docs'],
      ]),
    );
    // The /pricing load also showed / (in-app navigation), so its scroll belongs to neither page.
    expect(p.scroll_samples).toBe(0);
    const contact = await analytics.page(db, { ...opts(), path: '/contact' });
    expect(contact.scroll.find((b) => b.label === '100%')?.views).toBe(1);
    const home = await analytics.page(db, { ...opts(), path: '/' });
    expect(home.vitals.find((v) => v.metric === 'LCP')).toMatchObject({ p75: 1200, rating: null, samples: 1 });
  });

  it('behavior: clicks, contact links, outbound, transitions, journeys, exits', async () => {
    const r = await analytics.behavior(db, opts());
    expect(r.contact).toEqual([expect.objectContaining({ target: 'tel:+15551234567', clicks: 1, pages: ['/pricing'] })]);
    expect(r.outbound[0]).toMatchObject({ target: 'partner.example/docs' });
    expect(r.clicks.find((c) => c.label === 'pricing-cta')).toMatchObject({ type: 'link', page: '/pricing' });
    expect(r.clicks.find((c) => c.label === 'Compare plans')).toMatchObject({ type: 'button', target: '(button)', page: '/pricing' });
    expect(r.transitions).toEqual(
      expect.arrayContaining([expect.objectContaining({ from: '/', to: '/contact', times: 1, share: 0.25 }), expect.objectContaining({ from: '/pricing', to: '/' })]),
    );
    expect(r.journeys.find((j) => j.journey === '/ → /contact')).toMatchObject({ visits: 1 });
    expect(r.exits[0]).toMatchObject({ path: '/', exits: 3 });
  });

  it('funnels: site, configured in order, forms', async () => {
    const r = await analytics.funnels(db, opts());
    expect(r.site.steps.map((s) => s.visits)).toEqual([4, 2, 2]);
    expect(r.configured[0]!.steps.map((s) => s.visits)).toEqual([1, 0]);
    expect(r.forms.forms).toEqual([expect.objectContaining({ form: 'contact', started: 1, submitted: 1, abandon_rate: 0 })]);
    expect(r.forms.median_engaged_before_start).toBe(4);
  });

  it('audience: device, browser, network organization', async () => {
    const r = await analytics.audience(db, opts());
    expect(Object.fromEntries(r.device.map((d) => [d.value, d.visits]))).toEqual({ desktop: 3, mobile: 1 });
    expect(r.networks.find((n) => n.org === 'Example Broadband')).toMatchObject({ asn: 64500, kind: 'Residential ISPs', visits: 1 });
    expect(r.city[0]).toMatchObject({ value: 'Princeton, New Jersey', visits: 1 });
    expect(r.city.at(-1)).toMatchObject({ value: '(unknown)', visits: 3 });
  });

  it('quality: vitals p75 with thresholds, errors, 404s, bots and team share', async () => {
    const r = await analytics.quality(db, opts());
    expect(r.vitals.find((v) => v.metric === 'CLS')).toMatchObject({ p75: 0.01, rating: null, desktop: 0.01, mobile: null });
    expect(r.errors).toEqual([expect.objectContaining({ message: 'TypeError: x is undefined', source: '/app.js:3', visits: 1, top_page: '/pricing' })]);
    expect(r.not_found).toEqual([expect.objectContaining({ path: '/old', from: 'internal link', internal: true, hits: 1 })]);
    expect(r.bots).toMatchObject({ visits: 1, share: 1 / 6 });
    expect(r.bots.landing[0]).toMatchObject({ key: '/robots-only' });
    expect(r.team.visits).toBe(1);
  });

  it('quality tiers: likely humans by default, with the evidence for each tier', async () => {
    const { loadVisits } = await import('../src/server/analytics/visits.js');
    const { visits } = await loadVisits(db, { siteId: 'shop', from: ago(7 * 1440), to: now, includeBots: true, includeStaff: true, host: null, goals: shop.settings.goals ? [{ name: 'contact_sent', label: 'Contact' }] : [], ownHosts: shop.hosts });
    const tiers = Object.fromEntries(visits.map((v) => [v.sid, v.tier]));
    expect(tiers).toMatchObject({ 'visit-a1': 'converted', 'visit-b1': 'light', 'visit-c1': 'converted', 'visit-d1': 'no-signal', 'visit-e1': 'bot' });
    expect(visits.find((v) => v.sid === 'visit-d1')!.tierReason).toBe('reported no time on page and no interaction');
    const humans = await analytics.overview(db, opts({ quality: 'humans' }));
    expect(humans.kpis.visits).toBe(3);
    const engaged = await analytics.overview(db, opts({ quality: 'engaged' }));
    expect(engaged.kpis.visits).toBe(2);
  });

  it('in-app navigations reported as their own page views get per-page time and scroll, counted once', async () => {
    await createSite(db, { id: 'spa', hosts: ['spa.example'] });
    const spa = (await getSite(db, 'spa'))!;
    await writeVisit(db, 'spa', {
      sid: 'spa-visit-1',
      vid: 'spa-visitor',
      start: ago(30),
      spaViews: true,
      pages: [
        { path: '/', at: 0, active: 12, scroll: 40 },
        { path: '/pricing', at: 20, active: 45, scroll: 90, spa: true, sections: [['plans', 30, 'Plans']] },
        { path: '/contact', at: 80, active: 8, spa: true },
      ],
    });
    const o = { ...opts(), siteId: 'spa', site: spa, config: siteConfig(getConfig(), spa) };
    const c = await analytics.content(db, o);
    expect(c.pages.map((p) => [p.path, p.views, p.median_engaged, p.avg_scroll])).toEqual([
      ['/', 1, 12, 40],
      ['/pricing', 1, 45, 90],
      ['/contact', 1, 8, null],
    ]);
    expect(c.sections?.sections.map((x) => x.label)).toEqual(['Plans']);
    const ov = await analytics.overview(db, o);
    expect(ov.kpis).toMatchObject({ visits: 1, pageviews: 3, median_engaged: 65 });
  });

  it('files a click under the page it was sent from, even when the navigation shares its timestamp (review P2 #11)', async () => {
    await createSite(db, { id: 'clicks', hosts: ['clicks.example'] });
    const site = (await getSite(db, 'clicks'))!;
    await writeVisit(db, 'clicks', {
      sid: 'click-visit-1',
      vid: 'click-visitor',
      start: ago(30),
      spaViews: true,
      pages: [
        { path: '/', at: 0, active: 9 },
        { path: '/next', at: 10, active: 5, spa: true },
      ],
      events: [
        { at: 9.5, type: 'click_target', data: { label: 'Almost' }, page: '/' },
        { at: 10, type: 'click_target', data: { label: 'Same instant' }, page: '/' },
        { at: 12, type: 'click_target', data: { label: 'On next' }, page: '/next' },
      ],
    });
    const r = await analytics.behavior(db, { ...opts(), siteId: 'clicks', site, config: siteConfig(getConfig(), site) });
    expect(Object.fromEntries(r.clicks.map((c) => [c.label, c.page]))).toEqual({ Almost: '/', 'Same instant': '/', 'On next': '/next' });
  });

  it('insights stay quiet on small samples', async () => {
    const r = await analytics.overview(db, opts());
    expect(r.insights).toEqual([]);
  });

  it('serves every view through the admin API, scoped to the site', async () => {
    const admin = createAdminHandler({ db });
    const get = (qs: string) => admin(new Request(`https://d.example/api/admin?${qs}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
    for (const view of ['overview', 'acquisition', 'content', 'behavior', 'funnels', 'audience', 'quality', 'live']) {
      const res = await get(`api=analytics.${view}&site=shop&range=7d`);
      expect(res.status, view).toBe(200);
    }
    const res = await get('api=analytics.overview&site=shop&range=7d&host=www.shop.example&qt=all');
    expect(((await res.json()) as { kpis: { visits: number } }).kpis.visits).toBe(1);
    expect((await get('api=analytics.page&site=shop&path=/pricing')).status).toBe(200);
    expect((await get('api=analytics.page&site=shop')).status).toBe(400);
    expect((await get('api=analytics.overview&site=nope')).status).toBe(404);
    expect((await get('api=analytics.nope&site=shop')).status).toBe(404);
    // The default site has none of the shop's data.
    const other = (await (await get('api=analytics.overview&range=all')).json()) as { kpis: { visits: number } };
    expect(other.kpis.visits).toBe(0);
  });
});

describe('live', () => {
  it('lists visits active in the last 30 minutes and the latest events', async () => {
    await createSite(db, { id: 'livesite', hosts: ['live.example'] });
    const site = (await getSite(db, 'livesite'))!;
    await writeVisit(db, 'livesite', {
      sid: 'live-now-1',
      vid: 'live-visitor',
      start: ago(10),
      pages: [
        { path: '/', at: 0, active: 30 },
        { path: '/pricing', at: 60, spa: true },
      ],
      events: [{ at: 70, type: 'click_target', data: { target: 'buy' } }],
    });
    await writeVisit(db, 'livesite', { sid: 'live-old-1', vid: 'live-visitor-2', start: ago(120), pages: [{ path: '/', at: 0 }] });
    const r = await analytics.live(db, { ...opts(), siteId: 'livesite', site, config: siteConfig(getConfig(), site) });
    expect(r.active).toHaveLength(1);
    expect(r.active[0]).toMatchObject({ sid: 'live-now-1', landing: '/', current: '/pricing', pages: 2 });
    expect(r.feed.map((e) => e.type)).toEqual(['click_target', 'pageview']);
    expect(r.feed[0]!.text).toBe('buy');
  });
});

describe('collector enrichment', () => {
  it('stores the page host and the network owner from the local ASN table, for cookieless visits too, without the IP', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const { buildAsn } = await import('../src/cli/asn.js');
    const { resetIpOrg } = await import('../src/server/asn.js');
    const { createCollectHandler } = await import('../src/server/collect.js');
    const dir = mkdtempSync(join(tmpdir(), 'dossier-asn-'));
    const old = process.env.DOSSIER_ASN_DATA;
    try {
      const path = join(dir, 'asn.bin');
      await buildAsn(['--input', resolve('test/fixtures/asn.tsv'), '--out', path, '--strict']);
      process.env.DOSSIER_ASN_DATA = path;
      resetIpOrg();
      await createSite(db, { id: 'enrich', hosts: ['enrich.example', 'www.enrich.example'], settings: { ip_storage: 'none' } });
      const collect = createCollectHandler({ db });
      const res = await collect(
        new Request('https://dossier.example/api/collect', {
          method: 'POST',
          headers: {
            origin: 'https://www.enrich.example',
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'accept-language': 'en-US',
            'cf-ray': '8f00000000000000-EWR',
            'cf-ipcountry': 'US',
            'cf-ipcity': 'Newark',
            'cf-region': 'New Jersey',
          },
          body: JSON.stringify({ vid: 'ignored-vid', sid: 'ignored-sid', cookieless: true, page: '/?utm_source=x', events: [{ type: 'pageview', ts: new Date().toISOString(), seq: 1, data: { path: '/' } }] }),
        }),
        { ip: '8.8.8.8' },
      );
      expect(res.status).toBeLessThan(300);
      const { rows } = await db.query<Record<string, unknown>>(`SELECT host, net_org, net_asn, ip, cookieless, geo FROM sessions WHERE site_id = 'enrich'`);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ host: 'www.enrich.example', net_org: 'Google LLC', net_asn: 15169, ip: null, cookieless: true });
      expect(rows[0]!.geo).toMatchObject({ city: 'Newark', region: 'New Jersey', country: 'US', source: 'cloudflare' });
      const site = (await getSite(db, 'enrich'))!;
      const audience = await analytics.audience(db, { ...opts(), quality: 'all', now: new Date(Date.now() + 1000), siteId: 'enrich', site, config: siteConfig(getConfig(), site) });
      expect(audience.networks[0]).toMatchObject({ org: 'Google LLC', asn: 15169, visits: 1 });
    } finally {
      if (old === undefined) delete process.env.DOSSIER_ASN_DATA;
      else process.env.DOSSIER_ASN_DATA = old;
      const { resetIpOrg } = await import('../src/server/asn.js');
      resetIpOrg();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('migration 6', () => {
  it('builds its indexes in post, so --concurrently builds them outside the transaction', async () => {
    const { MIGRATIONS } = await import('../src/server/migrations.js');
    const m6 = MIGRATIONS.find((m) => m.id === 6)!;
    expect(m6.sql).not.toMatch(/CREATE\s+INDEX/i);
    expect(m6.post?.every((p) => p.includes('{{CONCURRENTLY}}'))).toBe(true);
    const fresh = await createPgliteDb();
    try {
      const log: string[] = [];
      await migrate(fresh, (l) => log.push(l), { concurrently: true });
      expect(log.some((l) => l.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sessions_site_org'))).toBe(true);
      const { rows } = await fresh.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_sessions_site_updated', 'idx_sessions_site_org') ORDER BY 1`,
      );
      expect(rows.map((r) => r.indexname)).toEqual(['idx_sessions_site_org', 'idx_sessions_site_updated']);
    } finally {
      await fresh.close();
    }
  });
});

describe('review fixes: loader facts', () => {
  const site = async (id: string, settings: Record<string, unknown> = {}) => {
    await createSite(db, { id, hosts: [`${id}.example`], settings: { goals: 'contact_sent:Contact', ...settings } });
    return (await getSite(db, id))!;
  };
  const o = (s: Site, extra: Partial<analytics.ReportOpts> = {}): analytics.ReportOpts => ({ ...opts(), siteId: s.id, site: s, config: siteConfig(getConfig(), s), quality: 'humans', ...extra });

  it('a staff-marked server goal on a customer session is not a conversion (P1 #3)', async () => {
    const s = await site('staffgoal');
    await writeVisit(db, 'staffgoal', { sid: 'staffgoal-1', vid: 'staffgoal-v', start: ago(20), pages: [{ path: '/', at: 0, active: 30 }] });
    await db.query(`INSERT INTO events (sid, vid, ts, type, data, site_id, staff, source) VALUES ('staffgoal-1', 'staffgoal-v', $1, 'contact_sent', '{}'::jsonb, 'staffgoal', true, 'server')`, [ago(19).toISOString()]);
    expect((await analytics.overview(db, o(s))).kpis).toMatchObject({ visits: 1, conversions: 0, conversion_rate: 0 });
    expect((await analytics.overview(db, o(s, { includeStaff: true }))).kpis.conversions).toBe(1);
  });

  it('page and event facts stop at the window end (P2 #5)', async () => {
    const s = await site('cutoff');
    await writeVisit(db, 'cutoff', {
      sid: 'cutoff-1',
      vid: 'cutoff-v',
      start: ago(60),
      spaViews: true,
      pages: [
        { path: '/', at: 0, active: 30 },
        { path: '/later', at: 120, active: 10, spa: true },
      ],
      events: [{ at: 180, type: 'contact_sent', data: {} }],
    });
    const before = await analytics.overview(db, o(s, { now: new Date(ago(60).getTime() + 90_000) }));
    expect(before.kpis).toMatchObject({ visits: 1, pageviews: 1, conversions: 0 });
    const after = await analytics.overview(db, o(s));
    expect(after.kpis).toMatchObject({ pageviews: 2, conversions: 1 });
  });

  it('the quality tier does not depend on which view asked for clicks (P2 #6)', async () => {
    const s = await site('tier', { home_countries: 'US' });
    await writeVisit(db, 'tier', {
      sid: 'tier-de-1',
      vid: 'tier-v',
      start: ago(20),
      geo: { country: 'DE' },
      pages: [{ path: '/', at: 0 }],
      events: [{ at: 3, type: 'click_target', data: { label: 'Read more' } }],
    });
    const views = await Promise.all([
      analytics.overview(db, o(s)).then((r) => r.kpis.visits),
      explore.brief(db, o(s)).then((r) => r.kpis.visits),
      explore.segments(db, o(s)).then((r) => r.total),
      explore.visits(db, o(s)).then((r) => r.total),
      analytics.behavior(db, o(s)).then((r) => r.clicks.length),
    ]);
    expect(views).toEqual([1, 1, 1, 1, 1]);
  });

  it('caps sessions visibly, and reads child facts for the kept sessions only (P2 #7)', async () => {
    const s = await site('cap');
    for (let i = 0; i < 3; i++) {
      await writeVisit(db, 'cap', { sid: `cap-visit-${i}`, vid: `cap-v-${i}`, start: ago(50 - i), pages: [{ path: `/p${i}`, at: 0, active: 20 }], events: [{ at: 5, type: 'contact_sent' }] });
    }
    const { loadVisits } = await import('../src/server/analytics/visits.js');
    const r = await loadVisits(db, { siteId: 'cap', from: ago(120), to: now, includeBots: false, includeStaff: false, host: null, goals: [{ name: 'contact_sent', label: 'Contact' }], ownHosts: [], maxSessions: 2 });
    expect(r.truncated).toBe(true);
    expect(r.visits.map((v) => [v.views.map((x) => x.path), v.conversions.size])).toEqual([
      [['/p0'], 1],
      [['/p1'], 1],
    ]);
    const full = await analytics.overview(db, o(s));
    expect(full.window.truncated).toBe(false);
    expect(full.kpis.conversions).toBe(3);
  });

  it('bot or team history does not make an organization or visitor "returning" (P2 #9)', async () => {
    await site('history');
    const org = 'Example School District';
    await writeVisit(db, 'history', { sid: 'history-bot', vid: 'history-v1', start: ago(2 * 1440), org, isBot: true, pages: [{ path: '/', at: 0 }] });
    await writeVisit(db, 'history', { sid: 'history-team', vid: 'history-v2', start: ago(2 * 1440 + 5), org, staff: true, pages: [{ path: '/', at: 0, active: 10 }] });
    await writeVisit(db, 'history', { sid: 'history-now', vid: 'history-v3', start: ago(10), org, pages: [{ path: '/', at: 0, active: 10 }] });
    await writeVisit(db, 'history', { sid: 'history-bot-vid', vid: 'history-v1', start: ago(9), org: 'Other Org', pages: [{ path: '/', at: 0, active: 10 }] });
    const { loadVisits } = await import('../src/server/analytics/visits.js');
    const q = { siteId: 'history', from: ago(60), to: now, includeBots: false, host: null, goals: [], ownHosts: [] };
    const humans = await loadVisits(db, { ...q, includeStaff: false });
    expect(Object.fromEntries(humans.visits.map((v) => [v.sid, v.returning]))).toEqual({ 'history-now': false, 'history-bot-vid': false });
    const withTeam = await loadVisits(db, { ...q, includeStaff: true });
    expect(withTeam.visits.find((v) => v.sid === 'history-now')!.returning).toBe(true);
  });
});

describe('review re-check: loader scale and legacy pages', () => {
  it('reads 500,001 goal events over 101 sessions without a stack overflow, every conversion counted (P1 re-check #1)', async () => {
    const big = await createPgliteDb();
    try {
      await migrate(big);
      await createSite(big, { id: 'big', hosts: ['big.example'], settings: { goals: 'contact_sent:Contact' } });
      const start = new Date(Date.now() - 3_600_000).toISOString();
      await big.query(
        `INSERT INTO visitors (vid, site_id) SELECT 'big-visitor-' || g, 'big' FROM generate_series(1, 101) g`,
      );
      await big.query(
        `INSERT INTO sessions (sid, vid, started_at, updated_at, page, site_id, device)
         SELECT 'big-session-' || g, 'big-visitor-' || g, $1::timestamptz + (g || ' seconds')::interval, NOW(), '/', 'big', '{"type":"desktop"}'::jsonb
           FROM generate_series(1, 101) g`,
        [start],
      );
      // 5,000 events for each of the first 100 sessions and 1 for the last: 500,001 in all.
      await big.query(
        `INSERT INTO events (sid, vid, ts, type, data, site_id, source)
         SELECT 'big-session-' || s, 'big-visitor-' || s, $1::timestamptz + (s || ' seconds')::interval + (n || ' milliseconds')::interval,
                'contact_sent', '{}'::jsonb, 'big', 'server'
           FROM generate_series(1, 100) s, generate_series(1, 5000) n`,
        [start],
      );
      await big.query(
        `INSERT INTO events (sid, vid, ts, type, data, site_id, source) VALUES ('big-session-101', 'big-visitor-101', $1::timestamptz + interval '200 seconds', 'contact_sent', '{}'::jsonb, 'big', 'server')`,
        [start],
      );
      expect(Number((await big.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM events`)).rows[0]!.n)).toBe(500_001);
      const { loadVisits } = await import('../src/server/analytics/visits.js');
      const r = await loadVisits(big, {
        siteId: 'big',
        from: new Date(Date.now() - 2 * 3_600_000),
        to: new Date(),
        includeBots: false,
        includeStaff: false,
        host: null,
        goals: [{ name: 'contact_sent', label: 'Contact' }],
        ownHosts: [],
      });
      expect(r.visits).toHaveLength(101);
      expect(r.visits.filter((v) => v.conversions.size === 1)).toHaveLength(101);
      expect(r.truncated).toBe(false);
    } finally {
      await big.close();
    }
  }, 120_000);

  it('keeps counts exact and marks the result truncated when detail rows hit their cap', async () => {
    await createSite(db, { id: 'keepcap', hosts: ['keepcap.example'], settings: { goals: 'contact_sent:Contact' } });
    for (let i = 0; i < 3; i++) {
      await writeVisit(db, 'keepcap', {
        sid: `keepcap-${i}`,
        vid: `keepcap-v${i}`,
        start: ago(40 - i),
        pages: [{ path: '/', at: 0, active: 10 }],
        events: [
          { at: 1, type: 'scan_lookup' },
          { at: 2, type: 'scan_lookup' },
          { at: 3, type: 'contact_sent' },
        ],
      });
    }
    const { loadVisits } = await import('../src/server/analytics/visits.js');
    const r = await loadVisits(db, { siteId: 'keepcap', from: ago(120), to: now, includeBots: false, includeStaff: false, host: null, goals: [{ name: 'contact_sent', label: 'Contact' }], ownHosts: [], eventTypes: ['scan_lookup'], maxKeptEvents: 2 });
    expect(r.truncated).toBe(true);
    expect(r.visits.reduce((n, v) => n + v.events.length, 0)).toBe(2);
    expect(r.visits.every((v) => v.conversions.has('contact_sent'))).toBe(true);
  });

  it('marks the result truncated when the detail cap fills at a page boundary, and pages through every row', async () => {
    const { loadVisits } = await import('../src/server/analytics/visits.js');
    const q = { siteId: 'keepcap', from: ago(120), to: now, includeBots: false, includeStaff: false, host: null, goals: [{ name: 'contact_sent', label: 'Contact' }], ownHosts: [], eventTypes: ['scan_lookup'] };
    const capped = await loadVisits(db, { ...q, maxKeptEvents: 2, pageRows: 2 });
    expect(capped.truncated).toBe(true);
    expect(capped.visits.reduce((n, v) => n + v.events.length, 0)).toBe(2);
    const paged = await loadVisits(db, { ...q, pageRows: 1 });
    expect(paged.truncated).toBe(false);
    expect(paged.visits.reduce((n, v) => n + v.events.length, 0)).toBe(6);
    expect(paged.visits.every((v) => v.conversions.has('contact_sent'))).toBe(true);
  });

  it('never files an old-tracker click under a page that started after it (P2 re-check #4)', async () => {
    await createSite(db, { id: 'legacy', hosts: ['legacy.example'] });
    const site = (await getSite(db, 'legacy'))!;
    // 0.3-style: one summary for the load, an in-app navigation as a pageview event, and the
    // click delivered in a later batch carrying the page the tracker was on then.
    await writeVisit(db, 'legacy', {
      sid: 'legacy-visit-1',
      vid: 'legacy-visitor',
      start: ago(30),
      pages: [
        { path: '/', at: 0, active: 9 },
        { path: '/next', at: 10, active: 5, spa: true },
      ],
      events: [{ at: 5, type: 'click_target', data: { label: 'Early' }, page: '/next' }],
    });
    const r = await analytics.behavior(db, { ...opts(), siteId: 'legacy', site, config: siteConfig(getConfig(), site) });
    expect(r.clicks.map((c) => [c.label, c.page])).toEqual([['Early', '/']]);
  });
});
