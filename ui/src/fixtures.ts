/**
 * Synthetic API responses for local work without a Dossier instance (`?fixtures=1`), the
 * stress set (`?fixtures=worst`) and the empty state (`?fixtures=empty`). Every organization,
 * person, email and network here is invented. Never paste real data into this file: the repo is public.
 */
import type { CampaignsData, ContentData, InboxData, InboxItem, OverviewData, ProspectRow, QualityData, Send, SendAnalytics, Story, VisitsData } from './lib/types';

type Mode = 'demo' | 'worst' | 'empty';
const DAY = 86_400_000;
const NOW = Date.now();
const iso = (t: number) => new Date(t).toISOString();
const daysAgo = (d: number, h = 10) => {
  const x = new Date(NOW - d * DAY);
  x.setHours(h, 5, 0, 0);
  return x.getTime();
};

let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;

const ORGS = [
  'Maple Hollow School District', 'Township of Fernbrook', 'Cedar Glen Regional Schools', 'Borough of Larkspur', 'Quill Ridge Board of Education',
  'Harrow Valley Public Schools', 'Township of Westmarch', 'Brindle Creek School District', 'Ashford Commons Library', 'Borough of Pell Harbor',
  'Northvale Regional High School', 'Township of Kessick', 'Orchard Point Schools', 'Wrenfield Board of Education', 'Juniper Lake Township',
  'Calder Bay Public Schools', 'Hollins & Meyer LLP', 'Tidewater Dental Group', 'Borough of Sutter Mills', 'Fallbrook Charter School',
  'Rowan Heights School District', 'Township of Glassmoor', 'Briar Hill Regional', 'Stonegate Borough', 'Elm Crossing Schools',
  'Pinebrook Municipal Utilities', 'Township of Halden', 'Lindell Park Schools', 'Grayson & Vale CPAs', 'Merrow Township',
];
const FIRST = ['Dana', 'Marcus', 'Priya', 'Tom', 'Elena', 'Jordan', 'Grace', 'Victor', 'Alana', 'Sam', 'Rita', 'Owen', 'Nadia', 'Leo', 'Hannah'];
const LAST = ['Okafor', 'Lindqvist', 'Brenner', 'Castillo', 'Abernathy', 'Whitlow', 'Sato', 'Delacroix', 'Fenwick', 'Ruiz', 'Marsh', 'Ibsen'];
const TITLES = ['Business Administrator', 'Director of Technology', 'Superintendent', 'Township Administrator', 'IT Coordinator', 'Municipal Clerk', 'Managing Partner'];
const COUNTIES = ['Alder', 'Birchwood', 'Calder', 'Dunmore', 'Easton', 'Fairhaven'];
const ARMS = ['PITCH-A-Cost', 'PITCH-B-LiveCheck', 'PITCH-C-Insurance'];

