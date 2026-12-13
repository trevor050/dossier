import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAdminHandler } from '../src/server/admin/handler.js';
import { visits } from '../src/server/analytics/explore.js';
import { pulse } from '../src/server/analytics/pulse.js';
import type { ReportOpts } from '../src/server/analytics/report.js';
import { getConfig } from '../src/server/config.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { createLink } from '../src/server/links.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, getSite, siteConfig } from '../src/server/sites.js';
import { writeVisit, type SyntheticVisit } from '../src/demo/visit-writer.js';

const siteId = 'drilldowns';
const host = 'drilldowns.example';
const now = new Date('2025-11-04T12:00:00Z');
const org = 'Example Broadband';
const geo = { city: 'Vancouver', region: 'British Columbia', country: 'CA' };
let db: Db;
let opts: ReportOpts;

const write = (sid: string, date: string, extra: Partial<SyntheticVisit> = {}, site = siteId) => writeVisit(db, site, {
  sid,
  vid: `person-${sid}`,
  start: new Date(date),
  host,
  pages: [{ path: '/work', at: 0, active: 5 }],
  ...extra,
});

beforeAll(async () => {
  db = await createPgliteDb();
  await migrate(db);
  await createSite(db, { id: siteId, hosts: [host, 'other.drilldowns.example'], settings: {
    timezone: 'America/New_York', labels: { 'source:site-signature': 'Site signature' },
  } });
  const site = (await getSite(db, siteId))!;
  opts = { site, siteId, config: siteConfig(getConfig(), site), range: '7d', now, host, includeBots: false, includeStaff: false };

  await write('visit-first', '2025-11-01T16:00:00Z', { vid: 'returning-person' });
  await write('visit-alpha', '2025-11-02T05:20:00Z', {
    vid: 'returning-person', org, geo, referrer: 'https://www.google.com/',
    pages: [{ path: '/work', at: 0, active: 10, sections: [['details', 5]] }],
    events: [
      { type: 'click_target', at: 2, data: { label: 'Choose plan' } },
      { type: 'picked_plan', at: 5, data: { subject: 'Starter' } },
      { type: 'api_saved', at: 10, page: '/confirmation', server: true },
    ],
  });
  await write('visit-beta', '2025-11-02T06:20:00Z', {
    landing: '/work?utm_campaign=site-signature',
    pages: [{ path: '/work', at: 0, active: 2 }, { path: '/about', at: 5, active: 2, sections: [['details', 2]] }],
    events: [{ type: 'picked_plan_more', at: 2, data: { subject: 'Starter' } }, { type: 'picked_plan', at: 7, data: { subject: 'Starter' } }],
  });
  await write('visit-late', '2025-11-03T03:30:00Z');
  const link = await createLink(db, siteId, { label: 'Example Contact', path: '/work' });
  await write('visit-named', '2025-11-03T05:05:00Z', { linkId: link.id });
  await write('visit-bot', '2025-11-04T05:30:00Z', { isBot: true });
  await write('visit-automated', '2025-11-04T05:35:00Z');
  await db.query(`UPDATE sessions SET device = device || '{"webdriver":true}'::jsonb WHERE sid = 'visit-automated'`);
  await write('visit-staff', '2025-11-02T06:30:00Z', { staff: true, org, geo });
  await write('visit-other-host', '2025-11-02T06:35:00Z', { host: 'other.drilldowns.example', org, geo });
  await write('visit-other-site', '2025-11-02T06:40:00Z', { org, geo }, 'default');
});

afterAll(async () => {
  await db.close();
});

function list(filters: Partial<Parameters<typeof visits>[1]>) {
  return visits(db, { ...opts, ...filters });
}

async function sids(filters: Partial<Parameters<typeof visits>[1]>) {
  return (await list(filters)).stories.map((s) => s.sid);
}

