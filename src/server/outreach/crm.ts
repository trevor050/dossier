import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import { invalidateOutreach, outreachModel } from './model.js';
import { upsertSends, type ImportResult, type SendInput } from './sends.js';
import { sendAnalytics, type SendAnalytics } from './views.js';

/**
 * CRM sync
 * --------
 * A CRM of record (Attio first) is a source of sends, like a manifest file: one record per
 * contact email + campaign + arm, with the pipeline stage and the actual send time. A
 * connector implements `CrmSync`; `syncFromCrm` stores what it pulls and `pushToCrm`
 * writes per-send site analytics back. Neither direction ever mixes the two kinds of data:
 * the CRM's stages fill ground-truth columns, Dossier's numbers go back as separate fields.
 *
 * Mapping (see STAGE_OUTCOMES in sends.ts): Replied, Door 1, Door 2, Call booked, Opt-out,
 * Bounced and Excluded fill their own outcome columns; outcomes from a CRM are sticky, so a
 * contact that moves from Door 2 to Call booked keeps door2. A record counts as sent only
 * with an actual send time (`sentAt`); a "Sent" stage without one is stored as planned and
 * reported as a warning.
 */

/** One CRM record, already mapped to Dossier's fields by the connector. */
export type CrmSendRecord = Omit<SendInput, 'line' | 'token' | 'outcomes'> & {
  /** The CRM's id for the record (e.g. an Attio list entry id). */
  externalId: string;
};

export interface CrmSync {
  /** Short source name, e.g. `attio:wave_1_outreach_dec_2026`. Sends are keyed within it. */
  readonly source: string;
  /**
   * `mint` (default): records without a link get a new link code (the CRM sends Dossier's links).
   * `existing`: only links already stored for the person (e.g. from the send manifest) are used.
   */
  readonly links?: 'mint' | 'existing';
  /** Every record of the list or view being synced. */
  pull(): Promise<CrmSendRecord[]>;
  /** Write analytics onto the matching records. Returns what failed, never throws for one record. */
  push?(rows: SendAnalytics[]): Promise<{ updated: number; failed: Array<{ externalId: string | null; error: string }> }>;
}

/** Pull from the CRM and upsert its records as sends (outcomes sticky). */
export async function syncFromCrm(db: Db, siteId: string, crm: CrmSync): Promise<ImportResult> {
  const records = await crm.pull();
  const result = await upsertSends(db, siteId, crm.source, records.map((r, i) => ({ ...r, line: i + 1 })), { outcomes: 'sticky', links: crm.links ?? 'mint' });
  invalidateOutreach(db, siteId);
  return result;
}

/** Per-send analytics of one CRM source's sends (what `pushToCrm` writes back). */
export async function crmAnalytics(db: Db, site: Site, source: string): Promise<SendAnalytics[]> {
  const model = await outreachModel(db, site);
  return sendAnalytics(model).filter((r) => r.source === source);
}

/** Push per-send analytics (visits, last visit, engaged time, score, hot, sender check, own-domain scan, confidence). */
export async function pushToCrm(db: Db, site: Site, crm: CrmSync) {
  if (!crm.push) throw new Error(`${crm.source} does not accept analytics`);
  return crm.push(await crmAnalytics(db, site, crm.source));
}
