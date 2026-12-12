import { waitingFields,type WaitingOn } from './waiting.js';
import { getSite } from '../sites.js';
import { Book, Prospect } from '../../outreach/index.js';
import type { BookOptions } from '../../outreach/index.js';
import { normalizeSegment } from '../../outreach/links.js';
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
import type { CsvRow } from '../../outreach/manifest.js';
import type { Db } from '../db.js';
import { makeCode } from '../links.js';

/**
 * Outreach sends
 * --------------
 * A campaign groups sends. A send is one email to one person; the person's tracked link
 * is an ordinary Dossier link whose code is the outreach token (`?o=<code>` when the site's
 * `link_params` include `o`).
 *
 * Every source (a CSV manifest, a CRM sync) writes through `upsertSends`. A send is keyed
 * by (source, email, campaign, arm), or by its token when it has no email, so re-importing
 * a manifest or re-running a sync only updates what changed. `source` is the manifest file
 * name or `<crm>:<list>`.
 *
 * Ground truth columns: sent_at (a blank one means planned, not sent), bounced, replied,
 * door1, door2, call_booked, opted_out, excluded, stage. They never mix with inferred numbers.
 */

export type SendOutcomes = {
  bounced: boolean;
  replied: boolean;
  /** Replied taking the first offer of a two-door email ("Door 1", e.g. a checklist). */
  door1: boolean;
  /** Replied taking the second offer ("Door 2", e.g. a free check). */
  door2: boolean;
  call_booked: boolean;
  opted_out: boolean;
  /** Taken out of the campaign before sending: never counts as sent. */
  excluded: boolean;
};

const OUTCOME_KEYS: Array<keyof SendOutcomes> = ['bounced', 'replied', 'door1', 'door2', 'call_booked', 'opted_out', 'excluded'];
const noOutcomes = (): SendOutcomes => ({ bounced: false, replied: false, door1: false, door2: false, call_booked: false, opted_out: false, excluded: false });

/**
 * Pipeline stages (case and punctuation ignored) and the ground truth each one implies.
 * A stage never implies a send time: a send counts as sent only with sent_at.
 */
export const STAGE_OUTCOMES: Record<string, Partial<SendOutcomes>> = {
  drafted: {},
  scheduled: {},
  sent: {},
  noreply: {},
  replied: { replied: true },
  door1: { replied: true, door1: true },
  door2: { replied: true, door2: true },
  callbooked: { replied: true, call_booked: true },
  proposal: { replied: true },
  won: { replied: true },
  notinterested: { replied: true },
  optout: { opted_out: true },
  optedout: { opted_out: true },
  unsubscribed: { opted_out: true },
  bounced: { bounced: true },
  excluded: { excluded: true },
};

const stageKey = (stage: string) => stage.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');

export function stageOutcomes(stage: string | null | undefined): Partial<SendOutcomes> {
  return stage ? (STAGE_OUTCOMES[stageKey(stage)] ?? {}) : {};
}

/** A comment on the send's CRM record: context for people, never an outcome. */
export type CrmNote = { id: string; at: string | null; author: string; text: string; resolved: boolean; source_id?:string };

const MAX_CRM_NOTES = 50;

/** One send from any source, before it is stored. */
export type SendInput = {
  /** Line number in the source file, for error messages. */
  line?: number;
  email: string;
  token?: string | null;
  name?: string;
  title?: string;
  org?: string;
  county?: string;
  segment?: string | null;
  towns?: string[];
  domains?: string[];
  cc?: string[];
  campaign: string;
  arm?: string;
  sender?: string;
  order?: string;
  planned?: Date | null;
  sent?: Date | null;
  stage?: string;
  outcomes?: Partial<SendOutcomes>;
  replyType?: string;
  notes?: string;
  hook?: string;
  /** The record's id in the source system (a CRM list entry). */
  externalId?: string | null;
  crmUrl?: string | null;
  repliedAt?: Date | null;
  nextStep?: string|null;
  waitingOn?: WaitingOn|null;
  nextStepUpdatedAt?: Date|null;
  waitingOnUpdatedAt?: Date|null;
  /** Landing path for a new link. */
  page?: string;
  /** The CRM record's comments; replaces what is stored when given. */
  crmNotes?: CrmNote[];
};

export type SendRow = SendOutcomes & {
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
  stage: string;
  reply_type: string;
  notes: string;
  hook: string;
  external_id: string | null;
  crm_url: string | null;
  replied_at: string | null;
  crm_notes: CrmNote[];
  next_step?:string|null;
  waiting_on?:WaitingOn|null;
  next_step_updated_at?:string|null;
  waiting_period_at?:string|null;
  waiting_since?:string|null;
  native_updated_at?:string|null;
  lead_number?:string;
  touch_2_due?:string|null;
  created_at?:string|null;
  waiting_task_epoch?:string|null;
};

export type ImportResult = {
  rows: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: Array<{ row: number; reason: string }>;
  /** Rows stored with a caveat, e.g. a "sent" stage without sent_at. */
  warnings: Array<{ row: number; reason: string }>;
  campaigns: string[];
  links: Array<{ email: string; name: string; org: string; campaign: string; token: string; path: string }>;
  /** Sends of another source joined by this one: a CRM taking over a manifest row, or a manifest row enriching a CRM's. */
  adopted?: number;
};