function build(mode: Mode) {
  seed = mode === 'worst' ? 11 : 7;
  if (mode === 'empty') return { sends: [] as Send[], sig: [] as SendAnalytics[], prospects: [] as ProspectRow[], inbox: [] as InboxItem[] };
  const n = mode === 'worst' ? 200 : 48;
  const sends: Send[] = [];
  const sig: SendAnalytics[] = [];
  const prospects: ProspectRow[] = [];
  for (let i = 0; i < n; i++) {
    let org = ORGS[i % ORGS.length]!;
    if (mode === 'worst' && i === 0) org = 'The Consolidated Regional Board of Education of the Greater Northwestern Highlands and Lakes Region Joint Services Commission';
    if (mode === 'worst' && i === 1) org = 'Ñandú Schools 学校 مدرسة';
    const first = mode === 'worst' && i === 2 ? 'Bartholomew-Maximilian' : pick(FIRST);
    const last = mode === 'worst' && i === 2 ? 'Featherstonehaugh-Cholmondeley' : pick(LAST);
    // Demo: two waves. Worst: a new wave every day for two weeks (the scale problem).
    const waveNo = mode === 'worst' ? 1 + Math.floor((i / n) * 14) : i < n * 0.6 ? 1 : 2;
    const waveDay = mode === 'worst' ? 15 - waveNo : waveNo === 1 ? 8 : 1;
    const wave = `Wave ${waveNo} (${new Date(NOW - waveDay * DAY).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })})`;
    const arm = i % 17 === 16 ? 'RFP-SPEC-REQUEST' : ARMS[i % ARMS.length]!;
    const sentDay = waveDay;
    const planned = i >= n * 0.85;
    const email = mode === 'worst' && i === 3 ? 'averyveryveryverylongaddress.with.many.dots@subdomain.department.example-district.k12.example' : `${first.toLowerCase()}.${last.toLowerCase()}${i}@${org.toLowerCase().replace(/[^a-z]+/g, '').slice(0, 14)}.example`;
    const replied = i === 4 || i === 19;
    const door2 = i === 4;
    const call = i === 19;
    const s: Send = {
      id: 1000 + i,
      campaign: wave,
      arm,
      link_id: null,
      manifest: 'attio:outreach',
      email,
      name: mode === 'worst' && i === 5 ? null : `${first} ${last}`,
      title: mode === 'worst' && i === 5 ? null : pick(TITLES),
      org: mode === 'worst' && i === 6 ? null : org,
      county: pick(COUNTIES),
      segment: null,
      sender: 'alex@example-co.example',
      planned_at: iso(planned ? NOW + (i % 3) * DAY : daysAgo(sentDay, 9)),
      sent_at: planned ? null : iso(daysAgo(sentDay, 9 + (i % 3))),
      bounced: i === 7,
      replied,
      reply_type: replied ? 'positive' : '',
      call_booked: call,
      notes: i === 4 ? 'Asked for the free check for their two buildings. Prefers mornings.' : i === 9 ? 'Contract with current MSP ends in June.' : null,
      door1: false,
      door2,
      opted_out: i === 8,
      excluded: i === 10,
      stage: door2 ? 'Door 2 (wants free check)' : call ? 'Call booked' : i === 7 ? 'Bounced' : planned ? 'Drafted' : 'Sent',
      hook: i % 5 === 0 ? 'District site redirects to an expired domain; flagged in the scan' : null,
      external_id: null,
      next_step: i === 4 ? 'Authorization form sent' : i === 19 ? 'Send the scan report before the call' : i === 13 ? 'Send the pricing sheet they asked for' : null,
      waiting_on: i === 4 ? 'Prospect' : i === 19 || i === 13 ? 'Us' : null,
      waiting_since: i === 4 || i === 19 || i === 13 ? iso(NOW - DAY) : null,
    };
    sends.push(s);
    const visited = !planned && (i % 4 === 1 || i === 4 || i === 12 || i === 13 || i === 22);
    const lastVisit = visited ? Math.min(NOW - 3600_000 * (1 + (i % 7)), daysAgo((i % 5) * 0.6, 8 + (i % 9))) : null;
    const scanned = i === 22;
    sig.push({
      send_id: s.id,
      email,
      campaign: wave,
      arm,
      link: null,
      visits: visited ? 1 + (i % 3) : 0,
      last_visit: lastVisit ? iso(lastVisit) : null,
      engaged_seconds: visited ? 20 + ((i * 37) % 300) : 0,
      lead_score: visited ? 10 + ((i * 13) % 60) : 0,
      hot: visited && i % 2 === 0,
      checked_our_email: i === 13,
      scanned_own_domain: scanned,
      link_opened: false,
      match_confidence: visited ? 0.8 : null,
      send_status: planned ? 'planned' : 'sent',
      sent_at_inferred: null,
    });
    if (visited && i % 4 === 1) {
      prospects.push({
        pid: email,
        name: s.name,
        title: s.title,
        org: s.org,
        email,
        campaign: wave,
        arm,
        confidence: i % 8 === 1 ? 0.72 : 1,
        reasons: ['network matches district', 'town matches'],
        link_opened: false,
        sender_check: false,
        score: 15 + ((i * 13) % 60),
        visits: 1 + (i % 3),
        days: 1 + (i % 2),
        views: 2 + (i % 5),
        engaged: 20 + ((i * 37) % 300),
        conv: [],
        first: iso(lastVisit! - DAY),
        last: iso(lastVisit!),
        last_text: pick(['Packages', 'Scan', 'About', 'Services: managed security']),
        hot: true,
        now: false,
      });
    }
  }
  const inbox: InboxItem[] = [
    {
      key: 'm:1', kind: 'form', at: iso(NOW - 2.5 * 3600_000), first_at: iso(NOW - 2.5 * 3600_000), topic_label: 'Free assessment', subject: 'Assessment for our office',
      name: 'Rachel Imbert', email: 'rimbert@hollinsmeyer.example', org: 'Hollins & Meyer LLP', phone: '(555) 010-2231',
      preview: 'We are a 14-person firm and our insurer just asked about MFA and backups. Could you take a look at what we have?', delivery: 'sent', staff: false, page: '/assessment', host: 'www.example.com', network_org: null, place: 'Alder Falls, EX', messages: 1, joined: true, new: true,
    },
    {
      key: 't:2', kind: 'chat', at: iso(NOW - 26 * 3600_000), first_at: iso(NOW - 26 * 3600_000), topic_label: null, subject: null, name: null, email: null, org: null, phone: null,
      preview: 'Do you work with districts under 1,000 students?', delivery: null, staff: false, page: '/services', host: 'www.example.com', network_org: 'Example Regional Network', place: 'EX', messages: 3, joined: true, new: false,
    },
    {
      key: 'm:3', kind: 'form', at: iso(NOW - 5 * DAY), first_at: iso(NOW - 5 * DAY), topic_label: 'Contact', subject: null, name: 'QA test', email: 'qa@example-co.example', org: null, phone: null,
      preview: 'Team test, please ignore.', delivery: 'sent', staff: true, page: '/contact', host: 'www.example.com', network_org: null, place: null, messages: 1, joined: false, new: false,
    },
  ];
  if (mode === 'worst') {
    inbox.unshift({
      key: 'm:w', kind: 'form', at: iso(NOW - 600_000), first_at: iso(NOW - 600_000), topic_label: 'Contact', subject: null,
      name: 'Wolfeschlegelsteinhausenbergerdorff Montgomery-Abernathy III', email: 'averyveryveryverylongaddress.with.many.dots@subdomain.department.example-district.k12.example', org: null, phone: null,
      preview: 'Hello!!!\n\n' + 'This is a very long message that keeps going without any punctuation for a while to see how the row wraps '.repeat(6) + 'https://example.com/a/very/long/url/that/does/not/break/naturally/anywhere/at/all/and/keeps/going', delivery: 'send_failed', staff: false, page: '/contact', host: 'www.example.com', network_org: null, place: null, messages: 1, joined: false, new: true,
    });
  }
  return { sends, sig, prospects, inbox };
}

