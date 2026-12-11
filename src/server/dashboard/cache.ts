import type { Db } from '../db.js';

/** Bounded per-database cache (hard 60-second freshness limit); state writes are always joined after this cache. */
export class DashboardCache<T> {
  private dbs = new WeakMap<Db, Map<string, { at: number; value?: T; pending?: Promise<T> }>>();
  async get(db: Db, key: string, build: () => Promise<T>, now = Date.now()): Promise<T> {
    let map = this.dbs.get(db);
    if (!map) this.dbs.set(db, (map = new Map()));
    let entry = map.get(key);
    if (entry?.value && now - entry.at < 60_000) return entry.value;
    if (!entry) {
      if (map.size >= 64) map.delete(map.keys().next().value!);
      map.set(key, (entry = { at: 0 }));
    }
    if (!entry.pending) {
      const target = entry;
      target.pending = build().then((v) => { target.value = v; target.at = now; return v; }).finally(() => { target.pending = undefined; });
    }
    if (entry.value && now - entry.at < 60_000) {
      void entry.pending!.catch(() => {});
      return entry.value;
    }
    return entry.pending!;
  }
  clear(db: Db) { this.dbs.delete(db); }
}

const epochs=new WeakMap<Db,number>();
export const dashboardEpoch=(db:Db)=>epochs.get(db)??0;
export const invalidateDashboard=(db:Db)=>epochs.set(db,dashboardEpoch(db)+1);
