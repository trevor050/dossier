import {truncateFixture} from './reset-prospect-events.js';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as analytics from '../src/server/analytics/report.js';
import { getConfig } from '../src/server/config.js';
import { clearSaltCache } from '../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { createLink } from '../src/server/links.js';
import { migrate } from '../src/server/migrations.js';
import { clearTeamMemo } from '../src/server/network.js';
import { createSite, getSite, siteConfig, type Site } from '../src/server/sites.js';
import { buildSession, importBeaconLog, normPath, parseLines, planSessions, type ImportState } from '../src/import/beacon-log.js';

// Hand-written fixture in the shape of a beacon-log archive. Every name, domain, network hash and
// organization is invented (example domains, private-use ASNs).
const fixture = (name: string) => readFileSync(new URL(`./fixtures/beacon-log/${name}`, import.meta.url), 'utf8');
const VISITS = fixture('visits.jsonl');
const LATER = fixture('visits-later.jsonl');
const INBOX = fixture('inbox.jsonl');

let db: Db;
let site: Site;

beforeAll(async () => {
  process.env.DOSSIER_PTR = '0';
  delete process.env.IPINFO_TOKEN;
  db = await createPgliteDb();
  await migrate(db);
  site = await createSite(db, {
    id: 'beacon',
    hosts: ['example.com', 'staff.example.com'],
    settings: { timezone: 'America/New_York', goals: 'scan:Domain scan,contact:Contact,chat_start:Chat', link_params: 'o', staff_hosts: 'staff.example.com' },
  });
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await truncateFixture(db,`TRUNCATE visitors, links, identity_edges, session_ips, dossier_salts, dossier_site_salts, team_networks, messages, message_threads CASCADE`);
  await db.exec(`DELETE FROM events`);
  clearSaltCache();
  clearTeamMemo();
});

async function snapshot() {
  const q = async (sql: string) => (await db.query(sql)).rows;
  return {
    visitors: await q(`SELECT vid, cookieless, first_seen_at, last_seen_at FROM visitors WHERE site_id = 'beacon' ORDER BY vid`),
    sessions: await q(`SELECT sid, vid, started_at, updated_at, page, referrer, host, device, geo, net_org, net_asn, is_bot, staff, net_hash,
                              link_id, ref_tag, active_seconds, max_scroll_pct, pages, sections, event_count
                         FROM sessions WHERE site_id = 'beacon' ORDER BY sid`),
    pages: await q(`SELECT sid, pvid, started_at, page, summary FROM session_pages WHERE site_id = 'beacon' ORDER BY sid, pvid`),
    events: await q(`SELECT sid, ts, type, data, page, staff, net_hash, source, joined_by FROM events WHERE site_id = 'beacon' ORDER BY ts, type, sid`),
    messages: await q(`SELECT external_id, kind, thread, sender, session_id, staff, network_org, delivery FROM messages WHERE site_id = 'beacon' ORDER BY external_id`),
    team: await q(`SELECT day::text, net_hash FROM team_networks ORDER BY day, net_hash`),
  };
}

const run = (visits: string, prev: ImportState | null, inbox: string | null = INBOX, full = false) =>
  importBeaconLog(db, site, { visits, inbox }, prev, { full });

