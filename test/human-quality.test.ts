import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { importAentech } from '../src/import/aentech.js';
import { quality, type ReportOpts } from '../src/server/analytics/report.js';
import {
  curatedNetwork,
  deviceMismatch,
  loadVisits,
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
  loadNetworkTypes,
  mergeNetworkTypes,
  parseBadAsnList,
  parsePeeringDb,
  parseX4b,
  RANGE_PARSERS,
  refreshNetworks,
} from '../src/server/networks.js';
import { createSite, siteConfig, type Site } from '../src/server/sites.js';

// All organizations below are real cloud/ISP names only where the rule is about that network
// (Tencent Cloud, AWS, Comcast); everything else is invented.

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

const tier = (v: Visit) => tierOf(v, ['US'])[0];
const hosting = { kind: 'hosting' as const, sources: ['curated'] };

describe('quality tiers: cloud and datacenter networks', () => {
  it('the Tencent visit: datacenter network whose only input is a form start 453 ms after load is a machine', () => {
    // 2026-12-10T08:06Z, AS132203 (Tencent Cloud, SG), 1280px Chrome/Windows, no referrer,
    // landed on /scan, `form start` 453 ms after the page view, then nothing.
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
    expect(reason).toContain('cloud or hosting network');
    expect(reason).toContain('within 1.5 s of the page load');
    // Before plausibility checks the same visit counted as a person.
    expect(tierOf({ ...v, signals: undefined }, ['US'])[0]).toBe('bounced');
  });

  it('datacenter + zero interaction is a machine even with long dwell over several pages', () => {
    const views = [1, 2, 3, 4].map((i) => ({ path: `/p${i}`, ts: i, active: 15, scroll: null, sections: null }));
    expect(tier(visit({ asn: 14618, network: hosting, views, engaged: 60 }))).toBe('datacenter');
  });

  it('humans on cloud networks escape with real interaction', () => {
    const base = { asn: 8075, network: hosting };
    expect(tier(visit({ ...base, interactions: 1, signals: signals({ evidence: 1 }) }))).toBe('engaged');
    expect(tier(visit({ ...base, signals: signals({ inputs: 12, evidence: 12 }) }))).toBe('engaged');
    expect(tier(visit({ ...base, interactions: 2, signals: signals({ implausible: 2, evidence: 0 }) }))).toBe('datacenter');
  });

  it('a converter on a cloud network with a plausible click stays converted; one with only implausible input does not', () => {
    const conversions = new Map([['contact', { ts: 1, page: '/contact' }]]);
    expect(tier(visit({ network: hosting, conversions, interactions: 1, signals: signals({ evidence: 1 }) }))).toBe('converted');
    expect(tier(visit({ network: hosting, conversions, interactions: 1, signals: signals({ implausible: 1 }) }))).toBe('datacenter');
  });

  it('home, phone and school networks never trip the network rule', () => {
    expect(tier(visit({ asn: 7922, org: 'Comcast Cable Communications, LLC', who: 'isp' }))).toBe('engaged');
    expect(tier(visit({ asn: 64512, org: 'Example Regional School District', who: 'k12' }))).toBe('engaged');
  });

  it('iCloud Private Relay (Safari on a relay ASN) is a person; other browsers on it are a VPN', () => {
    const relay = curatedNetwork(13335);
    expect(relay?.kind).toBe('relay');
    const safari = { type: 'desktop', os: 'macOS', browser: 'Safari', width: 1440 };
    expect(tier(visit({ asn: 13335, who: 'hosting', network: relay, device: safari, engaged: 14 }))).toBe('engaged');
    expect(tier(visit({ asn: 13335, who: 'hosting', network: relay }))).toBe('datacenter');
  });

  it('secure web gateways (school and office filtering) are human-eligible and skip the time zone rule', () => {
    const gateway = curatedNetwork(53813);
    expect(gateway?.kind).toBe('gateway');
    const v = visit({ asn: 53813, network: gateway, signals: signals({ browserTz: 'America/New_York', networkTz: 'America/Los_Angeles' }) });
    expect(tier(v)).toBe('engaged');
  });

  it('falls back to the name heuristic when the ASN is unknown', () => {
    expect(tier(visit({ who: 'hosting' }))).toBe('datacenter');
  });
});

