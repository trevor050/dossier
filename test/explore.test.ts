import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as explore from '../src/server/analytics/explore.js';
import type { ReportOpts } from '../src/server/analytics/report.js';
import { humanize, labeler, targetSegments, whoSegment } from '../src/server/analytics/segments.js';
import { getConfig } from '../src/server/config.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, getSite, siteConfig, type Site } from '../src/server/sites.js';
import { writeVisit, type SyntheticVisit } from '../src/demo/visit-writer.js';

let db: Db;
let site: Site;
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);

const SCHOOL = 'Maple Grove Public Schools';
const TOWN = 'Township of Example';

const VISITS: SyntheticVisit[] = [
  {
    sid: 'story-k12-1',
    vid: 'vis-k12',
    start: ago(30),
    org: SCHOOL,
    referrer: 'https://www.google.com/',
    geo: { city: 'Maple Grove', region: 'New Jersey', country: 'US' },
    pages: [
      { path: '/', at: 0, active: 12, sections: [['top', 8, 'Top'], ['services', 4, 'Our services']] },
      { path: '/services/penetration-testing', at: 20, active: 130, scroll: 85, sections: [['overview', 60, 'Overview'], ['pricing', 30, 'Pricing']] },
      { path: '/packages', at: 160, active: 8, scroll: 30 },
    ],
    events: [
      { at: 120, type: 'scan_lookup', data: { domain: 'maplegrove.k12.example', grade: 'C' } },
      { at: 150, type: 'click_target', data: { label: 'See packages' } },
    ],
  },
  {
    sid: 'story-k12-2',
    vid: 'vis-k12',
    start: ago(10 * 1440),
    org: SCHOOL,
    pages: [{ path: '/services/penetration-testing', at: 0, active: 40, scroll: 60 }],
  },
  {
    sid: 'story-town-1',
    vid: 'vis-town',
    start: ago(90),
    org: TOWN,
    landing: '/?utm_source=newsletter&utm_medium=email&utm_campaign=fall',
    pages: [
      { path: '/', at: 0, active: 5 },
      { path: '/contact', at: 10, active: 30, spa: true },
    ],
    events: [
      { at: 20, type: 'form_start', data: { form: 'contact' } },
      { at: 35, type: 'contact_sent', data: { topic: 'security_review' } },
    ],
  },
  { sid: 'story-isp-1', vid: 'vis-isp', start: ago(200), org: 'Example Broadband Communications', pages: [{ path: '/', at: 0, active: 3 }] },
  {
    sid: 'story-isp-2',
    vid: 'vis-isp2',
    start: ago(300),
    org: 'Example Cable',
    pages: [
      { path: '/', at: 0, active: 4 },
      { path: '/packages', at: 10, active: 20 },
    ],
    events: [{ at: 15, type: 'scan_lookup', data: { domain: 'example.com', grade: 'D' } }],
  },
];

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, {
    id: 'acme',
    name: 'Acme',
    hosts: ['acme.example'],
    settings: { target_segments: 'k12,gov', goals: 'contact_sent:Contact forms sent', labels: { 'value:security_review': 'Security review' }, page_groups: [{ label: 'Services', match: '/services/*' }] },
  });
  site = (await getSite(db, 'acme'))!;
  for (const v of VISITS) await writeVisit(db, 'acme', v);
  // A scan the backend logged that matched no visit, from a town network.
  await db.query(
    `INSERT INTO events (sid, vid, ts, type, data, site_id, source, net_org) VALUES (NULL, NULL, $1, 'scan_lookup', '{"domain":"twp.example","grade":"B"}'::jsonb, 'acme', 'server', $2)`,
    [ago(45).toISOString(), TOWN],
  );
});

afterAll(async () => {
  await db.close();
});

const opts = (extra: Partial<ReportOpts> = {}): ReportOpts => ({
  siteId: 'acme',
  site,
  config: siteConfig(getConfig(), site),
  range: '7d',
  host: null,
  includeBots: false,
  includeStaff: false,
  now,
  ...extra,
});

