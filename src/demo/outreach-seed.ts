import type { Db } from '../server/db.js';
import { upsertSends, type SendInput } from '../server/outreach/sends.js';
import { makeDisplayName } from '../server/names.js';
import { createSite } from '../server/sites.js';

/**
 * Demo outreach: an invented security company ("Northwind Security") emailing invented
 * school districts, towns and businesses. Every name, domain (.example) and network
 * (private-use ASNs 64512-65534) below is made up. Consumer networks use real ISP names
 * only so the Accounts view can show that they are left out.
 */

export const DEMO_OUTREACH_SITE = 'northwind';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const UA_PHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

/** Deterministic pseudo-random numbers (mulberry32). */
function rng(seed: number) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOWNS = [
  'Brindle', 'Ostry', 'Harlow', 'Kestrel', 'Wexley', 'Tarrow', 'Fernbrook', 'Penmoor', 'Ashgrove', 'Marrow', 'Quillon', 'Dunmore',
  'Calder', 'Merrow', 'Halden', 'Thistle', 'Larkspur', 'Corbin', 'Elmshaw', 'Redfern', 'Saltmarsh', 'Vantor', 'Whitcombe', 'Yarrow',
  'Brackley', 'Copperfield', 'Druid Hills', 'Fallow', 'Glenhurst', 'Ivydale',
];
const FIRST = ['Avery', 'Rowan', 'Sam', 'Jamie', 'Morgan', 'Dana', 'Casey', 'Riley', 'Lee', 'Pat', 'Jo', 'Kim', 'Quinn', 'Reese', 'Drew', 'Sky', 'Taylor', 'Jordan', 'Alex', 'Robin'];
const LAST = ['Quinn', 'Pike', 'Ortiz', 'Reyes', 'Lee', 'Quill', 'Holt', 'Fenn', 'Marsh', 'Dorn', 'Arden', 'Vale', 'Okafor', 'Novak', 'Brandt', 'Sato', 'Lindqvist', 'Moreau', 'Haddad', 'Kowal'];
const COUNTIES = ['Ashby', 'Brookline', 'Calloway', 'Dunford', 'Eastmere', 'Fairhaven', 'Glenrock'];

type DemoSend = SendInput & { town: string; key: string };

function buildSends(now: number): DemoSend[] {
  const rand = rng(7);
  const days = (d: number) => new Date(now - d * 86_400_000);
  const out: DemoSend[] = [];
  const plan: Array<{ campaign: string; arms: string[]; segment: string; org: (t: string) => string; title: string; page: string }> = [
    { campaign: 'dec-k12', arms: ['K12-A-Dollar', 'K12-B-Signal'], segment: 'school', org: (t) => `${t} Valley Regional Schools`, title: 'Business Administrator', page: '/k12-offer' },
    { campaign: 'dec-towns', arms: ['TOWN-A-Pilot', 'TOWN-B-Checklist'], segment: 'town', org: (t) => `Township of ${t}`, title: 'Municipal Clerk', page: '/towns-offer' },
    { campaign: 'dec-biz', arms: ['SMB-A-Email'], segment: 'business', org: (t) => `${t} Dental Group`, title: 'Practice Manager', page: '/' },
  ];
  const senders = ['alex@northwind-mail.example', 'sam@northwind-mail.example', 'alex@northwindsec.example'];
  let n = 0;
  for (const c of plan) {
    for (let i = 0; i < 30; i++) {
      n++;
      const town = TOWNS[(i + c.campaign.length * 3) % TOWNS.length]!;
      const first = FIRST[n % FIRST.length]!;
      const last = LAST[(n * 7 + Math.floor(n / FIRST.length) * 3) % LAST.length]!;
      const org = c.org(town);
      const domain = `${town.toLowerCase().replace(/\s+/g, '')}${c.segment === 'school' ? '-sd' : c.segment === 'town' ? 'twp' : 'dental'}.example`;
      const arm = c.arms[i % c.arms.length]!;
      const sentDaysAgo = 3 + (i % 10);
      const planned = days(sentDaysAgo);
      // About one in eight is still only planned (no sent time): it counts nowhere until confirmed.
      const confirmed = i % 8 !== 7;
      const outcomes: SendInput['outcomes'] = {};
      if (confirmed && i === 5) outcomes.bounced = true;
      let stage = confirmed ? 'Sent' : 'Drafted';
      if (confirmed && i === 3) stage = 'Door 2';
      if (confirmed && i === 9) stage = 'Door 1';
      if (confirmed && i === 12) stage = 'Call booked';
      if (confirmed && i === 17) stage = 'Replied';
      if (confirmed && i === 21) stage = 'Opt-out';
      if (confirmed && i === 25) stage = 'Not interested';
      out.push({
        key: `${c.campaign}:${i}`,
        town,
        email: `${first.toLowerCase()}.${last.toLowerCase()}@${domain}`,
        name: `${first} ${last}`,
        title: c.title,
        org,
        county: COUNTIES[i % COUNTIES.length]!,
        segment: c.segment,
        towns: c.segment === 'business' ? [town] : [],
        campaign: c.campaign,
        arm,
        sender: senders[(i + (c.segment === 'business' ? 2 : 0)) % (c.segment === 'business' ? 3 : 2)]!,
        order: String(i + 1),
        planned,
        sent: confirmed ? new Date(planned.getTime() + Math.round(rand() * 40) * 60_000) : null,
        stage,
        outcomes,
        page: c.page,
      });
    }
  }
  // A second contact at one company: a visit from that company's network fits both equally.
  const twin = out.find((s) => s.key === 'dec-biz:13')!;
  out.push({ ...twin, key: 'dec-biz:twin', email: twin.email.replace(/^[^@]+/, 'office.manager'), name: 'Reese Okafor', title: 'Office Manager', order: '31' });
  return out;
}

