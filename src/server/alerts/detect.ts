import type { Prospect } from '../../outreach/index.js';
import { allowedDomain } from '../../outreach/manifest.js';
import { classifyNetwork } from '../asn.js';
import type { Db } from '../db.js';
import { homeCountries, networkAllow, sourceLabels } from '../analytics/report.js';
import { targetSegments, type WhoSegment } from '../analytics/segments.js';
import { loadVisits, type Tier, type Visit, type VisitEvent } from '../analytics/visits.js';
import { MESSAGE_COLUMNS, toInboxMessage, type InboxMessage } from '../messages.js';
import { LOOKUP_EVENTS, OPTOUT_RE } from '../outreach/adapter.js';
import { outreachModel, type OutreachModel, type UnitRecord } from '../outreach/model.js';
import { orgKind, targetMatcher } from '../outreach/score.js';
import { moduleOn, type Site } from '../sites.js';
import { configKey, pageMatches, type TriggerSpec, type TriggerType } from './spec.js';

/**
 * Moment detection
 * ----------------
 * One pass computes every alert "moment" of a site in a time window: something that
 * happened, with a stable dedupe key, a subject (who it is about) and a one-line label.
 * Rules (engine.ts) pick the moments they care about, filter them by their conditions,
 * group them per subject into messages and remember the keys they handled.
 *
 * Visit moments (kinds, keys, labels, subjects, mail-scanner exclusion, settle time) read
 * Dossier's stored data:
 * visits come from `loadVisits` (pages, clicks, events, quality tier, segment) and
 * prospect matching from the outreach model (Dossier's attribution policy, the same one
 * the Prospects tab shows). Keys use Dossier ids (`verify:<sid>`, `first:<link code>`),
 * so they stay stable across passes.
 *
 * Subjects: `p:<pid>` a prospect (their link, their link's network that day, or a match),
 * `org:<name>` a target organization's network, `sess:<sid>` one visit, `net:<hash>` a
 * network without a visit, `inbox:<id>` a form, `chat:<thread>` a chat conversation.
 */

export type MomentKind =
  | 'contact' | 'ownscan' | 'chat' | 'optout' | 'verify' | 'first' | 'return' | 'likely' | 'ambiguous' | 'intent'
  | 'form' | 'chatline' | 'event' | 'target' | 'account' | 'metric' | 'signal';

export const PRIORITY: Record<MomentKind, number> = {
  form: -2, chatline: -1, contact: 0, ownscan: 1, chat: 2, optout: 3, verify: 4, first: 5, return: 6, likely: 7, ambiguous: 8,
  intent: 9, event: 10, target: 11, account: 12, metric: 13, signal: 14,
};

export const TITLES: Record<MomentKind, string> = {
  contact: 'Contact form', ownscan: 'Prospect domain scanned', chat: 'Live chat', optout: 'Opt-out', verify: 'Email checked on /contacted',
  first: 'Email link opened', return: 'Email link used again', likely: 'Likely prospect visit', ambiguous: 'Ambiguous prospect visit',
  intent: 'Hot lead', form: 'Form submission', chatline: 'Chat', event: 'Event', target: 'New target organization', account: 'Target organization back', metric: 'Metric threshold', signal: 'Signal',
};

export type MomentFacts = {
  host: string | null;
  staff: boolean;
  tier: Tier | null;
  who: WhoSegment | null;
  verified: boolean | null;
  confidence: number | null;
  page: string | null;
};

export type Moment = {
  key: string;
  trigger: TriggerType;
  kind: MomentKind;
  at: number;
  subject: string;
  /** Subject is a prospect or a target organization. */
  named: boolean;
  label: string;
  /** Label for minimal messages: no names, domains or places. */
  mini: string;
  urgent: boolean;
  force: boolean;
  sid: string | null;
  /** Start of the visit the moment belongs to (rules wait `hold_seconds` after it). */
  sessionStart: number | null;
  facts: MomentFacts;
  /** Inbox moments: the stored line. */
  message?: InboxMessage;
  /** Configurable triggers (intent pages/CTA, server event types/fields): the trigger options that produced it. Unset = any. */
  config?: string;
};

export type SessionFacts = {
  visit: Visit;
  token: string | null;
  nets: Set<string>;
  scanner: boolean;
  engagedMs: number;
  scroll: number;
  pages: string[];
  geo: string;
  device: string;
  human: boolean;
};

export type DetectContext = {
  site: Site;
  now: number;
  windowStart: number;
  tz: string;
  sessions: Map<string, SessionFacts>;
  model: OutreachModel | null;
  records: Map<string, UnitRecord>;
  netSessions: Map<string, SessionFacts[]>;
  /** token -> first use (ms) and the days it was used. */
  history: Map<string, { first: number; days: string[] }>;
  subjectOf: (s: SessionFacts) => string | null;
  /** Threads present in the window: every line (for chat composition). */
  threads: Map<string, InboxMessage[]>;
  /** Prospect line for an inbox message ('' when nothing points anywhere). */
  inboxProspect: (m: InboxMessage, email?: string) => string;
};

