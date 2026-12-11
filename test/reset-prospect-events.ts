import type { Db } from '../src/server/db.js';
/** Fixture teardown runs as schema owner. Production never bypasses immutable history. */
export async function truncateFixture(db: Db, sql: string) {
  await db.exec(
    `ALTER TABLE prospect_events DISABLE TRIGGER prospect_events_immutable; ${sql}; ALTER TABLE prospect_events ENABLE TRIGGER prospect_events_immutable`,
  );
}