describe('segments and labels', () => {
  it('classifies networks into segments', () => {
    expect(targetSegments({})).toEqual([]); // no target segments unless the site configures them
    expect(targetSegments({ target_segments: 'k12,gov' })).toEqual(['k12', 'gov']);
    expect(whoSegment(SCHOOL)).toBe('k12');
    expect(whoSegment('Kestrel Valley Regional High School')).toBe('k12');
    expect(whoSegment(TOWN)).toBe('gov');
    expect(whoSegment('County of Example Library')).toBe('gov');
    expect(whoSegment('Rutgers University')).toBe('higher-ed');
    expect(whoSegment('Comcast Cable Communications')).toBe('isp');
    expect(whoSegment('T-Mobile USA')).toBe('mobile');
    expect(whoSegment('DigitalOcean, LLC')).toBe('hosting');
    expect(whoSegment('Acme Widgets Inc')).toBe('business');
    expect(whoSegment(null)).toBe('unknown');
  });
  it('turns codes into human labels', () => {
    expect(humanize('penetration-testing')).toBe('Penetration testing');
    expect(humanize('report_viewed')).toBe('Report viewed');
    expect(humanize('ai-integration')).toBe('AI integration');
    const L = labeler({ labels: { 'page:/brief': 'Board brief' } }, new Map([['contact_sent', 'Contact forms sent']]));
    expect(L.page('/')).toBe('Home');
    expect(L.page('/brief')).toBe('Board brief');
    expect(L.page('/services/staff-training')).toBe('Staff training');
    expect(L.group('/services/staff-training')).toBe('Services');
    expect(L.event('contact_sent')).toBe('Contact forms sent');
    expect(L.section('how-it-works', null)).toBe('How it works');
    expect(L.section('h-2', 'Pricing')).toBe('Pricing');
    expect(L.value('security_review')).toBe('Security review');
    expect(L.value('Maple Grove')).toBe('Maple Grove');
    expect(L.page('/abc-offer')).toBe('Abc offer');
    expect(labeler({ acronyms: 'abc, xyz' }, new Map()).page('/abc-offer')).toBe('ABC offer');
  });
});

describe('decision-first views', () => {
  it('brief: plain-language lines that link to their evidence', async () => {
    const r = await explore.brief(db, opts());
    const byId = Object.fromEntries(r.lines.map((l) => [l.id, l]));
    expect(byId.visitors!.html).toContain('<b>4 visits</b>');
    expect(byId.visitors!.html).toContain('<b>2 visits</b> came from target organizations');
    expect(byId.visitors!.link).toEqual({ t: 'visits', seg: 'target' });
    expect(byId.visitors!.items?.map((i) => i.link)).toEqual(expect.arrayContaining([{ t: 'visits', org: SCHOOL }]));
    expect(byId.interests!.html).toContain('<b>Services</b>');
    expect(byId['action:scan_lookup']!.html).toContain('3 scan lookups');
    expect(byId['action:scan_lookup']!.html).toContain('1 not tied to a visit');
    expect(byId.conversions!.html).toContain('<b>1 visit converted</b> (1 contact forms sent)');
    expect(byId.conversions!.link).toEqual({ t: 'visits', seg: 'converted' });
    // Too few reading reports to claim a drop.
    expect(byId.attention!.tone).toBe('neutral');
  });

  it('visits: stories with pages, time, scroll and actions in order; filters and groups', async () => {
    const r = await explore.visits(db, opts());
    expect(r.total).toBe(4);
    const k12 = r.stories.find((s) => s.sid === 'story-k12-1')!;
    expect(k12.who).toMatchObject({ org: SCHOOL, segment: 'k12', returning: true, place: 'Maple Grove, New Jersey, US' });
    expect(k12.source.label).toBe('Google search');
    expect(k12.steps.map((s) => (s.kind === 'page' ? `${s.label}:${s.seconds}` : `!${s.label}`))).toEqual([
      'Home:12',
      'Penetration testing:130',
      '!Scan lookup',
      '!Clicked',
      'Packages:8',
    ]);
    expect(k12.steps.find((s) => s.kind === 'event' && s.label === 'Clicked')).toMatchObject({ detail: 'See packages' });
    const town = r.stories.find((s) => s.sid === 'story-town-1')!;
    expect(town.who.returning).toBe(false);
    expect(town.source.label).toBe('Email link (unknown code fall)');
    expect(town.steps.filter((s) => s.kind === 'event').map((s) => s.kind === 'event' && [s.label, s.detail, s.conversion])).toEqual([
      ['Form start', 'Contact', false],
      ['Contact forms sent', 'Topic: Security review', true],
    ]);
    expect((await explore.visits(db, opts({ segment: 'target' }))).total).toBe(2);
    expect((await explore.visits(db, opts({ segment: 'returning' }))).total).toBe(1);
    expect((await explore.visits(db, { ...opts(), org: TOWN })).total).toBe(1);
    expect((await explore.visits(db, { ...opts(), page: '/packages' })).total).toBe(2);
    expect((await explore.visits(db, { ...opts(), q: 'penetration' })).total).toBe(1);
    const grouped = await explore.visits(db, { ...opts(), group: 'segment' });
    expect(grouped.groups?.map((g) => [g.label, g.visits])).toEqual([
      ['Residential ISPs', 2],
      ['K-12 schools', 1],
      ['Towns and government', 1],
    ]);
  });

  it('segments: side by side, with a focus segment compared with everyone else', async () => {
    const r = await explore.segments(db, opts({ segment: 'k12' }));
    const row = (k: string) => r.rows.find((x) => x.key === k)!;
    expect(row('target')).toMatchObject({ visits: 2, share: 0.5 });
    expect(row('isp')).toMatchObject({ visits: 2 });
    expect(row('via-campaign')).toMatchObject({ visits: 1, conversion_rate: 1 });
    expect(r.focus).toMatchObject({ key: 'k12', n: 1, others: 3 });
    expect(r.focus!.interests[0]).toMatchObject({ label: 'Services', segment_share: 1, others_share: 0 });
    expect(r.focus!.orgs[0]).toMatchObject({ org: SCHOOL, visits: 1 });
  });

  it('flows: columns of pages per step with links, and before/after a page', async () => {
    const r = await explore.flows(db, { ...opts(), path: '/packages' });
    expect(r.columns[0]!.map((n) => [n.label, n.visits])).toEqual([['Home', 4]]);
    expect(r.links).toEqual(expect.arrayContaining([expect.objectContaining({ from: '0:/', to: '1:/packages', visits: 1 })]));
    expect(r.focus!.before.map((b) => b.label).sort()).toEqual(['Home', 'Penetration testing']);
    expect(r.focus!.after).toEqual([{ label: 'Left the site', views: 2, share: 1 }]);
    expect(r.journeys[0]).toMatchObject({ visits: 1 });
  });

  it('attention: content groups by engaged time and section strips with heading labels', async () => {
    const r = await explore.attention(db, opts());
    expect(r.groups[0]).toMatchObject({ label: 'Services', visits: 1, median_seconds: 130 });
    const strip = r.strips.find((s) => s.path === '/services/penetration-testing')!;
    expect(strip.sections.map((s) => s.label)).toEqual(['Overview', 'Pricing']);
    expect(r.pages.find((p) => p.path === '/packages')).toMatchObject({ views: 2, group: 'Packages', label: 'Packages' });
  });

  it('actions: who did a custom event, values, and what came before and after', async () => {
    const r = await explore.actions(db, opts());
    expect(r.types.find((t) => t.type === 'scan_lookup')).toMatchObject({ count: 3, server: true });
    expect(r.types.find((t) => t.type === 'contact_sent')).toMatchObject({ goal: true });
    expect(r.detail!.type).toBe('scan_lookup');
    expect(r.detail!.count).toBe(3);
    expect(r.detail!.attached).toBe(2);
    expect(r.detail!.by_segment.map((s) => s.label).sort()).toEqual(['K-12 schools', 'Residential ISPs', 'Towns and government']);
    expect(r.detail!.by_prop.find((p) => p.key === 'grade')!.values.map((v) => v.value).sort()).toEqual(['B', 'C', 'D']);
    const k12 = r.detail!.occurrences.find((o) => o.org === SCHOOL)!;
    expect(k12.before).toEqual(['Home', 'Penetration testing']);
    expect(k12.after).toEqual(['Packages']);
    const unattached = r.detail!.occurrences.find((o) => !o.attached)!;
    expect(unattached).toMatchObject({ org: TOWN, segment: 'gov', server: true });
    const target = await explore.actions(db, opts({ segment: 'target' }));
    expect(target.detail!.count).toBe(2);
  });
});

