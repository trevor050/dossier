import { crmTestDb } from './crm-test-db.js';
import { beforeAll, afterAll, describe, expect, test, vi } from 'vitest';
import { type Db } from '../../src/server/db.js';
import { migrate } from '../../src/server/migrations.js';
import { createSite, getSite } from '../../src/server/sites.js';
import { writeProspect } from '../../src/server/outreach/prospect-state.js';
import { syncFromCrm, pushToCrm } from '../../src/server/outreach/crm.js';
import { diffAttio } from '../../src/server/outreach/crm-reconcile.js';
import { AttioClient, AttioListSync } from '../../src/server/outreach/attio.js';
for (const engine of ['pglite', ...(process.env.DOSSIER_TEST_PG ? ['postgres'] : [])])
  describe(`cutover ${engine}`, () => {
    let db: Db;
    const siteId = `cutover-${engine}`;
    beforeAll(async () => {
      db = await crmTestDb(engine);
      await migrate(db);
      await createSite(db, { id: siteId });
    }, 30_000);
    afterAll(async () => db.close());
    test('field ownership, newer remote values, notes survive pull, drift is inspectable', async () => {
      const site = (await getSite(db, siteId))!;
      const row = await writeProspect(
        db,
        site,
        'upsert',
        { email: 'owner@example.test', wave: 'One', stage: 'Replied', external_id: 'owner-entry' },
        { source: 'cli', actor: 'Runner' },
      );
      const at = new Date(Date.now() - 30_000).toISOString();
      await writeProspect(
        db,
        site,
        'note',
        { send_id: row.send_id, at, text: 'Private original note' },
        { source: 'api', actor: 'verified@example.test' },
      );
      await writeProspect(
        db,
        site,
        'set',
        {
          send_id: row.send_id,
          next_step: 'Native new step',
          waiting_on: 'Prospect',
          hook: 'Native hook',
          bounced: false,
        },
        { source: 'cli', actor: 'Runner' },
      );
      const record = {
        email: 'owner@example.test',
        campaign: 'One',
        externalId: 'owner-entry',
        stage: 'Bounced',
        hook: 'Old hook',
        nextStep: 'Old step',
        crmNotes: [],
        fieldTimes: { stage: at, bounced: at, hook: at, next_step: at },
      };
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await syncFromCrm(db, siteId, { source: 'attio:example', links: 'existing', pull: async () => [record] });
        const state = (await db.query('SELECT * FROM sends WHERE site_id=$1 AND id=$2', [siteId, row.send_id]))
          .rows[0]!;
        expect(state).toMatchObject({
          stage: 'Replied',
          hook: 'Native hook',
          next_step: 'Native new step',
          bounced: false,
        });
        expect(state.crm_notes).toMatchObject([{ text: 'Private original note' }]);
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Private|Native new step|owner@example/);
        const diff = await diffAttio(db, siteId, [record]);
        expect(diff.differing).toBe(1);
        expect(diff.rows[0]!.fields).toContain('hook');
        // An authoritative later field update is allowed; clocks are independent of sync time.
        const later = new Date(Date.now() + 1000).toISOString();
        await syncFromCrm(db, siteId, {
          source: 'attio:example',
          links: 'existing',
          pull: async () => [
            { ...record, stage: 'Door 1', fieldTimes: { stage: later, replied: later, door1: later } },
          ],
        });
        expect(
          (await db.query('SELECT stage,hook FROM sends WHERE site_id=$1 AND id=$2', [siteId, row.send_id])).rows[0],
        ).toMatchObject({ stage: 'Door 1', hook: 'Native hook' });
      } finally {
        warn.mockRestore();
      }
    });
    test('off skips pull/push without making a request, including concrete connector calls', async () => {
      const site = (await getSite(db, siteId))!,
        pull = vi.fn(),
        push = vi.fn();
      const previous = process.env.DOSSIER_ATTIO;
      process.env.DOSSIER_ATTIO = 'off';
      try {
        await syncFromCrm(db, siteId, { source: 'attio:example', pull, push });
        await pushToCrm(db, site, { source: 'attio:example', pull, push });
        expect(pull).not.toHaveBeenCalled();
        expect(push).not.toHaveBeenCalled();
        const fetch = vi.fn();
        const connector = new AttioListSync({
          client: new AttioClient({ token: 'synthetic-token', fetch }),
          listSlug: 'example',
        });
        expect(await connector.pull()).toEqual([]);
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.DOSSIER_ATTIO;
        else process.env.DOSSIER_ATTIO = previous;
      }
    });
  });