export type DetectOptions = {
  now?: number;
  /** Window for new moments (hours); visits are loaded from a little before. */
  windowHours?: number;
  /** Which triggers to compute (default all). */
  triggers?: readonly TriggerSpec[];
  /** Skip the outreach model (sites without sends). */
  outreach?: boolean;
};

// ---- reference constants (visits-alerts.py) -----------------------------------------

/** Distinct tokens from one network within BURST_MIN minutes = a mail link scanner. */
const BURST_TOKENS = 3;
const BURST_MIN = 10;
export const DEFAULT_INTENT_PAGES = ['/packages', '/procurement', '/contact', '/assessment', '/services', '/services/*'];
export const DEFAULT_CTA = String.raw`free\b.*\bassessment|\bassessment\b|book\b|schedule|\bquote\b|talk to|get started|contact us|request`;
const SCANNER_RE = new RegExp(
  `\\b(${['microsoft', 'amazon', 'aws', 'google llc', 'google cloud', 'proofpoint', 'mimecast', 'barracuda', 'ironport', 'digitalocean', 'ovh',
    'hetzner', 'linode', 'akamai', 'leaseweb', 'vultr', 'choopa', 'oracle cloud', 'alibaba', 'tencent', 'm247', 'datacamp', 'hosting',
    'data center', 'datacenter', 'colocation'].join('|')})\\b`,
  'i',
);
const SCANNER_ASNS = new Set([8075, 16509, 14618, 15169, 396982]);
/** Statewide research and education networks (NJEDGE, Internet2): shared by many institutions. */
const SHARED_NETWORK_RE = /\bnjedge\b|\binternet2\b|research and education/i;
/** A visit must be this old before it enters the link history (reference hold). */
const HISTORY_HOLD_MS = 90_000;
const SCAN_VERBS: Record<string, string> = {
  domain_searched: 'ran the security scan on',
  report_viewed: 'read the scan report for',
  brief_downloaded: 'downloaded the scan brief for',
};
export const LIKELY_DEFAULT = 0.6;
const DAY_MS = 86_400_000;

// ---- small helpers ---------------------------------------------------------------------

const pathOf = (p: string | null | undefined) => (p ? p.split(/[?#]/)[0]!.replace(/\/+$/, '') || '/' : '/');
const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
const pct = (c: number) => `${Math.round(c * 100)}%`;
export const orgKey = (org: string) => org.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function dayIn(t: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
}

export function clockIn(t: number, tz: string): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(t).replace(/ /g, ' ');
}

export function dateIn(t: number, tz: string, withTime = false): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, month: 'short', day: 'numeric', ...(withTime ? { hour: 'numeric', minute: '2-digit', hour12: true } : {}),
  })
    .format(t)
    .replace(/ /g, ' ')
    .replace(',', '');
}

function facts(v: Visit | null, extra: Partial<MomentFacts> = {}): MomentFacts {
  return { host: v?.host ?? null, staff: v?.staff ?? false, tier: v?.tier ?? null, who: v?.who ?? null, verified: null, confidence: null, page: null, ...extra };
}

/** Event types to attach to visits, beyond page views and clicks. */
function eventTypes(site: Site, triggers: readonly TriggerSpec[]): string[] {
  const conv = (site.settings.conversion_events ?? 'contact,form_delivered,contact_submitted').split(',').map((x) => x.trim()).filter(Boolean);
  const custom = triggers.flatMap((t) => (t.type === 'server_event' ? (t.events ?? []).filter((e) => !e.endsWith('*')) : []));
  return [...new Set([
    'form_start', 'form_submit', 'chat_click', 'chat_open', 'chat_start', 'chat_message', 'chat_form', 'scan', 'scan_report_viewed',
    'scan_brief_downloaded', ...LOOKUP_EVENTS, ...conv, ...custom,
  ])];
}

const isScanEvent = (t: string) => t === 'scan' || t.startsWith('scan_');
const scanVerbKey = (e: VisitEvent) => (e.type === 'scan' ? str(e.data?.event) ?? 'domain_searched' : e.type.slice(5));

function sessionFacts(v: Visit, token: string | null, nets: Set<string>): SessionFacts {
  const pages: string[] = [];
  for (const view of v.views) if (pages[pages.length - 1] !== view.path) pages.push(view.path);
  const human = v.clicks.length > 0 || v.events.some((e) => !e.server && (e.type.startsWith('form_') || e.type.startsWith('chat_') || isScanEvent(e.type)));
  const scroll = Math.max(0, ...v.views.map((x) => x.scroll ?? 0));
  const geo = [v.geo.city, v.geo.region, v.geo.country].filter(Boolean).join(', ');
  const device = [v.device.type, v.device.browser].filter((x) => x && x !== 'unknown').join(' ') + (v.device.os && v.device.os !== 'unknown' ? ` on ${v.device.os}` : '');
  return { visit: v, token, nets, scanner: false, engagedMs: Math.round((v.engaged ?? 0) * 1000), scroll, pages, geo, device, human };
}

