import { Book, Prospect } from '../../outreach/index.js';
import type { BookOptions } from '../../outreach/index.js';
import {
  allowedDomain,
  domainOf,
  inferSegment,
  isChecked,
  manifestLocation,
  normHeader,
  notesDomains,
  parseManifest,
  parseWhen,
  placeKey,
  splitList,
} from '../../outreach/manifest.js';
import { normalizeSegment } from '../../outreach/links.js';
import type { CsvRow } from '../../outreach/manifest.js';
import type { Db } from '../db.js';
import { makeCode } from '../links.js';

/**
 * Outreach sends
 * --------------
 * A campaign groups sends. A send is one email to one person; the person's tracked link
 * is an ordinary Dossier link whose code is the outreach token (`?o=<code>` when the site's
 * `link_params` include `o`). Imports are idempotent: a row is keyed by (manifest, email, arm),
 * or by its token when it has no email, and re-importing a manifest only updates what changed.
 */

export type SendRow = {
  id: number;
  site_id: string;
  campaign: string | null;
  link_id: string | null;
  manifest: string;
  send_order: string;
  email: string;
  name: string;
  title: string;
  org: string;
  county: string;
  segment: string | null;
  towns: string[];
  domains: string[];
  cc: string[];
  arm: string;
  sender: string;
  planned_at: string | null;
  sent_at: string | null;
  bounced: boolean;
  replied: boolean;
  reply_type: string;
  call_booked: boolean;
  notes: string;
};

const TOKEN_RE = /^[0-9a-z]{4,32}$/;

/** Columns read on top of the manifest aliases in `parseManifest`. */
const EXTRA_ALIASES: Record<string, string> = {
  campaign: 'campaign', campaignname: 'campaign', sequence: 'campaign',
  segment: 'segment', orgtype: 'segment', vertical: 'segment', sector: 'segment',
  token: 'token', code: 'token', linkcode: 'token', o: 'token',
  page: 'page', landingpage: 'page', path: 'page',
  plannedat: 'planned_at', planned: 'planned_at',
  company: 'org_name', account: 'org_name', district: 'org_name', companyname: 'org_name',
  first: 'first_name', firstname: 'first_name', givenname: 'first_name',
  last: 'last_name', lastname: 'last_name', surname: 'last_name',
  sender: 'sender_mailbox', from: 'sender_mailbox', mailbox: 'sender_mailbox',
  workemail: 'contact_email', mail: 'contact_email',
};

function canonical(row: CsvRow): CsvRow {
  const out: CsvRow = { ...row };
  for (const [k, v] of Object.entries(row)) {
    const c = EXTRA_ALIASES[normHeader(k)];
    if (c && !out[c]) out[c] = v;
  }
  if (!out.contact_name && (out.first_name || out.last_name)) out.contact_name = [out.first_name, out.last_name].filter(Boolean).join(' ');
  return out;
}

export type ImportOptions = {
  /** Source file name. A leading YYYY-MM-DD is the planned send date for `send_window_et`. */
  filename: string;
  csv: string;
  /** Campaign for every row; otherwise the row's campaign, then its arm, then the file name. */
  campaign?: string;
  /** Landing path for new links (default: the row's page, else `/`). */
  page?: string;
  /** Treat planned times as sent. A measurement compromise: rows that never went out count. */
  assumeSent?: boolean;
};