const TOKEN_RE = /^[0-9a-z]{4,32}$/;
const SENT_STAGES = new Set(['sent', 'noreply', 'replied', 'door1', 'door2', 'callbooked', 'proposal', 'won', 'notinterested', 'optout', 'optedout', 'bounced']);

// ---- CSV ------------------------------------------------------------------------

/** Columns read on top of the manifest aliases in `parseManifest`. */
const EXTRA_ALIASES: Record<string, string> = {
  campaign: 'campaign', campaignname: 'campaign', sequence: 'campaign', list: 'campaign',
  segment: 'segment', orgtype: 'segment', vertical: 'segment', sector: 'segment',
  token: 'token', code: 'token', linkcode: 'token', o: 'token',
  page: 'page', landingpage: 'page', path: 'page',
  plannedat: 'planned_at', planned: 'planned_at', scheduledsend: 'planned_at', scheduledat: 'planned_at', scheduled: 'planned_at',
  company: 'org_name', account: 'org_name', district: 'org_name', companyname: 'org_name',
  first: 'first_name', firstname: 'first_name', givenname: 'first_name',
  last: 'last_name', lastname: 'last_name', surname: 'last_name',
  sender: 'sender_mailbox', from: 'sender_mailbox', mailbox: 'sender_mailbox',
  workemail: 'contact_email', mail: 'contact_email',
  stage: 'stage', status: 'stage',
  door1: 'door1', door2: 'door2', optedout: 'opted_out', optout: 'opted_out', unsubscribed: 'opted_out', excluded: 'excluded',
  hook: 'hook', leadnumber: 'send_order', lead: 'send_order', externalid: 'external_id', recordid: 'external_id',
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

/** Read a manifest or prospect CSV into send inputs. Rows that cannot be read are reported, not guessed. */
export function parseSendsCsv(opts: ImportOptions): { stem: string; inputs: SendInput[]; skipped: ImportResult['skipped'] } {
  const manifest = parseManifest(opts.filename, opts.csv);
  const inputs: SendInput[] = [];
  const skipped: ImportResult['skipped'] = [];
  for (const [i, raw] of manifest.rows.entries()) {
    const line = i + 2; // the header is line 1
    const row = canonical(raw);
    const arm = (row.arm ?? '').trim();
    let planned: Date | null = null;
    let sent: Date | null = null;
    try {
      planned = row.planned_at ? parseWhen(row.planned_at) : manifest.date ? parseWhen('', manifest.date, row.send_window_et) : null;
      sent = row.sent_at ? parseWhen(row.sent_at) : null;
    } catch {
      skipped.push({ row: line, reason: 'invalid send window' });
      continue;
    }
    if (row.sent_at && !sent) {
      skipped.push({ row: line, reason: `invalid sent_at: ${row.sent_at}` });
      continue;
    }
    if (row.planned_at && !planned) {
      skipped.push({ row: line, reason: `invalid planned time: ${row.planned_at}` });
      continue;
    }
    if (!sent && opts.assumeSent) sent = planned;
    const { county, towns } = manifestLocation(row);
    const outcomes: Partial<SendOutcomes> = {};
    for (const k of OUTCOME_KEYS) if (row[k] !== undefined) outcomes[k] = isChecked(row[k]);
    inputs.push({
      line,
      email: row.contact_email ?? '',
      token: row.token ?? null,
      name: row.contact_name,
      title: row.contact_title,
      org: row.org_name,
      county,
      segment: row.segment ? normalizeSegment(row.segment) : null,
      towns,
      domains: splitList(`${row.website ?? ''} ${row.domains ?? ''}`),
      cc: splitList(row.cc_emails),
      campaign: (opts.campaign || row.campaign || arm || manifest.stem).trim(),
      arm,
      sender: row.sender_mailbox,
      order: row.send_order,
      planned,
      sent,
      stage: row.stage,
      outcomes,
      replyType: row.reply_type,
      notes: row.notes,
      hook: row.hook,
      externalId: row.external_id || null,
      page: row.page,
    });
  }
  return { stem: manifest.stem, inputs, skipped };
}

/** Import one manifest or prospect CSV. Outcome columns follow the file (a cleared cell clears). */
export async function importSends(db: Db, siteId: string, opts: ImportOptions): Promise<ImportResult> {
  const { stem, inputs, skipped } = parseSendsCsv(opts);
  const result = await upsertSends(db, siteId, stem, inputs, { outcomes: 'replace', page: opts.page });
  result.rows += skipped.length;
  result.skipped.unshift(...skipped);
  result.skipped.sort((a, b) => a.row - b.row);
  return result;
}

// ---- storage --------------------------------------------------------------------

export type UpsertOptions = {
  /**
   * `replace`: outcome columns take the source's values (manifests, which are edited by hand).
   * `sticky`: outcomes only ever turn on (CRM stages move forward and drop earlier ones:
   * a contact at "Call booked" was at "Door 2" before).
   */
  outcomes: 'replace' | 'sticky';
  /** Landing path for new links when the input has none (default `/`). */
  page?: string;
  /**
   * `mint` (default): a send without a token or an existing link gets a new link code.
   * `existing`: only reuse links the person already has; a send without one has no link
   * (a CRM that does not carry the codes used in the emails must not invent new ones).
   */
  links?: 'mint' | 'existing';
};

/**
 * How far apart two sources' send times (planned, else sent) may be for rows of different
 * campaigns to be the same send. Waves go out a day apart; one wave's slots span a few hours.
 */
const TWIN_WINDOW_MS = 12 * 3600_000;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const sameTime = (a: string | Date | null, b: string | Date | null) =>
  (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null);
const clean = (s: string | undefined | null, max: number) => (s ?? '').trim().slice(0, max);

/** Store sends from one source. Shared by CSV imports and CRM syncs. */
export async function upsertSends(db: Db, siteId: string, source: string, inputs: readonly SendInput[], opts: UpsertOptions): Promise<ImportResult> {
  const result: ImportResult = { rows: 0, created: 0, updated: 0, unchanged: 0, adopted: 0, skipped: [], warnings: [], campaigns: [], links: [] };
  const campaignIds = new Map<string, number>();
  const tokenOwners = new Map<string, { email: string; line: number }>();
  const manifest = clean(source, 200);
  const settings=inputs.some(i=>i.nextStep!==undefined||i.waitingOn!==undefined)?(await getSite(db,siteId))?.settings:{};

  for (const [i, input] of inputs.entries()) {
    result.rows++;
    const line = input.line ?? i + 1;
    const email = clean(input.email, 320).toLowerCase();
    const token = clean(input.token, 64).toLowerCase();
    if (email && !email.includes('@')) {
      result.skipped.push({ row: line, reason: `not an email address: ${email}` });
      continue;
    }
    if (!email && !token) {
      result.skipped.push({ row: line, reason: 'no email and no token' });
      continue;
    }
    if (token && !TOKEN_RE.test(token)) {
      result.skipped.push({ row: line, reason: `token must be 4-32 lowercase letters and digits: ${token}` });
      continue;
    }
    let arm = clean(input.arm, 120);
    const campaignName = clean(input.campaign, 120) || arm || manifest;
    const stage = clean(input.stage, 60);
    const outcomes: SendOutcomes = { ...noOutcomes(), ...stageOutcomes(stage) };
    for (const k of OUTCOME_KEYS) if (input.outcomes?.[k]) outcomes[k] = true;
    if (!input.sent && SENT_STAGES.has(stageKey(stage))) {
      result.warnings.push({ row: line, reason: `stage "${stage}" but no sent time: counted as planned, not sent` });
    }

    let campaignId = campaignIds.get(campaignName);
    if (campaignId === undefined) {
      const { rows } = await db.query<{ id: string | number }>(
        `INSERT INTO campaigns (site_id, name, arm, sender, segment) VALUES ($1, $2, NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''))
         ON CONFLICT (site_id, name) DO UPDATE SET
           arm = COALESCE(campaigns.arm, EXCLUDED.arm), sender = COALESCE(campaigns.sender, EXCLUDED.sender),
           segment = COALESCE(campaigns.segment, EXCLUDED.segment), updated_at = NOW()
         RETURNING id`,
        [siteId, campaignName, arm, clean(input.sender, 320).toLowerCase(), input.segment ?? ''],
      );
      campaignId = Number(rows[0]!.id);
      campaignIds.set(campaignName, campaignId);
      result.campaigns.push(campaignName);
    }

    const fields = {
      send_order: clean(input.order, 40),
      name: clean(input.name, 200),
      title: clean(input.title, 200),
      org: clean(input.org, 200),
      county: clean(input.county, 100).replace(/\s*county$/i, ''),
      segment: input.segment ? clean(input.segment, 40) : null,
      towns: (input.towns ?? []).map((t) => clean(t, 100)).filter(Boolean).slice(0, 50),
      domains: (input.domains ?? [])
        .map((d) => d.trim().toLowerCase().replace(/^https?:\/\/|\/.*$|^www\./g, ''))
        .filter(Boolean)
        .slice(0, 50),
      cc: (input.cc ?? []).map((c) => c.trim().toLowerCase()).filter((c) => c.includes('@')).slice(0, 20),
      sender: clean(input.sender, 320).toLowerCase(),
      reply_type: clean(input.replyType, 100),
      notes: clean(input.notes, 2000),
      hook: clean(input.hook, 500),
      stage,
      external_id: clean(input.externalId, 200) || null,
      crm_url: /^https:\/\//.test(input.crmUrl ?? '') ? clean(input.crmUrl,2000) : null,
      replied_at: input.repliedAt ? iso(input.repliedAt) : null,
      crm_notes: input.crmNotes === undefined ? null : notesJson(cleanNotes(input.crmNotes)),
    };
    // A CRM record is its entry: two entries never share a send, even for the same email, wave and arm.
    let sendKey = fields.external_id ? `ext:${fields.external_id}` : email ? `${email}|${campaignName.toLowerCase()}|${arm.toLowerCase()}` : `token:${token}`;
    // A record with an id in its source system (a CRM entry) is that record, even after its email changes.
    type Existing = SendRow & { campaign_id: string | number | null; send_key: string; superseded_by: string | number | null };
    let existing: Existing | undefined;
    if (fields.external_id) {
      existing = (
        await db.query<Existing>(`SELECT * FROM sends WHERE site_id = $1 AND manifest = $2 AND external_id = $3 AND superseded_by IS NULL`, [
          siteId, manifest, fields.external_id,
        ])
      ).rows[0];
    }
    existing ??= (await db.query<Existing>(`SELECT * FROM sends WHERE site_id = $1 AND manifest = $2 AND send_key = $3`, [siteId, manifest, sendKey])).rows[0];
    // The same send stored by another source (same email; same campaign, or send times within 12 h,
    // nearest first, then the same arm; never the lead number). The guess is made ONCE and stored
    // in send_manifest_rows: one manifest row <-> one send. A CRM record takes over a manifest row
    // (it moves into the CRM source keeping its id, link and the fields the CRM lacks). A manifest
    // row for a send a CRM owns only adds the link code (when the send has none), towns and domains.
    // Two manifests, or two CRM lists, never join; a tie between candidates joins nothing.
    let adopt: { manifest: string; rowKey: string } | null = null;
    const findTwin = async (crmOwned: boolean): Promise<Existing | null> => {
      const { rows: twins } = await db.query<Existing & { campaign_name: string | null }>(
        `SELECT s.*, c.name AS campaign_name FROM sends s LEFT JOIN campaigns c ON c.id = s.campaign_id
          WHERE s.site_id = $1 AND s.manifest <> $2 AND lower(s.email) = $3 AND s.superseded_by IS NULL
            AND (s.external_id IS NOT NULL) = $4::boolean
            AND NOT EXISTS (SELECT 1 FROM send_manifest_rows m WHERE m.send_id = s.id)`,
        [siteId, manifest, email, crmOwned],
      );
      const ref = (input.planned ?? input.sent)?.getTime() ?? null;
      const gap = (r: Existing) => {
        const t = r.planned_at ?? r.sent_at;
        return ref === null || !t ? null : Math.abs(new Date(t).getTime() - ref);
      };
      const rank = (r: Existing & { campaign_name: string | null }) => [
        (r.campaign_name ?? '').toLowerCase() === campaignName.toLowerCase() ? 0 : 1,
        gap(r) ?? 0,
        r.arm.toLowerCase() === arm.toLowerCase() ? 0 : 1,
      ];
      const cmp = (a: number[], b: number[]) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!;
      const eligible = twins
        .filter((r) => rank(r)[0] === 0 || (gap(r) ?? Infinity) <= TWIN_WINDOW_MS)
        .sort((a, b) => cmp(rank(a), rank(b)) || Number(b.id) - Number(a.id));
      const [twin, second] = eligible;
      if (twin && second && cmp(rank(twin), rank(second)) === 0) {
        result.warnings.push({ row: line, reason: `${email} matches several sends of other sources equally; stored on its own` });
        return null;
      }
      return twin ?? null;
    };
    if (!existing && email && fields.external_id) {
      const twin = await findTwin(false);
      if (twin) {
        existing = twin;
        adopt = { manifest: twin.manifest, rowKey: twin.send_key };
      }
    }
    if (!existing && !fields.external_id) {
      const { rows: linked } = await db.query<Existing>(
        `SELECT s.* FROM send_manifest_rows m JOIN sends s ON s.id = m.send_id WHERE m.site_id = $1 AND m.manifest = $2 AND m.row_key = $3`,
        [siteId, manifest, sendKey],
      );
      let target: Existing | null = linked[0] ?? null;
      const claim = !target && email ? await findTwin(true) : null;
      target ??= claim;
      if (target) {
        const outcome = await enrichCrmSend(db, siteId, target, { manifest, rowKey: sendKey, claim: claim !== null, email, token, towns: fields.towns, domains: fields.domains, campaign: campaignName, path: normalizePath(input.page || opts.page || '/') });
        if ('skip' in outcome) {
          result.skipped.push({ row: line, reason: outcome.skip });
          continue;
        }
        if (outcome.changed) result.updated++;
        else result.unchanged++;
        if (claim) result.adopted = (result.adopted ?? 0) + 1;
        if (target.link_id || outcome.link) {
          const link = outcome.link ?? target.link_id!;
          tokenOwners.set(link, { email, line });
          result.links.push({ email, name: target.name, org: target.org, campaign: campaignName, token: link, path: normalizePath(input.page || opts.page || '/') });
        }
        continue;
      }
    }
    // A superseded duplicate stands for the row it was merged into; its key is an alias of that row,
    // and outcomes reached through it merge stickily (it was a copy of the same record).
    let viaAlias = false;
    if (existing?.superseded_by) {
      existing = (await db.query<Existing>(`SELECT * FROM sends WHERE id = $1`, [existing.superseded_by])).rows[0];
      viaAlias = true;
    }
    if (existing && existing.send_key !== sendKey) {
      const { rows: holders } = await db.query<{ id: string | number; superseded_by: string | number | null }>(
        `SELECT id, superseded_by FROM sends WHERE site_id = $1 AND manifest = $2 AND send_key = $3 AND id <> $4`,
        [siteId, manifest, sendKey, existing.id],
      );
      const holder = holders[0];
      if (holder && Number(holder.superseded_by) !== Number(existing.id)) {
        result.skipped.push({ row: line, reason: `record ${fields.external_id} now has ${email}, which another send of this source already uses` });
        continue;
      }
      if (holder) {
        // The keeper takes this identity back from its own superseded copy; the copy keeps its old key as provenance.
        await db.query(`UPDATE sends SET send_key = 'superseded:' || id || ':' || send_key WHERE id = $1`, [holder.id]);
        viaAlias = true;
      }
    }

    // The person's link: their own token, the link this send already has, the link they got for
    // the same campaign and arm from another source, or a new opaque code. One link = one contact.
    let linkId: string | null = token || existing?.link_id || null;
    // Reusing a link of another send of the same campaign and arm is for minting sources only: a
    // CRM record never takes a code that belongs to another row.
    if (!linkId && email && opts.links !== 'existing') {
      const { rows } = await db.query<{ link_id: string }>(
        `SELECT link_id FROM sends WHERE site_id = $1 AND lower(email) = $2 AND campaign_id = $3 AND lower(arm) = $4 AND link_id IS NOT NULL
          ORDER BY id LIMIT 1`,
        [siteId, email, campaignId, arm.toLowerCase()],
      );
      linkId = rows[0]?.link_id ?? null;
    }
    if (linkId && email) {
      const owner = tokenOwners.get(linkId);
      if (owner && owner.email !== email) {
        result.skipped.push({ row: line, reason: `token ${linkId} already belongs to ${owner.email} (line ${owner.line} of this import); one token per contact` });
        continue;
      }
      const { rows: others } = await db.query<{ email: string; manifest: string; send_order: string }>(
        `SELECT email, manifest, send_order FROM sends
          WHERE site_id = $1 AND link_id = $2 AND email <> '' AND lower(email) <> $3 AND id <> $4 AND superseded_by IS NULL LIMIT 1`,
        [siteId, linkId, email, existing?.id ?? 0],
      );
      if (others[0]) {
        const o = others[0];
        result.skipped.push({
          row: line,
          reason: `token ${linkId} already belongs to ${o.email} (${o.manifest}${o.send_order ? `, send ${o.send_order}` : ''}); one token per contact`,
        });
        continue;
      }
    }
    const path = normalizePath(input.page || opts.page || '/');
    const label = [fields.name, fields.org].filter(Boolean).join(', ') || email || token;
    if (linkId || opts.links !== 'existing') {
      try {
        linkId = await ensureLink(db, siteId, linkId, label, path, campaignName);
      } catch (err) {
        result.skipped.push({ row: line, reason: err instanceof Error ? err.message : String(err) });
        continue;
      }
    }

    const sticky = opts.outcomes === 'sticky';
    const prev = existing ? Object.fromEntries(OUTCOME_KEYS.map((k) => [k, existing[k] === true])) as SendOutcomes : noOutcomes();
    const finalOutcomes: SendOutcomes = sticky || viaAlias ? Object.fromEntries(OUTCOME_KEYS.map((k) => [k, outcomes[k] || prev[k]])) as SendOutcomes : outcomes;
    // Empty values keep what is stored.
    const waiting=waitingFields(input,existing,settings?.outreach_wait_business_days??5,settings?.timezone??'UTC');
    const merged = {
      ...waiting,
      name: fields.name || existing?.name || '', title: fields.title || existing?.title || '', org: fields.org || existing?.org || '',
      county: fields.county || existing?.county || '', segment: fields.segment ?? existing?.segment ?? null,
      towns: fields.towns.length ? fields.towns : (existing?.towns ?? []),
      // A CRM's domains add to what a manifest listed (the CRM knows the company, the manifest the extra sites).
      domains: sticky ? [...new Set([...(existing?.domains ?? []), ...fields.domains])].slice(0, 50)
        : fields.domains.length ? fields.domains : (existing?.domains ?? []),
      cc: fields.cc.length ? fields.cc : (existing?.cc ?? []), sender: fields.sender || existing?.sender || '',
      send_order: fields.send_order || existing?.send_order || '', notes: fields.notes || existing?.notes || '',
      reply_type: fields.reply_type || existing?.reply_type || '', hook: fields.hook || existing?.hook || '',
      stage: fields.stage || existing?.stage || '', external_id: fields.external_id ?? existing?.external_id ?? null,
      crm_url: fields.crm_url ?? existing?.crm_url ?? null,
      replied_at: fields.replied_at ?? existing?.replied_at ?? null,
      crm_notes: fields.crm_notes ?? notesJson(existing?.crm_notes ?? []),
      planned_at: input.planned ? iso(input.planned) : (existing?.planned_at ?? null),
      sent_at: input.sent ? iso(input.sent) : (existing?.sent_at ?? null),
    };
    const params = [
      siteId, campaignId, linkId, manifest, sendKey, merged.send_order, email, merged.name, merged.title, merged.org, merged.county,
      merged.segment, merged.towns, merged.domains, merged.cc, arm, merged.sender, merged.planned_at, merged.sent_at,
      finalOutcomes.bounced, finalOutcomes.replied, merged.reply_type, finalOutcomes.call_booked, merged.notes, finalOutcomes.door1,
      finalOutcomes.door2, finalOutcomes.opted_out, finalOutcomes.excluded, merged.stage, merged.hook, merged.external_id, merged.crm_notes, merged.crm_url, merged.replied_at,merged.next_step,merged.waiting_on,merged.next_step_updated_at,merged.waiting_period_at,merged.waiting_task_epoch,
    ];
    if (!existing) {
      await db.query(
        `INSERT INTO sends (site_id, campaign_id, link_id, manifest, send_key, send_order, email, name, title, org, county, segment,
                            towns, domains, cc, arm, sender, planned_at, sent_at, bounced, replied, reply_type, call_booked, notes,
                            door1, door2, opted_out, excluded, stage, hook, external_id, crm_notes, crm_url, replied_at,next_step,waiting_on,next_step_updated_at,waiting_period_at,waiting_task_epoch)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::text[], $14::text[], $15::text[], $16, $17,
                 $18::timestamptz, $19::timestamptz, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32::jsonb, $33, $34::timestamptz,$35,$36,$37::timestamptz,$38::timestamptz,$39::timestamptz)`,
        params,
      );
      result.created++;
    } else {
      const targetManifest = adopt ? manifest : existing.manifest;
      if (adopt) {
        // The manifest row is now this send, for good: re-imports of it find the send here.
        const { rows: claimed } = await db.query(
          `INSERT INTO send_manifest_rows (site_id, manifest, row_key, send_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING send_id`,
          [siteId, adopt.manifest, adopt.rowKey, existing.id],
        );
        if (!claimed.length) {
          result.skipped.push({ row: line, reason: `manifest row ${adopt.rowKey} of ${adopt.manifest} was claimed by another send meanwhile` });
          continue;
        }
      }
      const changed =
        existing.manifest !== targetManifest || existing.email !== email || existing.arm !== arm || Number(existing.campaign_id) !== campaignId || existing.link_id !== linkId || existing.send_key !== sendKey ||
        (['name', 'title', 'org', 'county', 'segment', 'sender', 'send_order', 'notes', 'reply_type', 'hook', 'stage', 'external_id','crm_url','next_step','waiting_on'] as const).some(
          (k) => (merged[k] ?? null) !== (existing[k] ?? null),
        ) ||
        (['towns', 'domains', 'cc'] as const).some((k) => merged[k].join('\n') !== (existing[k] ?? []).join('\n')) ||
        !sameTime(merged.replied_at,existing.replied_at) ||
        !sameTime(merged.next_step_updated_at,existing.next_step_updated_at??null) || !sameTime(merged.waiting_period_at,existing.waiting_period_at??null) || !sameTime(merged.waiting_task_epoch,existing.waiting_task_epoch??null) ||
        !sameTime(merged.planned_at, existing.planned_at) || !sameTime(merged.sent_at, existing.sent_at) ||
        merged.crm_notes !== notesJson(existing.crm_notes ?? []) ||
        OUTCOME_KEYS.some((k) => finalOutcomes[k] !== prev[k]);
      if (changed) {
        const update = [
          existing.id, campaignId, linkId, sendKey, email, arm, merged.send_order, merged.name, merged.title, merged.org, merged.county, merged.segment,
          merged.towns, merged.domains, merged.cc, merged.sender, merged.planned_at, merged.sent_at, finalOutcomes.bounced,
          finalOutcomes.replied, merged.reply_type, finalOutcomes.call_booked, merged.notes, finalOutcomes.door1, finalOutcomes.door2,
          finalOutcomes.opted_out, finalOutcomes.excluded, merged.stage, merged.hook, merged.external_id, targetManifest, merged.crm_notes, merged.crm_url, merged.replied_at,merged.next_step,merged.waiting_on,merged.next_step_updated_at,merged.waiting_period_at,merged.waiting_task_epoch,
        ];
        await db.query(
          `UPDATE sends SET campaign_id = $2, link_id = $3, send_key = $4, email = $5, arm = $6, send_order = $7, name = $8, title = $9,
             org = $10, county = $11, segment = $12, towns = $13::text[], domains = $14::text[], cc = $15::text[], sender = $16,
             planned_at = $17::timestamptz, sent_at = $18::timestamptz, bounced = $19, replied = $20, reply_type = $21, call_booked = $22,
             notes = $23, door1 = $24, door2 = $25, opted_out = $26, excluded = $27, stage = $28, hook = $29, external_id = $30,
             manifest = $31, crm_notes = $32::jsonb, crm_url = $33, replied_at = $34::timestamptz,next_step=$35,waiting_on=$36,next_step_updated_at=$37::timestamptz,waiting_period_at=$38::timestamptz,waiting_task_epoch=$39::timestamptz, updated_at = NOW()
           WHERE id = $1`,
          update,
        );
        result.updated++;
      } else result.unchanged++;
      if (adopt) result.adopted = (result.adopted ?? 0) + 1;
    }
    if (linkId) {
      if (email) tokenOwners.set(linkId, { email, line });
      result.links.push({ email, name: merged.name, org: merged.org, campaign: campaignName, token: linkId, path });
    }
  }
  return result;
}

function cleanNotes(notes: readonly CrmNote[]): CrmNote[] {
  return notes
    .map((n) => ({
      id: clean(n.id, 100), at: n.at && Number.isFinite(Date.parse(n.at)) ? new Date(n.at).toISOString() : null,
      author: clean(n.author, 120), text: clean(n.text, 2000), resolved: n.resolved === true,
    }))
    .filter((n) => n.text)
    .sort((a, b) => (a.at ?? '').localeCompare(b.at ?? '') || a.id.localeCompare(b.id))
    .slice(-MAX_CRM_NOTES);
}

/**
 * A manifest row for a send a CRM owns: it may set the link code (only when the send has none),
 * towns and domains (added), nothing else. A claim (first heuristic match) is stored in
 * send_manifest_rows first; losing that race, or a different link code, skips the row.
 */
async function enrichCrmSend(
  db: Db, siteId: string, send: SendRow & { send_key: string },
  o: { manifest: string; rowKey: string; claim: boolean; email: string; token: string; towns: string[]; domains: string[]; campaign: string; path: string },
): Promise<{ skip: string } | { changed: boolean; link: string | null }> {
  let link = send.link_id;
  if (o.token && link && link !== o.token) {
    return { skip: `the matching CRM send already has link ${link}; manifest token ${o.token} not applied` };
  }
  if (o.token && !link) {
    const { rows: others } = await db.query<{ email: string }>(
      `SELECT email FROM sends WHERE site_id = $1 AND link_id = $2 AND lower(email) <> $3 AND superseded_by IS NULL LIMIT 1`,
      [siteId, o.token, o.email],
    );
    if (others[0]) return { skip: `token ${o.token} already belongs to ${others[0].email}; one token per contact` };
    try {
      link = await ensureLink(db, siteId, o.token, [send.name, send.org].filter(Boolean).join(', ') || o.email, o.path, o.campaign);
    } catch (err) {
      return { skip: err instanceof Error ? err.message : String(err) };
    }
  }
  if (o.claim) {
    const { rows } = await db.query(
      `INSERT INTO send_manifest_rows (site_id, manifest, row_key, send_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING send_id`,
      [siteId, o.manifest, o.rowKey, send.id],
    );
    if (!rows.length) return { skip: `the matching CRM send is already linked to another manifest row` };
  }
  const towns = o.towns.length ? o.towns : (send.towns ?? []);
  const domains = [...new Set([...(send.domains ?? []), ...o.domains])].slice(0, 50);
  const changed = link !== send.link_id || towns.join('\n') !== (send.towns ?? []).join('\n') || domains.join('\n') !== (send.domains ?? []).join('\n');
  if (changed) {
    await db.query(`UPDATE sends SET link_id = $2, towns = $3::text[], domains = $4::text[], updated_at = NOW() WHERE id = $1`, [send.id, link, towns, domains]);
  }
  return { changed, link };
}

/** Stable JSON for comparing notes (jsonb reorders keys). */
const notesJson = (notes: readonly CrmNote[]) =>
  JSON.stringify(notes.map((n) => ({ id: n.id, at: n.at, author: n.author, text: n.text, resolved: n.resolved })));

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
  await db.query(`INSERT INTO links (id, slug, label, path, note, site_id) VALUES ($1, $1, $2, $3, $4, $5)`, [
    id,
    label.slice(0, 80),
    path,
    `Outreach: ${campaign}`.slice(0, 500),
    siteId,
  ]);
  // Visits that already used the code before it was imported.
  await db.query(`UPDATE sessions SET link_id = $1 WHERE site_id = $2 AND link_id IS NULL AND lower(ref_tag) = $1`, [id, siteId]);
  return id;
}