/** Sessions that look like a mail security scanner opening the link, not the recipient (reference rules). */
export function markScanners(sessions: Iterable<SessionFacts>): void {
  const list = [...sessions];
  const byNet = new Map<string, SessionFacts[]>();
  for (const s of list) {
    if (!s.token) continue;
    for (const n of s.nets) byNet.set(n, [...(byNet.get(n) ?? []), s]);
  }
  const flagged = new Set<SessionFacts>();
  for (const group of byNet.values()) {
    for (const s of group) {
      const win = group.filter((g) => Math.abs(g.visit.start - s.visit.start) <= BURST_MIN * 60_000);
      if (new Set(win.map((g) => g.token)).size >= BURST_TOKENS) win.forEach((g) => flagged.add(g));
    }
  }
  for (const s of list) {
    if ((s.visit.org && SCANNER_RE.test(s.visit.org)) || (s.visit.asn != null && SCANNER_ASNS.has(s.visit.asn))) flagged.add(s);
    const left = s.visit.engaged != null;
    if (left && s.engagedMs < 1000 && s.pages.length <= 1 && !s.human && !s.scroll) flagged.add(s);
  }
  // A person reading, scrolling or acting overrides the guess.
  for (const s of list) s.scanner = flagged.has(s) && !(s.human || (s.engagedMs >= 5000 && (s.scroll > 0 || s.pages.length > 1)));
}

// ---- detection -----------------------------------------------------------------------------

/** Triggers that never need the visit log (inbox lines; the metrics module reads its own tables). */
const NON_VISIT_TRIGGERS: ReadonlySet<TriggerType> = new Set(['inbox_form', 'inbox_chat', 'metric', 'metric_stale', 'signal']);

