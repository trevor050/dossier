import { crmTestDb } from './crm-test-db.js';
import { beforeAll, afterAll, describe, expect, test } from 'vitest';
import { type Db } from '../../src/server/db.js';
import { migrate } from '../../src/server/migrations.js';
import { createSite } from '../../src/server/sites.js';
import { outreachPost } from '../../src/server/outreach/api.js';
import { getSite } from '../../src/server/sites.js';

for (const engine of ['pglite', ...(process.env.DOSSIER_TEST_PG ? ['postgres'] : [])])
  describe(`native CRM ${engine}`, () => {
    let db: Db;
    beforeAll(async () => {
      db = await crmTestDb(engine);
      await migrate(db);
      await createSite(db, { id: `native-${engine}`, name: 'Example', hosts: ['example.test'] });
    }, 30_000);
    afterAll(async () => db?.close());
    test('writes current state and immutable event together; dated notes retain their actor', async () => {
      const site = (await getSite(db, `native-${engine}`))!;
      const result = (await outreachPost(db, site, 'prospect.upsert', {
        email: 'person@example.test',
        wave: 'Wave 1',
        stage: 'Replied',
      })) as any;
      expect(result).toMatchObject({ ok: true, created: true });
      const id = result.send_id;
      await outreachPost(db, site, 'prospect.set', {
        send_id: id,
        next_step: 'Send agreement',
        waiting_on: 'Prospect',
      });
      await outreachPost(db, site, 'prospect.note', {
        send_id: id,
        text: 'Original dated note',
        at: '2026-12-01T15:00:00Z',
      });
      const { rows } = await db.query(
        `SELECT * FROM prospect_events WHERE site_id=$1 AND send_id=$2 ORDER BY created_at,id`,
        [site.id, id],
      );
      expect(
        rows.some(
          (r) =>
            r.kind === 'note' &&
            r.text === 'Original dated note' &&
            new Date(String(r.at)).toISOString() === '2026-12-01T15:00:00.000Z',
        ),
      ).toBe(true);
      await expect(
        db.query('UPDATE prospect_events SET actor=$1 WHERE site_id=$2', ['changed', site.id]),
      ).rejects.toThrow(/append.only/i);
      await expect(db.query('DELETE FROM prospect_events WHERE site_id=$1', [site.id])).rejects.toThrow(/append.only/i);
      await expect(db.exec('TRUNCATE prospect_events')).rejects.toThrow(/append.only/i);
    });
    test('rejects cold waiting fields, unknown stages and cross-site writes without partial state', async () => {
      const site = (await getSite(db, `native-${engine}`))!;
      await expect(
        outreachPost(db, site, 'prospect.upsert', {
          email: 'cold@example.test',
          wave: 'Wave 2',
          stage: 'Sent',
          next_step: 'Call',
        }),
      ).rejects.toThrow(/reply|conversation/i);
      await expect(
        outreachPost(db, site, 'prospect.upsert', { email: 'cold@example.test', wave: 'Wave 2', stage: 'Imaginary' }),
      ).rejects.toThrow(/stage/i);
      expect(
        (await db.query('SELECT id FROM sends WHERE site_id=$1 AND email=$2', [site.id, 'cold@example.test'])).rows,
      ).toHaveLength(0);
      await expect(outreachPost(db, site, 'prospect.set', { send_id: 2147483647, stage: 'Replied' })).rejects.toThrow(
        /not found/i,
      );
    });
    test('a later native stage/next step survives an older or unclocked Attio pull', async () => {
      const { syncFromCrm } = await import('../../src/server/outreach/crm.js');
      const site = (await getSite(db, `native-${engine}`))!;
      const old = new Date('2026-11-01T15:00:00Z');
      const record = {
        email: 'drift@example.test',
        campaign: 'Wave 1',
        externalId: 'drift-entry',
        stage: 'Replied',
        nextStep: 'Old CRM instruction',
        waitingOn: 'Us' as const,
        nextStepUpdatedAt: old,
        waitingOnUpdatedAt: old,
        fieldTimes: { stage: old.toISOString(), next_step: old.toISOString(), waiting_on: old.toISOString() },
      };
      const crm = { source: 'attio:test', links: 'existing' as const, pull: async () => [record] };
      await syncFromCrm(db, site.id, crm);
      const row = (
        await db.query('SELECT * FROM sends WHERE site_id=$1 AND external_id=$2', [site.id, record.externalId])
      ).rows[0]!;
      await outreachPost(db, site, 'prospect.set', {
        send_id: row.id,
        stage: 'Door 2',
        next_step: 'Native instruction',
        waiting_on: 'Prospect',
      });
      await syncFromCrm(db, site.id, crm);
      let after = (await db.query('SELECT * FROM sends WHERE site_id=$1 AND id=$2', [site.id, row.id])).rows[0]!;
      expect(after).toMatchObject({
        stage: 'Door 2',
        next_step: 'Native instruction',
        waiting_on: 'Prospect',
        door2: true,
      });
      const nativePeriod = after.waiting_period_at;
      await outreachPost(db, site, 'prospect.set', { send_id: row.id, next_step: 'Edited without new waiting period' });
      after = (await db.query('SELECT * FROM sends WHERE site_id=$1 AND id=$2', [site.id, row.id])).rows[0]!;
      expect(after.waiting_period_at).toEqual(nativePeriod);
    });

    test('email + wave stays unique when attaching or moving external identities', async () => {
      const site = (await getSite(db, `native-${engine}`))!;
      const first = (await outreachPost(db, site, 'prospect.upsert', {
        email: 'one@example.test',
        wave: 'Identity',
        external_id: 'one',
        stage: 'Replied',
      })) as { send_id: number };
      await outreachPost(db, site, 'prospect.upsert', {
        email: 'two@example.test',
        wave: 'Identity',
        external_id: 'two',
        stage: 'Sent',
      });
      await expect(
        outreachPost(db, site, 'prospect.upsert', { external_id: 'one', email: 'two@example.test', wave: 'Identity' }),
      ).rejects.toThrow(/already uses/);
      await expect(
        outreachPost(db, site, 'prospect.set', { send_id: first.send_id, external_id: null }),
      ).rejects.toThrow(/external_id/);
    });
    test('audit insert failure rolls back current state, and repeated native upserts preserve the tracked link', async () => {
      const { upsertSends } = await import('../../src/server/outreach/sends.js');
      const site = (await getSite(db, `native-${engine}`))!;
      await upsertSends(
        db,
        site.id,
        'synthetic.csv',
        [{ email: 'link@example.test', campaign: 'Tracked', token: 'syntheticcode', stage: 'Sent' }],
        { outcomes: 'sticky', links: 'mint' },
      );
      const before = (
        await db.query('SELECT * FROM sends WHERE site_id=$1 AND email=$2', [site.id, 'link@example.test'])
      ).rows[0]!;
      const { writeProspect } = await import('../../src/server/outreach/prospect-state.js');
      const result = await writeProspect(
        db,
        site,
        'upsert',
        { email: 'link@example.test', wave: 'Tracked', stage: 'Replied', external_id: 'adopt-native' },
        { source: 'cli', actor: 'Runner' },
      );
      expect(result.send_id).toBe(Number(before.id));
      expect(
        (await db.query('SELECT native_updated_at FROM sends WHERE site_id=$1 AND id=$2', [site.id, result.send_id]))
          .rows[0]!.native_updated_at,
      ).toBeTruthy();
      expect(
        (await db.query('SELECT link_id FROM sends WHERE site_id=$1 AND id=$2', [site.id, result.send_id])).rows[0]!
          .link_id,
      ).toBe(before.link_id);
      const repeat = await writeProspect(
        db,
        site,
        'upsert',
        { email: 'link@example.test', wave: 'Tracked', stage: 'Replied', external_id: 'adopt-native' },
        { source: 'cli', actor: 'Runner' },
      );
      expect(repeat.event_ids).toEqual([]);
      expect(repeat.created).toBe(false);
      await db.exec(`CREATE FUNCTION fail_native_audit() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN IF NEW.actor='rollback-fixture' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$;
   CREATE TRIGGER fail_native_audit BEFORE INSERT ON prospect_events FOR EACH ROW EXECUTE FUNCTION fail_native_audit();`);
      await expect(
        writeProspect(
          db,
          site,
          'set',
          { send_id: result.send_id, stage: 'Won' },
          { source: 'cli', actor: 'rollback-fixture' },
        ),
      ).rejects.toThrow(/audit unavailable/);
      expect(
        (await db.query('SELECT stage FROM sends WHERE site_id=$1 AND id=$2', [site.id, result.send_id])).rows[0]!
          .stage,
      ).toBe('Replied');
      await expect(
        writeProspect(
          db,
          site,
          'upsert',
          { email: 'rollback@example.test', wave: 'Rollback', stage: 'Sent' },
          { source: 'cli', actor: 'rollback-fixture' },
        ),
      ).rejects.toThrow(/audit unavailable/);
      expect(
        (await db.query('SELECT id FROM sends WHERE site_id=$1 AND email=$2', [site.id, 'rollback@example.test'])).rows,
      ).toHaveLength(0);
    });
  });
