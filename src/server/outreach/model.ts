import { dataVersion } from '../data-version.js';
import { invalidateDashboard } from '../dashboard/cache.js';
import type { HomeRegion, Prospect, RollupBy, Send } from '../../outreach/index.js';
import { parseArmSegments, sendKey, units } from '../../outreach/index.js';
import type { Db } from '../db.js';
import { moduleOn, type Site } from '../sites.js';
import { DEFAULT_CONVERSION_EVENTS, loadOutreachEvents, loadSessions, type DossierEvent, type SessionInfo } from './adapter.js';
import {
  ACCOUNT_KINDS,
  intentLevels,
  intentOf,
  orgKind,
  parseIntentPages,
  scoreHelp,
  targetMatcher,
  visitScore,
  type IntentRule,
  type OrgKind,
} from './score.js';
import { Resolver, type Recognition, type Tier } from './resolve.js';
import { bookFromSends, listSends, type SendRow } from './sends.js';
import type { Book } from '../../outreach/index.js';

/**
 * Attribution model
 * -----------------
 * One pass over a site's stored events: the matcher resolves every unit (a session with
 * the server events joined to it, or a group of unattached server events from one network
 * day), and each unit becomes a compact record (score, pages, match status and evidence).
 * Views filter records by date range; nothing is re-matched per view. The model is cached
 * per site for MODEL_TTL_MS and rebuilt on the next request after it expires or after an
 * import (`invalidateOutreach`).
 */

export const LOOKBACK_DAYS = 400;
export const MODEL_TTL_MS = 60_000;
const TIMELINE_LIMIT = 60;

/** before_send: the visit pointed at a prospect only with evidence from before their send (context, never credited). */
export type MatchStatus = 'matched' | 'ambiguous' | 'unconfirmed' | 'before_send';

export type UnitRecord = {
  unit: string;
  sid: string | null;
  t0: number;
  t1: number;
  day: string;
  org: string | null;
  asn: number | null;
  kind: OrgKind | null;
  place: string;
  device: string | null;
  pages: string[];
  views: number;
  engaged: number;
  score: number;
  intent: number;
  conv: string[];
  converted: boolean;
  status: MatchStatus | null;
  pid: string | null;
  confidence: number;
  reasons: string[];
  tier: Tier | null;
  sendKey: string | null;
  /** Credited through its tracked link while the send has no sent_at: kept out of denominators. */
  inferredSent: boolean;
  /** For an inferred send: when its link was used. */
  inferredAt: number | null;
  linkOpened: boolean;
  candidates: Array<{ pid: string; label: string; confidence: number; reasons: string[] }>;
  check: number | null;
  optout: boolean;
  /** A matched visit that scanned one of the prospect's own domains. */
  scannedOwn: boolean;
  last: string;
  timeline: Array<[number, string]> | null;
};

export type OutreachModel = {
  siteId: string;
  generated: number;
  builtMs: number;
  events: number;
  book: Book;
  sends: SendRow[];
  sendIndex: Map<string, { prospect: Prospect; send: Send; row: SendRow | undefined }>;
  records: UnitRecord[];
  /** [t0, kind] for every session unit, for the network-type breakdown. */
  kinds: Array<[number, OrgKind | null]>;
  forwarded: Map<string, string[]>;
  rules: IntentRule[];
  intentLabels: string[];
  scoreHelp: string;
  senderCheckPage: string | null;
  /** Arms (lowercase) that are not cold outreach: shown and matched, but left out of cold-outreach rates. */
  nonColdArms: ReadonlySet<string>;
};

/** Arms that are not cold outreach (`non_cold_arms`; unset or `-` = none). */
export function nonColdArmsOf(setting: string | undefined): Set<string> {
  const v = setting ?? '';
  return new Set(v.trim() === '-' ? [] : listSetting(v).map((a) => a.toLowerCase()));
}


export function homeRegionOf(value: string | undefined): HomeRegion | null {
  if (!value) return null;
  const [country = '', regions = ''] = value.split(':');
  const list = regions.split('|').map((r) => r.trim()).filter(Boolean);
  return { country: country.toUpperCase(), regions: list, label: list[list.length - 1] ?? country.toUpperCase() };
}