describe('actions use one eligible set (review P1 #2)', () => {
  it('counts only actions the filters allow, and "not tied to a visit" means no session', async () => {
    await createSite(db, { id: 'act', hosts: ['act.example', 'staff.act.example'], settings: { home_countries: 'US' } });
    const s = (await getSite(db, 'act'))!;
    const scan = (at: number) => [{ at, type: 'scan_lookup', data: { grade: 'B' } }];
    const base = { pages: [{ path: '/', at: 0, active: 20 }] };
    await writeVisit(db, 'act', { sid: 'act-ok', vid: 'act-v1', start: ago(30), host: 'act.example', org: SCHOOL, ...base, events: scan(5) });
    await writeVisit(db, 'act', { sid: 'act-staff', vid: 'act-v2', start: ago(31), host: 'act.example', staff: true, ...base, events: scan(5) });
    await writeVisit(db, 'act', { sid: 'act-bot', vid: 'act-v3', start: ago(32), host: 'act.example', isBot: true, ...base, events: scan(5) });
    await writeVisit(db, 'act', { sid: 'act-de', vid: 'act-v4', start: ago(33), host: 'act.example', geo: { country: 'DE' }, pages: [{ path: '/', at: 0 }], events: scan(5) });
    await writeVisit(db, 'act', { sid: 'act-host', vid: 'act-v5', start: ago(34), host: 'staff.act.example', ...base, events: scan(5) });
    const o = { ...opts(), siteId: 'act', site: s, config: siteConfig(getConfig(), s), host: 'act.example' };
    const r = await explore.actions(db, o);
    expect(r.types.find((t) => t.type === 'scan_lookup')).toMatchObject({ count: 1, visits: 1, unattached: 0 });
    expect(r.detail).toMatchObject({ type: 'scan_lookup', count: 1, attached: 1 });
    const b = await explore.brief(db, o);
    const line = b.lines.find((l) => l.id === 'action:scan_lookup')!;
    expect(line.html).toContain('<b>1 scan lookup</b>');
    expect(line.html).not.toContain('not tied to a visit');
    // Everything included: still no "not tied to a visit", since every scan has a session.
    const all = await explore.actions(db, { ...o, host: null, includeBots: true, includeStaff: true, quality: 'all' });
    expect(all.types.find((t) => t.type === 'scan_lookup')).toMatchObject({ count: 5, unattached: 0 });
  });
});