describe('beacon-log importer: mapping', () => {
  it('parses lines with stable ids and offsets, and normalizes paths like the reference', () => {
    const { lines, bad } = parseLines(`${VISITS}not json\n`);
    expect(bad).toBe(1);
    expect(lines).toHaveLength(32);
    expect(new Set(lines.map((l) => l.id)).size).toBe(32);
    expect(parseLines(VISITS).lines.map((l) => l.id)).toEqual(lines.map((l) => l.id));
    expect(normPath('/Packages/?x=1#a')).toBe('/packages');
    expect(normPath(undefined)).toBe('(unknown)');
  });

  it('joins server lines with the reference rule and skips QA probes', () => {
    const plan = planSessions(parseLines(VISITS).lines);
    expect([...plan.sessions.keys()].sort()).toEqual(['sess-bot-000002', 'sess-human-0001', 'sess-team-prod04']);
    expect(plan.qaSkipped).toBe(2);
    // A tab that never reported a page view is not a visit (reference rule).
    expect(plan.viewless).toBe(1);
    const human = plan.sessions.get('sess-human-0001')!;
    expect(human.filter((l) => l.k === 'lookup' || l.k === 'contact').map((l) => l.k)).toEqual(['contact', 'lookup']);
    expect(plan.loose.map((l) => `${l.k}:${l.d.n}`)).toEqual(['contact:dddd77778888']);
  });

  it('builds page views, timing, sections and events from one session', () => {
    const plan = planSessions(parseLines(VISITS).lines);
    const s = buildSession('sess-human-0001', plan.sessions.get('sess-human-0001')!, { teamNets: new Set(), teamHosts: new Set(), joinedBy: plan.joinedBy });
    expect(s).toMatchObject({
      sid: 'aen_sess-human-0001',
      vid: 'cl_aen_aaaa11112222',
      page: '/?utm_source=newsletter&o=tok123abc',
      referrer: 'https://www.google.com/',
      token: 'tok123abc',
      host: 'example.com',
      org: 'Exampleton Public Schools',
      asn: 64500,
      geo: { country: 'US', region: 'NJ', city: 'Exampleton' },
      device: { type: 'desktop', browser: 'Chrome', os: 'macOS', viewport: 1440 },
      isBot: false,
      staff: false,
      netHash: 'nh_aen_aaaa11112222',
      activeSeconds: 52,
      maxScroll: 100,
      pages: ['/', '/packages', '/scan'],
    });
    expect(s.loads.map((l) => [l.page, l.summary])).toEqual([
      ['/?utm_source=newsletter&o=tok123abc', { pages: ['/'], active_seconds: 12, max_scroll_pct: 80, sections: [{ key: 'top', seconds: 4 }, { key: 'services', seconds: 9 }] }],
      ['/packages', { pages: ['/packages'], active_seconds: 40, max_scroll_pct: 100, sections: [{ key: 'top', seconds: 2 }, { key: 'pricing', seconds: 8 }] }],
      ['/scan', { pages: ['/scan'] }],
    ]);
    const types = s.events.map((e) => e.type);
    expect(types).toEqual([
      'visit', 'web_vitals', 'click_link', 'pageview', 'click_link', 'click_target', 'form_start', 'form_submit', 'contact', 'chat_click',
      'chat_message', 'pageview', 'scan', 'lookup', 'scan_report_viewed', 'not_found', 'js_error',
    ]);
    const by = (t: string) => s.events.filter((e) => e.type === t);
    expect(by('click_link').map((e) => e.data)).toEqual([
      { host: 'example.com', path: '/packages', label: 'Packages' },
      { host: 'tel', path: '+15555550100', label: 'Call us' },
    ]);
    expect(by('click_target')[0]!.data).toEqual({ label: 'Open menu' });
    expect(by('web_vitals')[0]!.data).toEqual({ ttfb: 120, lcp: 980, cls: 0.02, path: '/' });
    expect(by('lookup')[0]).toMatchObject({
      source: 'server',
      joinedBy: 'page',
      data: { domain: 'exampleton.k12.example', outcome: 'report_ready', status: 'partial', grade: 'C', score: 71, norg: 'Exampleton Public Schools' },
    });
    expect(by('scan')[0]!.data).toEqual({ event: 'domain_searched', domain: 'exampleton.k12.example' });
    expect(by('pageview').map((e) => e.data)).toEqual([
      { path: '/packages', pvid: s.loads[1]!.pvid },
      { path: '/scan', pvid: s.loads[2]!.pvid },
    ]);
  });
});

