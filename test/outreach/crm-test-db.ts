import { randomUUID } from 'node:crypto';
import { createPgDb, createPgliteDb, type Db } from '../../src/server/db.js';
export async function crmTestDb(engine: string): Promise<Db> {
  if (engine === 'pglite') return createPgliteDb();
  const admin = createPgDb(process.env.DOSSIER_TEST_PG!);
  const schema = `crm_${randomUUID().replaceAll('-', '')}`;
  await admin.exec(`CREATE DATABASE ${schema}`);
  const url = new URL(process.env.DOSSIER_TEST_PG!);
  url.pathname = `/${schema}`;
  const db = createPgDb(url.toString());
  return {
    ...db,
    async close() {
      await db.close();
      await admin.exec(`DROP DATABASE ${schema}`);
      await admin.close();
    },
  };
}
