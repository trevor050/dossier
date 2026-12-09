import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import { invalidateOutreach, outreachModel } from './model.js';
import { importSends, listSends, updateSend } from './sends.js';
import { accountDetail, accounts, campaigns, hot, prospectDetail, prospects, type Range } from './views.js';

/**
 * Admin routes for outreach (all scoped to `?site=`):
 *
 *   GET  ?api=prospects&days=N        prospects with matched visits in range, plus visits not counted
 *   GET  ?api=prospect&id=<pid>       one prospect: sends, all-time visits with timelines
 *   GET  ?api=campaigns&days=N        rollups by arm/sender/sender domain/campaign/segment, sender checks
 *   GET  ?api=accounts&days=N         network organizations (no consumer ISPs, mobile, hosting)
 *   GET  ?api=account&org=<org>[&asn=N]
 *   GET  ?api=hot                     prospects and target orgs active in the last 24 h, sender checks
 *   GET  ?api=sends                   stored sends
 *   POST ?api=outreach_import         {filename, csv, campaign?, page?, assume_sent?}
 *   POST ?api=send                    {id, sent_at?, bounced?, replied?, call_booked?, reply_type?}
 */

export const OUTREACH_GET_ROUTES = ['prospects', 'prospect', 'campaigns', 'accounts', 'account', 'hot', 'sends'];
export const OUTREACH_POST_ROUTES = ['outreach_import', 'send'];
/** Manifests are CSV text in a JSON body. */
export const IMPORT_BODY_BYTES = 4 * 1024 * 1024;

export class OutreachInputError extends Error {}

function rangeOf(url: URL, now: number): Range {
  const n = Number(url.searchParams.get('days'));
  const days = Number.isFinite(n) && n > 0 ? Math.min(3650, n) : 30;
  return { from: now - days * 86_400_000, to: now + 60_000 };
}

/** Returns the JSON body, or null for "not found". */
export async function outreachGet(db: Db, site: Site, route: string, url: URL): Promise<unknown> {
  if (route === 'sends') return { sends: await listSends(db, site.id) };
  const model = await outreachModel(db, site);
  const range = rangeOf(url, model.generated);
  const meta = { build_ms: model.builtMs, events: model.events };
  switch (route) {
    case 'prospects':
      return { ...prospects(model, range), meta };
    case 'prospect': {
      const id = url.searchParams.get('id');
      if (!id) throw new OutreachInputError('missing id');
      return prospectDetail(model, id);
    }
    case 'campaigns':
      return { ...campaigns(model, range), meta };
    case 'accounts':
      return { ...accounts(model, range), meta };
    case 'account': {
      const org = url.searchParams.get('org');
      if (!org) throw new OutreachInputError('missing org');
      const asn = Number(url.searchParams.get('asn'));
      return accountDetail(model, org, url.searchParams.get('asn') && Number.isFinite(asn) ? asn : null);
    }
    case 'hot':
      return hot(model);
    default:
      return null;
  }
}

export async function outreachPost(db: Db, site: Site, route: string, body: Record<string, unknown>): Promise<unknown> {
  if (route === 'outreach_import') {
    if (typeof body.csv !== 'string' || !body.csv.trim()) throw new OutreachInputError('csv is required');
    const filename = typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim().slice(0, 200) : 'import.csv';
    const result = await importSends(db, site.id, {
      filename,
      csv: body.csv,
      campaign: typeof body.campaign === 'string' ? body.campaign : undefined,
      page: typeof body.page === 'string' ? body.page : undefined,
      assumeSent: body.assume_sent === true,
    });
    invalidateOutreach(db, site.id);
    return result;
  }
  if (route === 'send') {
    const id = Number(body.id);
    if (!Number.isInteger(id) || id <= 0) throw new OutreachInputError('missing id');
    let ok: boolean;
    try {
      ok = await updateSend(db, site.id, id, body as Parameters<typeof updateSend>[3]);
    } catch (err) {
      throw new OutreachInputError(err instanceof Error ? err.message : 'invalid send');
    }
    invalidateOutreach(db, site.id);
    return ok ? { ok: true } : null;
  }
  return null;
}
