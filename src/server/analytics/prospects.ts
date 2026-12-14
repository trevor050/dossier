import type { Db } from '../db.js';
import { outreachModel, type OutreachModel } from '../outreach/model.js';
import { moduleOn, type Site } from '../sites.js';

/**
 * Prospect lens
 * -------------
 * Which visits the outreach model credits to a prospect we are working: the same counted
 * matches the prospect views use (`status === 'matched'`: a link code, a recognized browser,
 * an own-domain scan, or a confident org or town match after a confirmed send). Ambiguous,
 * unconfirmed and before-send candidates are not included.
 *
 * Used by the "target" segment, so a school or town on a consumer ISP counts as a target buyer
 * once outreach has attributed it, and to name the organization in visit lists. Built once per
 * cached outreach model (the model itself is cached per site and data version).
 */
export type ProspectLens = {
  /** Session id -> the prospect's organization (or label). */
  sids: ReadonlyMap<string, { pid: string; label: string }>;
  /** Network hashes of matched units that are not sessions (unattached server events). */
  nets: ReadonlySet<string>;
};

export const EMPTY_LENS: ProspectLens = { sids: new Map(), nets: new Set() };

const fromModel = new WeakMap<OutreachModel, ProspectLens>();

export function lensOf(model: OutreachModel): ProspectLens {
  let lens = fromModel.get(model);
  if (lens) return lens;
  const sids = new Map<string, { pid: string; label: string }>();
  const nets = new Set<string>();
  for (const r of model.records) {
    if (r.status !== 'matched' || !r.pid) continue;
    if (r.sid) {
      const p = model.book.byPid.get(r.pid);
      const d = p?.toDict();
      sids.set(r.sid, { pid: r.pid, label: (d?.org || p?.label() || r.pid).trim() });
    } else if (r.unit.startsWith('n:')) {
      nets.add(r.unit.slice(2));
    }
  }
  lens = { sids, nets };
  fromModel.set(model, lens);
  return lens;
}

/** The site's prospect lens; empty (and no model built) for a site without outreach sends. */
export async function prospectLens(db: Db, site: Site): Promise<ProspectLens> {
  if (!moduleOn(site, 'outreach')) return EMPTY_LENS;
  const { rows } = await db.query<{ any: boolean }>(`SELECT EXISTS (SELECT 1 FROM sends WHERE site_id = $1) AS any`, [site.id]);
  if (!rows[0]?.any) return EMPTY_LENS;
  return lensOf(await outreachModel(db, site));
}