function trend(mode: Mode) {
  const out: OverviewData['trend'] = [];
  for (let d = 29; d >= 0; d--) {
    const key = new Date(NOW - d * DAY).toLocaleDateString('en-CA');
    const base = mode === 'empty' ? 0 : mode === 'worst' ? 400 + Math.round(rnd() * 900) : 3 + Math.round(rnd() * 6) + (d === 8 || d === 1 ? 9 : 0);
    out.push({ key, visits: base, pageviews: Math.round(base * 1.6), conversions: base > 6 && rnd() > 0.6 ? 1 : 0 });
  }
  return out;
}

function stories(mode: Mode, sends: Send[]): Story[] {
  if (mode === 'empty') return [];
  // A believable small site: most visits land on Home and leave; a few read on, some convert.
  const R = (n: number) => {
    seed = (seed * 16807) % 2147483647;
    return Math.floor((seed / 2147483647) * n);
  };
  seed = 99;
  const next: Record<string, Array<[string, string]>> = {
    '/': [['/about', 'About'], ['/packages', 'Packages'], ['/services/managed-security', 'Managed security'], ['/scan', 'Scan'], ['/contact', 'Contact']],
    '/about': [['/contact', 'Contact'], ['/packages', 'Packages'], ['/', 'Home']],
    '/packages': [['/contact', 'Contact'], ['/assessment', 'Assessment'], ['/', 'Home']],
    '/services/managed-security': [['/packages', 'Packages'], ['/contact', 'Contact'], ['/services/phishing-training', 'Phishing training']],
    '/services/phishing-training': [['/contact', 'Contact'], ['/packages', 'Packages']],
    '/scan': [['/contact', 'Contact'], ['/packages', 'Packages']],
    '/assessment': [['/contact', 'Contact']],
    '/contact': [['/', 'Home']],
  };
  const n = mode === 'worst' ? 420 : 160;
  return Array.from({ length: n }, (_, i) => {
    const start = NOW - (i / n) * 85 * DAY - R(3600_000);
    const mobile = R(10) < 3;
    const steps: Story['steps'] = [];
    let path: string = R(10) < 8 ? '/' : pick(['/about', '/packages', '/scan', '/contact', '/services/managed-security']);
    let label = path === '/' ? 'Home' : (Object.values(next).flat().find(([p]) => p === path)?.[1] ?? 'Page');
    let t = start;
    const depth = R(10) < 6 ? 1 : 1 + R(4) + (mode === 'worst' && i === 0 ? 20 : 0);
    for (let j = 0; j < depth; j++) {
      const quick = j === depth - 1 && depth === 1 && R(10) < (mobile ? 7 : 4);
      const seconds = R(30) === 0 ? null : quick ? R(9) : 8 + R(120);
      steps.push({ kind: 'page', ts: iso(t), path, label, seconds, scroll: null });
      t += ((seconds ?? 20) + 2) * 1000;
      const opts = next[path] ?? next['/']!;
      [path, label] = opts[R(opts.length)]!;
    }
    const lastPath = (steps[steps.length - 1] as { path: string }).path;
    const converts = (lastPath === '/contact' && R(3) === 0) || (lastPath === '/scan' && R(2) === 0);
    if (converts) steps.push({ kind: 'event', ts: iso(t), type: lastPath === '/scan' ? 'scan' : 'contact', label: lastPath === '/scan' ? 'Scanner search' : 'Contact form sent', detail: null, conversion: true });
    const sx = sends[i % Math.max(1, sends.length)];
    const target = R(10) < 2;
    return {
      sid: `fx-${i}`,
      vid: `fxv-${i}`,
      start: iso(start),
      last: iso(t),
      engaged: steps.reduce((a, x) => a + (x.kind === 'page' ? (x.seconds ?? 0) : 0), 0),
      who: { name: target && R(4) === 0 && sx ? sx.name : null, org: target ? (sx?.org ?? 'Example Regional Network') : null, segment: target ? 'target' : 'unknown', segment_label: null, place: pick(['Alder Falls, EX', 'Birch Hill, EX', 'EX', 'US']), device: mobile ? 'mobile · Safari on iOS' : 'desktop · Chrome on Windows', returning: R(5) === 0 },
      source: { channel: 'Direct', source: null, label: pick(['Direct', 'Google search', 'Email', 'LinkedIn']) },
      steps,
      conversions: converts ? [lastPath === '/scan' ? 'Scanner search' : 'Contact form sent'] : [],
    };
  });
}

