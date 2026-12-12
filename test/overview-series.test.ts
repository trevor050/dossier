import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgliteDb, type Db } from '../src/server/db.js';
import { migrate } from '../src/server/migrations.js';
import { createSite, siteConfig, type Site } from '../src/server/sites.js';
import { writeVisit } from '../src/demo/visit-writer.js';
import { overview, type ReportOpts } from '../src/server/analytics/report.js';
import { getConfig } from '../src/server/config.js';

const NOW = new Date('2026-12-12T18:30:00Z');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

describe('overview comparison with the previous period', () => {
  let db: Db;
  let site: Site;
  let opts: ReportOpts;
  beforeAll(async () => {
    db = await createPgliteDb();
    await migrate(db);
    site = await createSite(db, { id: 'series', hosts: ['series.example'] });
    const visits: Array<[string, string]> = [
      ['y-morning', '2026-12-11T10:05:00Z'], // yesterday, before the same-time cutoff
      ['y-evening', '2026-12-11T20:05:00Z'], // yesterday, after it: in the chart, not in the KPI comparison
      ['t-9a', '2026-12-12T09:05:00Z'],
      ['t-9b', '2026-12-12T09:40:00Z'],
      ['t-17', '2026-12-12T17:10:00Z'],
    ];
    for (const [id, at] of visits)
      await writeVisit(db, site.id, { sid: `s-${id}`, vid: `v-${id}`, start: new Date(at), ua: UA, screen: '1920x1080', landing: '/', pages: [{ path: '/', at: 0, active: 30, scroll: 40 }] });
    opts = { siteId: site.id, site, config: siteConfig(getConfig(), site), range: 'today', host: null, includeBots: false, includeStaff: false, quality: 'all', now: NOW };
  });
  afterAll(async () => db.close());

  it('runs today hourly to midnight, leaves hours ahead empty and aligns all of yesterday', async () => {
    const r = await overview(db, opts);
    expect(r.series.hourly).toBe(true);
    expect(r.series.keys).toHaveLength(24);
    expect(r.series.keys[0]).toBe('2026-12-12T00');
    expect(r.series.visits[9]).toBe(2);
    expect(r.series.visits[17]).toBe(1);
    expect(r.series.visits[18]).toBe(0); // the current hour has started
    expect(r.series.visits[19]).toBeNull(); // still ahead
    expect(r.series.prev?.[10]).toBe(1);
    expect(r.series.prev?.[20]).toBe(1); // after the cutoff, still drawn
  });

  it('compares KPIs with yesterday only up to the same time of day', async () => {
    const r = await overview(db, opts);
    expect(r.kpis.visits).toBe(3);
    expect(r.prev?.visits).toBe(1);
  });

  it('has no comparison when the data does not reach back a full previous period', async () => {
    const r = await overview(db, { ...opts, range: '7d' });
    expect(r.prev).toBeNull();
    expect(r.series.prev).toBeNull();
    expect(r.series.keys).toHaveLength(7);
    expect(r.series.visits.every((v) => v != null)).toBe(true);
  });
});