describe('visit drilldowns', () => {
  it('intersects local hour, weekday and day across a DST transition and UTC midnight', async () => {
    expect(await sids({ bucket: '2025-11-02' })).toEqual(['visit-late', 'visit-beta', 'visit-alpha']);
    expect(await sids({ bucket: '2025-11-02T01', weekday: '6', hour: '1', offset: 1 })).toEqual(['visit-alpha']);
    expect(await sids({ weekday: '0', hour: '00' })).toEqual(['visit-named']);
    expect(await sids({ weekday: '0', bucket: '2025-11-02' })).toEqual([]);
    expect(await sids({ hour: '24' })).toEqual([]);
  });

  it('matches the exact action or section on the requested page and combines with search', async () => {
    expect(await sids({ action: 'picked_plan' })).toEqual(['visit-beta', 'visit-alpha']);
    expect(await sids({ action: 'picked_plan', page: '/WORK/' })).toEqual(['visit-alpha']);
    expect(await sids({ action: 'api_saved', page: '/confirmation' })).toEqual(['visit-alpha']);
    expect(await sids({ area: 'details', page: '/work', q: 'vancouver' })).toEqual(['visit-alpha']);
    expect(await sids({ area: 'details', page: '/about' })).toEqual(['visit-beta']);
    expect(await sids({ action: 'plan' })).toEqual([]);
    expect(await sids({ area: 'detail' })).toEqual([]);
    expect(await sids({ action: 'picked_plan', subject: 'Starter' })).toEqual(['visit-beta', 'visit-alpha']);
    expect(await sids({ action: 'picked_plan', subject: 'Starter', page: '/work' })).toEqual(['visit-alpha']);
    expect(await sids({ action: 'picked_plan', subject: 'starter' })).toEqual([]);
  });

  it('preserves actions from Pulse even when earlier unrelated events fill the story cap', async () => {
    const capped = { ...opts, maxKeptEvents: 1 };
    const report = await pulse(db, capped, { actions: ['picked_plan'] });
    const row = report.actions.find((action) => action.page === '/work')!;
    expect(row).toMatchObject({ key: 'picked_plan', visits: 1 });
    const result = await visits(db, { ...capped, action: row.key, page: row.page });
    expect(result.total).toBe(row.visits);
    expect(result.stories[0]?.steps).toContainEqual(expect.objectContaining({ type: 'picked_plan' }));
    expect(result.truncated).toBe(true);
  });

  it('matches an attached action just before midnight for an in-range visit', async () => {
    const otherHost = 'other.drilldowns.example';
    await write('visit-overnight', '2025-11-04T05:00:10Z', {
      host: otherHost,
      events: [{ type: 'before_midnight', at: -11, page: '/confirmation', server: true }],
    });
    const today = { ...opts, range: 'today' as const, host: otherHost };
    const report = await pulse(db, today);
    const row = report.actions.find((action) => action.key === 'before_midnight')!;
    expect(row).toMatchObject({ page: '/confirmation', visits: 1 });
    expect(await sids({ ...today, action: row.key, page: row.page })).toEqual(['visit-overnight']);
  });

  it('round-trips a clipped Pulse path ending in a slash without matching the shorter page', async () => {
    const siteId = 'capped-path';
    const host = 'capped-path.example';
    await createSite(db, { id: siteId, hosts: [host] });
    const site = (await getSite(db, siteId))!;
    const o = { ...opts, siteId, site, config: siteConfig(getConfig(), site), host };
    const parent = '/' + 'a'.repeat(118);
    const path = parent + '/';
    for (const [sid, url] of [['visit-capped-path', path + 'nested'], ['visit-parent-path', parent]] as const) {
      await write(sid, '2025-11-02T12:00:00Z', {
        host,
        pages: [{ path: url, at: 0, active: 10, sections: [['details', 3]] }],
        events: [{ type: 'picked_plan', at: 5 }],
      }, siteId);
    }
    const report = await pulse(db, o);
    expect(report.pages.find((row) => row.path === path)?.visits).toBe(1);
    expect(report.sections.find((row) => row.page === path)?.visits).toBe(1);
    expect(report.actions.find((row) => row.page === path)?.visits).toBe(1);
    expect(await sids({ ...o, page: path })).toEqual(['visit-capped-path']);
    expect(await sids({ ...o, page: path, area: 'details' })).toEqual(['visit-capped-path']);
    expect(await sids({ ...o, page: path, action: 'picked_plan' })).toEqual(['visit-capped-path']);
    expect(await sids({ ...o, page: parent })).toEqual(['visit-parent-path']);
  });

  it('round-trips action pages even when lowercase expands the original path', async () => {
    const siteId = 'unicode-action';
    const host = 'unicode-action.example';
    await createSite(db, { id: siteId, hosts: [host] });
    const site = (await getSite(db, siteId))!;
    const o = { ...opts, siteId, site, config: siteConfig(getConfig(), site), host };
    await write('visit-unicode', '2025-11-02T12:00:00Z', {
      host,
      events: [{ type: 'picked_plan', at: 2, page: '/' + 'İ'.repeat(119), server: true }],
    }, siteId);
    const row = (await pulse(db, o)).actions[0]!;
    expect(row.page.length).toBeLessThanOrEqual(120);
    expect(await sids({ ...o, page: row.page, action: row.key })).toEqual(['visit-unicode']);
  });

  it('opens long dimension labels exactly through the admin API and rejects oversized filters', async () => {
    const network = `Example ${'Regional '.repeat(25)}Broadband`;
    const longSite = 'long-dimensions';
    const host = 'long-dimensions.example';
    await createSite(db, { id: longSite, hosts: [host] });
    await write('visit-long-label', '2025-11-02T12:00:00Z', { host, org: network, geo: { city: 'Example '.repeat(30), country: 'US' } }, longSite);
    await write('visit-short-label', '2025-11-02T13:00:00Z', { host }, longSite);
    const admin = createAdminHandler({ db, demo: true });
    const get = (view: string, filters: Record<string, string> = {}) => admin(new Request(
      `https://analytics.example/admin?${new URLSearchParams({ api: 'analytics.' + view, site: longSite, range: 'all', ...filters })}`,
    ));
    const pulseResponse = await get('pulse');
    expect(pulseResponse.status).toBe(200);
    const report = await pulseResponse.json() as Awaited<ReturnType<typeof pulse>>;
    for (const [key, rows] of [['network', report.networks], ['place', report.places]] as const) {
      const row = rows.find((item) => item.label.length > 200)!;
      expect(row.visits).toBe(1);
      const focused = await get('pulse', { [key]: row.label });
      expect(await focused.json()).toMatchObject({ current: { visits: 1 }, quality: { included: 1 } });
      const response = await get('visits', { [key]: row.label });
      expect(response.status).toBe(200);
      const result = await response.json() as Awaited<ReturnType<typeof visits>>;
      expect(result.total).toBe(row.visits);
      expect(result.stories.map((story) => story.sid)).toEqual(['visit-long-label']);
    }
    const rejected = await get('visits', { network: 'a'.repeat(4097) });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: 'network filter is too long' });
  });

  it('uses the same dimensions as Pulse and preserves site, host and staff scope', async () => {
    const data = await pulse(db, opts);
    expect(data.networks).toContainEqual(expect.objectContaining({ label: org, visits: 1 }));
    for (const [key, rows] of [
      ['sourceLabel', data.sources], ['place', data.places], ['network', data.networks], ['device', data.devices],
    ] as const) {
      for (const row of rows) expect((await list({ [key]: row.label })).total).toBe(row.visits);
    }
    for (const row of data.actions) expect((await list({ action: row.key, page: row.page })).total).toBe(row.visits);
    for (const row of data.sections) expect((await list({ area: row.key, page: row.page })).total).toBe(row.visits);
    expect((await list({ weekday: '6', hour: '1' })).total).toBe(data.hours[6]?.[1]);
    const matched = { sourceLabel: 'Search: google', place: 'Vancouver, British Columbia, CA', network: org, device: 'desktop · Chrome · macOS' };
    expect(await sids(matched)).toEqual(['visit-alpha']);
    expect(await sids({ place: matched.place, network: org })).toEqual(['visit-alpha']);
    expect(await sids({ sourceLabel: 'Direct: Site signature' })).toEqual(['visit-beta']);
    expect(await sids({ campaign: 'site-signature' })).toEqual(['visit-beta']);
    expect(await sids({ campaign: '(none)' })).toEqual([]);
    expect(await sids({ campaign: 'site-signature', sourceLabel: 'Search: google' })).toEqual([]);
    expect(data.sources.map((s) => s.label)).toContain('Link');
    expect(data.sources.map((s) => s.label)).not.toContain('Link: Example Contact');
    expect(await sids({ sourceLabel: 'Link' })).toEqual(['visit-named']);
    expect(await sids({ sourceLabel: 'search: google' })).toEqual([]);
    expect(await sids({ network: 'Unknown', place: 'Unknown', bucket: '2025-11-02' })).toEqual(['visit-late', 'visit-beta']);
  });

  it('matches engagement and return counts and recovers excluded traffic with reasons', async () => {
    expect(await sids({ mode: 'engaged' })).toEqual(['visit-beta', 'visit-alpha']);
    expect(await sids({ mode: 'returning' })).toEqual(['visit-alpha']);
    expect(await sids({ mode: 'excluded' })).toEqual([]);
    expect(await sids({ mode: 'excluded', quality: 'all' })).toEqual(['visit-automated']);
    const excluded = await list({ mode: 'excluded', quality: 'all', includeBots: true });
    expect(excluded.stories.map((s) => s.sid)).toEqual(['visit-automated', 'visit-bot']);
    expect(excluded.stories[0]?.who).toMatchObject({ tier: 'automated', tier_reason: expect.stringContaining('webdriver') });
    expect(excluded.stories[1]?.who).toMatchObject({ tier: 'bot', tier_reason: expect.stringContaining('bot') });
    expect(await sids({ mode: 'excluded', quality: 'all', includeBots: true, tier: 'bot' })).toEqual(['visit-bot']);
  });
});
