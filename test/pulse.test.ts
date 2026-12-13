import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { visits } from '../src/server/analytics/explore.js';
import { pulse, type PulseCohort } from '../src/server/analytics/pulse.js';
import { getConfig } from '../src/server/config.js';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, siteConfig, type Site } from '../src/server/sites.js';
import { writeVisit } from '../src/demo/visit-writer.js';
import type { ReportOpts } from '../src/server/analytics/report.js';

describe('pulse analytics', () => {
  let db: Db, site: Site, opts: ReportOpts;
  const now = new Date('2026-05-12T16:00:00Z');
  beforeAll(async () => {
    db = await createPgliteDb(); await migrate(db);
    site = await createSite(db, { id: 'pulse-test', hosts: ['example.test'], settings: { timezone: 'America/New_York' } });
    const visit = (sid: string, time: string, extra: Partial<Parameters<typeof writeVisit>[2]> = {}) => writeVisit(db, site.id, {
      sid, vid: `visitor-${sid}`, start: new Date(time), host: 'example.test', pages: [{ path: '/', at: 0, active: 40, sections: [['intro', 20]] }, { path: '/work', at: 42, active: 5 }], ...extra,
    });
    // Establish a complete comparison period.
    await visit('baseline1', '2026-04-28T02:00:00Z');
    await visit('prior0001', '2026-05-02T15:00:00Z');
    await visit('lateprev1', '2026-05-05T17:00:00Z');
    await visit('previous1', '2026-05-08T15:00:00Z', { events: [
      { at: 2, type: 'piece_interacted' },
      { at: 3, type: 'piece_interacted' },
      { at: 4, type: 'piece_interacted' },
    ] });
    await visit('current01', '2026-05-12T14:00:00Z', { events: [
      { at: 0, type: 'visit' },
      { at: 1, type: 'dossier_test' },
      { at: 5, type: 'piece_interacted', data: { message: 'private-example-secret' } },
      { at: 6, type: 'piece_interacted', data: { email: 'person@example.test' } },
    ] });
    await visit('noise0001', '2026-05-12T15:00:00Z', { isBot: true });
    await visit('staff0001', '2026-05-12T15:10:00Z', { staff: true });
    await visit('other0001', '2026-05-12T15:20:00Z', { host: 'other.example.test' });
    opts = { siteId: site.id, site, config: siteConfig(getConfig(), site), range: 'today', host: 'example.test', includeBots: false, includeStaff: false, now };
  });
  afterAll(async () => { await db.close(); });
  it('aggregates filtered visits and keeps excluded quality population visible', async () => {
    const p = await pulse(db, opts);
    expect(p.tz).toBe('America/New_York');
    expect(p.current).toMatchObject({ visits: 1, people: 1, views: 2, engaged: 1, seconds: 45, conversions: 0 });
    expect(p.quality).toMatchObject({ total: 2, included: 1, tiers: expect.arrayContaining([expect.objectContaining({ key: 'bot', visits: 1, included: 0 })]) });
    expect(p.previous?.visits).toBe(0);
    expect(p.hours[1]![10]).toBe(1);
    expect(p.pages).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/', views: 1, deep: 1, seconds: 40 }), expect.objectContaining({ path: '/work', exits: 1 })]));
    expect(p.sections).toEqual([expect.objectContaining({ key: 'intro', visits: 1, seconds: 20 })]);
    expect(p.actions).toEqual([expect.objectContaining({ key: 'piece_interacted', count: 2, visits: 1, page: '/' })]);
    expect(JSON.stringify(p)).not.toContain('private-example-secret');
    expect(JSON.stringify(p)).not.toContain('person@example.test');
  });
  it('aligns previous partial-day series and honors filters', async () => {
    const p = await pulse(db, { ...opts, range: '7d' });
    expect(p.previous?.visits).toBe(1);
    expect(p.series.find(s => s.key === '2026-05-12')).toMatchObject({
      visits: 1, people: 1, views: 2, engaged: 1, conversions: 0,
      previous: { visits: 0, people: 0, views: 0, engaged: 0, conversions: 0 },
    });
    expect(p.series.find(s => s.key === '2026-05-08')?.visits).toBe(1);
    expect((await pulse(db, { ...opts, includeBots: true })).current.visits).toBe(2);
    expect((await pulse(db, { ...opts, includeStaff: true })).current.visits).toBe(2);
    expect((await pulse(db, { ...opts, segment: 'nonexistent' })).current.visits).toBe(0);
  });
  it('counts visits with a goal once even when that event occurs repeatedly', async () => {
    const p = await pulse(db, { ...opts, config: { ...opts.config, goals: [{ name: 'piece_interacted', label: 'Interaction' }] } });
    expect(p.current.conversions).toBe(1);
    expect(p.actions[0]).toMatchObject({ label: 'Interaction', count: 2, visits: 1 });
  });
  it('leaves an incomplete baseline and untracked buckets unknown', async () => {
    const p = await pulse(db, { ...opts, range: '30d' });
    expect(p.previous).toBeNull();
    expect(p.series[0]).toMatchObject({ visits: null, people: null, views: null, engaged: null, conversions: null });
    expect(p.series.find(s => s.key === '2026-05-04')).toMatchObject({ visits: 0, people: 0, views: 0, engaged: 0, conversions: 0 });
    expect(p.series.every(s => s.previous === null)).toBe(true);
  });
  it('does not retain previous actions and still counts every conversion with a detail cap', async () => {
    const o = {
      ...opts, range: '7d' as const, maxKeptEvents: 1,
      config: { ...opts.config, goals: [{ name: 'piece_interacted', label: 'Interaction' }] },
    };
    const baseline = await pulse(db, { ...o, now: new Date('2026-05-15T16:00:00Z') }, { actions: [] });
    expect(baseline.truncated).toBe(false);
    expect(baseline.previous).toMatchObject({ visits: 3, people: 3, views: 6, engaged: 3, conversions: 1 });
    expect(baseline.current.conversions).toBe(1);
    expect(baseline.actions).toEqual([]);

    const capped = await pulse(db, o, { actions: ['piece_interacted'], subjects: { piece_interacted: {} } });
    expect(capped.truncated).toBe(true);
    expect(capped.current.conversions).toBe(2);
    expect(capped.actions).toEqual([expect.objectContaining({ key: 'piece_interacted', count: 1, visits: 1 })]);
  });

  it('groups exact allowlisted subjects and keeps mixed action/page rows complete', async () => {
    const overlongSubject = 'private-long-subject-'.repeat(10);
    const subjectSite = await createSite(db, { id: 'pulse-subjects', hosts: [] });
    const o = { ...opts, siteId: subjectSite.id, site: subjectSite, host: null, quality: 'all' as const };
    await writeVisit(db, subjectSite.id, {
      sid: 'subject-one', vid: 'subject-visitor', start: new Date('2026-05-12T14:00:00Z'),
      landing: '/?utm_campaign=Winter+showcase&utm_source=newsletter&utm_content=secret-newsletter-content',
      spaViews: true,
      pages: [
        { path: '/', at: 0, active: 20, sections: [['intro', 8, 'Introduction']] },
        { path: '/work', at: 20, active: 25, sections: [['intro', 11, 'Work introduction']], spa: true },
        { path: '/', at: 45, active: 10, sections: [['intro', 5, 'Introduction']] },
      ],
      events: [
        { at: 5, type: 'piece_interacted', data: { subject: 'demo-1', email: 'example-person@example.test' } },
        { at: 6, type: 'piece_interacted', data: { subject: 'demo-1' } },
        { at: 7, type: 'piece_interacted', data: { subject: 'demo-2' } },
        { at: 22, type: 'piece_interacted', data: { subject: 'demo-1' } },
        { at: 25, type: 'piece_interacted', data: { subject: 'visitor-entered-secret' } },
        { at: 30, type: 'piece_interacted', data: { subject: { code: 'demo-2' } } },
        { at: 32, type: 'piece_interacted', data: { subject: 'Demo-1' } },
        { at: 34, type: 'piece_interacted', data: { subject: 'inherited-code' } },
        { at: 36, type: 'piece_interacted', data: { subject: '__proto__' } },
        { at: 38, type: 'inherited_action', data: { subject: 'inherited-code' } },
        { at: 46, type: 'another_action' },
        { at: 48, type: 'excluded_action' },
        { at: 49, type: 'long_action', data: { subject: overlongSubject } },
      ],
    });
    await writeVisit(db, subjectSite.id, {
      sid: 'subject-two', vid: 'subject-visitor', start: new Date('2026-05-12T15:00:00Z'),
      landing: '/?utm_source=newsletter&o=opaque-outreach-code',
      pages: [{ path: '/', at: 0, active: 4, sections: [['intro', 2, 'Introduction']] }],
      events: [{ at: 2, type: 'piece_interacted', data: { subject: 'demo-1' } }],
    });
    const codes = Object.assign(Object.create({ 'inherited-code': 'Leaked code' }) as Record<string, string>, {
      'demo-1': 'First demo', 'demo-2': 'Second demo',
    });
    const subjects = Object.assign(
      Object.create({ inherited_action: { 'inherited-code': 'Leaked action' } }) as Record<string, Record<string, string>>,
      { piece_interacted: codes, long_action: { [overlongSubject]: 'Overlong subject' } },
    );

    const p = await pulse(db, o, { actions: ['another_action', 'piece_interacted', 'inherited_action', 'long_action', 'another_action'], subjects });
    expect(p.actions.map(({ label: _label, ...row }) => row)).toEqual([
      { key: 'another_action', page: '/', count: 1, visits: 1 },
      { key: 'piece_interacted', page: '/work', count: 6, visits: 1 },
      { key: 'piece_interacted', page: '/', count: 3, visits: 2, subject: 'demo-1', subjectLabel: 'First demo' },
      { key: 'piece_interacted', page: '/', count: 1, visits: 1, subject: 'demo-2', subjectLabel: 'Second demo' },
      { key: 'inherited_action', page: '/work', count: 1, visits: 1 },
      { key: 'long_action', page: '/', count: 1, visits: 1 },
    ]);
    for (const row of p.actions) {
      const detail = await visits(db, { ...o, action: row.key, page: row.page, subject: row.subject });
      expect(detail.total).toBe(row.visits);
    }
    expect(p.campaigns).toEqual([{ label: 'Winter showcase', visits: 1, engaged: 1, conversions: 0 }]);
    expect((await visits(db, { ...o, campaign: p.campaigns[0]!.label })).total).toBe(1);
    expect(p.current).toMatchObject({ visits: 2, people: 1, views: 4, engaged: 1, conversions: 0 });
    expect(p.sections).toEqual([
      { key: 'intro', label: 'Introduction', page: '/', visits: 2, seconds: 15 },
      { key: 'intro', label: 'Work introduction', page: '/work', visits: 1, seconds: 11 },
    ]);
    for (const value of [
      'example-person@example.test', 'visitor-entered-secret', 'inherited-code', 'Leaked code', 'Leaked action',
      overlongSubject, 'Overlong subject', 'secret-newsletter-content', 'opaque-outreach-code', 'excluded_action', 'subject-visitor', 'subject-one',
    ]) expect(JSON.stringify(p)).not.toContain(value);
  });

  it('skips SQL action discovery whenever an allowlist is present', async () => {
    let discoveryCalls = 0;
    const watched: Db = {
      ...db,
      query(sql, params) {
        if (sql.includes('GROUP BY e.type ORDER BY COUNT(*)')) discoveryCalls++;
        return db.query(sql, params);
      },
    };
    await pulse(watched, opts, { actions: [] });
    await pulse(watched, opts, { actions: ['piece_interacted'] });
    expect(discoveryCalls).toBe(0);
    await pulse(watched, opts);
    expect(discoveryCalls).toBe(1);
  });

  it('flags an action discovery cap after excluding tracker plumbing', async () => {
    const cappedSite = await createSite(db, { id: 'pulse-action-cap', hosts: [] });
    await writeVisit(db, cappedSite.id, {
      sid: 'limit-visit', vid: 'limit-visitor', start: new Date('2026-05-12T14:00:00Z'),
      pages: [{ path: '/', at: 0, active: 25 }],
      events: [{ at: 5, type: 'custom_action' }, { at: 6, type: 'custom_action' }],
    });
    const o = { ...opts, site: cappedSite, siteId: cappedSite.id, host: null };
    const addTypes = (prefix: string, count: number) => db.query(
      `INSERT INTO events (sid, vid, site_id, ts, type)
       SELECT 'limit-visit', 'limit-visitor', $1, '2026-05-12T14:00:08Z', $2 || n::text
         FROM generate_series(1, $3::integer) n`,
      [cappedSite.id, prefix, count],
    );
    await addTypes('dossier_', 250);
    const full = await pulse(db, o);
    expect(full.truncated).toBe(false);
    expect(full.actions).toEqual([{ key: 'custom_action', label: 'Custom action', page: '/', count: 2, visits: 1 }]);
    await addTypes('other_action_', 200);
    const capped = await pulse(db, o);
    expect(capped.truncated).toBe(true);
    expect(capped.current).toMatchObject({ visits: 1, people: 1, views: 1 });
    expect(capped.actions[0]?.key).toBe('custom_action');
  });

  it('shows the newest bins for an all-time window longer than the chart', async () => {
    const oldSite = await createSite(db, { id: 'pulse-old', hosts: [] });
    const o = { ...opts, siteId: oldSite.id, site: oldSite, host: null, range: 'all' as const };
    for (const [sid, time] of [['old', '2012-01-01T12:00:00Z'], ['new', '2026-05-12T12:00:00Z']] as const) {
      await writeVisit(db, oldSite.id, { sid, vid: sid, start: new Date(time), pages: [{ path: '/', at: 0, active: 25 }] });
    }
    const p = await pulse(db, o, { actions: [] });
    expect(p.truncated).toBe(true);
    expect(p.current.visits).toBe(2);
    expect(p.previous).toBeNull();
    expect(p.series).toHaveLength(4000);
    expect(p.series.at(-1)).toMatchObject({ key: '2026-05-12', visits: 1, previous: null });
  });
  it('keeps a skipped comparison hour unknown after a DST change', async () => {
    const dstSite = await createSite(db, { id: 'pulse-dst', hosts: [], settings: { timezone: 'America/New_York' } });
    const o = { ...opts, site: dstSite, siteId: dstSite.id, host: null, now: new Date('2026-03-09T08:00:00Z') };
    await writeVisit(db, dstSite.id, {
      sid: 'dst-baseline', vid: 'dst-visitor', start: new Date('2026-03-07T15:00:00Z'),
      pages: [{ path: '/', at: 0, active: 20 }],
    });
    const p = await pulse(db, o, { actions: [] });
    expect(p.previous?.visits).toBe(0);
    expect(p.series.find(x => x.key.endsWith('T01'))?.previous?.visits).toBe(0);
    expect(p.series.find(x => x.key.endsWith('T02'))?.previous).toBeNull();
    expect(p.series.find(x => x.key.endsWith('T03'))?.previous?.visits).toBe(0);
  });
  it('filters current, previous, breakdowns, quality, and supported drilldowns to the same cohort', async () => {
    const cohortSite = await createSite(db, {
      id: 'pulse-cohort', hosts: [], settings: { labels: { 'source:showcase': 'Site showcase' } },
    });
    const write = (sid: string, at: string, extra: Partial<Parameters<typeof writeVisit>[2]> = {}) =>
      writeVisit(db, cohortSite.id, {
        sid, vid: sid, start: new Date(at), org: 'Example Broadband',
        landing: '/?utm_source=newsletter&utm_campaign=showcase',
        geo: { city: 'Newark', region: 'New Jersey', country: 'US' },
        pages: [{ path: '/', at: 0, active: 25, sections: [['intro', 8, 'Introduction']] }],
        events: [{ at: 5, type: 'piece_interacted' }],
        ...extra,
      });
    await write('cohort-coverage', '2026-05-10T12:00:00Z');
    await write('cohort-previous', '2026-05-11T13:00:00Z');
    await write('cohort-previous-direct', '2026-05-11T13:05:00Z', { landing: '/' });
    await write('cohort-current', '2026-05-12T13:00:00Z');
    await write('cohort-current-direct', '2026-05-12T13:05:00Z', { landing: '/' });
    await write('cohort-bot', '2026-05-12T13:10:00Z', { isBot: true });
    const o = { ...opts, site: cohortSite, siteId: cohortSite.id, host: null };
    const config = { actions: ['piece_interacted'] };
    const cohort: PulseCohort = {
      sourceLabel: 'Email: Site showcase',
      campaign: 'showcase',
      device: 'desktop · Chrome · macOS',
      place: 'Newark, New Jersey, US',
      network: 'Example Broadband',
    };
    const p = await pulse(db, o, config, cohort);
    expect(p.current).toMatchObject({ visits: 1, people: 1, views: 1, engaged: 1, conversions: 0 });
    expect(p.previous).toMatchObject({ visits: 1, people: 1, views: 1, engaged: 1, conversions: 0 });
    expect(p.series.find(s => s.key === '2026-05-12T13')).toMatchObject({ visits: 1, previous: { visits: 1 } });
    expect(p.hours[1]![13]).toBe(1);
    expect(p.quality).toMatchObject({ total: 2, included: 1, tiers: expect.arrayContaining([expect.objectContaining({ key: 'bot', visits: 1 })]) });
    expect(p.sources).toEqual([{ label: cohort.sourceLabel, visits: 1, engaged: 1, conversions: 0 }]);
    expect(p.actions).toEqual([{ key: 'piece_interacted', label: 'Piece interacted', page: '/', count: 1, visits: 1 }]);
    expect(p.sections).toEqual([{ key: 'intro', label: 'Introduction', page: '/', seconds: 8, visits: 1 }]);
    expect((await visits(db, { ...o, ...cohort, page: '/', action: 'piece_interacted' })).total).toBe(1);

    for (const field of Object.keys(cohort)) {
      const empty = await pulse(db, o, config, { ...cohort, [field]: 'unmatched' });
      expect(empty.current.visits).toBe(0);
      expect(empty.previous?.visits).toBe(0);
      expect(empty.quality.total).toBe(0);
      expect(empty.actions).toEqual([]);
    }
  });

  it('skips the prospect lens for unsegmented reports only', async () => {
    let lensQueries = 0;
    const watched: Db = {
      ...db,
      query(sql, params) {
        if (sql.includes('SELECT EXISTS (SELECT 1 FROM sends')) lensQueries++;
        return db.query(sql, params);
      },
    };
    await pulse(watched, opts, { actions: [] });
    expect(lensQueries).toBe(0);
    await pulse(watched, { ...opts, segment: 'target' }, { actions: [] });
    expect(lensQueries).toBeGreaterThan(0);
  });

  it('keeps current visits and their comparison in the final hour after a half-hour shift', async () => {
    const howe = await createSite(db, { id: 'pulse-howe', hosts: [], settings: { timezone: 'Australia/Lord_Howe' } });
    const dates = [
      ['coverage', '2026-10-02T12:00:00Z'],
      ['comparison', '2026-10-02T16:34:00Z'],
      ['current', '2026-10-03T16:04:00Z'],
    ] as const;
    for (const [sid, at] of dates) {
      await writeVisit(db, howe.id, {
        sid: `howe-${sid}`, vid: `howe-${sid}`, start: new Date(at),
        pages: [{ path: '/', at: 0, active: 18 }],
      });
    }
    const o = { ...opts, site: howe, siteId: howe.id, host: null, now: new Date('2026-10-03T16:05:00Z') };
    const p = await pulse(db, o, { actions: [] });
    expect(p.current.visits).toBe(1);
    expect(p.previous?.visits).toBe(1);
    expect(p.series.at(-1)).toMatchObject({ key: '2026-10-04T03', visits: 1, previous: { visits: 1 } });
  });
});