describe('beacon-log importer: runs', () => {
  it('imports everything, links tokens, joins messages, and marks bots and team traffic', async () => {
    await createLink(db, 'beacon', { label: 'Pat Example', slug: 'tok123abc' });
    const { stats } = await run(VISITS + LATER, null);
    expect(stats).toMatchObject({ lines: 36, sessions: 5, rebuilt: 5, serverEvents: 1, serverAttached: 2, qaSkipped: 2, viewless: 1, removed: 0, teamNets: 1, messages: 3, messagesNew: 3, full: true });
    const snap = await snapshot();
    const sess = Object.fromEntries(snap.sessions.map((r) => [r.sid as string, r]));
    expect(sess['aen_sess-human-0001']).toMatchObject({ link_id: expect.any(String), ref_tag: 'tok123abc', is_bot: false, staff: false, active_seconds: 52 });
    expect(sess['aen_sess-bot-000002']).toMatchObject({ is_bot: true });
    // A network that opened the team host that UTC day: its public-site visit is team traffic too.
    expect(sess['aen_sess-team-prod04']).toMatchObject({ staff: true });
    expect(sess['aen_sess-team-demo05']).toMatchObject({ staff: true, host: 'staff.example.com' });
    expect(sess['aen_sess-human-0006']).toMatchObject({ staff: false, net_org: 'Example Township' });
    expect(snap.team).toEqual([{ day: '2026-11-21', net_hash: 'nh_aen_eeee99990000' }]);
    expect(snap.events.filter((e) => e.source === 'server').map((e) => [e.type, e.sid, e.joined_by])).toEqual([
      ['contact', 'aen_sess-human-0001', 'page'],
      ['lookup', 'aen_sess-human-0001', 'page'],
      ['contact', null, null],
    ]);
    expect(snap.messages).toEqual([
      expect.objectContaining({ external_id: 'inbox-chat-0002', kind: 'chat', thread: 'sess-human-0001', session_id: 'aen_sess-human-0001', staff: false, network_org: 'Exampleton Public Schools' }),
      expect.objectContaining({ external_id: 'inbox-form-0001', kind: 'form', session_id: 'aen_sess-human-0001', staff: false, delivery: 'sent' }),
      expect.objectContaining({ external_id: 'inbox-form-0003', session_id: null, staff: true, delivery: 'send_failed' }),
    ]);
  });

  it('is idempotent: re-running with the saved state, or from scratch, changes nothing', async () => {
    const first = await run(VISITS + LATER, null);
    const snap = await snapshot();
    const again = await run(VISITS + LATER, first.state);
    expect(again.stats).toMatchObject({ newLines: 0, rebuilt: 0, serverEvents: 0, messages: 0, full: false });
    expect(await snapshot()).toEqual(snap);
    const scratch = await run(VISITS + LATER, null);
    expect(scratch.stats).toMatchObject({ full: true, rebuilt: 5, serverEvents: 0, messagesNew: 0 });
    expect(await snapshot()).toEqual(snap);
  });

  it('is incremental: a growing file ends up exactly like one import, team networks found later included', async () => {
    const once = await run(VISITS + LATER, null);
    const want = await snapshot();
    await truncateFixture(db,`TRUNCATE visitors, team_networks, messages, message_threads CASCADE`);
    await db.exec(`DELETE FROM events`);

    // Half of a session first, then the rest of the file (the team host visit arrives later).
    const cut = VISITS.split('\n').slice(0, 10).join('\n') + '\n';
    const a = await run(cut, null, INBOX.split('\n')[0] + '\n');
    expect(a.stats).toMatchObject({ sessions: 1, rebuilt: 1, messages: 1 });
    const b = await run(VISITS, a.state, INBOX.split('\n').slice(0, 2).join('\n') + '\n');
    expect(b.stats).toMatchObject({ full: false, rebuilt: 3, messages: 1 });
    expect((await db.query(`SELECT staff FROM sessions WHERE sid = 'aen_sess-team-prod04'`)).rows[0]).toEqual({ staff: false });
    const c = await run(VISITS + LATER, b.state, INBOX);
    expect(c.stats).toMatchObject({ full: false, newLines: 4, messages: 1 });
    // The team host visit makes the earlier public-site session team traffic, retroactively.
    expect((await db.query(`SELECT staff FROM sessions WHERE sid = 'aen_sess-team-prod04'`)).rows[0]).toEqual({ staff: true });

    const got = await snapshot();
    const strip = (s: typeof got) => ({ ...s, messages: s.messages, visitors: s.visitors });
    expect(strip(got)).toEqual(strip(want));
    expect(c.state).toEqual(once.state);
  });

  it('a full run removes imported sessions the rules no longer produce', async () => {
    const withView = VISITS.replace(
      '{"ts":"2026-11-20T18:00:00.000Z","k":"leave"',
      '{"ts":"2026-11-20T17:59:00.000Z","k":"view","p":"/","s":"sess-noview-0007","w":1280,"n":"abab56567878","c":"US","h":"example.com","dv":"desktop","browser":"Chrome","os":"Windows","bot":false}\n{"ts":"2026-11-20T18:00:00.000Z","k":"leave"',
    );
    await run(withView, null);
    expect((await db.query(`SELECT 1 FROM sessions WHERE sid = 'aen_sess-noview-0007'`)).rows).toHaveLength(1);
    const { stats } = await run(VISITS, null);
    expect(stats).toMatchObject({ full: true, viewless: 1, removed: 1 });
    expect((await db.query(`SELECT 1 FROM sessions WHERE sid = 'aen_sess-noview-0007'`)).rows).toHaveLength(0);
  });

  it('rebuilds everything when the file was replaced', async () => {
    const a = await run(VISITS, null);
    const b = await run(LATER + VISITS, a.state);
    expect(b.stats.full).toBe(true);
  });

  it('feeds the site analytics', async () => {
    await run(VISITS + LATER, null);
    const fresh = (await getSite(db, 'beacon'))!;
    const opts = (o: Partial<analytics.ReportOpts> = {}): analytics.ReportOpts => ({
      siteId: 'beacon',
      site: fresh,
      config: siteConfig(getConfig(), fresh),
      range: 'all',
      host: null,
      includeBots: false,
      includeStaff: false,
      quality: 'all',
      now: new Date('2026-11-22T12:00:00Z'),
      ...o,
    });
    const r = await analytics.overview(db, opts());
    // Human visits outside the team: the tokened visit and the short services visit.
    expect(r.kpis).toMatchObject({ visits: 2, people: 2, pageviews: 4 });
    expect(Object.fromEntries(r.conversions.map((c) => [c.type, c.visits]))).toEqual({ scan: 1, contact: 1, tel: 1 });
    expect((await analytics.overview(db, opts({ includeBots: true, includeStaff: true }))).kpis.visits).toBe(5);
  });
});
