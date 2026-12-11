import { crmTestDb } from './crm-test-db.js';
import { beforeAll, afterAll, describe, expect, test } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Db } from '../../src/server/db.js';
import { migrate } from '../../src/server/migrations.js';
import { createSite } from '../../src/server/sites.js';
import { importAttioSnapshot } from '../../src/server/outreach/attio-snapshot.js';
for (const engine of ['pglite', ...(process.env.DOSSIER_TEST_PG ? ['postgres'] : [])])
  describe(`snapshot ${engine}`, () => {
    let db: Db;
    let dir: string;
    const siteId = `snapshot-${engine}`;
    beforeAll(async () => {
      db = await crmTestDb(engine);
      await migrate(db);
      await createSite(db, { id: siteId });
      dir = mkdtempSync(join(tmpdir(), 'dossier-synthetic-'));
    }, 30_000);
    afterAll(async () => {
      await db.close();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    test('lossless baseline, original authors/dates, cold cleanup, and exact rerun idempotency', async () => {
      const val = (value: unknown) => [{ value, active_from: '2026-12-01T13:00:00Z' }];
      const people = ['cold', 'warm'].map((id) => ({
        id: { record_id: id },
        values: {
          email_addresses: [{ email_address: `${id}@example.test` }],
          company: [{ target_record_id: 'company' }],
          name: [{ full_name: `Person ${id}` }],
        },
      }));
      const entries = people.map((p) => ({
        id: { entry_id: `entry-${p.id.record_id}`, list_id: 'list-id' },
        parent_record_id: p.id.record_id,
        parent_object: 'people',
        created_at: '2026-11-01T12:00:00Z',
        entry_values: {
          wave: val('Wave 1'),
          stage: [
            { status: { title: p.id.record_id === 'warm' ? 'Replied' : 'Sent' }, active_from: '2026-12-01T13:00:00Z' },
          ],
          next_step: val('Await signature'),
          waiting_on: [{ option: { title: 'Prospect' }, active_from: '2026-12-01T13:00:00Z' }],
          touch_2_due: val('2026-12-15T13:00:00Z'),
          lead_number: val(7),
        },
      }));
      const files = {
        list_entries: entries,
        people,
        companies: [{ id: { record_id: 'company' }, values: { name: val('Example Org') } }],
        members: [{ id: { workspace_member_id: 'member' }, first_name: 'Sam', last_name: 'Example' }],
        attributes: { list: [], people: [], companies: [] },
        threads: [
          {
            id: { thread_id: 'thread' },
            _on: { list_entry: 'entry-warm' },
            comments: [
              {
                id: { comment_id: 'comment' },
                created_at: '2026-11-03T12:00:00Z',
                author: { type: 'workspace-member', id: 'member' },
                content_plaintext: 'A dated comment',
              },
            ],
          },
        ],
        notes: [
          {
            id: { note_id: 'note' },
            parent_object: 'companies',
            parent_record_id: 'company',
            created_at: '2026-11-02T12:00:00Z',
            created_by_actor: { type: 'workspace-member', id: 'member' },
            title: 'Context',
            content_plaintext: 'A dated company note',
          },
        ],
      };
      for (const [name, value] of Object.entries(files))
        writeFileSync(join(dir, `${name}.json`), JSON.stringify(value));
      const first = await importAttioSnapshot(db, siteId, dir, { listSlug: 'example-list' });
      expect(first).toMatchObject({ entries: 2, imported: 2, notes: 3 });
      const sends = (await db.query('SELECT * FROM sends WHERE site_id=$1 ORDER BY email', [siteId])).rows;
      expect(sends[0]).toMatchObject({ waiting_on: null, next_step: null, lead_number: '7' });
      expect(sends[1]).toMatchObject({ waiting_on: 'Prospect', next_step: 'Await signature' });
      const events = (await db.query('SELECT * FROM prospect_events WHERE site_id=$1 ORDER BY id', [siteId])).rows;
      expect(events.filter((e) => e.kind === 'import')).toHaveLength(2);
      expect(events.find((e) => e.kind === 'import')!.value).toMatchObject({
        snapshot: { entry: { entry_values: { next_step: val('Await signature') } } },
      });
      const comment = events.find((e) => e.text === 'A dated comment')!;
      expect(comment.actor).toBe('Sam Example');
      expect(new Date(String(comment.at)).toISOString()).toBe('2026-11-03T12:00:00.000Z');
      expect(await importAttioSnapshot(db, siteId, dir, { listSlug: 'example-list' })).toMatchObject({
        entries: 2,
        imported: 0,
        notes: 0,
      });
      expect((await db.query('SELECT id FROM prospect_events WHERE site_id=$1', [siteId])).rows).toHaveLength(
        events.length,
      );

      const { syncFromCrm } = await import('../../src/server/outreach/crm.js');
      await syncFromCrm(db, siteId, {
        source: 'attio:example-list',
        links: 'existing',
        pull: async () => [
          {
            email: 'warm@example.test',
            campaign: 'Wave 1',
            externalId: 'entry-warm',
            stage: 'Replied',
            crmNotes: [
              {
                id: 'comment',
                at: '2026-11-03T12:00:00Z',
                author: 'Sam Example',
                text: 'A dated comment',
                resolved: false,
              },
            ],
          },
        ],
      });
      const current = (
        await db.query('SELECT crm_notes FROM sends WHERE site_id=$1 AND external_id=$2', [siteId, 'entry-warm'])
      ).rows[0]!;
      expect((current.crm_notes as { text: string }[]).filter((n) => n.text === 'A dated comment')).toHaveLength(1);
      expect(
        (await db.query("SELECT id FROM prospect_events WHERE site_id=$1 AND kind='note'", [siteId])).rows,
      ).toHaveLength(3);
    });
    test('keeps unassigned records and notes as person-keyed history without inventing email addresses', async () => {
      const files = {
        list_entries: [
          {
            id: { entry_id: 'no-email-entry' },
            parent_record_id: 'no-email',
            parent_object: 'people',
            created_at: '2026-12-01T00:00:00Z',
            entry_values: {},
          },
        ],
        people: [{ id: { record_id: 'no-email' }, values: {} }],
        companies: [],
        members: [],
        attributes: { list: [], people: [], companies: [] },
        threads: [],
        notes: [
          {
            id: { note_id: 'orphan' },
            parent_object: 'people',
            parent_record_id: 'no-email',
            created_at: '2026-12-02T00:00:00Z',
            content_plaintext: 'No email yet',
          },
        ],
      };
      for (const [name, value] of Object.entries(files))
        writeFileSync(join(dir, `${name}.json`), JSON.stringify(value));
      expect(await importAttioSnapshot(db, siteId, dir)).toMatchObject({
        imported: 0,
        unassigned_events: 2,
        unattached_notes: 1,
      });
      expect(await importAttioSnapshot(db, siteId, dir)).toMatchObject({ imported: 0, unassigned_events: 0 });
      const events = (
        await db.query('SELECT send_id,person_key FROM prospect_events WHERE site_id=$1 AND person_key=$2', [
          siteId,
          'people:no-email',
        ])
      ).rows;
      expect(events).toHaveLength(2);
      expect(events.every((e) => e.send_id === null)).toBe(true);
    });
  });