export type ImportResult = {
  rows: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: Array<{ row: number; reason: string }>;
  campaigns: string[];
  links: Array<{ email: string; name: string; org: string; campaign: string; token: string; path: string }>;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const sameDay = (a: string | Date | null, b: string | Date | null) =>
  (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);

/** Import one manifest or prospect CSV into a site's campaigns and sends. */
export async function importSends(db: Db, siteId: string, opts: ImportOptions): Promise<ImportResult> {
  const manifest = parseManifest(opts.filename, opts.csv);
  const result: ImportResult = { rows: 0, created: 0, updated: 0, unchanged: 0, skipped: [], campaigns: [], links: [] };
  const campaignIds = new Map<string, number>();

  for (const [i, raw] of manifest.rows.entries()) {
    result.rows++;
    const rowNo = i + 2; // header is line 1
    const row = canonical(raw);
    const email = (row.contact_email ?? '').trim().toLowerCase();
    const token = (row.token ?? '').trim().toLowerCase();
    if (email && !email.includes('@')) {
      result.skipped.push({ row: rowNo, reason: `not an email address: ${email}` });
      continue;
    }
    if (!email && !token) {
      result.skipped.push({ row: rowNo, reason: 'no email and no token' });
      continue;
    }
    if (token && !TOKEN_RE.test(token)) {
      result.skipped.push({ row: rowNo, reason: `token must be 4-32 lowercase letters and digits: ${token}` });
      continue;
    }
    const arm = (row.arm ?? '').trim();
    const campaignName = (opts.campaign || row.campaign || arm || manifest.stem).trim().slice(0, 120);

    let planned: Date | null = null;
    let sent: Date | null = null;
    try {
      planned = row.planned_at ? parseWhen(row.planned_at) : manifest.date ? parseWhen('', manifest.date, row.send_window_et) : null;
      sent = row.sent_at ? parseWhen(row.sent_at) : null;
    } catch {
      result.skipped.push({ row: rowNo, reason: 'invalid send window' });
      continue;
    }
    if (row.sent_at && !sent) {
      result.skipped.push({ row: rowNo, reason: `invalid sent_at: ${row.sent_at}` });
      continue;
    }
    if (!sent && opts.assumeSent) sent = planned;

    let campaignId = campaignIds.get(campaignName);
    if (campaignId === undefined) {
      const { rows } = await db.query<{ id: string | number }>(
        `INSERT INTO campaigns (site_id, name, arm, sender, segment) VALUES ($1, $2, NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''))
         ON CONFLICT (site_id, name) DO UPDATE SET
           arm = COALESCE(campaigns.arm, EXCLUDED.arm), sender = COALESCE(campaigns.sender, EXCLUDED.sender),
           segment = COALESCE(campaigns.segment, EXCLUDED.segment), updated_at = NOW()
         RETURNING id`,
        [siteId, campaignName, arm, row.sender_mailbox ?? '', row.segment ? normalizeSegment(row.segment) : ''],
      );
      campaignId = Number(rows[0]!.id);
      campaignIds.set(campaignName, campaignId);
      result.campaigns.push(campaignName);
    }

    const { county, towns } = manifestLocation(row);
    const fields = {
      send_order: row.send_order ?? '',
      name: (row.contact_name ?? '').slice(0, 200),
      title: (row.contact_title ?? '').slice(0, 200),
      org: (row.org_name ?? '').slice(0, 200),
      county: county.replace(/\s*county$/i, '').slice(0, 100),
      segment: row.segment ? normalizeSegment(row.segment) : null,
      towns: towns.slice(0, 50),
      domains: splitList(`${row.website ?? ''} ${row.domains ?? ''}`)
        .map((d) => d.toLowerCase().replace(/^https?:\/\/|\/.*$|^www\./g, ''))
        .filter(Boolean)
        .slice(0, 50),
      cc: splitList(row.cc_emails).map((c) => c.toLowerCase()).filter((c) => c.includes('@')).slice(0, 20),
      arm,
      sender: (row.sender_mailbox ?? '').trim().toLowerCase(),
      bounced: isChecked(row.bounced),
      replied: isChecked(row.replied),
      reply_type: row.reply_type ?? '',
      call_booked: isChecked(row.call_booked),
      notes: (row.notes ?? '').slice(0, 2000),
    };
    const sendKey = email ? `${email}|${arm}` : `token:${token}`;
    const { rows: existingRows } = await db.query<SendRow & { campaign_id: number | null }>(
      `SELECT * FROM sends WHERE site_id = $1 AND manifest = $2 AND send_key = $3`,
      [siteId, manifest.stem, sendKey],
    );
    const existing = existingRows[0];

    // The person's link: their own token, the link this send already has, the link they got for the
    // same campaign in another manifest, or a new opaque code.
    let linkId = token || existing?.link_id || null;
    if (!linkId && email) {
      const { rows } = await db.query<{ link_id: string }>(
        `SELECT link_id FROM sends WHERE site_id = $1 AND lower(email) = $2 AND campaign_id = $3 AND link_id IS NOT NULL ORDER BY id LIMIT 1`,
        [siteId, email, campaignId],
      );
      linkId = rows[0]?.link_id ?? null;
    }
    const path = normalizePath(row.page || opts.page || '/');
    const label = [fields.name, fields.org].filter(Boolean).join(', ') || email || token;
    try {
      linkId = await ensureLink(db, siteId, linkId, label, path, campaignName);
    } catch (err) {
      result.skipped.push({ row: rowNo, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const params = [
      siteId, campaignId, linkId, manifest.stem, sendKey, fields.send_order, email, fields.name, fields.title, fields.org,
      fields.county, fields.segment, fields.towns, fields.domains, fields.cc, fields.arm, fields.sender, iso(planned), iso(sent),
      fields.bounced, fields.replied, fields.reply_type, fields.call_booked, fields.notes,
    ];
    if (!existing) {
      await db.query(
        `INSERT INTO sends (site_id, campaign_id, link_id, manifest, send_key, send_order, email, name, title, org, county, segment,
                            towns, domains, cc, arm, sender, planned_at, sent_at, bounced, replied, reply_type, call_booked, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14::text[], $15::text[], $16, $17,
                 $18::timestamptz, $19::timestamptz, $20, $21, $22, $23, $24)`,
        params,
      );
      result.created++;
    } else {
      // Empty cells keep what is stored; outcome columns always follow the file.
      const merged = {
        name: fields.name || existing.name, title: fields.title || existing.title, org: fields.org || existing.org,
        county: fields.county || existing.county, segment: fields.segment ?? existing.segment,
        towns: fields.towns.length ? fields.towns : existing.towns, domains: fields.domains.length ? fields.domains : existing.domains,
        cc: fields.cc.length ? fields.cc : existing.cc, sender: fields.sender || existing.sender,
        send_order: fields.send_order || existing.send_order, notes: fields.notes || existing.notes,
        reply_type: fields.reply_type || existing.reply_type,
        planned_at: planned ? iso(planned) : existing.planned_at, sent_at: sent ? iso(sent) : existing.sent_at,
      };
      const changed =
        Number(existing.campaign_id) !== campaignId || existing.link_id !== linkId ||
        (['name', 'title', 'org', 'county', 'segment', 'sender', 'send_order', 'notes', 'reply_type'] as const).some(
          (k) => (merged[k] ?? null) !== (existing[k] ?? null),
        ) ||
        (['towns', 'domains', 'cc'] as const).some((k) => merged[k].join('\n') !== (existing[k] ?? []).join('\n')) ||
        !sameDay(merged.planned_at, existing.planned_at) || !sameDay(merged.sent_at, existing.sent_at) ||
        fields.bounced !== existing.bounced || fields.replied !== existing.replied || fields.call_booked !== existing.call_booked;
      if (changed) {
        await db.query(
          `UPDATE sends SET campaign_id = $2, link_id = $3, name = $4, title = $5, org = $6, county = $7, segment = $8,
             towns = $9::text[], domains = $10::text[], cc = $11::text[], sender = $12, send_order = $13, notes = $14, reply_type = $15,
             planned_at = $16::timestamptz, sent_at = $17::timestamptz, bounced = $18, replied = $19, call_booked = $20, updated_at = NOW()
           WHERE id = $1`,
          [existing.id, campaignId, linkId, merged.name, merged.title, merged.org, merged.county, merged.segment, merged.towns,
            merged.domains, merged.cc, merged.sender, merged.send_order, merged.notes, merged.reply_type, merged.planned_at,
            merged.sent_at, fields.bounced, fields.replied, fields.call_booked],
        );
        result.updated++;
      } else result.unchanged++;
    }
    result.links.push({ email, name: fields.name, org: fields.org, campaign: campaignName, token: linkId, path });
  }
  return result;
}

function normalizePath(p: string): string {
  const v = p.trim() || '/';
  return (v.startsWith('/') ? v : `/${v}`).slice(0, 300);
}

/** Return the link id to use, creating the link when it does not exist yet. */
async function ensureLink(db: Db, siteId: string, id: string | null, label: string, path: string, campaign: string): Promise<string> {
  if (id) {
    const { rows } = await db.query<{ site_id: string }>(`SELECT site_id FROM links WHERE id = $1`, [id]);
    if (rows[0]) {
      if (rows[0].site_id !== siteId) throw new Error(`token ${id} belongs to another site`);
      return id;
    }
    const clash = await db.query(`SELECT 1 FROM links WHERE site_id = $1 AND slug = $2`, [siteId, id]);
    if (clash.rows.length) throw new Error(`token ${id} is already another link's name`);
  } else {
    id = makeCode();
    for (let i = 0; i < 5; i++) {
      const taken = await db.query(`SELECT 1 FROM links WHERE id = $1 OR slug = $1`, [id]);
      if (!taken.rows.length) break;
      id = makeCode();
    }
  }
  await db.query(
    `INSERT INTO links (id, slug, label, path, note, site_id) VALUES ($1, $1, $2, $3, $4, $5)`,
    [id, label.slice(0, 80), path, `Outreach: ${campaign}`.slice(0, 500), siteId],
  );
  // Visits that already used the code before it was imported.
  await db.query(`UPDATE sessions SET link_id = $1 WHERE site_id = $2 AND link_id IS NULL AND lower(ref_tag) = $1`, [id, siteId]);
  return id;
}

export async function listSends(db: Db, siteId: string, opts: { campaign?: string } = {}): Promise<SendRow[]> {
  const { rows } = await db.query<SendRow & { id: string | number }>(
    `SELECT s.id, s.site_id, c.name AS campaign, s.link_id, s.manifest, s.send_order, s.email, s.name, s.title, s.org, s.county,
            s.segment, s.towns, s.domains, s.cc, s.arm, s.sender, s.planned_at, s.sent_at, s.bounced, s.replied, s.reply_type,
            s.call_booked, s.notes
       FROM sends s LEFT JOIN campaigns c ON c.id = s.campaign_id
      WHERE s.site_id = $1 AND ($2::text IS NULL OR c.name = $2)
      ORDER BY s.manifest, s.send_order, s.id`,
    [siteId, opts.campaign ?? null],
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    planned_at: r.planned_at ? new Date(r.planned_at).toISOString() : null,
    sent_at: r.sent_at ? new Date(r.sent_at).toISOString() : null,
    towns: r.towns ?? [],
    domains: r.domains ?? [],
    cc: r.cc ?? [],
  }));
}

export type SendPatch = { sent_at?: string | null; bounced?: boolean; replied?: boolean; call_booked?: boolean; reply_type?: string };

/** Record what happened to one send (sent, bounced, replied, call booked). */
export async function updateSend(db: Db, siteId: string, id: number, patch: SendPatch): Promise<boolean> {
  let sent: string | null | undefined;
  if (patch.sent_at === null) sent = null;
  else if (typeof patch.sent_at === 'string') {
    const t = new Date(patch.sent_at);
    if (!Number.isFinite(t.getTime())) throw new Error('sent_at must be an ISO 8601 time');
    sent = t.toISOString();
  }
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : null);
  const { rows } = await db.query(
    `UPDATE sends SET
       sent_at = CASE WHEN $3::boolean THEN $4::timestamptz ELSE sent_at END,
       bounced = COALESCE($5::boolean, bounced), replied = COALESCE($6::boolean, replied),
       call_booked = COALESCE($7::boolean, call_booked), reply_type = COALESCE($8, reply_type), updated_at = NOW()
     WHERE id = $1 AND site_id = $2 RETURNING id`,
    [id, siteId, sent !== undefined, sent ?? null, bool(patch.bounced), bool(patch.replied), bool(patch.call_booked),
      typeof patch.reply_type === 'string' ? patch.reply_type.slice(0, 100) : null],
  );
  return rows.length > 0;
}

/**
 * Build the matcher's prospect book from stored sends, with the same merge rules as the
 * reference loader: one prospect per email, later rows fill fields, each row is one send,
 * and each send's link code is one of the prospect's tokens.
 */
export function bookFromSends(sends: readonly SendRow[], options: BookOptions & { ownDomains?: Iterable<string> } = {}): Book {
  const own = new Set([...(options.ownDomains ?? [])].map((d) => d.toLowerCase()));
  const allowed = (d: string) => allowedDomain(d) && !own.has(d);
  const byEmail = new Map<string, Prospect>();
  const byToken = new Map<string, Prospect>();
  const order: Prospect[] = [];
  for (const r of sends) {
    const email = r.email.toLowerCase();
    let p = (email && byEmail.get(email)) || (r.link_id ? byToken.get(r.link_id) : undefined);
    if (!p) {
      p = new Prospect(email, r.link_id);
      order.push(p);
      if (email) byEmail.set(email, p);
    } else if (r.link_id && !p.tokens.includes(r.link_id)) {
      p.tokens.push(r.link_id);
      p.token ||= r.link_id;
    }
    if (r.link_id) byToken.set(r.link_id, p);
    p.name = r.name || p.name;
    p.title = r.title || p.title;
    p.org = r.org || p.org;
    p.arm = r.arm || p.arm;
    p.sender = r.sender || p.sender;
    p.segment = r.segment || inferSegment(p.arm || r.campaign || '', p.org);
    p.county = r.county || p.county;
    for (const town of r.towns) {
      const place = placeKey(town);
      if (place) p.listedTowns.add(place);
    }
    p.cc = [...new Set([...p.cc, ...r.cc])].sort();
    for (const d of [domainOf(email), ...r.cc.map(domainOf), ...notesDomains(r.notes), ...r.domains]) {
      if (allowed(d)) p.domains.add(d);
    }
    p.replyType = r.reply_type || p.replyType;
    const sent = r.sent_at ? new Date(r.sent_at) : options.assumePlannedSent && r.planned_at ? new Date(r.planned_at) : null;
    const planned = r.planned_at ? new Date(r.planned_at) : null;
    p.sends.push({
      manifest: r.manifest, order: r.send_order, arm: r.arm, campaign: r.campaign || r.arm, sender: r.sender, token: r.link_id,
      sent, planned: sent ?? planned, bounced: r.bounced, replied: r.replied, call_booked: r.call_booked, reply_type: r.reply_type,
    });
  }
  for (const p of order) {
    p.finishPlaces();
    const last = p.latestSend();
    if (last) {
      p.arm = last.arm || p.arm;
      p.sender = last.sender || p.sender;
      p.campaign = last.campaign || last.arm || p.campaign;
    }
    p.bounced = p.sends.some((s) => s.bounced);
    p.replied = p.sends.some((s) => s.replied);
    p.callBooked = p.sends.some((s) => s.call_booked);
  }
  return new Book(order, { ...options, ownDomains: own });
}