export function fixture(route: string, params: Record<string, string | number | undefined>, mode: Mode): unknown {
  const d = build(mode);
  switch (route) {
    case 'sends':
      return { sends: d.sends };
    case 'send_analytics':
      return { sends: d.sig };
    case 'prospects':
      return { prospects: d.prospects, prospects_total: d.sends.length, sends_total: d.sends.length };
    case 'prospect': {
      const p = d.prospects.find((x) => x.pid === params.id);
      if (!p) return { pid: params.id, visits: [] };
      return {
        pid: p.pid, name: p.name, org: p.org, email: p.email,
        visits: [{ sid: 'fx-1', at: p.last, views: p.views, engaged: p.engaged, score: p.score, org: p.org, place: 'EX', confidence: p.confidence, reasons: p.reasons, link_opened: false, timeline: [{ at: p.last, text: 'Home' }, { at: p.last, text: p.last_text }] }],
      };
    }
    case 'campaigns':
      return { totals: { sent: 0, planned_unconfirmed: 0, sender_checks: 1, matched_prospects: d.prospects.length }, rollups: { arm: [], sender: [], sender_domain: [], campaign: [], segment: [] }, checks: mode === 'empty' ? [] : [{ at: iso(NOW - 5 * 3600_000), sid: 'fx-3', pid: null, prospect: null, org: 'Example Regional Network', place: 'Newton, NJ', pages: ['/contacted'] }] } satisfies CampaignsData;
    case 'inbox': {
      const q = String(params.q ?? '').toLowerCase();
      const items = (q ? d.inbox.filter((m) => `${m.org} ${m.email} ${m.name}`.toLowerCase().includes(q)) : d.inbox).filter((m) => !m.staff || params.staff === '1');
      return { items, stats: { total: items.length, new_24h: items.filter((m) => NOW - Date.parse(m.at) < DAY && !m.staff).length, not_emailed: 0 } } satisfies InboxData;
    }
    case 'analytics.overview': {
      const t = trend(mode);
      const visits = t.reduce((a, x) => a + x.visits, 0);
      const conv = t.reduce((a, x) => a + x.conversions, 0);
      return {
        kpis: { visits, people: Math.round(visits * 0.78), pageviews: Math.round(visits * 1.6), median_engaged: mode === 'empty' ? null : 24, bounce_rate: 0.34, conversions: conv, conversion_rate: visits ? conv / visits : 0 },
        prev: mode === 'empty' ? null : { visits: Math.round(visits * 0.8), people: Math.round(visits * 0.6), pageviews: Math.round(visits * 1.4), median_engaged: 29, bounce_rate: 0.38, conversions: Math.max(0, conv - 1), conversion_rate: 0.03 },
        trend: t,
        conversions: conv ? [{ type: 'contact', label: 'Contact form sent', visits: conv }] : [],
        channels: mode === 'empty' ? [] : [
          { channel: 'Direct', visits: Math.round(visits * 0.6), engaged_rate: 0.6, bounce_rate: 0.4, conversions: Math.round(conv * 0.5), conversion_rate: 0.04 },
          { channel: 'Search', visits: Math.round(visits * 0.25), engaged_rate: 0.74, bounce_rate: 0.26, conversions: Math.round(conv * 0.5), conversion_rate: 0.11 },
          { channel: 'Email', visits: Math.round(visits * 0.15), engaged_rate: 0.9, bounce_rate: 0.1, conversions: 0, conversion_rate: 0 },
        ],
        insights: mode === 'empty' ? [] : [{ score: 62, bad: true, category: 'Mobile', html: 'Mobile visits leave after one page 70% of the time vs 28% on desktop (n=40 / 150).' }],
      } satisfies OverviewData;
    }
    case 'analytics.content':
      return {
        pages: mode === 'empty' ? [] : [
          { path: '/', views: 160, visits: 140, entries: 130, exits: 115, exit_rate: 0.72, median_engaged: 19, reached_75: 0.22, conversions_here: 3, assisted: 7 },
          { path: '/packages', views: 40, visits: 33, entries: 6, exits: 14, exit_rate: 0.35, median_engaged: 41, reached_75: 0.5, conversions_here: 2, assisted: 4 },
          { path: '/scan', views: 31, visits: 28, entries: 9, exits: 12, exit_rate: 0.39, median_engaged: 55, reached_75: 0.61, conversions_here: 4, assisted: 2 },
          { path: mode === 'worst' ? '/services/managed-detection-and-response-for-k12-and-municipal-government-networks' : '/about', views: 27, visits: 23, entries: 12, exits: 15, exit_rate: 0.56, median_engaged: 24, reached_75: 0.5, conversions_here: 0, assisted: 1 },
        ],
      } satisfies ContentData;
    case 'analytics.acquisition': {
      const o = fixture('analytics.overview', params, mode) as OverviewData;
      return { channels: o.channels, sources: o.channels.map((c) => ({ channel: c.channel, source: c.channel === 'Search' ? 'google' : '(direct)', visits: c.visits, engaged_rate: c.engaged_rate, conversions: c.conversions, conversion_rate: c.conversion_rate })) };
    }
    case 'analytics.quality':
      return {
        vitals: [
          { metric: 'LCP', p75: mode === 'empty' ? null : 4100, good: 2500, poor: 4000, samples: mode === 'empty' ? 0 : 64 },
          { metric: 'INP', p75: 140, good: 200, poor: 500, samples: 40 },
          { metric: 'CLS', p75: 0.04, good: 0.1, poor: 0.25, samples: 64 },
        ],
        vitals_by_page: [{ path: '/', lcp: 4300, loads: 50 }, { path: '/packages', lcp: 2100, loads: 9 }],
      } satisfies QualityData;
    case 'analytics.visits': {
      let st = stories(mode, d.sends);
      if (params.sid) st = st.filter((s) => s.sid === params.sid);
      if (params.seg === 'target') st = st.filter((s) => s.who.segment === 'target');
      const off = Number(params.offset ?? 0);
      return { total: st.length, summary: { visits: st.length, people: st.length, median_engaged: 40, pages_per_visit: 2.1, converted: 3 }, stories: st.slice(off, off + 20), offset: off } satisfies VisitsData;
    }
    case 'analytics.attention': {
      const k = params.seg === 'target' ? 0.2 : 1;
      const att = {
        total: 160,
        sections_since: null,
        strips:
          mode === 'empty'
            ? []
            : [
                { path: '/', n: 48, sections: ['Hero', 'Who we protect', 'How it works', 'Packages preview', 'Team', 'Start with a free check'].map((label, i) => ({ order: i + 1, key: label.toLowerCase(), label, seen_share: [1, 0.62, 0.41, 0.27, 0.19, 0.12][i]!, median_seconds: [11, 7, 9, 6, 4, 3][i]! })) },
                { path: '/packages', n: 20, sections: ['Four packages', 'Basic', 'Standard', 'Complete', 'Pricing', 'How districts buy'].map((label, i) => ({ order: i + 1, key: label.toLowerCase(), label, seen_share: [1, 0.85, 0.6, 0.45, 0.2, 0.1][i]!, median_seconds: [6, 12, 9, 8, 14, 5][i]! })) },
                { path: '/about', n: 3, sections: ['The people who watch you', 'Team', 'Partners'].map((label, i) => ({ order: i + 1, key: label.toLowerCase(), label, seen_share: [1, 0.67, 0.33][i]!, median_seconds: [4, 30, 3][i]! })) },
              ],
      };
      return { ...att, strips: att.strips.map((s) => ({ ...s, n: Math.max(1, Math.round(s.n * k)) })) };
    }
    case 'analytics.page':
      return {
        path: params.path,
        from:
          params.path === '/'
            ? [{ key: 'Direct (entry)', visits: 60 }, { key: 'Search · google (entry)', visits: 14 }, { key: '/about', visits: 6 }]
            : [{ key: '/', visits: 9 }, { key: 'Direct (entry)', visits: 3 }, { key: '/about', visits: 2 }],
        next: [],
        clicks:
          params.path === '/'
            ? [{ label: 'Book a free check', target: '/contact', type: 'link', clicks: 9, visits: 8 }, { label: 'Open menu', target: '(button)', type: 'button', clicks: 6, visits: 5 }]
            : [{ label: 'Get a quote', target: '/contact', type: 'link', clicks: 3, visits: 3 }],
        vitals: [],
      };
    case 'deploys':
      return mode === 'empty'
        ? { deploys: [], commits: [] }
        : {
            deploys: [{ at: iso(NOW - 6 * DAY), sha: 'f00dfeed' }, { at: iso(NOW - 20 * DAY), sha: 'c0ffee12' }],
            commits: [
              { at: iso(NOW - 6.2 * DAY), sha: 'f00dfeed', title: 'Home: lead with the free check above the fold', files: ['src/app/page.tsx', 'src/components/Hero.tsx'] },
              { at: iso(NOW - 20.3 * DAY), sha: 'c0ffee12', title: 'Packages: show prices on the first screen', files: ['src/app/packages/page.tsx'] },
              { at: iso(NOW - 40 * DAY), sha: 'beadfeed', title: 'Shared header and footer refresh', files: ['src/components/Nav.tsx'] },
              { at: iso(NOW - 41 * DAY), sha: 'deadbeef', title: 'CI: split e2e runners', files: ['.github/workflows/ci.yml'] },
            ],
          };
    default:
      return {};
  }
}