export async function listSends(db: Db, siteId: string, opts: { campaign?: string } = {}): Promise<SendRow[]> {
  const { rows } = await db.query<SendRow & { id: string | number }>(
    `SELECT s.id, s.site_id, c.name AS campaign, s.link_id, s.manifest, s.send_order, s.email, s.name, s.title, s.org, s.county,
            s.segment, s.towns, s.domains, s.cc, s.arm, s.sender, s.planned_at, s.sent_at, s.bounced, s.replied, s.reply_type,
            s.call_booked, s.notes, s.door1, s.door2, s.opted_out, s.excluded, s.stage, s.hook, s.external_id, s.crm_notes, s.crm_url, s.replied_at,s.next_step,s.waiting_on,s.next_step_updated_at,s.waiting_period_at,s.waiting_task_epoch,s.created_at,s.lead_number,s.touch_2_due,s.native_updated_at
       FROM sends s LEFT JOIN campaigns c ON c.id = s.campaign_id
      WHERE s.site_id = $1 AND ($2::text IS NULL OR c.name = $2) AND s.superseded_by IS NULL
      ORDER BY s.manifest, s.send_order, s.id LIMIT 100001`,
    [siteId, opts.campaign ?? null],
  );
  if (rows.length>100000) throw new Error('outreach exceeds 100000 sends; narrow the campaign');
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    planned_at: r.planned_at ? new Date(r.planned_at).toISOString() : null,
    sent_at: r.sent_at ? new Date(r.sent_at).toISOString() : null,
    towns: r.towns ?? [],
    domains: r.domains ?? [],
    cc: r.cc ?? [],
    crm_notes: r.crm_notes ?? [],
    next_step_updated_at:r.next_step_updated_at?new Date(r.next_step_updated_at).toISOString():null,
    touch_2_due:r.touch_2_due?new Date(r.touch_2_due).toISOString():null,
    waiting_since:r.waiting_period_at?new Date(r.waiting_period_at).toISOString():null,
    created_at:r.created_at?new Date(r.created_at).toISOString():null,
    waiting_period_at:r.waiting_period_at?new Date(r.waiting_period_at).toISOString():null,
    waiting_task_epoch:r.waiting_task_epoch?new Date(r.waiting_task_epoch).toISOString():null,
    replied_at: r.replied_at ? new Date(r.replied_at).toISOString() : null,
  }));
}

