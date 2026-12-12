import {truncateFixture} from './reset-prospect-events.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { importBeaconLog } from '../src/import/beacon-log.js';
import { quality, sourceLabels, type ReportOpts } from '../src/server/analytics/report.js';
import {
  automationFlags,
  curatedNetwork,
  deviceMismatch,
  loadVisits,
  networkVerdict,
  NO_SIGNALS,
  tierOf,
  tzMismatch,
  tzOffsetMinutes,
  type Visit,
  type VisitSignals,
} from '../src/server/analytics/visits.js';
import { encodeIpOrg } from '../src/server/asn.js';
import { computeBotScore } from '../src/server/bot.js';
import { getConfig } from '../src/server/config.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { clearTeamMemo } from '../src/server/network.js';
import {
  azureDownloadUrl,
  CURATED,
  isCloudProvider,
  loadNetworkTypes,
  mapRanges,
  mergeNetworkTypes,
  normalizeCidr,
  parseBadAsnList,
  parseX4b,
  RANGE_PARSERS,
  refreshNetworks,
} from '../src/server/networks.js';
import { createSite, parseSiteSettings, siteConfig, type Site } from '../src/server/sites.js';
import { writeVisit } from '../src/demo/visit-writer.js';

// All organizations below are real cloud/ISP names only where the rule is about that network
// (Tencent Cloud, AWS, Comcast); everything else is invented (private-use ASNs 64500+).

const signals = (over: Partial<VisitSignals> = {}): VisitSignals => ({ ...NO_SIGNALS, ...over });

/** A one-page desktop visit with 40 s on the page and nothing else. */
const visit = (over: Partial<Visit> = {}): Visit =>
  ({
    sid: 's',
    start: Date.parse('2026-12-10T08:06:15Z'),
    isBot: false,
    conversions: new Map(),
    who: 'unknown',
    geo: { country: 'US', region: null, city: null },
    org: null,
    asn: null,
    interactions: 0,
    engaged: 40,
    views: [{ path: '/', ts: 1, active: 40, scroll: null, sections: null }],
    device: { type: 'desktop', os: 'Windows', browser: 'Chrome', width: 1366 },
    landingRaw: '/',
    attribution: { channel: 'Direct', source: '', campaign: null },
    clicks: [],
    events: [],
    network: null,
    signals: signals(),
    ...over,
  }) as unknown as Visit;

/** Tier with diagnostic flags computed the way the loader does. */
const tier = (v: Visit, allow?: ReadonlySet<number>) => {
  const withFlags = { ...v, signals: v.signals ? { ...v.signals, flags: automationFlags(v, networkVerdict(v, allow)) } : undefined } as Visit;
  return tierOf(withFlags, ['US'], allow)[0];
};
const cloud = { kind: 'hosting' as const, sources: ['curated'] };
/** Hosting known only from a community list (not a cloud provider). */
const listedHosting = { kind: 'hosting' as const, sources: ['x4bnet'] };
const read = (pct: number) => [{ path: '/', ts: 1, active: 30, scroll: pct, sections: null }];

describe('quality tiers: cloud and datacenter networks', () => {
  it('the Tencent visit: cloud network whose only input is an autofocus form start 453 ms after load is a machine', () => {
    // 2026-12-10T08:06Z, AS132203 (Tencent Cloud, SG), 1280px Chrome/Windows, no referrer,
    // landed on /scan (its domain field autofocuses), `form start` 453 ms after the view, then nothing.
    const v = visit({
      asn: 132203,
      org: 'Tencent Building, Kejizhongyi Avenue',
      who: 'business',
      geo: { country: 'SG', region: null, city: 'Singapore' },
      network: curatedNetwork(132203),
      views: [{ path: '/scan', ts: 1, active: null, scroll: null, sections: null }],
      engaged: null,
      interactions: 1,
      device: { type: 'desktop', os: 'Windows', browser: 'Chrome', width: 1280 },
      signals: signals({ implausible: 1, evidence: 0 }),
    });
    const [t, reason] = tierOf(v, ['US']);
    expect(t).toBe('datacenter');
    expect(reason).toContain('cloud provider network');
    expect(reason).toContain('within 1.5 s of the page load');
    // Before plausibility checks the same visit counted as a person.
    expect(tierOf({ ...v, signals: undefined }, ['US'])[0]).toBe('bounced');
  });

  it('cloud provider + zero interaction is a machine even with long dwell and deep scroll', () => {
    const views = [1, 2, 3, 4].map((i) => ({ path: `/p${i}`, ts: i, active: 15, scroll: 90, sections: null }));
    expect(tier(visit({ asn: 14618, network: cloud, views, engaged: 60 }))).toBe('datacenter');
    expect(isCloudProvider(64999, ['ranges:aws'])).toBe(true);
    expect(tier(visit({ asn: 64999, network: { kind: 'hosting', sources: ['x4bnet', 'ranges:aws'] }, views: read(80), engaged: 30 }))).toBe('datacenter');
  });

  it('humans on cloud networks escape with real interaction', () => {
    const base = { asn: 8075, network: cloud };
    expect(tier(visit({ ...base, interactions: 1, signals: signals({ evidence: 1 }) }))).toBe('engaged');
    expect(tier(visit({ ...base, signals: signals({ inputs: 12, evidence: 12 }) }))).toBe('engaged');
    expect(tier(visit({ ...base, interactions: 2, signals: signals({ implausible: 2, evidence: 0 }) }))).toBe('datacenter');
  });

  it('P1-1: a reader on non-cloud hosting (an office or district egress) escapes by reading, without input', () => {
    // 30 s, 80% scroll, 2 inputs (a swipe, then native scrolling): not enough input, but reading.
    const reader = visit({ asn: 64500, network: listedHosting, views: read(80), engaged: 30, signals: signals({ inputs: 2 }) });
    expect(tier(reader)).toBe('engaged');
    // Not enough reading: a 24% scroll, or under 10 s.
    expect(tier(visit({ asn: 64500, network: listedHosting, views: read(24), engaged: 30 }))).toBe('datacenter');
    expect(tier(visit({ asn: 64500, network: listedHosting, views: [{ path: '/', ts: 1, active: 9, scroll: 80, sections: null }], engaged: 9 }))).toBe('datacenter');
  });

  it('P1-1: shared VPNs, relays, gateways, public-sector names and site-allowed networks stay eligible', () => {
    expect(tier(visit({ asn: 209242, network: curatedNetwork(209242) }))).toBe('engaged');
    expect(tier(visit({ asn: 13335, who: 'hosting', network: curatedNetwork(13335) }))).toBe('engaged');
    expect(tier(visit({ asn: 13335, network: curatedNetwork(13335), device: { type: 'desktop', os: 'macOS', browser: 'Safari', width: 1440 }, engaged: 14 }))).toBe('engaged');
    expect(tier(visit({ asn: 53813, network: curatedNetwork(53813) }))).toBe('engaged');
    expect(tier(visit({ asn: 64501, who: 'k12', org: 'Example Regional School District', network: listedHosting }))).toBe('engaged');
    expect(tier(visit({ asn: 64502, network: listedHosting }))).toBe('datacenter');
    expect(tier(visit({ asn: 64502, network: listedHosting }), new Set([64502]))).toBe('engaged');
    // The allow list never rescues a cloud provider it does not name.
    expect(tier(visit({ asn: 14618, network: cloud }), new Set([64502]))).toBe('datacenter');
  });

  it('P1-1: the network_allow setting accepts ASNs only', () => {
    expect(parseSiteSettings({ network_allow: '64500, AS64501' }).network_allow).toBe('64500,64501');
    expect(parseSiteSettings({ network_allow: '64500,abc' }).network_allow).toBeUndefined();
  });

  it('home, phone and school networks never trip the network rule', () => {
    expect(tier(visit({ asn: 7922, org: 'Comcast Cable Communications, LLC', who: 'isp' }))).toBe('engaged');
    expect(tier(visit({ asn: 64512, org: 'Example Regional School District', who: 'k12' }))).toBe('engaged');
  });

  it('falls back to the name heuristic when the ASN is unknown (non-strict: reading escapes)', () => {
    expect(tier(visit({ who: 'hosting' }))).toBe('datacenter');
    expect(tier(visit({ who: 'hosting', views: read(60), engaged: 20 }))).toBe('engaged');
  });
});