type SessionSpec = {
  hoursAgo: number;
  org?: string;
  city?: string;
  region?: string;
  link?: string | null;
  pages: string[];
  active: number;
  phone?: boolean;
  form?: 'start' | 'submit';
  chat?: boolean;
  optout?: boolean;
  contact?: boolean;
  bot?: boolean;
  staff?: boolean;
};

export async function seedDemoOutreach(db: Db, now = Date.now()): Promise<void> {
  await createSite(db, {
    id: DEMO_OUTREACH_SITE,
    name: 'Northwind Security',
    hosts: ['northwind.example'],
    settings: {
      link_params: 'o',
      sender_check_page: '/contacted',
      intent_pages: '/pricing=15,/procurement=15,/contact=10,/scan=10,/services/*=5',
      campaign_pages: '/k12-offer,/towns-offer,/contacted,/scan,/pricing,/procurement',
      own_domains: 'northwind.example,northwindsec.example,northwind-mail.example',
      home_region: 'US:NJ|New Jersey',
      brand_accent: '#5aa9e6',
      timezone: 'America/New_York',
    },
  });
  const sends = buildSends(now);
  const result = await upsertSends(db, DEMO_OUTREACH_SITE, `${new Date(now).toISOString().slice(0, 10)}-wave1-demo`, sends, { outcomes: 'sticky' });
  const linkOf = new Map(sends.map((s, i) => [s.key, result.links[i]!.token]));
  const send = (key: string) => sends.find((s) => s.key === key)!;
  const rand = rng(11);

  const sessions: SessionSpec[] = [];
  // Tracked-link visits: each confirmed send in a few arms opens its link, some come back.
  for (const [i, s] of sends.entries()) {
    if (!s.sent || s.outcomes?.bounced) continue;
    const roll = rand();
    if (roll > 0.42) continue;
    const page = s.page ?? '/';
    const recent = i % 9 === 0 ? 0.3 + rand() * 0.5 : i % 5 === 0 ? 2 + rand() * 18 : 24 + rand() * 200;
    const deep = rand();
    const pages = [page, ...(deep > 0.4 ? ['/pricing'] : []), ...(deep > 0.65 ? ['/services/assessment'] : []), ...(deep > 0.8 ? ['/contact'] : [])];
    sessions.push({
      hoursAgo: recent, link: linkOf.get(s.key)!, city: s.town, region: 'NJ', org: i % 3 ? 'AS7922 Comcast Cable Communications, LLC' : `AS6${4600 + i} ${s.org}`,
      pages, active: 20 + Math.round(rand() * 400), phone: deep > 0.85, form: deep > 0.8 ? 'submit' : deep > 0.7 ? 'start' : undefined,
      chat: deep > 0.92,
    });
    if (rand() > 0.6) {
      sessions.push({ hoursAgo: Math.max(0.1, recent - 20 - rand() * 30), city: s.town, region: 'NJ', org: 'AS7922 Comcast Cable Communications, LLC', link: linkOf.get(s.key)!, pages: [page, '/contacted'], active: 40 });
    }
  }
  // A planned send (no sent time yet) whose link was used: credited as an inferred send.
  const inferred = sends.find((s) => !s.sent && s.campaign === 'dec-k12')!;
  sessions.push({ hoursAgo: 4, link: linkOf.get(inferred.key)!, city: inferred.town, region: 'NJ', org: 'AS7922 Comcast Cable Communications, LLC', pages: [inferred.page ?? '/', '/pricing'], active: 150 });
  // Token-less visits matched by organization network: a town's own network on the offer page.
  for (const key of ['dec-towns:2', 'dec-towns:8', 'dec-k12:4', 'dec-k12:14', 'dec-towns:16']) {
    const s = send(key);
    sessions.push({ hoursAgo: 5 + rand() * 60, org: `AS6${5000 + key.length * 7 + Number(key.split(':')[1])} ${s.org}`, city: s.town, region: 'NJ', pages: [s.page ?? '/', '/pricing', '/procurement'], active: 260 });
  }
  // A forwarded link: the same token from two cities, one outside the home region.
  const fwd = send('dec-k12:6');
  sessions.push({ hoursAgo: 30, link: linkOf.get('dec-k12:6')!, city: fwd.town, region: 'NJ', org: 'AS701 Verizon Business', pages: ['/k12-offer'], active: 60 });
  sessions.push({ hoursAgo: 26, link: linkOf.get('dec-k12:6')!, city: 'Albany', region: 'NY', org: 'AS7922 Comcast Cable Communications, LLC', pages: ['/k12-offer', '/pricing'], active: 120 });
  // Ambiguous: the network of a company with two contacts fits both equally.
  sessions.push({ hoursAgo: 9, city: 'Princeton', region: 'NJ', org: `AS65555 ${send('dec-biz:13').org}`, pages: ['/', '/pricing'], active: 90 });
  // Unconfirmed: the network of a prospect whose send is only planned.
  const planned = sends.find((s) => !s.sent && s.campaign === 'dec-towns')!;
  sessions.push({ hoursAgo: 14, org: `AS65400 ${planned.org}`, city: planned.town, region: 'NJ', pages: ['/towns-offer'], active: 45 });
  // Sender checks from networks with no prospect, and one "no thanks".
  sessions.push({ hoursAgo: 0.4, org: 'AS21928 T-Mobile USA, Inc.', city: 'Newark', region: 'NJ', pages: ['/contacted'], active: 25 });
  sessions.push({ hoursAgo: 3, org: 'AS6128 Cablevision Systems Corp.', city: 'Edison', region: 'NJ', pages: ['/contacted'], active: 18, optout: true });
  // Target organizations with no prospect (Accounts) and other business networks.
  sessions.push({ hoursAgo: 0.7, org: 'AS64720 Granger County Library', city: 'Granger', region: 'NJ', pages: ['/', '/services/assessment', '/pricing'], active: 300 });
  sessions.push({ hoursAgo: 20, org: 'AS64721 Pellham Fire District', city: 'Pellham', region: 'NJ', pages: ['/', '/scan'], active: 150 });
  sessions.push({ hoursAgo: 50, org: 'AS64722 Calder Regional Health', city: 'Calder', region: 'NJ', pages: ['/', '/about', '/pricing'], active: 200, contact: true });
  sessions.push({ hoursAgo: 70, org: 'AS64723 Saltmarsh University', city: 'Saltmarsh', region: 'NJ', pages: ['/', '/about'], active: 80 });
  // Consumer and cloud networks: counted by type, never listed as accounts.
  for (let i = 0; i < 24; i++) {
    sessions.push({
      hoursAgo: 1 + rand() * 300,
      org: ['AS7922 Comcast Cable Communications, LLC', 'AS701 Verizon Business', 'AS21928 T-Mobile USA, Inc.', 'AS16509 Amazon.com, Inc.'][i % 4],
      city: ['Princeton', 'Trenton', 'Camden', 'Hoboken'][i % 4], region: 'NJ', pages: ['/', ...(i % 3 ? ['/about'] : [])], active: 15 + i * 4,
    });
  }
  // Bots and team traffic carrying a token: stored, never counted.
  sessions.push({ hoursAgo: 2, link: linkOf.get('dec-biz:1')!, org: 'AS8075 Microsoft Corporation', pages: ['/'], active: 0, bot: true });
  sessions.push({ hoursAgo: 1, link: linkOf.get('dec-biz:2')!, org: 'AS64999 Northwind Security', city: 'Princeton', region: 'NJ', pages: ['/', '/pricing'], active: 200, staff: true });

  for (const [i, sp] of sessions.entries()) {
    const sid = `nw-session-${String(i + 1).padStart(3, '0')}`;
    const vid = `nw-visitor-${String(i + 1).padStart(3, '0')}`;
    const started = new Date(now - sp.hoursAgo * 3_600_000);
    const net = `nh_demo_${(i * 2654435761) % 100000}`;
    const geo = { city: sp.city ?? null, region: sp.region ?? null, country: 'US' };
    const phone = i % 6 === 0;
    await db.query(`INSERT INTO visitors (vid, display_name, first_seen_at, last_seen_at, cookieless, site_id) VALUES ($1, $2, $3, $3, true, $4)`, [
      vid, makeDisplayName(vid), started, DEMO_OUTREACH_SITE,
    ]);
    const duration = sp.active + 20;
    await db.query(
      `INSERT INTO sessions (sid, vid, started_at, ended_at, user_agent, page, is_mobile, geo, ipinfo, device, is_bot, bot_score,
                             active_seconds, idle_seconds, session_seconds, pages, ref_tag, link_id, cookieless, site_id, net_hash, staff)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13, 20, $14, $15::jsonb, $16, $16, true, $17, $18, $19)`,
      [
        sid, vid, started, new Date(started.getTime() + duration * 1000), sp.bot ? 'Mozilla/5.0 (compatible; Microsoft-Safelinks)' : phone ? UA_PHONE : UA,
        sp.pages[0], phone, JSON.stringify(geo), JSON.stringify({ ...geo, org: sp.org ?? null }),
        JSON.stringify({ type: phone ? 'mobile' : 'desktop', browser: phone ? 'Safari' : 'Chrome', os: phone ? 'iOS' : 'macOS' }),
        sp.bot === true, sp.bot ? 80 : 0, sp.active, duration, JSON.stringify(sp.pages), sp.link ?? null, DEMO_OUTREACH_SITE, net, sp.staff === true,
      ],
    );
    await db.query(
      `INSERT INTO session_pages (sid, pvid, seq, started_at, page, summary, site_id) VALUES ($1, 'p1', 1, $2, $3, $4::jsonb, $5)`,
      [sid, started, sp.pages[0], JSON.stringify({ active_seconds: sp.active, idle_seconds: 20, session_seconds: duration, interactions: sp.pages.length * 2 }), DEMO_OUTREACH_SITE],
    );
    const step = Math.max(5, Math.round(sp.active / (sp.pages.length + 1)));
    const events: Array<[number, string, Record<string, unknown>, string]> = sp.pages.map((p, k) => [k * step, k ? 'pageview' : 'visit', { path: p }, 'browser']);
    const lastPage = sp.pages[sp.pages.length - 1]!;
    const tEnd = sp.pages.length * step;
    if (sp.phone) events.push([tEnd, 'click_link', { host: 'tel', path: '+15555550100' }, 'browser']);
    if (sp.form) events.push([tEnd + 2, 'form_start', {}, 'browser']);
    if (sp.form === 'submit') events.push([tEnd + 40, 'form_submit', {}, 'browser'], [tEnd + 42, 'contact', { form: 'assessment' }, 'server']);
    if (sp.contact) events.push([tEnd + 30, 'contact', { form: 'general' }, 'server']);
    if (sp.chat) events.push([tEnd + 5, 'chat', { event: 'open' }, 'browser'], [tEnd + 9, 'chat', { event: 'start' }, 'browser']);
    if (sp.optout) events.push([tEnd, 'click_target', { target: 'No thanks' }, 'browser']);
    for (const [k, [offset, type, data, source]] of events.entries()) {
      await db.query(
        `INSERT INTO events (sid, vid, ts, type, seq, data, site_id, page, staff, source) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
        [sid, vid, new Date(started.getTime() + offset * 1000), type, k, JSON.stringify(data), DEMO_OUTREACH_SITE, type === 'visit' || type === 'pageview' ? data.path : lastPage, sp.staff === true, source],
      );
    }
    await db.query(`UPDATE sessions SET event_count = $2 WHERE sid = $1`, [sid, events.length]);
  }

  // Scans of prospects' own domains, from the backend (no session), after the send.
  for (const [k, key] of ['dec-k12:1', 'dec-towns:11', 'dec-biz:4'].entries()) {
    const s = send(key);
    const domain = s.email.split('@')[1]!;
    await db.query(
      `INSERT INTO events (sid, vid, ts, type, data, site_id, page, net_hash, source) VALUES (NULL, NULL, $1, 'lookup', $2::jsonb, $3, '/scan', $4, 'server')`,
      [new Date(now - (k === 0 ? 0.5 : 10 + k * 15) * 3_600_000), JSON.stringify({ domain: `mail.${domain}`, org: s.org, outcome: 'report_ready' }), DEMO_OUTREACH_SITE, `nh_scan_${k}`],
    );
  }
}
