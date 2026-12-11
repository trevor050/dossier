import { attioEnabled } from './crm-reconcile.js';
import { normalizeWaitingOn } from './waiting.js';
import { parseWhen } from '../../outreach/manifest.js';
import type { CrmSendRecord, CrmSync } from './crm.js';
import { stageOutcomes, type CrmNote } from './sends.js';
import type { Tier } from './resolve.js';
import type { SendAnalytics } from './views.js';

/**
 * Attio connector
 * ---------------
 * Pull: every entry of an Attio list (parent object: people) becomes one send of source
 * `attio:<list slug>`, keyed by its entry id. Expected entry attributes (all optional):
 * wave (select: the campaign), stage (status), arm (select), sender (select or text),
 * lead_number (number, display only: never used to join), hook (text),
 * scheduled_send (timestamp), send_date (date), sent_at (timestamp, the actual send time).
 * The parent person gives email and name, the person's company gives org and domains.
 * Comments on an entry (its threads) become the send's CRM notes: shown on the prospect,
 * never turned into outcomes. Attio carries no link codes: sends reuse the links their send manifest gave the person
 * (`links: 'existing'`) and a first sync takes over the manifest's rows (see upsertSends).
 *
 * Push: Dossier's inferred activity goes back onto each entry in its own attributes,
 * prefixed `dossier_` ("Site: ..."). Nothing else on the entry is ever written. `plan()`
 * computes the per-entry diff without writing; `push()` (apply) creates missing attributes
 * and writes the diff.
 *
 * The API token is read by the caller and passed in; it never appears in errors or output.
 */

export const ATTIO_API = 'https://api.attio.com';

/** Attributes Dossier owns on a list. Writes are refused for any other slug. */
export const ATTIO_PUSH_ATTRIBUTES = [
  { api_slug: 'dossier_last_visit', title: 'Site: last visit', type: 'timestamp', description: 'Last site visit credited to this send (Dossier, inferred).' },
  { api_slug: 'dossier_visits', title: 'Site: visits since send', type: 'number', description: 'Site visits credited to this send, counted from its send time (Dossier, inferred).' },
  { api_slug: 'dossier_signal', title: 'Site: signal', type: 'text', description: 'Strongest evidence tier and confidence of a credited visit (Dossier, inferred).' },
  { api_slug: 'dossier_sender_check', title: 'Site: sender check seen', type: 'checkbox', description: 'Opened the sender check page in a credited visit (Dossier, inferred).' },
  { api_slug: 'dossier_link_opens', title: 'Site: link opens', type: 'number', description: 'Credited visits that came through the tracked link (Dossier, inferred).' },
  { api_slug: 'dossier_conversions', title: 'Site: conversions', type: 'text', description: 'Conversions in credited visits: goals, contact clicks (Dossier, inferred).' },
] as const;

export type AttioPushSlug = (typeof ATTIO_PUSH_ATTRIBUTES)[number]['api_slug'];
type PushValue = string | number | boolean | null;
export type AttioPushValues = Record<AttioPushSlug, PushValue>;