describe('actions: review re-check', () => {
  const siteFor = async (id: string) => {
    await createSite(db, { id, hosts: [`${id}.example`] });
    const s = (await getSite(db, id))!;
    return { ...opts(), siteId: id, site: s, config: siteConfig(getConfig(), s) };
  };

  it('counts every no-session action exactly; only the list is a preview (P2 re-check #2)', async () => {
    const o = await siteFor('many');
    await writeVisit(db, 'many', { sid: 'many-visit', vid: 'many-v', start: ago(30), pages: [{ path: '/', at: 0, active: 20 }] });
    await db.query(
      `INSERT INTO events (sid, vid, ts, type, data, site_id, source, net_org)
       SELECT NULL, NULL, $1::timestamptz + (g || ' milliseconds')::interval, 'scan_lookup', '{"grade":"B"}'::jsonb, 'many', 'server', 'Example Broadband'
         FROM generate_series(1, 20001) g`,
      [ago(20).toISOString()],
    );
    const r = await explore.actions(db, o);
    expect(r.types.find((t) => t.type === 'scan_lookup')).toMatchObject({ count: 20001, unattached: 20001 });
    expect(r.detail).toMatchObject({ count: 20001, unattached: 20001, sampled: true });
    expect(r.detail!.by_org).toEqual([expect.objectContaining({ org: 'Example Broadband', count: 20001 })]);
    const b = await explore.brief(db, o);
    expect(b.lines.find((l) => l.id === 'action:scan_lookup')!.html).toContain('20001 scan lookups');
    expect(b.lines.find((l) => l.id === 'action:scan_lookup')!.html).toContain('(20001 not tied to a visit)');
  }, 60_000);

  it('includes actions inside the range from a visit that started before it (P2 re-check #3)', async () => {
    const o = await siteFor('overnight');
    await writeVisit(db, 'overnight', {
      sid: 'overnight-visit',
      vid: 'overnight-v',
      start: ago(5),
      pages: [{ path: '/', at: 0, active: 30 }],
      events: [{ at: 240, type: 'scan_lookup', data: { grade: 'C' } }],
    });
    // The visit starts at 23:59 yesterday (UTC, the site's zone) and scans at 00:01 today.
    await db.query(`UPDATE sessions SET started_at = date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 minute' WHERE sid = 'overnight-visit'`);
    await db.query(`UPDATE events SET ts = date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + interval '1 minute' WHERE sid = 'overnight-visit' AND type = 'scan_lookup'`);
    const today = await explore.actions(db, { ...o, range: 'today', now: new Date() });
    expect(today.types.find((t) => t.type === 'scan_lookup')).toMatchObject({ count: 1, visits: 1, unattached: 0 });
    expect(today.detail).toMatchObject({ type: 'scan_lookup', count: 1, attached: 1 });
  });

  it('ranks action types after eligibility: team-only types do not crowd out a visitor action (P2 re-check #5)', async () => {
    const o = await siteFor('crowd');
    await writeVisit(db, 'crowd', { sid: 'crowd-human', vid: 'crowd-v', start: ago(30), pages: [{ path: '/', at: 0, active: 20 }], events: [{ at: 5, type: 'valid_action' }] });
    await writeVisit(db, 'crowd', { sid: 'crowd-team', vid: 'crowd-t', start: ago(31), staff: true, pages: [{ path: '/', at: 0, active: 20 }] });
    await db.query(
      `INSERT INTO events (sid, vid, ts, type, data, site_id, staff, source)
       SELECT 'crowd-team', 'crowd-t', $1::timestamptz, 'team_type_' || t, '{}'::jsonb, 'crowd', true, 'browser'
         FROM generate_series(1, 200) t, generate_series(1, 2) n`,
      [ago(29).toISOString()],
    );
    const r = await explore.actions(db, o);
    expect(r.types.map((t) => t.type)).toEqual(['valid_action']);
    const b = await explore.brief(db, o);
    expect(b.lines.some((l) => l.id === 'action:valid_action')).toBe(true);
  });
});
