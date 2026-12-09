import type { Db } from '../server/db.js';
import { createSite } from '../server/sites.js';
import { writeVisit, type SyntheticPage, type SyntheticVisit } from './visit-writer.js';

/**
 * A second demo site with two months of synthetic traffic for the analytics views:
 * an invented IT security company whose visitors come from schools, towns, businesses
 * and home networks. Every name, network and number here is made up (ASNs are from the
 * private range 64512+); cities are real so the map has places.
 */

export const DEMO_SITE = 'northfield';

const LOGO =
  'data:image/svg+xml;base64,' +
  Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M16 2 4 7v8c0 7.2 5 13.2 12 15 7-1.8 12-7.8 12-15V7z" fill="#3fc1a5"/><path d="M11 16.5l3.5 3.5L21.5 12" fill="none" stroke="#06231d" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  ).toString('base64');

const UA = {
  mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  win: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  chromebook: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  bot: 'Mozilla/5.0 (compatible; ExampleBot/2.1; +https://bot.example/)',
};

type Org = { name: string; asn: number; city: string; region: string; country: string; weight: number; mobile?: number };
const COORDS: Record<string, [number, number]> = {"Maple Grove": [40.79, -74.6], "Riverton": [40.01, -75.01], "Morristown": [40.797, -74.481], "Cedar Falls": [40.9, -74.3], "Lakeside": [41.2, -75.2], "Hillcrest": [41.1, -74.0], "Princeton": [40.357, -74.667], "Newark": [40.736, -74.172], "Philadelphia": [39.952, -75.165], "Jersey City": [40.728, -74.078], "Brooklyn": [40.678, -73.944], "Allentown": [40.608, -75.49], "Ashburn": [39.044, -77.487], "Berlin": [52.52, 13.405]};
const ORGS: Org[] = [
  { name: 'Maple Grove Public Schools', asn: 64601, city: 'Maple Grove', region: 'New Jersey', country: 'US', weight: 3 },
  { name: 'Riverton Regional School District', asn: 64602, city: 'Riverton', region: 'New Jersey', country: 'US', weight: 2 },
  { name: 'Cedar Hill Board of Education', asn: 64603, city: 'Morristown', region: 'New Jersey', country: 'US', weight: 2 },
  { name: 'Township of Cedar Falls', asn: 64611, city: 'Cedar Falls', region: 'New Jersey', country: 'US', weight: 2 },
  { name: 'Borough of Lakeside', asn: 64612, city: 'Lakeside', region: 'Pennsylvania', country: 'US', weight: 1 },
  { name: 'Hillcrest County Library', asn: 64613, city: 'Hillcrest', region: 'New York', country: 'US', weight: 1 },
  { name: 'Ashford College', asn: 64621, city: 'Princeton', region: 'New Jersey', country: 'US', weight: 1 },
  { name: 'Pinebrook Dental Group', asn: 64631, city: 'Newark', region: 'New Jersey', country: 'US', weight: 1 },
  { name: 'Harbor Logistics Inc', asn: 64632, city: 'Philadelphia', region: 'Pennsylvania', country: 'US', weight: 1 },
  { name: 'Example Broadband', asn: 64641, city: 'Jersey City', region: 'New Jersey', country: 'US', weight: 9 },
  { name: 'Example Cable Communications', asn: 64642, city: 'Brooklyn', region: 'New York', country: 'US', weight: 7 },
  { name: 'Example Wireless', asn: 64643, city: 'Allentown', region: 'Pennsylvania', country: 'US', weight: 5, mobile: 1 },
  { name: 'Example Cloud Hosting', asn: 64651, city: 'Ashburn', region: 'Virginia', country: 'US', weight: 2 },
  { name: 'Example Telekom', asn: 64661, city: 'Berlin', region: 'Berlin', country: 'DE', weight: 1 },
];