describe('quality tiers: automated browsers', () => {
  it('navigator.webdriver is a machine whatever else it did', () => {
    const conversions = new Map([['contact', { ts: 1, page: '/contact' }]]);
    const [t, reason] = tierOf(visit({ conversions, interactions: 5, signals: signals({ webdriver: true, evidence: 5 }) }), ['US']);
    expect(t).toBe('automated');
    expect(reason).toContain('navigator.webdriver');
  });

  it('spoofed devices and unrecognized browsers need real interaction', () => {
    const phone1920 = { type: 'mobile', os: 'iOS', browser: 'Safari', width: 1920 };
    expect(deviceMismatch(visit({ device: phone1920 }))).toContain('desktop-size window');
    expect(tier(visit({ device: phone1920, engaged: 0.6 }))).toBe('automated');
    expect(tier(visit({ device: { type: 'mobile', os: 'iOS', browser: 'Safari', width: 390 }, signals: signals({ touch: false }) }))).toBe('automated');
    expect(tier(visit({ device: { type: 'desktop', os: 'Other', browser: 'Other', width: 780 } }))).toBe('automated');
    // Real phones, iPads in desktop mode, and spoofed devices that interacted stay people.
    expect(tier(visit({ device: { type: 'mobile', os: 'iOS', browser: 'Safari', width: 430 }, signals: signals({ touch: true }) }))).toBe('engaged');
    expect(tier(visit({ device: { type: 'desktop', os: 'macOS', browser: 'Safari', width: 1366 }, signals: signals({ touch: true }) }))).toBe('engaged');
    expect(tier(visit({ device: phone1920, interactions: 1, signals: signals({ evidence: 1 }) }))).toBe('engaged');
  });

  it('known bot user agents from the maintained isbot list', () => {
    for (const ua of ['Mozilla/5.0 (compatible; Qwantify/2.4w; +https://www.qwant.com/)', 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1)']) {
      const verdict = computeBotScore({ userAgent: ua, acceptLanguage: 'en' });
      expect(verdict.isBot).toBe(true);
      expect(verdict.reasons).toContain('known bot user agent');
    }
    expect(computeBotScore({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', acceptLanguage: 'en' }).isBot).toBe(false);
  });
});

describe('quality tiers: time zone mismatch', () => {
  const at = Date.parse('2026-12-10T12:00:00Z');
  it('compares UTC offsets at the visit, not zone names', () => {
    expect(tzOffsetMinutes('America/New_York', at)).toBe(-300);
    expect(tzOffsetMinutes('Asia/Kolkata', at)).toBe(330);
    expect(tzOffsetMinutes('UTC', at)).toBe(0);
    expect(tzOffsetMinutes('Not/AZone', at)).toBeNull();
    expect(tzMismatch({ start: at, signals: signals({ browserTz: 'America/Detroit', networkTz: 'America/New_York' }) })).toBeNull();
    expect(tzMismatch({ start: at, signals: signals({ browserTz: 'America/Chicago', networkTz: 'America/New_York' }) })).toBeNull();
    expect(tzMismatch({ start: at, signals: signals({ browserTz: 'UTC', networkTz: 'America/New_York' }) })).not.toBeNull();
  });

  it('excludes a mismatch with no interaction; any real interaction keeps the visit', () => {
    const tz = { browserTz: 'America/Los_Angeles', networkTz: 'Asia/Singapore' };
    expect(tier(visit({ start: at, signals: signals(tz) }))).toBe('tz-mismatch');
    expect(tier(visit({ start: at, interactions: 1, signals: signals({ ...tz, evidence: 1 }) }))).toBe('engaged');
    expect(tier(visit({ start: at, signals: signals({ browserTz: 'America/New_York', networkTz: 'America/New_York' }) }))).toBe('engaged');
  });
});

describe('network sources', () => {
  it('parses X4BNet includes and exclusions', () => {
    const { include, exclude } = parseX4b('AS45090 # Tencent\nAS16509\n-AS12360 # residential ISP\n\n# comment\nnot a line\nAS12360');
    expect([...include].sort()).toEqual([16509, 45090]);
    expect([...exclude]).toEqual([12360]);
  });

  it('parses bad-asn-list and PeeringDB', () => {
    expect([...parseBadAsnList('ASN,Entity\n1442,"Surehosting"\n16509,"Amazon-02 - Amazon.Com, Inc., Us"\nbad,row')]).toEqual([1442, 16509]);
    const pdb = parsePeeringDb({ data: [{ asn: 7922, info_type: 'Cable/DSL/ISP', info_types: ['Cable/DSL/ISP'] }, { asn: 65001, info_type: 'Educational/Research' }, { asn: 'x' }] });
    expect(pdb.get(7922)).toEqual(['Cable/DSL/ISP']);
    expect(pdb.get(65001)).toEqual(['Educational/Research']);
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

  it('curated entries always win; community-list hits on education, government or excluded residential networks are vetoed', () => {
    const { types, vetoed } = mergeNetworkTypes({
      x4b: { include: new Set([64500, 64501, 13335]), exclude: new Set([64502]) },
      badAsn: new Set([64502, 64503, 132203]),
      peeringDb: new Map([[64501, ['Educational/Research']], [64503, ['Government']], [132203, ['Educational/Research']]]),
      ranges: new Map([['ranges:aws', new Map([[64504, 5], [64505, 1]])]]),
    });
    expect(types.get(64500)).toMatchObject({ kind: 'hosting', sources: ['x4bnet'] });
    expect(types.get(64504)).toMatchObject({ kind: 'hosting', sources: ['ranges:aws'] });
    expect(types.has(64505)).toBe(false); // one stray prefix is not enough
    expect(vetoed.sort()).toEqual([64501, 64502, 64503]);
    expect(types.get(132203)).toMatchObject({ kind: 'hosting', sources: ['curated', 'bad-asn-list'] });
    expect(types.get(13335)?.kind).toBe('relay');
  });

  it('the curated seed covers the clouds the brief names', () => {
    const kind = (asn: number) => CURATED.find((g) => g.asns.includes(asn))?.kind;
    for (const asn of [132203, 45090, 16509, 14618, 8075, 15169, 396982]) expect(kind(asn)).toBe('hosting');
    for (const asn of [7922, 701, 21928, 6128]) expect(kind(asn)).toBeUndefined();
  });
});

describe('networks refresh and read-time classification (PGlite)', () => {
  let db: Db;
  let site: Site;
  beforeAll(async () => {
    process.env.DOSSIER_PTR = '0';
    db = await createPgliteDb();
    await migrate(db);
    site = await createSite(db, { id: 'aentech', hosts: ['aeneastech.com', 'demosite.aen.tech'], settings: { timezone: 'America/New_York', home_countries: 'US', goals: 'contact:Contact' } });
  });
  afterAll(async () => db.close());
  beforeEach(async () => {
    await db.exec(`TRUNCATE visitors, team_networks, dossier_salts, dossier_site_salts, network_types CASCADE`);
    await db.exec(`DELETE FROM events`);
    clearSaltCache();
    clearTeamMemo();
  });

  const stubFetch = (bodies: Record<string, string | null>) =>
    (async (url: string) => {
      const body = Object.entries(bodies).find(([k]) => String(url).includes(k))?.[1];
      return body == null ? new Response('nope', { status: 503 }) : new Response(body, { status: 200 });
    }) as unknown as typeof fetch;

  it('refresh writes every source, maps published ranges through the ASN table, and keeps the table when no list loads', async () => {
    const asnData = encodeIpOrg([
      { start: '3.5.140.0', end: '3.5.143.255', asn: 16509, name: 'Amazon' },
      { start: '3.5.144.0', end: '3.5.147.255', asn: 16509, name: 'Amazon' },
      { start: '198.51.100.0', end: '198.51.100.255', asn: 64510, name: 'Example New Cloud' },
      { start: '198.51.101.0', end: '198.51.101.255', asn: 64510, name: 'Example New Cloud' },
    ]);
    const result = await refreshNetworks(db, {
      asnData,
      fetch: stubFetch({
        X4BNet: 'AS64500 # Example host\n-AS64502',
        'bad-asn-list': 'ASN,Entity\n64501,"Example Uni"\n',
        peeringdb: JSON.stringify({ data: [{ asn: 64501, info_type: 'Educational/Research' }] }),
        'ip-ranges.amazonaws.com': JSON.stringify({ prefixes: [{ ip_prefix: '3.5.140.0/22' }, { ip_prefix: '3.5.144.0/22' }] }),
        'gstatic.com': JSON.stringify({ prefixes: [{ ipv4Prefix: '198.51.100.0/24' }, { ipv4Prefix: '198.51.101.0/24' }] }),
        'docs.oracle.com': null,
        digitalocean: null,
        linode: null,
        'microsoft.com/en-us/download': null,
      }),
    });
    expect(result.vetoed).toBe(1);
    expect(result.sources.find((s) => s.id === 'ranges:oracle')).toMatchObject({ ok: false });
    const types = await loadNetworkTypes(db, [64500, 64501, 64510, 16509, 132203, 8075, 15169, 7922]);
    expect(types.get(64500)?.kind).toBe('hosting');
    expect(types.has(64501)).toBe(false);
    expect(types.get(64510)).toMatchObject({ kind: 'hosting', sources: ['ranges:google'] });
    expect(types.get(16509)?.sources).toEqual(['curated', 'ranges:aws']);
    for (const asn of [132203, 8075, 15169]) expect(types.get(asn)?.kind).toBe('hosting');
    expect(types.has(7922)).toBe(false);

    await expect(refreshNetworks(db, { fetch: stubFetch({}) })).rejects.toThrow(/no community ASN list/);
    expect((await loadNetworkTypes(db, [64500])).get(64500)?.kind).toBe('hosting');
  });

  it('end to end: the Tencent visit, a cloud ASN from the table, a real converter and a beacon-signalled human', async () => {
    await db.query(`INSERT INTO network_types (asn, kind, sources) VALUES (64500, 'hosting', '{x4bnet}')`);
    const now = Date.now();
    const at = (s: number) => new Date(now - 3600_000 + s * 1000).toISOString();
    const line = (o: Record<string, unknown>) => JSON.stringify({ h: 'aeneastech.com', dv: 'desktop', browser: 'Chrome', os: 'Windows', bot: false, ...o });
    const visits = [
      // The Tencent visit, as logged (network hashes differ per line: two egress IPs).
      line({ ts: at(0), k: 'view', p: '/scan', s: 'tencent-0001', w: 1280, n: 'aaaaaaaaaaa1', org: 'Tencent Building, Kejizhongyi Avenue', asn: 132203, c: 'SG', city: 'Singapore' }),
      line({ ts: at(0.457), k: 'form', p: '/scan', s: 'tencent-0001', d: 'form', e: 'start', ms: 453, n: 'aaaaaaaaaaa2', org: 'Tencent Building, Kejizhongyi Avenue', asn: 132203, c: 'SG', city: 'Singapore' }),
      // An unlisted-by-name cloud that the refreshed table knows: four pages, long dwell, no input.
      line({ ts: at(10), k: 'view', p: '/', s: 'cloud-00001', w: 780, n: 'bbbbbbbbbbb1', org: 'Example Compute', asn: 64500, c: 'US' }),
      line({ ts: at(40), k: 'leave', p: '/', s: 'cloud-00001', ms: 30000, n: 'bbbbbbbbbbb1', org: 'Example Compute', asn: 64500, c: 'US' }),
      line({ ts: at(41), k: 'view', p: '/about', s: 'cloud-00001', w: 780, n: 'bbbbbbbbbbb1', org: 'Example Compute', asn: 64500, c: 'US' }),
      line({ ts: at(80), k: 'leave', p: '/about', s: 'cloud-00001', ms: 39000, n: 'bbbbbbbbbbb1', org: 'Example Compute', asn: 64500, c: 'US' }),
      // A person on a home network who typed into the contact form and sent it.
      line({ ts: at(100), k: 'view', p: '/contact', s: 'human-00001', w: 1440, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US', ntz: 'America/New_York', tz: 'America/New_York', tp: 0, wd: 0 }),
      line({ ts: at(108), k: 'form', p: '/contact', s: 'human-00001', d: 'contact', e: 'start', ms: 8000, in: 14, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      line({ ts: at(140), k: 'click', p: '/contact', s: 'human-00001', l: 'Send', d: 'button', in: 60, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      line({ ts: at(141), k: 'form', p: '/contact', s: 'human-00001', d: 'contact', e: 'submit', in: 61, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      line({ ts: at(141.5), k: 'contact', e: 'contact', p: '/contact', n: 'ccccccccccc1', c: 'US' }),
      line({ ts: at(150), k: 'leave', p: '/contact', s: 'human-00001', ms: 48000, in: 70, fi: 900, fm: 47000, n: 'ccccccccccc1', org: 'Example Cable', asn: 64600, c: 'US' }),
      // Same ASN as Tencent but a person: scrolled and clicked through.
      line({ ts: at(200), k: 'view', p: '/', s: 'tencent-0002', w: 1366, n: 'ddddddddddd1', org: 'Tencent Building, Kejizhongyi Avenue', asn: 132203, c: 'US', tz: 'America/New_York', ntz: 'America/New_York', tp: 0 }),
      line({ ts: at(215), k: 'click', p: '/', s: 'tencent-0002', l: 'Services', d: '/services', in: 25, n: 'ddddddddddd1', org: 'Tencent Building, Kejizhongyi Avenue', asn: 132203, c: 'US' }),
      line({ ts: at(216), k: 'leave', p: '/', s: 'tencent-0002', ms: 15000, in: 25, n: 'ddddddddddd1', org: 'Tencent Building, Kejizhongyi Avenue', asn: 132203, c: 'US' }),
      // A headless browser that admits it.
      line({ ts: at(300), k: 'view', p: '/', s: 'driven-0001', w: 1920, n: 'eeeeeeeeeee1', org: 'Example Cable', asn: 64600, c: 'US', wd: 1 }),
      // Browser in UTC, network in New York, no input.
      line({ ts: at(400), k: 'view', p: '/', s: 'tzskew-0001', w: 1920, n: 'fffffffffff1', org: 'Example Cable', asn: 64600, c: 'US', tz: 'UTC', ntz: 'America/New_York' }),
      line({ ts: at(430), k: 'leave', p: '/', s: 'tzskew-0001', ms: 30000, in: 0, n: 'fffffffffff1', org: 'Example Cable', asn: 64600, c: 'US' }),
    ].join('\n');
    await importAentech(db, site, { visits: visits + '\n', inbox: null }, null, {});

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
      goals: [{ name: 'contact', label: 'Contact' }], ownHosts: site.hosts, homeCountries: ['US'],
    });
    const by = (sid: string) => loaded.find((v) => v.sid === `aen_${sid}`)!;
    expect(by('tencent-0001').tier).toBe('datacenter');
    expect(by('tencent-0001').signals.implausible).toBe(1);
    expect(by('tencent-0001').who).toBe('hosting');
    expect(by('tencent-0001').tierReason).toContain('within 1.5 s');
    expect(by('cloud-00001').tier).toBe('datacenter');
    expect(by('human-00001').tier).toBe('converted');
    expect(by('human-00001').signals).toMatchObject({ inputs: 70, implausible: 0, browserTz: 'America/New_York', networkTz: 'America/New_York', touch: false });
    expect(by('tencent-0002').tier).toBe('engaged');
    expect(by('driven-0001').tier).toBe('automated');
    expect(by('tzskew-0001').tier).toBe('tz-mismatch');

    const opts: ReportOpts = { siteId: site.id, site, config, range: '7d', host: null, includeBots: false, includeStaff: false, now: new Date(now) };
    const population = (await quality(db, opts)).population;
    const datacenter = population.tiers.find((t) => t.key === 'datacenter')!;
    expect(datacenter).toMatchObject({ visits: 2, included: 0 });
    expect(datacenter.reasons!.reduce((n, r) => n + r.visits, 0)).toBe(2);
    expect(population.tiers.find((t) => t.key === 'converted')).toMatchObject({ visits: 1, included: 1 });
  });
});