describe('quality tiers: conversions (P1-3)', () => {
  const contact = new Map([['contact', { ts: 1, page: '/contact', confirmed: true }]]);
  const scan = new Map([['scan', { ts: 1, page: '/scan' }]]);
  it('a server-confirmed conversion is never excluded by network, timing or device rules', () => {
    expect(tier(visit({ network: cloud, conversions: contact }))).toBe('converted');
    expect(tier(visit({ network: cloud, conversions: contact, interactions: 1, signals: signals({ implausible: 1 }) }))).toBe('converted');
    expect(tier(visit({ conversions: contact, device: { type: 'mobile', os: 'iOS', browser: 'Safari', width: 1920 }, signals: signals({ browserTz: 'UTC', networkTz: 'Asia/Singapore' }) }))).toBe('converted');
  });
  it('known bots and webdriver still win over a confirmed conversion', () => {
    expect(tier(visit({ isBot: true, conversions: contact }))).toBe('bot');
    expect(tier(visit({ conversions: contact, signals: signals({ webdriver: true }) }))).toBe('automated');
  });
  it('a browser-reported conversion on a cloud network needs real interaction', () => {
    expect(tier(visit({ network: cloud, conversions: scan, interactions: 1, signals: signals({ evidence: 1 }) }))).toBe('converted');
    expect(tier(visit({ network: cloud, conversions: scan, interactions: 1, signals: signals({ implausible: 1 }) }))).toBe('datacenter');
  });
});