const listSetting = (v: string | undefined) => (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
const pagePath = (p: string | null | undefined) => (p ? p.split(/[?#]/)[0]!.replace(/\/+$/, '') || '/' : null);

/** Human one-liner for timelines and the hot strip. */
export function describe(e: DossierEvent): string {
  switch (e.k) {
    case 'view':
      return `Viewed ${pagePath(e.p) ?? '/'}`;
    case 'nf':
      return `404 ${pagePath(e.p) ?? ''}`;
    case 'form':
      return e.e === 'submit' ? `Submitted a form on ${pagePath(e.p) ?? 'a page'}` : `Started a form on ${pagePath(e.p) ?? 'a page'}`;
    case 'chat': {
      const names: Record<string, string> = {
        click: 'clicked the chat button', ready: 'chat loaded', fail: 'chat failed to load', open: 'chat opened', close: 'chat closed',
        start: 'started a chat conversation', vmsg: 'sent a chat message', omsg: 'reply shown', form: 'filled the pre-chat form',
      };
      return `Chat: ${names[String(e.e)] ?? String(e.e)}`;
    }
    case 'click':
      if (e.e === 'optout') return `Clicked "${e.l ?? 'no thanks'}" on ${pagePath(e.p) ?? 'a page'}`;
      return e.e === 'tel' ? `Clicked a phone link${e.l ? ` (${e.l})` : ''}` : `Clicked an email link${e.l ? ` (${e.l})` : ''}`;
    case 'scan':
      return `Scanner ${String(e.e ?? '').replace(/_/g, ' ')}${e.d ? `: ${e.d}` : ''}`;
    case 'lookup':
      return `Scanner lookup ${e.d ?? ''}${e.e ? `: ${String(e.e).replace(/_/g, ' ')}` : ''}`;
    case 'contact':
      return `Contact: ${String(e.e ?? 'form sent').replace(/_/g, ' ')}${e.p ? ` from ${pagePath(e.p)}` : ''}`;
    default:
      return `${e.k} ${e.p ?? ''}`.trim();
  }
}

type BuildInput = { db: Db; site: Site; now?: number };

/** Build a site's model from scratch. Prefer `outreachModel`, which caches. */
export async function buildOutreachModel({ db, site, now = Date.now() }: BuildInput): Promise<OutreachModel> {
  const started = performance.now();
  const settings = site.settings;
  const rules = parseIntentPages(settings.intent_pages);
  const target = targetMatcher(settings.target_words);
  const senderCheckPage = settings.sender_check_page ? pagePath(settings.sender_check_page) : null;
  const since = new Date(now - LOOKBACK_DAYS * 86_400_000);
  // Outreach off for the site: an empty model, without reading sends or any visit.
  const off = !moduleOn(site, 'outreach');
  const [sends,sessions]: [SendRow[], Map<string, SessionInfo>] = off ? [[], new Map()] : await Promise.all([listSends(db,site.id),loadSessions(db,site.id,since)]);
  const campaignPages = listSetting(settings.campaign_pages);
  if (senderCheckPage && !campaignPages.includes(senderCheckPage)) campaignPages.push(senderCheckPage);
  const book = bookFromSends(sends, {
    staffHosts: [],
    campaignPages,
    ownDomains: listSetting(settings.own_domains),
    homeRegion: homeRegionOf(settings.home_region),
    armSegments: parseArmSegments(settings.arm_segments),
    k12Networks: listSetting(settings.k12_networks),
  });
  const rowsById = new Map(sends.map((r) => [r.id, r]));
  const sendIndex: OutreachModel['sendIndex'] = new Map();
  for (const p of book.prospects) {
    for (const s of p.sends) sendIndex.set(sendKey(p, s), { prospect: p, send: s, row: s.id !== undefined ? rowsById.get(s.id) : undefined });
  }


  const linkParams = listSetting(settings.link_params);
  const conversionEvents = settings.conversion_events ? listSetting(settings.conversion_events) : DEFAULT_CONVERSION_EVENTS;
  const events = off ? [] : await loadOutreachEvents(db, site.id, sessions, { since, conversionEvents, linkParams });

  // Recognition: a browser that keeps its ids (not cookieless) and arrived through prospects'
  // links, with the first time per prospect. The resolver abstains when there is more than one.
  const recognition: Recognition = new Map();
  for (const s of sessions.values()) {
    const p = !s.cookieless && s.linkId ? book.byToken.get(s.linkId) : undefined;
    if (!p) continue;
    const seen = recognition.get(s.vid) ?? new Map();
    const prev = seen.get(p.pid);
    if (!prev || s.started < prev.at) seen.set(p.pid, { prospect: p, token: s.linkId!, at: s.started });
    recognition.set(s.vid, seen);
  }
  const resolver = new Resolver(book, recognition);

  const records: UnitRecord[] = [];
  const kinds: OutreachModel['kinds'] = [];
  const kindCache = new Map<string, OrgKind>();
  const kindOf = (org: string | null, asn: number | null): OrgKind | null => {
    if (!org) return null;
    const key = `${org}|${asn ?? ''}`;
    let k = kindCache.get(key);
    if (!k) kindCache.set(key, (k = orgKind(org, asn, target)));
    return k;
  };
  const tokenUnits = new Map<string, DossierEvent[]>();

  for (const [unit, evs] of units(events, new Set())) {
    const sid = unit.startsWith('s:') ? unit.slice(2) : null;
    const session: SessionInfo | undefined = sid ? sessions.get(sid) : undefined;
    const list = (evs as DossierEvent[]).slice().sort((a, b) => a._t - b._t);
    if (!list.length) continue;
    const credit = resolver.resolve(list, session ? { vid: session.vid, cookieless: session.cookieless } : null);
    const p = credit.prospect;
    if (credit.status === 'matched' && credit.linkOpened && p) tokenUnits.set(p.pid, [...(tokenUnits.get(p.pid) ?? []), ...list]);

    // Only events at or after the send count toward a matched visit; earlier ones are context.
    const cutoff = credit.status === 'matched' ? (credit.cutoff ?? -Infinity) : -Infinity;
    const contextCutoff = credit.cutoff ?? -Infinity;
    const counted = list.filter((e) => e._t >= cutoff);
    const v = visitSignals(counted.length ? counted : list, senderCheckPage);
    const all = counted.length === list.length ? v : visitSignals(list, senderCheckPage);
    const org = session?.org ?? all.norg ?? null;
    const asn = session?.asn ?? null;
    const kind = kindOf(org, asn);
    if (sid) kinds.push([all.t0, kind]);
    const isAccount = kind !== null && ACCOUNT_KINDS.has(kind);
    if (!credit.status && !isAccount && all.check === null) continue;

    const status = credit.status;
    const scannedOwn = status === 'matched' && p !== null && [...v.scanned].some((d) => book.domainMatch(d).includes(p));
    const engaged = counted.length === list.length ? (session?.engaged ?? 0) : 0;
    const conv: string[] = [];
    if (v.contact) conv.push('contact');
    if (v.formSubmit) conv.push('form');
    if (v.chat) conv.push('chat');
    if (v.scan) conv.push('scan');
    if (v.telmail) conv.push('phone/email click');
    const converted = v.contact || v.chat || v.formSubmit;
    const score = visitScore({ ...v, engagedSeconds: engaged }, rules);
    const describeAt = (e: DossierEvent) => describe(e) + (e._t < contextCutoff ? ' (before outreach)' : '');
    records.push({
      unit, sid, t0: all.t0, t1: all.t1, day: new Date(all.t0).toISOString().slice(0, 10), org, asn, kind,
      place: [session?.city, session?.region, session?.country].filter(Boolean).join(', '),
      device: session?.device ?? null, pages: v.pages, views: v.views, engaged, score, intent: intentOf(v.pages, converted, rules), conv, converted,
      status, pid: status === 'matched' || status === 'before_send' ? (p?.pid ?? null) : null, confidence: credit.confidence,
      reasons: credit.reasons, tier: credit.tier, sendKey: status === 'matched' && p && credit.send ? sendKey(p, credit.send) : null,
      inferredSent: credit.inferredSent, inferredAt: credit.inferredAt, linkOpened: credit.linkOpened,
      candidates: credit.candidates.map((c) => ({ pid: c.prospect.pid, label: c.prospect.label(), confidence: c.confidence, reasons: c.reasons })),
      check: all.check, optout: all.optout, scannedOwn,
      last: all.last ? describe(all.last) : '',
      timeline: status === 'matched' || status === 'before_send' ? list.slice(0, TIMELINE_LIMIT).map((e) => [e._t, describeAt(e)] as [number, string]) : null,
    });
  }

  const forwarded = new Map<string, string[]>();
  for (const [pid, evs] of tokenUnits) {
    const reasons = book.forwardedSuspect(book.byPid.get(pid)!, evs);
    if (reasons.length) forwarded.set(pid, reasons);
  }
  records.sort((a, b) => a.t0 - b.t0);
  return {
    siteId: site.id, generated: now, builtMs: Math.round(performance.now() - started), events: events.length, book, sends, sendIndex,
    records, kinds, forwarded, rules, intentLabels: intentLevels(rules), scoreHelp: scoreHelp(rules), senderCheckPage,
    nonColdArms: nonColdArmsOf(settings.non_cold_arms),
  };
}

/** What a visit's events did, for the score, the timeline and sender checks. */
function visitSignals(list: readonly DossierEvent[], senderCheckPage: string | null) {
  let t0 = Infinity;
  let t1 = -Infinity;
  let last: DossierEvent | undefined;
  const pages: string[] = [];
  const scanned = new Set<string>();
  const out = {
    views: 0, telmail: false, formStart: false, formSubmit: false, contact: false, chat: false, scan: false,
    check: null as number | null, optout: false, norg: null as string | null,
  };
  for (const e of list) {
    if (e._t < t0) t0 = e._t;
    if (e._t >= t1) {
      t1 = e._t;
      last = e;
    }
    if (e.k === 'view') {
      out.views++;
      const p = pagePath(e.p);
      if (p) {
        if (!pages.includes(p)) pages.push(p);
        if (senderCheckPage && p === senderCheckPage && out.check === null) out.check = e._t;
      }
    } else if (e.k === 'click') {
      if (e.e === 'optout') out.optout ||= !senderCheckPage || pagePath(e.p) === senderCheckPage;
      else out.telmail = true;
    } else if (e.k === 'form') {
      if (e.e === 'start') out.formStart = true;
      if (e.e === 'submit') out.formSubmit = true;
    } else if (e.k === 'contact') out.contact = true;
    else if (e.k === 'chat' && (e.e === 'start' || e.e === 'vmsg')) out.chat = true;
    else if (e.k === 'scan' || e.k === 'lookup') {
      out.scan = true;
      if (e.d) scanned.add(String(e.d));
      if (e.k === 'lookup' && typeof e.norg === 'string') out.norg ??= e.norg;
    }
  }
  return { ...out, t0, t1, last, pages, scanned };
}

// ---- cache ---------------------------------------------------------------------

/** After the TTL a request still gets the previous model (up to MODEL_MAX_STALE_MS old) while a new one builds. */
export const MODEL_MAX_STALE_MS = MODEL_TTL_MS;

type Entry = { key: string; ready: { at: number; model: OutreachModel } | null; building: Promise<OutreachModel> | null };
const cache = new WeakMap<Db, Map<string, Entry>>();

/** The site's model, rebuilt at most once per MODEL_TTL_MS; concurrent requests share one build. */
export async function outreachModel(db: Db, site: Site, now = Date.now()): Promise<OutreachModel> {
  let perDb = cache.get(db);
  if (!perDb) cache.set(db, (perDb = new Map()));
  const key = JSON.stringify([site.settings,await dataVersion(db,site.id)]);
  let entry = perDb.get(site.id);
  if (!entry || entry.key !== key) {
    entry = { key, ready: null, building: null };
    perDb.set(site.id, entry);
  }
  const ready = entry.ready;
  if (ready && now - ready.at < MODEL_TTL_MS) return ready.model;
  if (!entry.building) {
    const e = entry;
    e.building = buildOutreachModel({ db, site, now }).then(
      (model) => {
        e.ready = { at: now, model };
        e.building = null;
        return model;
      },
      (err: unknown) => {
        e.building = null;
        throw err;
      },
    );
    // A failed rebuild is retried on the next request; expired data is not served.
    e.building.catch(() => {});
  }
  if (ready && now - ready.at < MODEL_MAX_STALE_MS) return ready.model;
  return entry.building!;
}

/** Drop cached models (after an import or a send update). */
export function invalidateOutreach(db: Db, siteId?: string): void {
  invalidateDashboard(db);
  const perDb = cache.get(db);
  if (!perDb) return;
  if (siteId) perDb.delete(siteId);
  else perDb.clear();
}

export type { RollupBy };
