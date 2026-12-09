import pg from 'pg';

export type Row = Record<string, unknown>;

/**
 * Minimal database surface Dossier needs. Implemented by a `pg` Pool for real
 * deployments and by PGlite for demo mode and tests.
 */
export interface Db {
  query<T extends Row = Row>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run one or more statements without parameters (used by migrations). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
  /**
   * Run `fn` in one transaction on one connection (BEGIN/COMMIT, ROLLBACK on throw). Optional:
   * callers fall back to plain statements when a custom Db does not provide it.
   */
  transaction?<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}

/** `fn` in a transaction when the Db supports one, else on the Db itself. */
export function inTransaction<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  return db.transaction ? db.transaction(fn) : fn(db);
}

let override: Db | null = null;
let pooled: Db | null = null;

export function databaseUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return (
    env.DOSSIER_DATABASE_URL ||
    env.DATABASE_URL ||
    env.POSTGRES_URL ||
    env.POSTGRES_PRISMA_URL ||
    env.POSTGRES_URL_NON_POOLING ||
    undefined
  );
}

/**
 * Connection string for schema changes. Prefers a direct (unpooled) connection when the
 * platform provides one, as Neon and Vercel Postgres do; the runtime keeps using the pooled URL.
 */
export function migrationUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.DOSSIER_MIGRATE_URL || env.DATABASE_URL_UNPOOLED || env.POSTGRES_URL_NON_POOLING || databaseUrl(env);
}

export function createPgDb(connectionString: string, env: NodeJS.ProcessEnv = process.env): Db {
  const sslMode = (env.DOSSIER_DB_SSL ?? '').toLowerCase();
  const pool = new pg.Pool({
    connectionString,
    max: Math.max(1, Math.min(20, Number(env.DOSSIER_DB_POOL_MAX ?? 3) || 3)),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 8_000,
    // Only relax certificate checks when the operator explicitly asks for it.
    ...(sslMode === 'no-verify' ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  pool.on('error', (err) => {
    console.error('[dossier] postgres pool error:', err.message);
  });
  return {
    async query<T extends Row = Row>(text: string, params: unknown[] = []) {
      const res = await pool.query(text, params as unknown[]);
      return { rows: res.rows as T[] };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      const tx: Db = {
        async query<R extends Row = Row>(text: string, params: unknown[] = []) {
          const res = await client.query(text, params as unknown[]);
          return { rows: res.rows as R[] };
        },
        async exec(sql: string) {
          await client.query(sql);
        },
        async close() {},
      };
      try {
        await client.query('BEGIN');
        const out = await fn(tx);
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

/** Create an embedded Postgres (PGlite). In-memory unless `dataDir` is given. */
export async function createPgliteDb(dataDir?: string): Promise<Db> {
  let mod: typeof import('@electric-sql/pglite');
  try {
    mod = await import('@electric-sql/pglite');
  } catch {
    throw new Error(
      'Demo mode needs the optional dependency @electric-sql/pglite. Install it with: npm install @electric-sql/pglite',
    );
  }
  const db = dataDir ? new mod.PGlite(dataDir) : new mod.PGlite();
  await db.waitReady;
  return {
    async query<T extends Row = Row>(text: string, params: unknown[] = []) {
      const res = await db.query<T>(text, params as unknown[]);
      return { rows: res.rows };
    },
    async exec(sql: string) {
      await db.exec(sql);
    },
    async close() {
      await db.close();
    },
    // PGlite runs one connection: a transaction holds it, other queries wait their turn.
    async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      return db.transaction(async (t) =>
        fn({
          async query<R extends Row = Row>(text: string, params: unknown[] = []) {
            const res = await t.query<R>(text, params as unknown[]);
            return { rows: res.rows };
          },
          async exec(sql: string) {
            await t.exec(sql);
          },
          async close() {},
        }),
      );
    },
  };
}

/** Use a specific database (tests, demo mode, custom hosting). Pass `null` to reset. */
export function setDb(db: Db | null): void {
  override = db;
}

/** The active database, or `null` when no connection string is configured. */
export function getDb(): Db | null {
  if (override) return override;
  if (pooled) return pooled;
  const url = databaseUrl();
  if (!url) return null;
  pooled = createPgDb(url);
  return pooled;
}

export async function closeDb(): Promise<void> {
  const db = override ?? pooled;
  override = null;
  pooled = null;
  if (db) await db.close();
}