const SECTIONS: Record<string, Array<[string, string]>> = {
  '/': [
    ['top', 'Security your board can understand'],
    ['services', 'What we do'],
    ['proof', 'Districts we protect'],
    ['packages', 'Packages'],
    ['contact', 'Talk to an engineer'],
  ],
  '/services/penetration-testing': [
    ['top', 'Penetration testing'],
    ['scope', 'What we test'],
    ['report', 'The report you get'],
    ['pricing', 'Pricing'],
    ['faq', 'Questions'],
  ],
  '/services/phishing-training': [
    ['top', 'Phishing training'],
    ['how', 'How it works'],
    ['results', 'Results'],
  ],
  '/packages': [
    ['top', 'Packages'],
    ['compare', 'Compare plans'],
    ['addons', 'Add-ons'],
    ['faq', 'Questions'],
  ],
  '/scan': [
    ['top', 'Free security scan'],
    ['how', 'What we check'],
  ],
};

const SERVICES = ['/services/penetration-testing', '/services/phishing-training', '/services/managed-it', '/services/incident-response'];

/** Deterministic pseudo-random numbers so every demo looks the same. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function seedAnalyticsDemo(db: Db, now = Date.now()): Promise<void> {
  await createSite(db, {
    id: DEMO_SITE,
    name: 'Northfield Security',
    hosts: ['northfield.example', 'www.northfield.example', 'demo.northfield.example'],
    settings: {
      goals: 'contact_sent:Contact forms sent,booking_started:Assessment booked',
      timezone: 'America/New_York',
      home_countries: 'US',
      brand_logo: LOGO,
      brand_accent: '#3fc1a5',
      brand_accent_2: '#f2c14e',
      page_groups: [
        { label: 'Services', match: '/services/*' },
        { label: 'Stories', match: '/stories/*' },
        { label: 'Scanner', match: '/scan' },
      ],
      labels: { 'event:scan_lookup': 'Security scan', 'value:board_brief': 'Board brief', 'value:quote': 'Quote request', 'page:/scan': 'Free scan' },
      funnels: [
        {
          name: 'Services to contact',
          steps: [
            { label: 'Read a service', page: '/services/*' },
            { label: 'Opened packages', page: '/packages' },
            { label: 'Sent the contact form', event: 'contact_sent' },
          ],
        },
      ],
    },
  });

  const r = rng(20261209);
  const pick = <T>(list: T[]): T => list[Math.floor(r() * list.length)]!;
  const weighted = <T extends { weight: number }>(list: T[]): T => {
    let x = r() * list.reduce((n, o) => n + o.weight, 0);
    for (const o of list) if ((x -= o.weight) <= 0) return o;
    return list[list.length - 1]!;
  };
  const DAY = 86_400_000;
  let n = 0;
  const orgVids = new Map<string, string>();

  for (let d = 59; d >= 0; d--) {
    const dayStart = now - d * DAY - ((now - d * DAY) % DAY);
    const weekday = new Date(dayStart).getUTCDay();
    const base = weekday === 0 || weekday === 6 ? 9 : 22;
    const count = Math.round(base * (0.7 + r() * 0.6) * (d < 14 ? 1.25 : 1));
    for (let i = 0; i < count; i++) {
      n++;
      const org = weighted(ORGS);
      const institutional = /School|District|Education|Township|Borough|County|College|Dental|Logistics/.test(org.name);
      const hour = 12 + Math.floor(r() * 11); // 8:00-19:00 Eastern in UTC
      let start = dayStart + hour * 3_600_000 + Math.floor(r() * 3_600_000);
      if (d === 0 && start > now - 60_000) start = now - Math.floor(r() * 6 * 3_600_000) - 60_000;
      const mobile = org.mobile ? true : !institutional && r() < 0.35;
      const ua = mobile ? (r() < 0.6 ? UA.iphone : UA.android) : institutional && r() < 0.3 ? UA.chromebook : r() < 0.5 ? UA.mac : UA.win;
      const isBot = org.name === 'Example Cloud Hosting' ? r() < 0.6 : r() < 0.03;

      // Source.
      const sr = r();
      let referrer: string | null = null;
      let query = '';
      if (sr < 0.34) referrer = r() < 0.85 ? 'https://www.google.com/' : 'https://www.bing.com/';
      else if (sr < 0.46) query = `?utm_source=newsletter&utm_medium=email&utm_campaign=${d < 30 ? 'winter-checkup' : 'fall-briefing'}`;
      else if (sr < 0.54) referrer = 'https://www.linkedin.com/';
      else if (sr < 0.6) referrer = 'https://partner.example/resources';
      else if (sr < 0.63) query = '?utm_source=district-conference&utm_medium=qr&utm_campaign=booth';

      // Path through the site.
      const interested = institutional ? 0.75 : 0.4;
      const pages: SyntheticPage[] = [];
      let at = 0;
      const add = (path: string, active: number, spa = true) => {
        const sec = SECTIONS[path];
        let sections: SyntheticPage['sections'];
        if (sec) {
          // Readers drop off down the page; the pricing section loses many on the service page.
          let keep = 1;
          sections = [];
          for (const [key, label] of sec) {
            if (r() > keep) break;
            sections.push([key, Math.max(1, Math.round((active / sec.length) * (0.5 + r()))), label]);
            keep *= key === 'pricing' ? 0.45 : 0.82;
          }
        }
        pages.push({ path, at, active, scroll: Math.min(100, Math.round(20 + r() * 85)), spa: pages.length > 0 && spa, sections });
        at += active + 2 + Math.floor(r() * 10);
      };
      const landing = r() < 0.6 ? '/' : r() < 0.6 ? pick(SERVICES) : pick(['/packages', '/scan', '/stories/district-rebuild', '/about']);
      const quick = r() < 0.38;
      add(landing, quick ? Math.floor(r() * 4) : 6 + Math.floor(r() * 40));
      const events: NonNullable<SyntheticVisit['events']> = [];
      let converted = false;
      if (!quick && r() < interested) {
        const svc = pick(SERVICES);
        if (svc !== landing) add(svc, 20 + Math.floor(r() * 150));
        if (r() < 0.45) add('/packages', 8 + Math.floor(r() * 50));
        if (r() < 0.3) {
          add('/scan', 10 + Math.floor(r() * 30));
          events.push({ at: at - 5, type: 'scan_lookup', data: { domain: `${org.name.split(' ')[0]!.toLowerCase()}.example`, grade: pick(['A', 'B', 'C', 'C', 'D', 'F']), outcome: pick(['report_viewed', 'report_viewed', 'board_brief']) }, server: true });
        }
        if (r() < (institutional ? 0.35 : 0.12)) {
          add('/contact', 20 + Math.floor(r() * 60));
          events.push({ at: at - 40, type: 'form_start', data: { form: 'contact', engaged_ms: Math.floor(r() * 90_000) } });
          if (r() < 0.25) events.push({ at: at - 30, type: 'form_invalid', data: { form: 'contact', field: 'email' } });
          if (r() < 0.6) {
            events.push({ at: at - 20, type: 'form_submit', data: { form: 'contact' } });
            events.push({ at: at - 15, type: 'contact_sent', data: { topic: pick(['quote', 'security_review', 'board_brief']) }, server: true });
            converted = true;
          }
        }
        if (!converted && r() < 0.05) {
          events.push({ at: at - 3, type: 'click_link', data: { host: 'tel', path: '+15555550142' } });
          converted = true;
        }
        if (r() < 0.12) events.push({ at: at - 4, type: 'click_target', data: { target: 'book-assessment', group: 'cta', label: 'Book a free assessment' } });
        if (r() < 0.2) events.push({ at: at - 7, type: 'click_target', data: { label: pick(['See packages', 'Compare plans', 'Download the board brief']) } });
        if (r() < 0.06) events.push({ at: at - 2, type: 'booking_started', data: { slot: 'next week' } });
        if (r() < 0.08) events.push({ at: at - 1, type: 'click_link', data: { host: 'partner.example', path: '/grants', label: 'State security grants' } });
        if (r() < 0.1) {
          events.push({ at: at - 6, type: 'chat_click', data: {} });
          if (r() < 0.85) events.push({ at: at - 5, type: 'chat_ready', data: {} });
          else events.push({ at: at - 5, type: 'chat_fail', data: { reason: 'timeout' } });
          if (r() < 0.4) events.push({ at: at - 4, type: 'chat_start', data: {} });
        }
      } else if (!quick && r() < 0.3) add('/about', 5 + Math.floor(r() * 30));

      // Quality signals.
      if (r() < 0.7) events.push({ at: 3, type: 'web_vitals', data: { lcp: Math.round((mobile ? 2300 : 1300) + r() * (mobile ? 2600 : 1400)), inp: Math.round(60 + r() * (mobile ? 380 : 180)), cls: Math.round(r() * (landing === '/packages' ? 30 : 8)) / 100, fcp: Math.round(700 + r() * 1500), ttfb: Math.round(120 + r() * 600), path: landing } });
      if (r() < 0.02) events.push({ at: 4, type: 'js_error', data: { message: "TypeError: Cannot read properties of undefined (reading 'plans')", source: '/_next/static/chunks/packages.js', line: 1 } });
      if (r() < 0.015) events.push({ at: 2, type: 'not_found', data: { path: '/services/soc', referrer: 'internal' } });
      if (r() < 0.01) events.push({ at: 2, type: 'not_found', data: { path: '/wp-login.php', referrer: 'oldsite.example' } });

      // People from institutional networks come back; home networks rarely.
      const key = `${org.name}:${institutional ? 'x' : n}`;
      const vid = institutional && orgVids.has(key) && r() < 0.6 ? orgVids.get(key)! : `nf-v-${n}`;
      orgVids.set(key, vid);
      if (!pages.length) continue;
      await writeVisit(db, DEMO_SITE, {
        sid: `nf-s-${String(n).padStart(5, '0')}`,
        vid,
        start: new Date(start),
        host: r() < 0.94 ? 'northfield.example' : 'demo.northfield.example',
        landing: `${landing}${query}`,
        referrer,
        ua: isBot ? UA.bot : ua,
        screen: mobile ? pick(['390x844', '412x915', '375x667']) : pick(['1512x982', '1920x1080', '1366x768', '2560x1440']),
        geo: { city: org.city, region: org.region, country: org.country, lat: COORDS[org.city]?.[0] ?? null, lon: COORDS[org.city]?.[1] ?? null },
        org: org.name,
        asn: org.asn,
        isBot,
        botReasons: 'bot user agent',
        staff: org.name === 'Harbor Logistics Inc' && r() < 0.3,
        cookieless: true,
        spaViews: true,
        pages: isBot ? pages.slice(0, 1).map((p) => ({ ...p, active: undefined, sections: undefined })) : pages,
        events: isBot ? [] : events,
      });
    }
  }

  // A few people on the site right now, for the Live view.
  const live: Array<[number, Org, string[]]> = [
    [4, ORGS[0]!, ['/', '/services/penetration-testing', '/packages']],
    [9, ORGS[9]!, ['/scan']],
    [17, ORGS[3]!, ['/', '/contact']],
  ];
  for (const [minutes, org, path] of live) {
    n++;
    await writeVisit(db, DEMO_SITE, {
      sid: `nf-live-${n}`,
      vid: `nf-live-v-${n}`,
      start: new Date(now - minutes * 60_000),
      host: 'northfield.example',
      referrer: 'https://www.google.com/',
      geo: { city: org.city, region: org.region, country: org.country, lat: COORDS[org.city]?.[0] ?? null, lon: COORDS[org.city]?.[1] ?? null },
      org: org.name,
      asn: org.asn,
      cookieless: true,
      spaViews: true,
      pages: path.map((p, i) => ({ path: p, at: i * 40, active: 30, spa: i > 0, sections: SECTIONS[p]?.slice(0, 3).map(([k, l]) => [k, 10, l] as [string, number, string]) })),
      events: [{ at: 20, type: 'click_target', data: { label: 'See packages' } }],
    });
  }

  // A scan the backend logged without a matching visit (the visitor's tracker was blocked).
  await db.query(
    `INSERT INTO events (sid, vid, ts, type, data, site_id, source, net_org, net_asn)
     VALUES (NULL, NULL, $1, 'scan_lookup', '{"domain":"lakeside.example","grade":"D","outcome":"report_viewed"}'::jsonb, $2, 'server', 'Borough of Lakeside', 64612)`,
    [new Date(now - 5 * 3_600_000).toISOString(), DEMO_SITE],
  );
}