describe('quality tiers: automated browsers (P2: diagnostics need corroboration)', () => {
  const phone1920 = { type: 'mobile', os: 'iOS', browser: 'Safari', width: 1920 };
  const skew = { browserTz: 'America/Los_Angeles', networkTz: 'Asia/Singapore' };
  const at = Date.parse('2026-12-10T12:00:00Z');

  it('navigator.webdriver is a machine whatever else it did', () => {
    const conversions = new Map([['scan', { ts: 1, page: '/scan' }]]);
    const [t, reason] = tierOf(visit({ conversions, interactions: 5, signals: signals({ webdriver: true, evidence: 5 }) }), ['US']);
    expect(t).toBe('automated');
    expect(reason).toContain('navigator.webdriver');
  });

  it('an impossible device is hard evidence only when the user agent names the iPhone', () => {
    const iphone1920 = { ...phone1920, iphone: true };
    for (const [start, engaged] of [['2026-11-16T04:38:00Z', 0.6], ['2026-11-18T05:36:00Z', 1.4], ['2026-11-17T04:46:00Z', null]] as const) {
      const v = visit({ start: Date.parse(start), device: iphone1920, engaged, views: [{ path: '/', ts: 1, active: engaged, scroll: null, sections: null }] });
      const [t, reason] = tierOf(v, ['US']);
      expect(t).toBe('automated');
      expect(reason).toContain('wider than any iPhone');
    }
    // Hard: real-looking interaction does not rescue it; a server-confirmed conversion still does.
    expect(tier(visit({ device: iphone1920, interactions: 3, signals: signals({ evidence: 3 }) }))).toBe('automated');
    expect(tier(visit({ device: iphone1920, conversions: new Map([['contact', { ts: 1, page: '/contact', confirmed: true }]]) }))).toBe('converted');
    // Real iPhones are not touched.
    for (const width of [320, 430, 932, 1366, 1400]) expect(tier(visit({ device: { type: 'mobile', os: 'iOS', browser: 'Safari', width, iphone: true } }))).toBe('engaged');
  });

  it('the daily 04:30-05:00 UTC fake iPhone without a stored user agent: width is a soft diagnostic', () => {
    // As logged every night since Nov 16 (the beacon log stores no user agent): iOS Safari, 1920px, ~0.6 s, no input.
    const v = visit({ start: Date.parse('2026-11-16T04:38:00Z'), device: phone1920, engaged: 0.6, views: [{ path: '/', ts: 1, active: 0.6, scroll: null, sections: null }] });
    expect(tier(v)).toBe('bounced');
    expect(automationFlags(v, null)).toEqual(['phone or tablet browser with a desktop-size window']);
    // With a second signal it is excluded; with real input it is kept.
    expect(tier({ ...v, signals: signals({ browserTz: 'UTC', networkTz: 'America/New_York' }) } as Visit)).toBe('automated');
    expect(tier({ ...v, interactions: 1, signals: signals({ evidence: 1, browserTz: 'UTC', networkTz: 'America/New_York' }) } as Visit)).toBe('bounced');
  });

  it('Sol repro: a 12.9" iPad Pro in "More Space" (iOS mobile view, 1590px, touch) that clicks at 5 s is a person', () => {
    const ipad = { type: 'mobile', os: 'iOS', browser: 'Safari', width: 1590 };
    expect(tier(visit({ device: ipad, interactions: 1, signals: signals({ touch: true, evidence: 1 }) }))).toBe('engaged');
    expect(tier(visit({ device: ipad, signals: signals({ touch: true }) }))).toBe('engaged');
    expect(deviceMismatch(visit({ device: ipad, signals: signals({ touch: true }) }))).toBeNull();
  });

  it('iOS with no device type and a 1920x1080 screen is not an impossible device', () => {
    const v = visit({ device: { type: 'unknown', os: 'iOS', browser: 'Safari', width: 1920, screen: 1920, viewport: null, iphone: true } });
    expect(tier(v)).toBe('engaged');
  });

  it('one diagnostic alone never excludes', () => {
    const android1920 = { type: 'mobile', os: 'Android', browser: 'Chrome', width: 1920 };
    expect(deviceMismatch(visit({ device: android1920 }))).toContain('desktop-size window');
    expect(tier(visit({ device: android1920, engaged: 0.6 }))).toBe('bounced');
    expect(tier(visit({ device: { type: 'mobile', os: 'iOS', browser: 'Safari', width: 390 }, signals: signals({ touch: false }) }))).toBe('engaged');
    expect(tier(visit({ device: { type: 'desktop', os: 'Other', browser: 'Other', width: 780 } }))).toBe('engaged');
    expect(tier(visit({ start: at, signals: signals(skew) }))).toBe('engaged');
  });

  it('two independent diagnostics with no interaction exclude, and any real interaction keeps the visit', () => {
    const android1920 = { type: 'mobile', os: 'Android', browser: 'Chrome', width: 1920 };
    const [t, reason] = tierOf({ ...visit({ start: at, device: android1920, signals: signals(skew) }), signals: { ...signals(skew), flags: automationFlags(visit({ start: at, device: android1920, signals: signals(skew) }), null) } } as Visit, ['US']);
    expect(t).toBe('automated');
    expect(reason).toContain('desktop-size window + browser time zone');
    expect(tier(visit({ device: { type: 'desktop', os: 'Other', browser: 'Other', width: 780 }, interactions: 1, signals: signals({ implausible: 1 }) }))).toBe('automated');
    expect(tier(visit({ start: at, device: android1920, interactions: 1, signals: signals({ ...skew, evidence: 1 }) }))).toBe('engaged');
  });

  it('a touch-enabled Android at 1920px is not a spoofed device', () => {
    const tv = { type: 'mobile', os: 'Android', browser: 'Chrome', width: 1920 };
    expect(deviceMismatch(visit({ device: tv, signals: signals({ touch: true }) }))).toBeNull();
    expect(tier(visit({ start: at, device: tv, signals: signals({ ...skew, touch: true }) }))).toBe('engaged');
  });

  it('relays and gateways do not count a time zone mismatch', () => {
    expect(automationFlags(visit({ start: at, network: curatedNetwork(53813), signals: signals(skew) }), networkVerdict(visit({ network: curatedNetwork(53813) })))).toEqual([]);
  });

  it('known bot user agents from the maintained isbot list', () => {
    for (const ua of ['Mozilla/5.0 (compatible; Qwantify/2.4w; +https://www.qwant.com/)', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1)']) {
      const verdict = computeBotScore({ userAgent: ua, acceptLanguage: 'en' });
      expect(verdict.isBot).toBe(true);
      expect(verdict.reasons).toContain('known bot user agent');
    }
    expect(computeBotScore({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', acceptLanguage: 'en' }).isBot).toBe(false);
  });

  it('time zones compare UTC offsets at the visit, not names', () => {
    expect(tzOffsetMinutes('America/New_York', at)).toBe(-300);
    expect(tzOffsetMinutes('Asia/Kolkata', at)).toBe(330);
    expect(tzOffsetMinutes('UTC', at)).toBe(0);
    expect(tzOffsetMinutes('Not/AZone', at)).toBeNull();
    expect(tzMismatch({ start: at, signals: signals({ browserTz: 'America/Detroit', networkTz: 'America/New_York' }) })).toBeNull();
    expect(tzMismatch({ start: at, signals: signals({ browserTz: 'America/Chicago', networkTz: 'America/New_York' }) })).toBeNull();
    expect(tzMismatch({ start: at, signals: signals({ browserTz: 'UTC', networkTz: 'America/New_York' }) })).not.toBeNull();
  });
});

describe('network sources', () => {
  it('parses X4BNet includes and exclusions', () => {
    const { include, exclude } = parseX4b('AS45090 # Tencent\nAS16509\n-AS12360 # residential ISP\n\n# comment\nnot a line\nAS12360');
    expect([...include].sort()).toEqual([16509, 45090]);
    expect([...exclude]).toEqual([12360]);
  });

  it('parses bad-asn-list', () => {
    expect([...parseBadAsnList('ASN,Entity\n1442,"Surehosting"\n16509,"Amazon-02 - Amazon.Com, Inc., Us"\nbad,row')]).toEqual([1442, 16509]);
  });

  it('parses every published range format', () => {
    expect(RANGE_PARSERS['ranges:aws']!(JSON.stringify({ prefixes: [{ ip_prefix: '3.5.140.0/22' }], ipv6_prefixes: [{ ipv6_prefix: '2600:1f00::/24' }] }))).toEqual(['3.5.140.0/22', '2600:1f00::/24']);
    expect(RANGE_PARSERS['ranges:google']!(JSON.stringify({ prefixes: [{ ipv4Prefix: '34.1.208.0/20' }, { ipv6Prefix: '2600:1900::/35' }] }))).toEqual(['34.1.208.0/20', '2600:1900::/35']);
    expect(RANGE_PARSERS['ranges:oracle']!(JSON.stringify({ regions: [{ cidrs: [{ cidr: '129.146.0.0/21' }] }] }))).toEqual(['129.146.0.0/21']);
    expect(RANGE_PARSERS['ranges:digitalocean']!('5.101.96.0/21,NL,NL-NH,Amsterdam,1098 XG\n')).toEqual(['5.101.96.0/21']);
    expect(RANGE_PARSERS['ranges:linode']!('# geofeed\n45.33.0.0/17,US,US-CA,Fremont,\n')).toEqual(['45.33.0.0/17']);
    expect(RANGE_PARSERS['ranges:azure']!(JSON.stringify({ values: [{ properties: { addressPrefixes: ['4.144.0.0/17', 'junk'] } }] }))).toEqual(['4.144.0.0/17']);
    expect(azureDownloadUrl('<a href="https://download.microsoft.com/download/7/1/d/abc/ServiceTags_Public_20261207.json">')).toBe(
      'https://download.microsoft.com/download/7/1/d/abc/ServiceTags_Public_20261207.json',
    );
  });

  it('P2: dedupes normalized CIDRs before thresholds and refuses a table that places too few', () => {
    expect(normalizeCidr('010.001.000.000/16')).toBe('10.1.0.0/16');
    expect(normalizeCidr('2600:1F00:0000::/24')).toBe('2600:1f00::/24');
    expect(normalizeCidr('300.1.1.1/8')).toBeNull();
    const lookup = (ip: string) => (ip.startsWith('10.') ? 64510 : undefined);
    // The same /16 three ways is one prefix: below the 2-prefix threshold.
    const once = mapRanges(['10.1.0.0/16', '010.1.0.0/16', '10.001.0.0/16'], lookup);
    expect(once).toEqual({ prefixes: 1, counts: [[64510, 1]] });
    expect(() => mapRanges(['10.1.0.0/16', '192.0.2.0/24', '198.51.100.0/24'], lookup)).toThrow(/placed only 1 of 3/);
  });

  it('curated entries always win; X4BNet residential exclusions veto community-list hits', () => {
    const { types, vetoed } = mergeNetworkTypes({
      x4b: { include: new Set([64500, 13335]), exclude: new Set([64502, 132203]) },
      badAsn: new Set([64502, 64503, 132203]),
      ranges: new Map([['ranges:aws', new Map([[64504, 5], [64505, 1]])]]),
    });
    expect(types.get(64500)).toMatchObject({ kind: 'hosting', sources: ['x4bnet'] });
    expect(types.get(64503)).toMatchObject({ kind: 'hosting', sources: ['bad-asn-list'] });
    expect(types.get(64504)).toMatchObject({ kind: 'hosting', sources: ['ranges:aws'] });
    expect(types.has(64505)).toBe(false);
    expect(vetoed).toEqual([64502]);
    expect(types.get(132203)?.kind).toBe('hosting');
    expect(types.get(13335)?.kind).toBe('relay');
  });

  it('the curated seed covers the clouds the brief names', () => {
    const kind = (asn: number) => CURATED.find((g) => g.asns.includes(asn))?.kind;
    for (const asn of [132203, 45090, 16509, 14618, 8075, 15169, 396982]) expect(kind(asn)).toBe('hosting');
    for (const asn of [132203, 16509, 8075, 15169]) expect(isCloudProvider(asn)).toBe(true);
    for (const asn of [7922, 701, 21928, 6128]) expect(kind(asn)).toBeUndefined();
  });
});

const list = (n: number, from = 65000) => Array.from({ length: n }, (_, i) => `AS${from + i}`).join('\n');
const csv = (n: number, from = 66000) => 'ASN,Entity\n' + Array.from({ length: n }, (_, i) => `${from + i},"Example Host ${i}"`).join('\n');

describe('networks refresh and read-time classification (PGlite)', () => {
  let db: Db;
  let site: Site;
  beforeAll(async () => {
    process.env.DOSSIER_PTR = '0';
    db = await createPgliteDb();
    await migrate(db);
    site = await createSite(db, { id: 'beacon', hosts: ['example.com', 'staff.example.com'], settings: { timezone: 'America/New_York', home_countries: 'US', goals: 'contact:Contact,scan:Scan', staff_hosts: 'staff.example.com' } });
  });
  afterAll(async () => db.close());
  beforeEach(async () => {
    await truncateFixture(db,`TRUNCATE visitors, team_networks, dossier_salts, dossier_site_salts, network_types, network_sources CASCADE`);
    await db.exec(`DELETE FROM events`);
    clearSaltCache();
    clearTeamMemo();
  });

  const stubFetch = (bodies: Record<string, string | null>) =>
    (async (url: string) => {
      const body = Object.entries(bodies).find(([k]) => String(url).includes(k))?.[1];
      return body == null ? new Response('nope', { status: 503 }) : new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
  const asnData = encodeIpOrg([
    { start: '3.5.140.0', end: '3.5.143.255', asn: 16509, name: 'Amazon' },
    { start: '3.5.144.0', end: '3.5.147.255', asn: 16509, name: 'Amazon' },
    { start: '198.51.100.0', end: '198.51.100.255', asn: 64510, name: 'Example New Cloud' },
    { start: '198.51.101.0', end: '198.51.101.255', asn: 64510, name: 'Example New Cloud' },
  ]);
  const goodFeeds = {
    X4BNet: list(300) + '\nAS64500 # Example host\n-AS64502',
    'bad-asn-list': csv(250) + '\n64502,"Example residential"',
    'ip-ranges.amazonaws.com': JSON.stringify({ prefixes: [{ ip_prefix: '3.5.140.0/22' }, { ip_prefix: '3.5.144.0/22' }, { ip_prefix: '3.5.144.0/22' }] }),
    'gstatic.com': JSON.stringify({ prefixes: [{ ipv4Prefix: '198.51.100.0/24' }, { ipv4Prefix: '198.51.101.0/24' }] }),
    'docs.oracle.com': null,
    digitalocean: null,
    linode: null,
    'microsoft.com/en-us/download': null,
  };

  it('refresh maps published ranges through the ASN table and records every source', async () => {
    const result = await refreshNetworks(db, { asnData, fetch: stubFetch(goodFeeds) });
    expect(result.vetoed).toBe(1);
    expect(result.sources.find((s) => s.id === 'ranges:oracle')).toMatchObject({ ok: false, usedLastGood: false });
    const types = await loadNetworkTypes(db, [64500, 64502, 64510, 16509, 132203, 8075, 15169, 7922]);
    expect(types.get(64500)?.kind).toBe('hosting');
    expect(types.has(64502)).toBe(false);
    expect(types.get(64510)).toMatchObject({ kind: 'hosting', sources: ['ranges:google'] });
    expect(types.get(16509)?.sources).toEqual(['curated', 'ranges:aws']);
    for (const asn of [132203, 8075, 15169]) expect(types.get(asn)?.kind).toBe('hosting');
    expect(types.has(7922)).toBe(false);
  });

  it('P1-4: a failed, truncated or garbage feed keeps its last good copy (vetoes included); rows never drop', async () => {
    await refreshNetworks(db, { asnData, fetch: stubFetch(goodFeeds) });
    const before = (await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM network_types`)).rows[0]!.n;
    for (const broken of [
      { X4BNet: null, 'bad-asn-list': null, 'ip-ranges.amazonaws.com': null, 'gstatic.com': null }, // every feed 503
      { X4BNet: 'AS64999', 'bad-asn-list': 'ASN,Entity\n1,"one"', 'ip-ranges.amazonaws.com': '{"prefixes":[]}', 'gstatic.com': 'not json' }, // one-line 200s
      { X4BNet: list(120), 'bad-asn-list': '<html>maintenance</html>' + csv(300) }, // half size, wrong header
    ]) {
      const result = await refreshNetworks(db, { asnData, fetch: stubFetch({ ...goodFeeds, ...broken }) });
      expect(result.sources.filter((s) => ['x4bnet', 'bad-asn-list'].includes(s.id)).every((s) => !s.ok && s.usedLastGood)).toBe(true);
      expect((await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM network_types`)).rows[0]!.n).toBe(before);
      const types = await loadNetworkTypes(db, [64500, 64502, 64510]);
      expect(types.get(64500)?.kind).toBe('hosting');
      expect(types.has(64502)).toBe(false); // the veto survived
      expect(types.get(64510)?.sources).toContain('ranges:google');
    }
    // Without an ASN table this time, the ranges still come from their last good copy.
    expect((await loadNetworkTypes(db, [64510])).size).toBe(1);
    await refreshNetworks(db, { fetch: stubFetch(goodFeeds) });
    expect((await loadNetworkTypes(db, [64510])).get(64510)?.sources).toEqual(['ranges:google']);
  });

  it('a list cut off before its trailing exclusions fails validation and keeps its last good copy', async () => {
    const full = list(399) + '\n-AS64530 # residential ISP';
    const bad = csv(250) + '\n64530,"Example residential"';
    await refreshNetworks(db, { fetch: stubFetch({ ...goodFeeds, X4BNet: full, 'bad-asn-list': bad }) });
    expect((await loadNetworkTypes(db, [64530])).has(64530)).toBe(false);
    // 400 rows cut to 250 valid ones (exclusion lost), and 400 cut to 390 (still within the size share).
    for (const cut of [list(250), list(390)]) {
      const result = await refreshNetworks(db, { fetch: stubFetch({ ...goodFeeds, X4BNet: cut, 'bad-asn-list': bad }) });
      expect(result.sources.find((s) => s.id === 'x4bnet')).toMatchObject({ ok: false, usedLastGood: true });
      expect((await loadNetworkTypes(db, [64530])).has(64530)).toBe(false);
    }
    // A full-length edit that drops an exclusion is accepted.
    const edited = await refreshNetworks(db, { fetch: stubFetch({ ...goodFeeds, X4BNet: list(400), 'bad-asn-list': bad }) });
    expect(edited.sources.find((s) => s.id === 'x4bnet')).toMatchObject({ ok: true });
    expect((await loadNetworkTypes(db, [64530])).get(64530)?.kind).toBe('hosting');
  });

  it('server confirmation survives goal de-dup; a 1-second mailto on a cloud network still converts; zero screens do not mask the viewport', async () => {
    const start = new Date(Date.now() - 1800_000);
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
    // A browser `contact` goal event first, then the server's confirmation of the same goal, on AWS, no input.
    await writeVisit(db, site.id, { sid: 'goal-dedup', vid: 'v-goal', start, ua, asn: 14618, org: 'Amazon.com, Inc.', pages: [{ path: '/contact', at: 0, active: 20 }],
      events: [{ at: 1, type: 'contact', page: '/contact' }, { at: 3, type: 'contact', page: '/contact', server: true }] });
    // A mailto click one second after load on AWS (legacy event: no input count reported).
    await writeVisit(db, site.id, { sid: 'mailto-1s', vid: 'v-mail', start, ua, asn: 14618, org: 'Amazon.com, Inc.', pages: [{ path: '/', at: 0, active: 4 }],
      events: [{ at: 1, type: 'click_link', data: { host: 'mailto', href: 'mailto:info@example.com', label: 'Email us' }, page: '/' }] });
    // An iPhone user agent with a 1920px viewport and a 00x00 screen.
    const iphoneUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    await writeVisit(db, site.id, { sid: 'iphone-1920', vid: 'v-ip', start, ua: iphoneUa, screen: '00x00', pages: [{ path: '/', at: 0, active: 1 }] });
    await db.query(`UPDATE sessions SET device = device || '{"viewport":1920}'::jsonb WHERE sid = 'iphone-1920'`);
    const { visits } = await loadVisits(db, {
      siteId: site.id, from: new Date(Date.now() - 86400_000), to: new Date(), includeBots: false, includeStaff: false, host: null,
      goals: [{ name: 'contact', label: 'Contact' }], ownHosts: site.hosts, homeCountries: ['US'],
    });
    const by = (sid: string) => visits.find((v) => v.sid === sid)!;
    expect(by('goal-dedup').conversions.get('contact')).toMatchObject({ confirmed: true });
    expect(by('goal-dedup').tier).toBe('converted');
    expect(by('mailto-1s').tier).toBe('converted');
    expect(by('iphone-1920').device).toMatchObject({ screen: null, viewport: 1920, width: 1920, iphone: true });
    expect(by('iphone-1920').tier).toBe('automated');
  });

  it('the beacon device class proves an iPhone: the nightly 1920px fake iPhone is caught on new visits, iPads and old lines are not', async () => {
    const now = Date.now();
    const at = (sec: number) => new Date(now - 3600_000 + sec * 1000).toISOString();
    const line = (o: Record<string, unknown>) => JSON.stringify({ h: 'example.com', dv: 'mobile', browser: 'Safari', os: 'iOS', bot: false, c: 'US', ...o });
    const visits = [
      // The 04:30-05:00 UTC shape: iOS Safari, 1920px, one page, ~0.6 s, no input; now with dc=iphone.
      line({ ts: at(0), k: 'view', p: '/', s: 'fake-iphone-01', w: 1920, n: 'a1a1a1a1a1a1', dc: 'iphone', tp: 0 }),
      line({ ts: at(0.6), k: 'leave', p: '/', s: 'fake-iphone-01', ms: 600, in: 0, n: 'a1a1a1a1a1a1' }),
      // A 12.9" iPad Pro in More Space with an old-style iPad UA: iOS mobile, 1590px, touch, a click.
      line({ ts: at(10), k: 'view', p: '/', s: 'real-ipad-001', w: 1590, n: 'b2b2b2b2b2b2', dc: 'ipad', tp: 1 }),
      line({ ts: at(15), k: 'click', p: '/', s: 'real-ipad-001', l: 'Services', d: '/services', in: 6, n: 'b2b2b2b2b2b2' }),
      line({ ts: at(16), k: 'leave', p: '/', s: 'real-ipad-001', ms: 6000, in: 6, n: 'b2b2b2b2b2b2' }),
      // The same fake iPhone logged before the device class existed: no proof, soft only.
      line({ ts: at(20), k: 'view', p: '/', s: 'old-iphone-01', w: 1920, n: 'c3c3c3c3c3c3' }),
      line({ ts: at(20.6), k: 'leave', p: '/', s: 'old-iphone-01', ms: 600, n: 'c3c3c3c3c3c3' }),
      // A garbage class is ignored.
      line({ ts: at(30), k: 'view', p: '/', s: 'junk-class-01', w: 1920, n: 'd4d4d4d4d4d4', dc: 'iphone 15 pro max' }),
    ].join('\n');
    await importBeaconLog(db, site, { visits: visits + '\n', inbox: null }, null, {});
    const { rows } = await db.query<{ sid: string; device: Record<string, unknown> }>(`SELECT sid, device FROM sessions WHERE sid LIKE 'aen_%-0%' ORDER BY sid`);
    const device = (sid: string) => rows.find((r) => r.sid === `aen_${sid}`)!.device;
    expect(device('fake-iphone-01')).toMatchObject({ class: 'iphone', os: 'iOS', type: 'mobile', viewport: 1920 });
    expect(device('real-ipad-001')).toMatchObject({ class: 'ipad' });
    expect(device('old-iphone-01').class).toBeUndefined();
    expect(device('junk-class-01').class).toBeUndefined();
    const { visits: loaded } = await loadVisits(db, {
      siteId: site.id, from: new Date(now - 86400_000), to: new Date(now), includeBots: false, includeStaff: false, host: null,
      goals: [], ownHosts: site.hosts, homeCountries: ['US'],
    });
    const by = (sid: string) => loaded.find((v) => v.sid === `aen_${sid}`)!;
    expect(by('fake-iphone-01').device.iphone).toBe(true);
    expect(by('fake-iphone-01').tier).toBe('automated');
    expect(by('fake-iphone-01').tierReason).toContain('wider than any iPhone');
    expect(by('real-ipad-001').device.iphone).toBeUndefined();
    expect(by('real-ipad-001').tier).toBe('light');
    expect(by('old-iphone-01').tier).toBe('bounced');
    expect(by('junk-class-01').device.iphone).toBeUndefined();
  });

  it('P1-4: with no last good copy, a required list failing leaves the table untouched', async () => {
    await expect(refreshNetworks(db, { fetch: stubFetch({ ...goodFeeds, X4BNet: 'AS1' }) })).rejects.toThrow(/required list x4bnet/);
    expect((await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM network_types`)).rows[0]!.n).toBe(0);
  });

  it('end to end: Tencent, a listed cloud, a converter, legacy vs signal-version-2 clicks, webdriver, a time zone skew', async () => {
    await db.query(`INSERT INTO network_types (asn, kind, sources) VALUES (64500, 'hosting', '{x4bnet}'), (64505, 'hosting', '{x4bnet,ranges:aws}')`);
    const now = Date.now();
    const at = (s: number) => new Date(now - 3600_000 + s * 1000).toISOString();
    const line = (o: Record<string, unknown>) => JSON.stringify({ h: 'example.com', dv: 'desktop', browser: 'Chrome', os: 'Windows', bot: false, ...o });
    const tencent = { org: 'Tencent Building, Kejizhongyi Avenue', asn: 132203 };
    const visits = [
      // The Tencent visit, as logged (legacy beacon; network hashes differ per line: two egress IPs).
      line({ ts: at(0), k: 'view', p: '/scan', s: 'tencent-0001', w: 1280, n: 'aaaaaaaaaaa1', ...tencent, c: 'SG', city: 'Singapore' }),
      line({ ts: at(0.457), k: 'form', p: '/scan', s: 'tencent-0001', d: 'form', e: 'start', ms: 453, n: 'aaaaaaaaaaa2', ...tencent, c: 'SG', city: 'Singapore' }),
      // A listed cloud (ranges-derived): four pages, long dwell, deep scroll, no input.
      line({ ts: at(10), k: 'view', p: '/', s: 'cloud-00001', w: 780, n: 'bbbbbbbbbbb1', org: 'Example Compute', asn: 64505, c: 'US' }),
      line({ ts: at(40), k: 'leave', p: '/', s: 'cloud-00001', ms: 30000, sc: 90, n: 'bbbbbbbbbbb1', org: 'Example Compute', asn: 64505, c: 'US' }),
      // Non-cloud hosting reader: 30 s, 80% scroll, 2 inputs (swipe, then native scroll).
      line({ ts: at(50), k: 'view', p: '/about', s: 'reader-0001', w: 390, n: 'bbbbbbbbbbb2', org: 'Example Egress', asn: 64500, c: 'US', tz: 'America/New_York', ntz: 'America/New_York', tp: 1 }),
      line({ ts: at(80), k: 'leave', p: '/about', s: 'reader-0001', ms: 30000, sc: 80, in: 2, n: 'bbbbbbbbbbb2', org: 'Example Egress', asn: 64500, c: 'US' }),
      // A person on a home network who typed into the contact form and the server accepted it.
      line({ ts: at(100), k: 'view', p: '/contact', s: 'human-00001', w: 1440, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US', ntz: 'America/New_York', tz: 'America/New_York', tp: 0, wd: 0 }),
      line({ ts: at(108), k: 'form', p: '/contact', s: 'human-00001', d: 'contact', e: 'start', ms: 8000, in: 14, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      line({ ts: at(140), k: 'click', p: '/contact', s: 'human-00001', l: 'Send', d: 'button', in: 60, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      line({ ts: at(141), k: 'form', p: '/contact', s: 'human-00001', d: 'contact', e: 'submit', in: 61, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      line({ ts: at(141.5), k: 'contact', e: 'contact', p: '/contact', n: 'ccccccccccc1', c: 'US' }),
      line({ ts: at(150), k: 'leave', p: '/contact', s: 'human-00001', ms: 48000, in: 70, fi: 900, fm: 47000, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      // A confirmed contact from a cloud network with no input data at all (legacy beacon): still converted.
      line({ ts: at(160), k: 'view', p: '/contact', s: 'cloudform-01', w: 1366, n: 'ccccccccccc2', org: 'Amazon.com, Inc.', asn: 14618, c: 'US' }),
      line({ ts: at(190), k: 'contact', e: 'contact', p: '/contact', n: 'ccccccccccc2', c: 'US' }),
      // P1-2: legacy click 0.5 s after the page opened still counts; a version-2 click that fast does not.
      line({ ts: at(200), k: 'view', p: '/', q: '?utm_source=email&utm_medium=qwxyzt&utm_campaign=qrstuvw', s: 'legacy-0001', w: 1366, n: 'ddddddddddd1', org: 'Example Egress', asn: 64500, c: 'US' }),
      line({ ts: at(200.5), k: 'click', p: '/', s: 'legacy-0001', l: 'Services', d: '/services', n: 'ddddddddddd1', org: 'Example Egress', asn: 64500, c: 'US' }),
      line({ ts: at(210), k: 'view', p: '/', s: 'sigv2-00001', w: 1366, n: 'ddddddddddd2', org: 'Example Egress', asn: 64500, c: 'US', tz: 'America/New_York', tp: 0 }),
      line({ ts: at(210.5), k: 'click', p: '/', s: 'sigv2-00001', l: 'Services', d: '/services', in: 4, n: 'ddddddddddd2', org: 'Example Egress', asn: 64500, c: 'US' }),
      // Same ASN as Tencent but a person: input, then a click.
      line({ ts: at(220), k: 'view', p: '/', s: 'tencent-0002', w: 1366, n: 'eeeeeeeeeee0', ...tencent, c: 'US', tz: 'America/New_York', ntz: 'America/New_York', tp: 0 }),
      line({ ts: at(235), k: 'click', p: '/', s: 'tencent-0002', l: 'Services', d: '/services', in: 25, n: 'eeeeeeeeeee0', ...tencent, c: 'US' }),
      line({ ts: at(236), k: 'leave', p: '/', s: 'tencent-0002', ms: 15000, in: 25, n: 'eeeeeeeeeee0', ...tencent, c: 'US' }),
      // A headless browser that admits it.
      line({ ts: at(300), k: 'view', p: '/', s: 'driven-0001', w: 1920, n: 'eeeeeeeeeee1', org: 'Example Cable', asn: 64600, c: 'US', wd: 1 }),
      // Browser in UTC, network in New York, no input: alone, never excluded.
      line({ ts: at(400), k: 'view', p: '/', s: 'tzskew-0001', w: 1920, n: 'fffffffffff1', org: 'Example Cable', asn: 64600, c: 'US', tz: 'UTC', ntz: 'America/New_York' }),
      line({ ts: at(430), k: 'leave', p: '/', s: 'tzskew-0001', ms: 30000, in: 0, n: 'fffffffffff1', org: 'Example Cable', asn: 64600, c: 'US' }),
    ].join('\n');
    await importBeaconLog(db, site, { visits: visits + '\n', inbox: null }, null, {});

    const { rows: stored } = await db.query<{ device: Record<string, unknown>; geo: Record<string, unknown> }>(`SELECT device, geo FROM sessions WHERE sid = 'aen_human-00001'`);
    expect(stored[0]!.device).toMatchObject({ tz: 'America/New_York', touch: false });
    expect(stored[0]!.device.webdriver).toBeUndefined();
    expect(stored[0]!.geo).toMatchObject({ tz: 'America/New_York' });
    const { rows: pages } = await db.query<{ summary: Record<string, unknown> }>(`SELECT summary FROM session_pages WHERE sid = 'aen_human-00001'`);
    expect(pages[0]!.summary).toMatchObject({ inputs: 70, first_input_ms: 900, focused_seconds: 47 });
    const { rows: forms } = await db.query<{ data: Record<string, unknown> }>(`SELECT data FROM events WHERE sid = 'aen_human-00001' AND type = 'form_start'`);
    expect(forms[0]!.data).toMatchObject({ inputs: 14 });

    const config = siteConfig(getConfig(), site);
    const { visits: loaded } = await loadVisits(db, {
      siteId: site.id, from: new Date(now - 86400_000), to: new Date(now), includeBots: false, includeStaff: false, host: null,
      goals: config.goals, ownHosts: site.hosts, homeCountries: ['US'],
    });
    const by = (sid: string) => loaded.find((v) => v.sid === `aen_${sid}`)!;
    expect(by('tencent-0001').tier).toBe('datacenter');
    expect(by('tencent-0001').signals.implausible).toBe(1);
    expect(by('tencent-0001').who).toBe('hosting');
    expect(by('tencent-0001').tierReason).toContain('within 1.5 s');
    expect(by('cloud-00001').tier).toBe('datacenter');
    expect(by('reader-0001').tier).toBe('engaged');
    expect(by('human-00001').tier).toBe('converted');
    expect(by('human-00001').conversions.get('contact')?.confirmed).toBe(true);
    expect(by('human-00001').signals).toMatchObject({ inputs: 70, implausible: 0, browserTz: 'America/New_York', networkTz: 'America/New_York', touch: false });
    expect(by('cloudform-01').tier).toBe('converted');
    expect(by('legacy-0001').signals).toMatchObject({ implausible: 0, evidence: 1 });
    expect(by('legacy-0001').tier).not.toBe('datacenter');
    expect(by('sigv2-00001').signals).toMatchObject({ implausible: 1, evidence: 0 });
    expect(by('sigv2-00001').tier).toBe('datacenter');
    expect(by('tencent-0002').tier).toBe('engaged');
    expect(by('driven-0001').tier).toBe('automated');
    expect(by('tzskew-0001').tier).toBe('engaged');
    expect(by('tzskew-0001').signals.flags).toEqual(['browser time zone does not match its network location']);

    // The per-site allow list rescues the listed egress; `labels` source:<code> names a signature code.
    const labelled = { ...site, settings: { ...site.settings, labels: { 'source:bjones': "Blake's email signature", 'source:QRSTUVW': "Blake's email signature", 'page:/': 'Home' } } };
    expect(sourceLabels(labelled)).toEqual({ bjones: "Blake's email signature", qrstuvw: "Blake's email signature" });
    const allowed = await loadVisits(db, {
      siteId: site.id, from: new Date(now - 86400_000), to: new Date(now), includeBots: false, includeStaff: false, host: null,
      goals: config.goals, ownHosts: site.hosts, homeCountries: ['US'], networkAllow: [64500], sourceLabels: sourceLabels(labelled),
    });
    expect(allowed.visits.find((v) => v.sid === 'aen_sigv2-00001')!.tier).not.toBe('datacenter');
    expect(allowed.visits.find((v) => v.sid === 'aen_legacy-0001')!.linkLabel).toBe("Blake's email signature");
    expect(by('legacy-0001').linkLabel).toBeNull();

    const opts: ReportOpts = { siteId: site.id, site, config, range: '7d', host: null, includeBots: false, includeStaff: false, now: new Date(now) };
    const population = (await quality(db, opts)).population;
    const datacenter = population.tiers.find((t) => t.key === 'datacenter')!;
    expect(datacenter).toMatchObject({ visits: 3, included: 0 });
    expect(datacenter.reasons!.reduce((n, r) => n + r.visits, 0)).toBe(3);
    expect(population.tiers.find((t) => t.key === 'converted')).toMatchObject({ visits: 2, included: 2 });
  });
});