export async function detectMoments(db: Db, site: Site, opts: DetectOptions = {}): Promise<{ moments: Moment[]; ctx: DetectContext }> {
  const now = opts.now ?? Date.now();
  const windowStart = now - (opts.windowHours ?? 24) * 3_600_000;
  const triggers = opts.triggers ?? [];
  // A module that is off for the site is never read: inbox triggers see no messages and
  // matching runs without the outreach model.
  const inboxOn = moduleOn(site, 'inbox');
  const want = (t: TriggerType) => (inboxOn || (t !== 'inbox_form' && t !== 'inbox_chat')) && (!opts.triggers || triggers.some((x) => x.type === t));
  const tz = site.settings.timezone || 'UTC';
  const target = targetMatcher(site.settings.target_words);
  const visitTriggers = !opts.triggers || triggers.some((t) => !NON_VISIT_TRIGGERS.has(t.type));

  // Visits from a little before the window (a session that started earlier can still act inside it).
  const sessions = new Map<string, SessionFacts>();
  if (visitTriggers) {
    const { visits } = await loadVisits(db, {
      siteId: site.id, from: new Date(windowStart - 6 * 3_600_000), to: new Date(now + 60_000), includeBots: false, includeStaff: true, host: null,
      goals: [], ownHosts: site.hosts, eventTypes: eventTypes(site, triggers), clicks: true, tz, homeCountries: homeCountries(site), networkAllow: networkAllow(site), sourceLabels: sourceLabels(site),
    });
    const sids = visits.map((v) => v.sid);
    const links = new Map<string, { link: string | null; net: string | null }>();
    const nets = new Map<string, Set<string>>();
    if (sids.length) {
      const { rows } = await db.query<{ sid: string; link_id: string | null; net_hash: string | null }>(
        `SELECT sid, link_id, net_hash FROM sessions WHERE sid = ANY($1::text[])`, [sids],
      );
      for (const r of rows) {
        links.set(r.sid, { link: r.link_id, net: r.net_hash });
        if (r.net_hash) nets.set(r.sid, new Set([r.net_hash]));
      }
      const ev = await db.query<{ sid: string; net_hash: string }>(
        `SELECT DISTINCT sid, net_hash FROM events WHERE sid = ANY($1::text[]) AND net_hash IS NOT NULL`, [sids],
      );
      for (const r of ev.rows) nets.set(r.sid, (nets.get(r.sid) ?? new Set()).add(r.net_hash));
    }
    for (const v of visits) sessions.set(v.sid, sessionFacts(v, links.get(v.sid)?.link ?? null, nets.get(v.sid) ?? new Set()));
    markScanners([...sessions.values()].filter((s) => !s.visit.staff));
  }

  let model: OutreachModel | null = null;
  if (visitTriggers && opts.outreach !== false && moduleOn(site, 'outreach')) {
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sends WHERE site_id = $1 AND superseded_by IS NULL`, [site.id]);
    if (rows[0]!.n > 0) model = await outreachModel(db, site, now);
  }
  const records = new Map<string, UnitRecord>();
  for (const r of model?.records ?? []) records.set(r.unit, r);
  const book = model?.book ?? null;
  const recordOf = (sid: string) => records.get(`s:${sid}`);

  const live = [...sessions.values()].filter((s) => !s.visit.staff);
  const netSessions = new Map<string, SessionFacts[]>();
  for (const s of live) for (const n of s.nets) netSessions.set(n, [...(netSessions.get(n) ?? []), s]);
  const netTokens = new Map<string, Set<string>>();
  for (const s of live) if (s.token && !s.scanner) for (const n of s.nets) netTokens.set(n, (netTokens.get(n) ?? new Set()).add(s.token));

  const pidOfToken = (token: string) => book?.byToken.get(token)?.pid ?? token;
  const matchedRecord = (s: SessionFacts) => {
    const r = recordOf(s.visit.sid);
    return r && r.status === 'matched' && r.pid && r.tier !== 'token' ? r : undefined;
  };
  const segments = targetSegments(site.settings);
  const isTargetOrg = (s: SessionFacts) => {
    const org = s.visit.org;
    if (!org || SCANNER_RE.test(org)) return false;
    return orgKind(org, s.visit.asn, target) === 'target' || segments.includes(s.visit.who);
  };
  const subjectOf = (s: SessionFacts): string | null => {
    if (s.visit.staff) return null;
    if (s.token && !s.scanner) return `p:${pidOfToken(s.token)}`;
    for (const n of s.nets) {
      const toks = netTokens.get(n);
      if (toks?.size === 1) return `p:${pidOfToken([...toks][0]!)}`;
    }
    const top = !s.token && !s.scanner ? matchedRecord(s) : undefined;
    if (top?.pid) return `p:${top.pid}`;
    if (s.visit.org && !s.scanner) {
      // A statewide research and education network is shared by many schools: one visit, not one organization.
      if (SHARED_NETWORK_RE.test(s.visit.org) && classifyNetwork(s.visit.org) === 'education network') return `sess:${s.visit.sid}`;
      if (isTargetOrg(s)) return `org:${orgKey(s.visit.org)}`;
    }
    return null;
  };

  // Token history: first use and days per link code, from every stored non-scanner, non-team visit.
  const history = new Map<string, { first: number; days: string[] }>();
  if (want('link_first') || want('link_return')) {
    const { rows } = await db.query<{ sid: string; link_id: string; started_at: Date | string }>(
      `SELECT sid, link_id, started_at FROM sessions
        WHERE site_id = $1 AND link_id IS NOT NULL AND COALESCE(is_bot, false) = false AND staff = false AND started_at <= $2::timestamptz`,
      [site.id, new Date(now).toISOString()],
    );
    const older = rows.filter((r) => !sessions.has(r.sid)).map((r) => r.sid);
    const olderFacts = new Map<string, SessionFacts>();
    if (older.length) {
      const { visits } = await loadVisits(db, {
        siteId: site.id, from: new Date(0), to: new Date(now + 60_000), includeBots: false, includeStaff: false, host: null, goals: [],
        ownHosts: site.hosts, eventTypes: ['form_start', 'form_submit', 'chat_click', 'chat_open', 'chat_start', 'scan'], clicks: true, tz,
        networkAllow: networkAllow(site), onlySids: older,
      });
      for (const v of visits) olderFacts.set(v.sid, sessionFacts(v, null, new Set()));
      markScanners(olderFacts.values());
    }
    for (const r of rows) {
      const s = sessions.get(r.sid) ?? olderFacts.get(r.sid);
      if (!s || s.scanner || s.visit.staff) continue;
      const t = s.visit.start;
      if (t > now - HISTORY_HOLD_MS) continue;
      const h = history.get(r.link_id) ?? { first: t, days: [] };
      if (t < h.first) h.first = t;
      const d = dayIn(t, tz);
      if (!h.days.includes(d)) h.days = [...h.days, d].sort().slice(-60);
      history.set(r.link_id, h);
    }
  }

  const out: Moment[] = [];
  const push = (m: Omit<Moment, 'mini' | 'force' | 'named'> & { mini?: string; force?: boolean }) => {
    out.push({ ...m, mini: m.mini ?? m.label, force: m.force ?? m.urgent, named: m.subject.startsWith('p:') || m.subject.startsWith('org:') });
  };
  // Each distinct intent configuration is evaluated on its own and its moments carry its config key,
  // so one rule's intent pages or call-to-action pattern never leak into another rule.
  const intentConfigs = new Map<string, { pages: string[]; cta: RegExp }>();
  for (const t of triggers.filter((x) => x.type === 'intent')) {
    intentConfigs.set(configKey(t), { pages: t.pages ?? DEFAULT_INTENT_PAGES, cta: new RegExp(t.cta ?? DEFAULT_CTA, 'i') });
  }
  if (!intentConfigs.size) intentConfigs.set(configKey({ type: 'intent' }), { pages: DEFAULT_INTENT_PAGES, cta: new RegExp(DEFAULT_CTA, 'i') });
  const checkPage = site.settings.sender_check_page ? pathOf(site.settings.sender_check_page) : null;

  for (const s of sessions.values()) {
    if (s.scanner) continue;
    const v = s.visit;
    const subject = subjectOf(s);
    const inWindow = v.start >= windowStart;
    const base = { sid: v.sid, sessionStart: v.start };
    const rec = recordOf(v.sid);
    if (!v.staff && inWindow) {
      const top = !s.token ? matchedRecord(s) : undefined;
      if (top && top.pid) {
        const reasons = top.reasons.join('; ');
        push({
          ...base, key: `likely:${v.sid}:${top.pid}`, trigger: 'prospect_likely', kind: 'likely', at: v.start, subject: subject ?? `p:${top.pid}`,
          label: `likely visit without a link (confidence ${pct(top.confidence)}${reasons ? `: ${reasons}` : ''})`,
          mini: `likely visit without a link (confidence ${pct(top.confidence)})`, urgent: false, facts: facts(v, { confidence: top.confidence }),
        });
      }
      if (rec?.status === 'ambiguous' && rec.candidates.length) {
        const names = rec.candidates.map((c) => `${c.label} (${pct(c.confidence)})`).join('; ');
        push({
          ...base, key: `ambiguous:${v.sid}`, trigger: 'prospect_ambiguous', kind: 'ambiguous', at: v.start, subject: subject ?? `sess:${v.sid}`,
          label: `made one visit that fits ${rec.candidates.length} prospects equally, so it is not attributed to any: ${names}`,
          mini: `made one visit that fits ${rec.candidates.length} prospects equally (not attributed)`, urgent: false, facts: facts(v),
        });
      }
    }
    if (inWindow && checkPage && v.views.some((x) => pathOf(x.path) === checkPage)) {
      const checked = v.events.some((e) => e.type.startsWith('form_') && pathOf(e.page) === checkPage && /sender/i.test(JSON.stringify(e.data ?? {})));
      push({
        ...base, key: `verify:${v.sid}`, trigger: 'sender_check', kind: 'verify', at: v.start, subject: subject ?? `sess:${v.sid}`,
        label: `opened ${checkPage} to check our email${checked ? ' and used the sender check' : ''}`, urgent: false, force: true, facts: facts(v, { page: checkPage }),
      });
    }
    if (s.token && inWindow && !v.staff) {
      const h = history.get(s.token);
      const landing = v.landing || '/';
      if (h && h.first === v.start) {
        push({ ...base, key: `first:${s.token}`, trigger: 'link_first', kind: 'first', at: v.start, subject: subject!, label: `email link opened, landed on ${landing}`, urgent: false, facts: facts(v, { page: landing }) });
      } else if (h && dayIn(v.start, tz) > dayIn(h.first, tz)) {
        push({
          ...base, key: `return:${s.token}:${dayIn(v.start, tz)}`, trigger: 'link_return', kind: 'return', at: v.start, subject: subject!,
          label: `email link used again on a new day (first use ${dateIn(h.first, tz)}), landed on ${landing}`, urgent: false, facts: facts(v, { page: landing }),
        });
      }
    }
    if (subject?.startsWith('org:') && inWindow) {
      const org = subject.slice(4);
      if (v.returning) {
        push({ ...base, key: `account:${org}:${dayIn(v.start, tz)}`, trigger: 'account_return', kind: 'account', at: v.start, subject, label: `came back on a new day, landed on ${v.landing || '/'}`, mini: 'a target organization came back', urgent: false, facts: facts(v) });
      } else {
        push({ ...base, key: `target:${org}`, trigger: 'target_first_visit', kind: 'target', at: v.start, subject, label: `first visit from this organization, landed on ${v.landing || '/'}`, mini: 'first visit from a target organization', urgent: false, facts: facts(v) });
      }
    }

    // Per-event moments: chat by anyone; intent only for named subjects.
    const items: Array<{ t: number; e?: VisitEvent; c?: Visit['clicks'][number]; view?: string }> = [
      ...v.views.map((x) => ({ t: x.ts, view: x.path })),
      ...v.events.filter((e) => !e.server).map((e) => ({ t: e.ts, e })),
      ...v.clicks.map((c) => ({ t: c.ts, c })),
    ].sort((a, b) => a.t - b.t);
    let chatDone = false;
    for (const it of items) {
      if (it.t < windowStart) continue;
      const e = it.e;
      if (e && !chatDone && (e.type === 'chat_start' || e.type === 'chat_message' || e.type === 'chat_form')) {
        chatDone = true;
        push({ ...base, sessionStart: null, key: `chat:${v.sid}`, trigger: 'visit_chat', kind: 'chat', at: it.t, subject: subject ?? `sess:${v.sid}`, label: 'started a live chat conversation', urgent: true, facts: facts(v, { page: e.page }) });
        continue;
      }
      if (!subject) continue;
      const f = facts(v, { page: e?.page ?? it.c?.page ?? it.view ?? null });
      const intent = (key: string, label: string, mini?: string, config?: string) =>
        push({ ...base, key: `intent:${v.sid}:${key}`, trigger: 'intent', kind: 'intent', at: it.t, subject, label, mini, urgent: false, facts: f, config });
      if (it.view !== undefined) {
        for (const [ck, cfg] of intentConfigs) if (pageMatches(cfg.pages, it.view)) intent(`view:${it.view}`, `viewed ${it.view}`, undefined, ck);
      } else if (it.c) {
        const c = it.c;
        const target = c.target;
        if (c.type === 'email' && (/no(%20|\+|\s)thanks/i.test(target) || OPTOUT_RE.test(c.label)) && subject.startsWith('p:')) {
          push({ ...base, key: `optout:${v.sid}`, trigger: 'optout', kind: 'optout', at: it.t, subject, label: 'clicked "No thanks" (opt-out): take them out of the sequence', urgent: false, facts: f });
        } else if (c.type === 'button' && OPTOUT_RE.test(c.label) && subject.startsWith('p:')) {
          push({ ...base, key: `optout:${v.sid}`, trigger: 'optout', kind: 'optout', at: it.t, subject, label: `clicked "${c.label.slice(0, 60)}" (opt-out): take them out of the sequence`, urgent: false, facts: f });
        } else if (c.type === 'phone') {
          intent(`click:${target}`, `clicked to call ${target.slice(4)}`);
        } else if (c.type === 'email') {
          const addr = target.slice(7).split('?')[0]!;
          intent(`click:mailto:${addr}`, `clicked to email ${addr}`);
        } else if (c.label) {
          for (const [ck, cfg] of intentConfigs) if (cfg.cta.test(c.label)) intent(`click:${c.label.slice(0, 40)}`, `clicked "${c.label.slice(0, 60)}"`, undefined, ck);
        }
      } else if (e) {
        if (e.type === 'form_start' || e.type === 'form_submit') {
          const what = e.type === 'form_start' ? 'start' : 'submit';
          const name = str(e.data?.form) ?? 'form';
          intent(`form:${what}:${name}`, `${what === 'start' ? 'started' : 'submitted'} the form "${name}"`);
        } else if (e.type === 'chat_click' || e.type === 'chat_open') {
          intent('chatopen', 'opened live chat');
        } else if (isScanEvent(e.type)) {
          const k = scanVerbKey(e);
          const verb = SCAN_VERBS[k];
          if (!verb) continue;
          const d = str(e.data?.domain);
          intent(`scan:${k}:${d ?? ''}`, `${verb} ${d ?? 'a domain'}`, `${verb} a domain`);
        }
      }
    }
  }

  // Own-domain scans: one per visit (or per network, domain and day without one), decided by the match.
  const unattached = visitTriggers ? await unattachedServerEvents(db, site.id, windowStart, now) : [];
  if (book && (want('own_scan') || want('intent') || want('prospect_ambiguous'))) {
    const scans: Array<{ t: number; d: string; sid: string | null; net: string | null; v: Visit | null }> = [];
    for (const s of sessions.values()) {
      if (s.visit.staff) continue;
      for (const e of s.visit.events) {
        const isLookup = e.server && LOOKUP_EVENTS.includes(e.type);
        if (!(isLookup || isScanEvent(e.type)) || e.ts < windowStart) continue;
        const d = str(e.data?.domain);
        if (d) scans.push({ t: e.ts, d: d.toLowerCase(), sid: s.visit.sid, net: [...s.nets][0] ?? null, v: s.visit });
      }
    }
    for (const e of unattached) {
      if (e.staff || !LOOKUP_EVENTS.includes(e.type)) continue;
      const d = str(e.data?.domain);
      if (d) scans.push({ t: e.ts, d: d.toLowerCase(), sid: null, net: e.net, v: null });
    }
    for (const sc of scans) {
      const owners = book.domainMatch(sc.d).filter((p) => p.sends.some((x) => x.sent && x.sent.getTime() <= sc.t));
      if (!owners.length) continue; // not a prospect's domain, or no confirmed send before it: most likely our own research
      const s = sc.sid ? sessions.get(sc.sid) : undefined;
      if (s?.scanner) continue;
      const rec = sc.sid ? recordOf(sc.sid) : sc.net ? records.get(`n:${sc.net}`) : undefined;
      const key = s ? `ownscan:${sc.sid}` : `ownscan:n:${sc.net}:${sc.d}:${dayIn(sc.t, tz)}`;
      const base = { sid: sc.sid, sessionStart: null, facts: facts(sc.v) };
      if (rec?.status === 'matched' && rec.pid && owners.some((o) => o.pid === rec.pid)) {
        push({ ...base, key, trigger: 'own_scan', kind: 'ownscan', at: sc.t, subject: `p:${rec.pid}`, label: `their domain ${sc.d} was scanned on our security scanner`, mini: 'their domain was scanned on our security scanner', urgent: true });
      } else if (rec?.status === 'matched' && rec.pid) {
        push({ ...base, key, trigger: 'intent', kind: 'intent', at: sc.t, subject: `p:${rec.pid}`, label: `scanned ${sc.d}, a domain tied to ${owners.map((o) => o.label()).join('; ')} (not their own)`, mini: "scanned another prospect's domain", urgent: false });
      } else if (rec?.status === 'ambiguous') {
        const names = rec.candidates.map((c) => `${c.label} (${pct(c.confidence)})`).join('; ');
        push({
          ...base, key: s ? `ambiguous:${sc.sid}` : key, trigger: 'prospect_ambiguous', kind: 'ambiguous', at: sc.t, subject: s ? `sess:${sc.sid}` : `net:${sc.net}`,
          label: `scanned ${sc.d}, a domain shared by ${rec.candidates.length} prospects, so it could be any of: ${names}`,
          mini: `scanned a domain shared by ${rec.candidates.length} prospects (not attributed)`, urgent: true,
        });
      }
    }
  }

  // Contact conversions (server events): by anyone. Joined ones belong to their visit's subject.
  const conversions = new Set((site.settings.conversion_events ?? 'contact,form_delivered,contact_submitted').split(',').map((x) => x.trim().toLowerCase()));
  if (want('contact')) {
    const contacts: Array<{ t: number; type: string; page: string | null; net: string | null; data: Record<string, unknown> | null; s: SessionFacts | null; staff: boolean }> = [];
    // The key carries the conversion line's own network (as the reference's does), not the visit's.
    const ownNet = new Map<string, string>();
    if (sessions.size) {
      const { rows } = await db.query<{ sid: string; ts: Date | string; type: string; net_hash: string }>(
        `SELECT sid, ts, type, net_hash FROM events WHERE site_id = $1 AND sid = ANY($2::text[]) AND source = 'server' AND type = ANY($3::text[]) AND net_hash IS NOT NULL`,
        [site.id, [...sessions.keys()], [...conversions]],
      );
      for (const r of rows) ownNet.set(`${r.sid}|${+new Date(r.ts)}|${r.type}`, r.net_hash);
    }
    for (const s of sessions.values()) {
      for (const e of s.visit.events) {
        if (!e.server || !conversions.has(e.type) || e.ts < windowStart) continue;
        const net = ownNet.get(`${s.visit.sid}|${e.ts}|${e.type}`) ?? [...s.nets][0] ?? null;
        contacts.push({ t: e.ts, type: e.type, page: e.page, net, data: e.data, s, staff: s.visit.staff });
      }
    }
    for (const e of unattached) if (conversions.has(e.type)) contacts.push({ t: e.ts, type: e.type, page: e.page, net: e.net, data: e.data, s: null, staff: e.staff });
    for (const c of contacts) {
      if (c.staff) continue;
      const subject = (c.s && !c.s.scanner ? subjectOf(c.s) : null) ?? (c.net ? `net:${c.net}` : `anon:${new Date(c.t).toISOString()}`);
      const topic = str(c.data?.topic) ?? 'general';
      const where = c.page ? ` from ${pathOf(c.page)}` : '';
      const source = str(c.data?.label) ? ` via the ${str(c.data?.label)}` : '';
      push({
        key: `contact:${new Date(c.t).toISOString()}:${c.net ?? ''}`, trigger: 'contact', kind: 'contact', at: c.t, subject, sid: c.s?.visit.sid ?? null,
        sessionStart: null, label: `sent the contact form (${topic})${where}${source}`, urgent: true, facts: facts(c.s?.visit ?? null),
      });
    }
  }

  // Custom / server events by type and fields.
  for (const t of triggers.filter((x) => x.type === 'server_event')) {
    const typeOk = (type: string) => (t.events ?? []).some((p) => (p.endsWith('*') ? type.startsWith(p.slice(0, -1)) : type === p));
    const propsOk = (data: Record<string, unknown> | null) =>
      (t.props ?? []).every((p) => {
        const [k, ...rest] = p.split('=');
        const val = data?.[k!];
        return rest.length ? String(val ?? '') === rest.join('=') : val !== undefined && val !== null && val !== '';
      });
    const evs: Array<{ ts: number; type: string; page: string | null; data: Record<string, unknown> | null; s: SessionFacts | null; net: string | null; staff: boolean }> = [];
    for (const s of sessions.values()) for (const e of s.visit.events) evs.push({ ts: e.ts, type: e.type, page: e.page, data: e.data, s, net: null, staff: s.visit.staff });
    for (const e of unattached) evs.push({ ts: e.ts, type: e.type, page: e.page, data: e.data, s: null, net: e.net, staff: e.staff });
    const wild = (t.events ?? []).filter((x) => x.endsWith('*'));
    if (wild.length && sessions.size) {
      // Wildcards are not loaded with the visits: read them directly.
      const { rows } = await db.query<{ sid: string; ts: Date | string; type: string; page: string | null; data: Record<string, unknown> | null }>(
        `SELECT sid, ts, type, page, data FROM events WHERE site_id = $1 AND sid IS NOT NULL AND ts >= $2::timestamptz AND type LIKE ANY($3::text[])`,
        [site.id, new Date(windowStart).toISOString(), wild.map((w) => `${w.slice(0, -1).replace(/[\\%_]/g, '\\$&')}%`)],
      );
      for (const r of rows) {
        const s = sessions.get(r.sid);
        if (s && !evs.some((x) => x.s === s && x.ts === +new Date(r.ts) && x.type === r.type)) evs.push({ ts: +new Date(r.ts), type: r.type, page: r.page, data: r.data, s, net: null, staff: s.visit.staff });
      }
    }
    for (const e of evs) {
      if (e.ts < windowStart || !typeOk(e.type) || !propsOk(e.data)) continue;
      const subject = (e.s && !e.s.scanner ? subjectOf(e.s) : null) ?? (e.s ? `sess:${e.s.visit.sid}` : e.net ? `net:${e.net}` : `anon:${e.ts}`);
      const detail = ['domain', 'topic', 'label', 'outcome', 'value'].map((k) => str(e.data?.[k])).filter(Boolean).join(', ');
      push({
        key: `event:${e.type}:${new Date(e.ts).toISOString()}:${e.s?.visit.sid ?? e.net ?? ''}`, trigger: 'server_event', kind: 'event', at: e.ts, subject, config: configKey(t),
        sid: e.s?.visit.sid ?? null, sessionStart: e.s?.visit.start ?? null, label: `${e.type.replace(/_/g, ' ')}${detail ? ` (${detail})` : ''}${e.page ? ` on ${pathOf(e.page)}` : ''}`,
        mini: e.type.replace(/_/g, ' '), urgent: false, facts: { ...facts(e.s?.visit ?? null), staff: e.staff, page: e.page },
      });
    }
  }

  // Inbox: every form, every chat line (rules batch lines per conversation).
  const threads = new Map<string, InboxMessage[]>();
  if (want('inbox_form') || want('inbox_chat')) {
    const { rows } = await db.query(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE site_id = $1 AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz ORDER BY created_at, seq`, [
      site.id, new Date(windowStart).toISOString(), new Date(now + 60_000).toISOString(),
    ]);
    const msgs = rows.map(toInboxMessage);
    const threadIds = [...new Set(msgs.filter((m) => m.kind === 'chat' && m.thread).map((m) => m.thread!))];
    if (threadIds.length) {
      const all = await db.query(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE site_id = $1 AND thread = ANY($2::text[]) ORDER BY created_at, seq`, [site.id, threadIds]);
      for (const m of all.rows.map(toInboxMessage)) threads.set(m.thread!, [...(threads.get(m.thread!) ?? []), m]);
    }
    for (const m of msgs) {
      const at = Date.parse(m.created_at);
      const f: MomentFacts = { host: m.host, staff: m.staff, tier: null, who: null, verified: m.source === 'server', confidence: null, page: m.page };
      const key = `msg:${m.external_id ?? m.id}`;
      if (m.kind === 'form') {
        push({ key, trigger: 'inbox_form', kind: 'form', at, subject: `inbox:${m.id}`, sid: m.session_id, sessionStart: null, label: `form ${m.topic_label ?? m.topic ?? ''}`.trim(), urgent: true, facts: f, message: m });
      } else {
        const thread = m.thread ?? m.id;
        push({ key, trigger: 'inbox_chat', kind: 'chatline', at, subject: `chat:${thread}`, sid: m.session_id, sessionStart: null, label: `chat line from ${m.from ?? 'visitor'}`, urgent: true, facts: f, message: m });
      }
    }
  }

  const inboxProspect = (m: InboxMessage, emailIn?: string): string => {
    if (!book || m.staff) return '';
    const email = String(emailIn || m.email || '').trim().toLowerCase();
    let p: Prospect | undefined = email ? book.byEmail.get(email) : undefined;
    let how = 'email matches';
    if (!p && email.includes('@')) {
      const dom = email.slice(email.lastIndexOf('@') + 1);
      if (allowedDomain(dom)) {
        const hits = book.domainMatch(dom);
        if (hits.length === 1) [p, how] = [hits[0]!, `same email domain (${dom})`];
        else if (hits.length) return `Prospect: email domain ${dom} is shared by ${hits.length} prospects: ${hits.slice(0, 4).map((h) => h.label()).join('; ')}`;
      }
    }
    if (!p && m.session_id) {
      const r = recordOf(m.session_id);
      if (r?.status === 'matched' && r.pid) [p, how] = [book.byPid.get(r.pid), `likely, ${pct(r.confidence)}: ${r.reasons.join('; ')}`];
      else if (r?.status === 'ambiguous') return `Prospect: ambiguous, could be ${r.candidates.map((c) => c.label).join('; ')}`;
    }
    if (!p) return '';
    const when = p.sent ? `sent ${dateIn(p.sent.getTime(), tz, true)}` : 'send not confirmed';
    const bits = [p.arm ? `arm ${p.arm}` : '', p.sender ? `from ${p.sender}` : '', when].filter(Boolean);
    return `Prospect: ${p.label()} (${how}; ${bits.join(', ')})`;
  };

  return {
    moments: out,
    ctx: { site, now, windowStart, tz, sessions, model, records, netSessions, history, subjectOf, threads, inboxProspect },
  };
}

type ServerEventRow = { ts: number; type: string; page: string | null; net: string | null; data: Record<string, unknown> | null; staff: boolean };

async function unattachedServerEvents(db: Db, siteId: string, from: number, now: number): Promise<ServerEventRow[]> {
  const { rows } = await db.query<{ ts: Date | string; type: string; page: string | null; net_hash: string | null; data: Record<string, unknown> | null; staff: boolean }>(
    `SELECT ts, type, page, net_hash, data, staff FROM events
      WHERE site_id = $1 AND sid IS NULL AND source = 'server' AND ts >= $2::timestamptz AND ts <= $3::timestamptz ORDER BY ts`,
    [siteId, new Date(from).toISOString(), new Date(now + 60_000).toISOString()],
  );
  return rows.map((r) => ({ ts: +new Date(r.ts), type: r.type, page: r.page, net: r.net_hash, data: r.data, staff: r.staff === true }));
}

export { DAY_MS };