export type SendPatch = Partial<SendOutcomes> & { sent_at?: string | null; reply_type?: string; stage?: string };

/** Record what happened to one send. Only the given fields change. */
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
       call_booked = COALESCE($7::boolean, call_booked), reply_type = COALESCE($8, reply_type),
       door1 = COALESCE($9::boolean, door1), door2 = COALESCE($10::boolean, door2), opted_out = COALESCE($11::boolean, opted_out),
       excluded = COALESCE($12::boolean, excluded), stage = COALESCE($13, stage), updated_at = NOW()
     WHERE id = $1 AND site_id = $2 AND superseded_by IS NULL RETURNING id`,
    [id, siteId, sent !== undefined, sent ?? null, bool(patch.bounced), bool(patch.replied), bool(patch.call_booked),
      typeof patch.reply_type === 'string' ? patch.reply_type.slice(0, 100) : null, bool(patch.door1), bool(patch.door2),
      bool(patch.opted_out), bool(patch.excluded), typeof patch.stage === 'string' ? patch.stage.slice(0, 60) : null],
  );
  return rows.length > 0;
}

/** Link codes stored on sends of more than one contact (only possible in data imported elsewhere). */
export function ambiguousTokens(sends: readonly SendRow[]): Set<string> {
  const owner = new Map<string, string>();
  const shared = new Set<string>();
  for (const r of sends) {
    if (!r.link_id || !r.email || r.excluded) continue;
    const email = r.email.toLowerCase();
    const prev = owner.get(r.link_id);
    if (prev === undefined) owner.set(r.link_id, email);
    else if (prev !== email) shared.add(r.link_id);
  }
  return shared;
}

/**
 * Build the matcher's prospect book from stored sends, with the same merge rules as the
 * reference loader: one prospect per email, later rows fill fields, each row is one send,
 * and each send's link code is one of the prospect's tokens. Excluded sends are left out.
 */
export function bookFromSends(sends: readonly SendRow[], options: BookOptions & { ownDomains?: Iterable<string> } = {}): Book {
  const own = new Set([...(options.ownDomains ?? [])].map((d) => d.toLowerCase()));
  const allowed = (d: string) => allowedDomain(d, own);
  const byEmail = new Map<string, Prospect>();
  const byToken = new Map<string, Prospect>();
  const order: Prospect[] = [];
  const shared = ambiguousTokens(sends);
  for (const r of sends) {
    if (r.excluded) continue;
    const email = r.email.toLowerCase();
    // A token used by several contacts identifies nobody: it is not one of anyone's tokens.
    const token = r.link_id && !shared.has(r.link_id) ? r.link_id : null;
    let p = (email && byEmail.get(email)) || (!email && token ? byToken.get(token) : undefined);
    if (!p) {
      p = new Prospect(email, token);
      order.push(p);
      if (email) byEmail.set(email, p);
    } else if (token && !p.tokens.includes(token)) {
      p.tokens.push(token);
      p.token ||= token;
    }
    if (token) byToken.set(token, p);
    p.name = r.name || p.name;
    p.title = r.title || p.title;
    p.org = r.org || p.org;
    p.arm = r.arm || p.arm;
    p.sender = r.sender || p.sender;
    p.segment = r.segment || inferSegment(p.arm || r.campaign || '', p.org, options.armSegments);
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
      id: r.id, manifest: r.manifest, order: r.send_order, arm: r.arm, campaign: r.campaign || r.arm, sender: r.sender, token,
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