// ---- HTTP client -----------------------------------------------------------------

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export type AttioClientOptions = {
  token: string;
  fetch?: Fetch;
  baseUrl?: string;
  /** Minimum gap between requests (default 60 ms: under Attio's 25 writes/s and 100 reads/s). */
  minGapMs?: number;
  /** Attempts per request on 429 / 5xx / network errors (default 6). */
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export class AttioError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class AttioClient {
  private readonly token: string;
  private readonly fetchFn: Fetch;
  private readonly base: string;
  private readonly gap: number;
  private readonly attempts: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private next = 0;
  /** Requests made, for reports and tests. */
  requests = 0;
  retries = 0;

  constructor(opts: AttioClientOptions) {
    if (!opts.token) throw new Error('Attio API token missing (set ATTIO_API_KEY)');
    this.token = opts.token;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.base = (opts.baseUrl ?? ATTIO_API).replace(/\/+$/, '');
    this.gap = opts.minGapMs ?? 60;
    this.attempts = opts.attempts ?? 6;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  /** Error text with the token removed, wherever it came from. */
  private safe(text: string): string {
    return text.split(this.token).join('[redacted]').slice(0, 300);
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      const wait = this.next - this.now();
      if (wait > 0) await this.sleep(wait);
      this.next = this.now() + this.gap;
      this.requests++;
      let status = 0;
      let text = '';
      let retryAfter: string | null = null;
      try {
        const res = await this.fetchFn(this.base + path, {
          method,
          headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        status = res.status;
        retryAfter = res.headers.get('retry-after');
        text = await res.text();
      } catch (err) {
        if (attempt >= this.attempts) throw new AttioError(0, `${method} ${path}: network error: ${this.safe(err instanceof Error ? err.message : String(err))}`);
        this.retries++;
        await this.sleep(backoff(attempt));
        continue;
      }
      if (status >= 200 && status < 300) {
        if (!text) return {} as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          // Never echo the body: it is not ours to print.
          throw new AttioError(status, `${method} ${path}: unreadable response`);
        }
      }
      if ((status === 429 || status >= 500) && attempt < this.attempts) {
        this.retries++;
        await this.sleep(status === 429 ? retryAfterMs(retryAfter, this.now()) : backoff(attempt));
        continue;
      }
      let message = text;
      try {
        message = (JSON.parse(text) as { message?: string }).message ?? text;
      } catch {
        // not JSON
      }
      throw new AttioError(status, `${method} ${path}: ${status} ${this.safe(message)}`);
    }
  }

  /** Every result of a limit/offset query endpoint. */
  async queryAll<T>(path: string, body: Record<string, unknown> = {}, limit = 500): Promise<T[]> {
    const out: T[] = [];
    for (let offset = 0; ; offset += limit) {
      const page = await this.request<{ data: T[] }>('POST', path, { ...body, limit, offset });
      out.push(...page.data);
      if (page.data.length < limit) return out;
    }
  }
}

const backoff = (attempt: number) => Math.min(30_000, 500 * 2 ** (attempt - 1));

/** Retry-After is an HTTP date on Attio (seconds on some proxies). */
export function retryAfterMs(value: string | null, now: number): number {
  if (!value) return 1000;
  const secs = Number(value);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(value) - now;
  return Math.min(60_000, Math.max(250, Number.isFinite(ms) ? ms + 100 : 1000));
}

// ---- Attio shapes ----------------------------------------------------------------

type AttioValue = {
  active_from?: string;
  active_until?: string | null;
  attribute_type?: string;
  value?: unknown;
  status?: { title?: string };
  option?: { title?: string };
  email_address?: string;
  full_name?: string;
  domain?: string;
  target_record_id?: string;
};
type Values = Record<string, AttioValue[] | undefined>;

export type AttioEntry = {
  id: { entry_id: string; list_id?: string };
  parent_record_id: string;
  parent_object?: string;
  entry_values: Values;
  created_at?:string;
};
export type AttioRecord = { web_url?: string; id: { record_id: string }; values: Values };
export type AttioAttribute = { api_slug: string; title: string; type: string; is_archived?: boolean };
export type AttioComment = {
  id: { comment_id: string };
  created_at?: string;
  resolved_at?: string | null;
  content_plaintext?: string;
  author?: { type?: string; id?: string };
};
export type AttioThread = { id: { thread_id: string }; comments: AttioComment[]; has_more_comments?: boolean };
export type AttioMember = { id: { workspace_member_id: string }; first_name?: string; last_name?: string };

/** An entry's comments as CRM notes. Authors are workspace member names when known. */
export function threadNotes(threads: readonly AttioThread[], members: ReadonlyMap<string, string>): CrmNote[] {
  const notes: CrmNote[] = [];
  for (const t of threads) {
    for (const c of t.comments ?? []) {
      const author = c.author?.type === 'workspace-member' ? (members.get(c.author.id ?? '') ?? 'workspace member') : (c.author?.type ?? '');
      notes.push({ id: c.id.comment_id, at: c.created_at ?? null, author, text: (c.content_plaintext ?? '').trim(), resolved: Boolean(c.resolved_at) });
    }
  }
  return notes;
}

/** The current value of an attribute (Attio keeps history; active_until null = current). */
function current(values: Values, slug: string): AttioValue | undefined {
  const list = values[slug] ?? [];
  return list.find((v) => !v.active_until) ?? undefined;
}
function currentAll(values: Values, slug: string): AttioValue[] {
  return (values[slug] ?? []).filter((v) => !v.active_until);
}

/** Plain value of an attribute: status/select title, text, number, date, timestamp, checkbox. */
export function plainValue(values: Values, slug: string): string | number | boolean | null {
  const v = current(values, slug);
  if (!v) return null;
  if (v.status?.title !== undefined) return v.status.title;
  if (v.option?.title !== undefined) return v.option.title;
  if (v.email_address !== undefined) return v.email_address;
  if (v.full_name !== undefined) return v.full_name;
  const x = v.value;
  return typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean' ? x : null;
}

const text = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());

function time(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const t = new Date(v);
  return Number.isFinite(t.getTime()) ? t : null;
}

export type AttioMapOptions = {
  listSlug: string;
  /** Campaign for every record, overriding `campaignAttribute`. */
  campaign?: string;
  /**
   * Entry attribute naming the campaign (default `wave`: one list holds every wave). An entry
   * without it falls back to its arm, then the list slug.
   */
  campaignAttribute?: string;
  nextStepAttribute?: string;
  waitingOnAttribute?: string;
};

export type MappedEntry = { record: CrmSendRecord; problems: string[] };

/** One list entry with its person and company as a send record. */
export function mapEntry(entry: AttioEntry, person: AttioRecord | undefined, company: AttioRecord | undefined, opts: AttioMapOptions): MappedEntry {
  const ev = entry.entry_values;
  const problems: string[] = [];
  const pv = person?.values ?? {};
  const email = text(current(pv, 'email_addresses')?.email_address).toLowerCase();
  if (!person) problems.push('person record not found');
  else if (!email) problems.push('person has no email address');
  const arm = text(plainValue(ev, 'arm'));
  const lead = plainValue(ev, 'lead_number');
  const scheduled = time(plainValue(ev, 'scheduled_send'));
  const sendDate = text(plainValue(ev, 'send_date'));
  let planned = scheduled;
  if (!planned && /^\d{4}-\d{2}-\d{2}$/.test(sendDate)) planned = parseWhen('', sendDate);
  const sentRaw = plainValue(ev, 'sent_at');
  const sent = time(sentRaw);
  if (sentRaw !== null && !sent) problems.push(`unreadable sent_at: ${String(sentRaw)}`);
  const nextSlug=opts.nextStepAttribute??'next_step',waitingSlug=opts.waitingOnAttribute??'waiting_on';
  const waiting:Partial<CrmSendRecord>={};
  if(Object.hasOwn(ev,nextSlug))waiting.nextStep=text(plainValue(ev,nextSlug))||null;
  if(Object.hasOwn(ev,waitingSlug))waiting.waitingOn=normalizeWaitingOn(plainValue(ev,waitingSlug));
  const nextAt=time(current(ev,nextSlug)?.active_from),waitingAt=time(current(ev,waitingSlug)?.active_from);
  if(nextAt&&waiting.nextStep!==undefined)waiting.nextStepUpdatedAt=nextAt;
  if(waitingAt&&waiting.waitingOn!==undefined)waiting.waitingOnUpdatedAt=waitingAt;
  const cv = company?.values ?? {};
  const fieldTimes:Record<string,string|undefined>={};
  const clocks:Record<string,string>={stage:'stage',wave:opts.campaignAttribute??'wave',arm:'arm',sender:'sender',lead_number:'lead_number',hook:'hook',planned_at:'scheduled_send',sent_at:'sent_at',replied_at:'replied_at',touch_2_due:'touch_2_due',next_step:nextSlug,waiting_on:waitingSlug};
  for(const [field,slug]of Object.entries(clocks))fieldTimes[field]=current(ev,slug)?.active_from;
  for(const field of Object.keys(stageOutcomes(text(plainValue(ev,'stage')))))fieldTimes[field]=fieldTimes.stage;
  fieldTimes.email=current(pv,'email_addresses')?.active_from;fieldTimes.name=current(pv,'name')?.active_from;fieldTimes.title=current(pv,'job_title')?.active_from;fieldTimes.org=current(cv,'name')?.active_from;
  const domains = currentAll(cv, 'domains').map((d) => text(d.domain)).filter(Boolean);
  return {
    record: {
      ...waiting,
      externalId: entry.id.entry_id,
      fieldTimes,
      leadNumber:lead===null?'':String(lead),
      touch2Due:Object.hasOwn(ev,'touch_2_due')?time(plainValue(ev,'touch_2_due')):undefined,
      crmUrl: person?.web_url ?? null,
      repliedAt: time(plainValue(ev, 'replied_at')),
      email,
      name: text(plainValue(pv, 'name')),
      title: text(plainValue(pv, 'job_title')),
      org: text(plainValue(cv, 'name')),
      domains,
      campaign: opts.campaign || text(plainValue(ev, opts.campaignAttribute ?? 'wave')) || arm || opts.listSlug,
      arm,
      sender: text(plainValue(ev, 'sender')),
      order: lead === null ? '' : String(lead),
      planned,
      sent,
      stage: text(plainValue(ev, 'stage')),
      hook: text(plainValue(ev, 'hook')),
    },
    problems,
  };
}

// ---- push plan -------------------------------------------------------------------

const TIER_LABEL: Record<Tier, string> = {
  token: 'tracked link',
  recognized: 'same browser as link',
  scan: 'scanned their domain',
  org: 'their network',
  town: 'their town',
};

/** What Dossier would write on an entry: empty values for a send without credited visits. */
export function pushValues(row: SendAnalytics): AttioPushValues {
  const signal = row.match_tier && row.match_confidence !== null
    ? `${TIER_LABEL[row.match_tier]}, ${Math.round(row.match_confidence * 100)}%${row.send_status === 'inferred_sent' ? ' (send inferred from link)' : ''}`
    : null;
  return {
    dossier_last_visit: row.last_visit,
    dossier_visits: row.visits || null,
    dossier_signal: signal,
    dossier_sender_check: row.checked_our_email || null,
    dossier_link_opens: row.link_opens || null,
    dossier_conversions: row.conversions.length ? row.conversions.join(', ') : null,
  };
}

/** The entry's current values of Dossier's attributes (unset = null, unchecked = null). */
export function currentPushValues(entry: AttioEntry): AttioPushValues {
  const out = {} as AttioPushValues;
  for (const a of ATTIO_PUSH_ATTRIBUTES) {
    const v = plainValue(entry.entry_values, a.api_slug);
    out[a.api_slug] = v === false || v === '' ? null : v;
  }
  return out;
}

function same(slug: AttioPushSlug, a: PushValue, b: PushValue): boolean {
  if (a === null || b === null) return a === b;
  if (slug === 'dossier_last_visit') return Date.parse(String(a)) === Date.parse(String(b));
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return a === b;
}

export type PushChange = {
  entry_id: string;
  /** Already in Attio, for reading the preview: the list's lead number and the company name. */
  lead_number: string;
  org: string;
  changes: Partial<Record<AttioPushSlug, { from: PushValue; to: PushValue }>>;
};

export type PushPlan = {
  source: string;
  list: string;
  generated: string;
  /** Dossier attributes not on the list yet (created by push --apply). */
  missing_attributes: string[];
  /** Attributes with Dossier's slug but another type: push refuses to write them. */
  conflicting_attributes: string[];
  entries: number;
  with_signal: number;
  changes: PushChange[];
  /** Sends of this source whose entry is no longer on the list. */
  orphaned: number;
  /** Entries with Dossier values but no live send here (merged away, skipped): their values are cleared. */
  cleared_unlinked: number;
};

/** Diff Dossier's values against each entry. Only `dossier_*` attributes ever appear. */
export function planPush(opts: {
  source: string;
  list: string;
  rows: readonly SendAnalytics[];
  entries: readonly AttioEntry[];
  attributes: readonly AttioAttribute[];
  now?: Date;
}): PushPlan {
  const bySlug = new Map(opts.attributes.filter((a) => !a.is_archived).map((a) => [a.api_slug, a]));
  const missing: string[] = [];
  const conflicting: string[] = [];
  for (const a of ATTIO_PUSH_ATTRIBUTES) {
    const have = bySlug.get(a.api_slug);
    if (!have) missing.push(a.api_slug);
    else if (have.type !== a.type) conflicting.push(a.api_slug);
  }
  const entries = new Map(opts.entries.map((e) => [e.id.entry_id, e]));
  const changes: PushChange[] = [];
  let withSignal = 0;
  let orphaned = 0;
  let clearedUnlinked = 0;
  const linked = new Set(opts.rows.map((r) => r.external_id).filter(Boolean));
  const diffOf = (entry: AttioEntry, want: AttioPushValues): PushChange['changes'] => {
    const have = currentPushValues(entry);
    const diff: PushChange['changes'] = {};
    for (const a of ATTIO_PUSH_ATTRIBUTES) {
      if (conflicting.includes(a.api_slug)) continue;
      if (!same(a.api_slug, have[a.api_slug], want[a.api_slug])) diff[a.api_slug] = { from: have[a.api_slug], to: want[a.api_slug] };
    }
    return diff;
  };
  const leadOf = (entry: AttioEntry) => {
    const lead = plainValue(entry.entry_values, 'lead_number');
    return lead === null ? '' : String(lead);
  };
  const empty = Object.fromEntries(ATTIO_PUSH_ATTRIBUTES.map((a) => [a.api_slug, null])) as AttioPushValues;
  for (const entry of opts.entries) {
    if (linked.has(entry.id.entry_id)) continue;
    const diff = diffOf(entry, empty);
    if (Object.keys(diff).length) {
      clearedUnlinked++;
      changes.push({ entry_id: entry.id.entry_id, lead_number: leadOf(entry), org: '', changes: diff });
    }
  }
  for (const row of opts.rows) {
    if (!row.external_id) continue;
    const entry = entries.get(row.external_id);
    if (!entry) {
      orphaned++;
      continue;
    }
    const want = row.send_status === 'excluded' ? empty : pushValues(row);
    if (want.dossier_visits) withSignal++;
    const diff = diffOf(entry, want);
    if (Object.keys(diff).length) changes.push({ entry_id: row.external_id, lead_number: leadOf(entry), org: '', changes: diff });
  }
  return {
    source: opts.source,
    list: opts.list,
    generated: (opts.now ?? new Date()).toISOString(),
    missing_attributes: missing,
    conflicting_attributes: conflicting,
    entries: opts.entries.length,
    with_signal: withSignal,
    changes,
    orphaned,
    cleared_unlinked: clearedUnlinked,
  };
}

// ---- connector -------------------------------------------------------------------

export type AttioSyncOptions = AttioMapOptions & {
  client: AttioClient;
  /** Read entry comments into CRM notes (default true; needs the comment:read scope). */
  notes?: boolean;
};

export type AttioPullReport = {
  entries: number;
  people: number;
  companies: number;
  comments: number;
  problems: Array<{ entry_id: string; lead_number: string; problem: string }>;
};

const chunk = <T>(xs: readonly T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

export class AttioListSync implements CrmSync {
  readonly source: string;
  readonly links = 'existing' as const;
  readonly list: string;
  private readonly client: AttioClient;
  private readonly opts: AttioMapOptions;
  /** Filled by the last `pull()`. */
  report: AttioPullReport = { entries: 0, people: 0, companies: 0, comments: 0, problems: [] };
  /** Entries and companies of the last pull (push plans reuse them). */
  entries: AttioEntry[] = [];
  private orgOf = new Map<string, string>();

  constructor(opts: AttioSyncOptions) {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(opts.listSlug)) throw new Error(`invalid Attio list slug: ${opts.listSlug}`);
    this.client = opts.client;
    this.list = opts.listSlug;
    this.source = `attio:${opts.listSlug}`;
    this.opts = opts;
    this.notes = opts.notes ?? true;
  }

  private readonly notes: boolean;

  private async members(): Promise<Map<string, string>> {
    try {
      const res = await this.client.request<{ data: AttioMember[] }>('GET', '/v2/workspace_members');
      return new Map(res.data.map((m) => [m.id.workspace_member_id, [m.first_name, m.last_name].filter(Boolean).join(' ')]));
    } catch (err) {
      if (err instanceof AttioError && (err.status === 401 || err.status === 403)) return new Map();
      throw err;
    }
  }

  /**
   * Threads on one entry, all pages (50 per page is the API maximum). A listed thread carries at
   * most 80 comments (`has_more_comments`); those threads are read in full from the thread
   * endpoint (cursor pages of 250).
   */
  private async threads(entryId: string): Promise<AttioThread[]> {
    const out: AttioThread[] = [];
    for (let offset = 0; ; offset += 50) {
      const q = new URLSearchParams({ list: this.list, entry_id: entryId, limit: '50', offset: String(offset) });
      const page = await this.client.request<{ data: AttioThread[] }>('GET', `/v2/threads?${q}`);
      for (const t of page.data) out.push(t.has_more_comments ? await this.fullThread(t) : t);
      if (page.data.length < 50) return out;
    }
  }

  private async fullThread(thread: AttioThread): Promise<AttioThread> {
    const comments: AttioComment[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 100; pages++) {
      const q = new URLSearchParams({ limit: '250' });
      if (cursor) q.set('cursor', cursor);
      const res: { data: AttioThread; pagination?: { next_cursor?: string | null } } = await this.client.request(
        'GET', `/v2/threads/${encodeURIComponent(thread.id.thread_id)}?${q}`,
      );
      comments.push(...(res.data.comments ?? []));
      cursor = res.pagination?.next_cursor || null;
      if (!cursor) return { ...thread, comments, has_more_comments: false };
    }
    throw new Error(`thread ${thread.id.thread_id}: more than 25000 comments`);
  }

  private async records(object: 'people' | 'companies', ids: readonly string[]): Promise<Map<string, AttioRecord>> {
    const out = new Map<string, AttioRecord>();
    for (const part of chunk([...new Set(ids)], 100)) {
      const rows = await this.client.queryAll<AttioRecord>(`/v2/objects/${object}/records/query`, { filter: { record_id: { $in: part } } });
      for (const r of rows) out.set(r.id.record_id, r);
    }
    return out;
  }

  async fetchEntries(): Promise<AttioEntry[]> {
    if(!attioEnabled())return [];
    this.entries = await this.client.queryAll<AttioEntry>(`/v2/lists/${encodeURIComponent(this.list)}/entries/query`);
    return this.entries;
  }

  async pull(): Promise<CrmSendRecord[]> {
    if(!attioEnabled())return [];
    const entries = await this.fetchEntries();
    const people = await this.records('people', entries.map((e) => e.parent_record_id));
    const companyIds = [...people.values()].flatMap((p) => currentAll(p.values, 'company').map((c) => c.target_record_id ?? '')).filter(Boolean);
    const companies = await this.records('companies', companyIds);
    const report: AttioPullReport = { entries: entries.length, people: people.size, companies: companies.size, comments: 0, problems: [] };
    const records: CrmSendRecord[] = [];
    // Comments: one request per entry (the API filters threads by entry only). Without the
    // comment scope, notes are left as stored and the pull goes on.
    let notesOf: Map<string, CrmNote[]> | null = null;
    if (this.notes) {
      try {
        const members = await this.members();
        notesOf = new Map();
        for (const e of entries) {
          const notes = threadNotes(await this.threads(e.id.entry_id), members);
          report.comments += notes.length;
          notesOf.set(e.id.entry_id, notes);
        }
      } catch (err) {
        if (!(err instanceof AttioError && (err.status === 401 || err.status === 403))) throw err;
        notesOf = null;
        report.problems.push({ entry_id: '', lead_number: '', problem: 'comments not readable (needs the comment:read scope); CRM notes left as they were' });
      }
    }
    for (const e of entries) {
      const person = people.get(e.parent_record_id);
      const companyId = person ? current(person.values, 'company')?.target_record_id : undefined;
      const { record, problems } = mapEntry(e, person, companyId ? companies.get(companyId) : undefined, this.opts);
      if (notesOf) record.crmNotes = notesOf.get(e.id.entry_id) ?? [];
      this.orgOf.set(e.id.entry_id, record.org ?? '');
      for (const problem of problems) report.problems.push({ entry_id: e.id.entry_id, lead_number: record.order ?? '', problem });
      records.push(record);
    }
    this.report = report;
    return records;
  }

  async attributes(): Promise<AttioAttribute[]> {
    if(!attioEnabled())return [];
    const res = await this.client.request<{ data: AttioAttribute[] }>('GET', `/v2/lists/${encodeURIComponent(this.list)}/attributes`);
    return res.data;
  }

  /** The diff push would write, without writing. Uses the entries of the last pull when there was one. */
  async plan(rows: readonly SendAnalytics[], now?: Date): Promise<PushPlan> {
    if(!attioEnabled())return planPush({source:this.source,list:this.list,rows:[],entries:[],attributes:[],now});
    const entries = this.entries.length ? this.entries : await this.fetchEntries();
    const plan = planPush({ source: this.source, list: this.list, rows, entries, attributes: await this.attributes(), now });
    for (const c of plan.changes) c.org = this.orgOf.get(c.entry_id) ?? '';
    return plan;
  }

  /** Create missing Dossier attributes and write the plan. Only ever touches `dossier_*` attributes. */
  async push(rows: SendAnalytics[]): Promise<{ updated: number; failed: Array<{ externalId: string | null; error: string }>; created: string[]; plan: PushPlan }> {
    const plan = await this.plan(rows);
    if(!attioEnabled())return {updated:0,failed:[],created:[],plan};
    if (plan.conflicting_attributes.length) {
      throw new Error(`attributes ${plan.conflicting_attributes.join(', ')} exist on ${this.list} with another type; rename them in Attio first`);
    }
    const created: string[] = [];
    for (const slug of plan.missing_attributes) {
      const def = ATTIO_PUSH_ATTRIBUTES.find((a) => a.api_slug === slug)!;
      await this.client.request('POST', `/v2/lists/${encodeURIComponent(this.list)}/attributes`, {
        data: { title: def.title, description: def.description, api_slug: def.api_slug, type: def.type, is_required: false, is_unique: false, is_multiselect: false, config: {} },
      });
      created.push(slug);
    }
    const allowed = new Set<string>(ATTIO_PUSH_ATTRIBUTES.map((a) => a.api_slug));
    let updated = 0;
    const failed: Array<{ externalId: string | null; error: string }> = [];
    for (const c of plan.changes) {
      const values: Record<string, unknown> = {};
      for (const [slug, { to }] of Object.entries(c.changes)) {
        if (!allowed.has(slug)) throw new Error(`refusing to write ${slug}`);
        values[slug] = to === null ? [] : to;
      }
      try {
        await this.client.request('PATCH', `/v2/lists/${encodeURIComponent(this.list)}/entries/${encodeURIComponent(c.entry_id)}`, { data: { entry_values: values } });
        updated++;
      } catch (err) {
        failed.push({ externalId: c.entry_id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { updated, failed, created, plan };
  }
}
