import type { Db } from '../db.js';
import type { Site } from '../sites.js';
import { invalidateOutreach, outreachModel } from './model.js';
import { importSends, listSends, updateSend } from './sends.js';
import { accountDetail, accounts, campaigns, hot, prospectDetail, prospects, sendAnalytics, type Range } from './views.js';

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
 *   GET  ?api=send_analytics          inferred activity per send (for CRM push-back)
 *   POST ?api=outreach_import         {filename, csv, campaign?, page?, assume_sent?}
 *   POST ?api=send                    {id, sent_at?, bounced?, replied?, door1?, door2?, call_booked?, opted_out?, excluded?, stage?, reply_type?}
 */

export const OUTREACH_GET_ROUTES = ['prospects', 'prospect', 'campaigns', 'accounts', 'account', 'hot', 'sends', 'send_analytics'];
export const OUTREACH_POST_ROUTES = ['outreach_import', 'send'];
/** Manifests are CSV text in a JSON body. */
export const IMPORT_BODY_BYTES = 4 * 1024 * 1024;

export class OutreachInputError extends Error {}

const RANGE_DAYS: Record<string, number> = { '7d': 7, '30d': 30, '90d': 90, all: 3650 };

/** UTC offset of `timeZone` at instant `t`, in ms (wall clock minus UTC). */
function offsetAt(t: number, timeZone: string): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
      .formatToParts(t)
      .map((p) => [p.type, p.value]),
  );
  const wall = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return wall - Math.floor(t / 1000) * 1000;
}

/**
 * Midnight of `now`'s local day in `timeZone` (UTC when unset), as epoch ms. Uses the offset in
 * force at that midnight, not now's, so DST days (23 or 25 hours) start at the right instant.
 */
export function startOfDay(now: number, timeZone?: string): number {
  const tz = timeZone || 'UTC';
  const local = new Date(now + offsetAt(now, tz));
  const midnightWall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  let t = midnightWall - offsetAt(midnightWall - offsetAt(now, tz), tz);
  // A second pass settles the case where the guess fell on the other side of a transition.
  t = midnightWall - offsetAt(t, tz);
  return t;
}

/** `?range=today|7d|30d|90d|all` (the dashboard shell) or `?days=N`; default 30 days. */
function rangeOf(url: URL, now: number, site: Site): Range {
  const to = now + 60_000;
  const range = url.searchParams.get('range');
  if (range === 'today') return { from: startOfDay(now, (site.settings as { timezone?: string }).timezone), to };
  const n = Number(url.searchParams.get('days'));
  const days = range && RANGE_DAYS[range] ? RANGE_DAYS[range]! : Number.isFinite(n) && n > 0 ? Math.min(3650, n) : 30;
  return { from: now - days * 86_400_000, to };
}

/** Returns the JSON body, or null for "not found". */
export async function outreachGet(db: Db, site: Site, route: string, url: URL): Promise<unknown> {
  if (route === 'sends') return { sends: await listSends(db, site.id) };
  const model = await outreachModel(db, site);
  const range = rangeOf(url, model.generated, site);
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
    case 'send_analytics':
      return { generated: new Date(model.generated).toISOString(), sends: sendAnalytics(model) };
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
