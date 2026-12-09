import type { HomeRegion, Prospect, RollupBy, Send } from '../../outreach/index.js';
import { sendKey } from '../../outreach/index.js';
import type { Db } from '../db.js';
import type { Site } from '../sites.js';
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
/** Below this confidence an unconfirmed candidate is not worth listing as "send not confirmed". */
const UNCONFIRMED_LISTING_MIN = 0.45;
const TIMELINE_LIMIT = 60;
/** A later visit from the browser that opened a prospect's link (not cookieless). */
const RECOGNIZED_CONFIDENCE = 0.95;

export type MatchStatus = 'matched' | 'ambiguous' | 'unconfirmed';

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
  sendKey: string | null;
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
};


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
  const sends = await listSends(db, site.id);
  const campaignPages = listSetting(settings.campaign_pages);
  if (senderCheckPage && !campaignPages.includes(senderCheckPage)) campaignPages.push(senderCheckPage);
  const book = bookFromSends(sends, {
    staffHosts: [],
    campaignPages,
    ownDomains: listSetting(settings.own_domains),
    homeRegion: homeRegionOf(settings.home_region),
  });
  const rowsByKey = new Map<string, SendRow>();
  const sendIndex: OutreachModel['sendIndex'] = new Map();
  for (const p of book.prospects) {
    for (const s of p.sends) {
      const key = sendKey(p, s);
      sendIndex.set(key, { prospect: p, send: s, row: undefined });
    }
  }
  for (const r of sends) rowsByKey.set(`${r.manifest}|${r.send_order}|${r.link_id ?? ''}|${r.email.toLowerCase()}`, r);
  for (const v of sendIndex.values()) {
    v.row = rowsByKey.get(`${v.send.manifest}|${v.send.order}|${v.send.token ?? ''}|${v.prospect.email.toLowerCase()}`);
  }

  const since = new Date(now - LOOKBACK_DAYS * 86_400_000);
  const sessions = await loadSessions(db, site.id, since);
  const linkParams = listSetting(settings.link_params);
  const conversionEvents = settings.conversion_events ? listSetting(settings.conversion_events) : DEFAULT_CONVERSION_EVENTS;
  const events = await loadOutreachEvents(db, site.id, sessions, { since, conversionEvents, linkParams });

  // Recognition: a browser that keeps its ids (not cookieless) and once arrived through a
  // prospect's link is that link's browser on later visits too (persist: 'link' remembers it).
  const linkOfVid = new Map<string, { link: string; at: number }>();
  for (const s of sessions.values()) {
    if (s.cookieless || !s.linkId || !book.byToken.has(s.linkId)) continue;
    const seen = linkOfVid.get(s.vid);
    if (!seen || s.started < seen.at) linkOfVid.set(s.vid, { link: s.linkId, at: s.started });
  }
  const keyOfToken = new Map<string, string>();
  for (const [key, v] of sendIndex) if (v.send.token && !keyOfToken.has(v.send.token)) keyOfToken.set(v.send.token, key);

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

  const attribution = book.attributeAll(events, {
    staffNets: new Set(),
    onUnit: ({ unit, events: evs, resolution, sendKey: key, converted, linkOpened }) => {
      const sid = unit.startsWith('s:') ? unit.slice(2) : null;
      const session: SessionInfo | undefined = sid ? sessions.get(sid) : undefined;
      const list = evs as DossierEvent[];
      let t0 = Infinity;
      let t1 = -Infinity;
      let lastEvent: DossierEvent | undefined;
      const pages: string[] = [];
      let views = 0;
      let telmail = false;
      let formStart = false;
      let formSubmit = false;
      let contact = false;
      let chat = false;
      let scan = false;
      let check: number | null = null;
      let optout = false;
      let norg: string | null = null;
      const scanned = new Set<string>();
      for (const e of list) {
        if (e._t < t0) t0 = e._t;
        if (e._t >= t1) {
          t1 = e._t;
          lastEvent = e;
        }
        if (e.k === 'view') {
          views++;
          const p = pagePath(e.p);
          if (p) {
            if (!pages.includes(p)) pages.push(p);
            if (senderCheckPage && p === senderCheckPage && check === null) check = e._t;
          }
        } else if (e.k === 'click') {
          if (e.e === 'optout') optout ||= !senderCheckPage || pagePath(e.p) === senderCheckPage;
          else telmail = true;
        } else if (e.k === 'form') {
          if (e.e === 'start') formStart = true;
          if (e.e === 'submit') formSubmit = true;
        } else if (e.k === 'contact') contact = true;
        else if (e.k === 'chat' && (e.e === 'start' || e.e === 'vmsg')) chat = true;
        else if (e.k === 'scan' || e.k === 'lookup') {
          scan = true;
          if (e.d) scanned.add(String(e.d));
          if (e.k === 'lookup' && typeof e.norg === 'string') norg ??= e.norg;
        }
      }
      if (!Number.isFinite(t0)) return;
      const org = session?.org ?? norg ?? null;
      const asn = session?.asn ?? null;
      const kind = kindOf(org, asn);
      if (sid) kinds.push([t0, kind]);

      let status: MatchStatus | null = null;
      let pid: string | null = null;
      let confidence = 0;
      let reasons: string[] = [];
      let candidates: UnitRecord['candidates'] = [];
      let recognizedKey: string | null = null;
      if (resolution.status === 'matched') {
        status = 'matched';
        pid = resolution.prospect.pid;
        confidence = resolution.confidence;
        reasons = resolution.reasons;
      } else if (resolution.status === 'ambiguous') {
        status = 'ambiguous';
        confidence = resolution.confidence;
        candidates = resolution.candidates.map((m) => ({ pid: m.prospect.pid, label: m.prospect.label(), confidence: m.confidence, reasons: m.reasons }));
      } else {
        const pending = resolution.candidates.find((m) => !m.confirmed_send && m.confidence >= UNCONFIRMED_LISTING_MIN);
        const known = session && !session.cookieless ? linkOfVid.get(session.vid) : undefined;
        const knownProspect = known && known.at < t0 ? book.byToken.get(known.link) : undefined;
        if (knownProspect?.confirmedSend) {
          status = 'matched';
          pid = knownProspect.pid;
          confidence = RECOGNIZED_CONFIDENCE;
          reasons = [`same browser that opened their link (token ${known!.link}) on ${new Date(known!.at).toISOString().slice(0, 10)}; the site remembers browsers that arrive through a link`];
          recognizedKey = keyOfToken.get(known!.link) ?? null;
        } else if (pending) {
          status = 'unconfirmed';
          confidence = pending.confidence;
          candidates = [{ pid: pending.prospect.pid, label: pending.prospect.label(), confidence: pending.confidence, reasons: pending.reasons }];
        }
      }
      const matchedProspect = resolution.status === 'matched' ? resolution.prospect : null;
      const scannedOwn = matchedProspect !== null && [...scanned].some((d) => book.domainMatch(d).includes(matchedProspect));
      const isAccount = kind !== null && ACCOUNT_KINDS.has(kind);
      if (!status && !isAccount && check === null) return;

      const conv: string[] = [];
      if (contact) conv.push('contact');
      if (formSubmit) conv.push('form');
      if (chat) conv.push('chat');
      if (scan) conv.push('scan');
      if (telmail) conv.push('phone/email click');
      const engaged = session?.engaged ?? 0;
      const score = visitScore({ pages, telmail, formStart, formSubmit, contact, chat, scan, engagedSeconds: engaged }, rules);
      records.push({
        unit, sid, t0, t1, day: new Date(t0).toISOString().slice(0, 10), org, asn, kind,
        place: [session?.city, session?.region, session?.country].filter(Boolean).join(', '),
        device: session?.device ?? null, pages, views, engaged, score, intent: intentOf(pages, converted, rules), conv, converted,
        status, pid, confidence, reasons, sendKey: key ?? recognizedKey, linkOpened, candidates, check, optout, scannedOwn,
        last: lastEvent ? describe(lastEvent) : '',
        timeline: status === 'matched' ? list.slice(0, TIMELINE_LIMIT).map((e) => [e._t, describe(e)] as [number, string]) : null,
      });
    },
  });

  const forwarded = new Map<string, string[]>();
  for (const [pid, a] of Object.entries(attribution.by_prospect)) if (a.forwarded_reasons.length) forwarded.set(pid, a.forwarded_reasons);
  records.sort((a, b) => a.t0 - b.t0);
  return {
    siteId: site.id, generated: now, builtMs: Math.round(performance.now() - started), events: events.length, book, sends, sendIndex,
    records, kinds, forwarded, rules, intentLabels: intentLevels(rules), scoreHelp: scoreHelp(rules), senderCheckPage,
  };
}

// ---- cache ---------------------------------------------------------------------

/** After the TTL a request still gets the previous model (up to MODEL_MAX_STALE_MS old) while a new one builds. */
export const MODEL_MAX_STALE_MS = 10 * 60_000;

type Entry = { key: string; ready: { at: number; model: OutreachModel } | null; building: Promise<OutreachModel> | null };
const cache = new WeakMap<Db, Map<string, Entry>>();

/** The site's model, rebuilt at most once per MODEL_TTL_MS; concurrent requests share one build. */
export async function outreachModel(db: Db, site: Site, now = Date.now()): Promise<OutreachModel> {
  let perDb = cache.get(db);
  if (!perDb) cache.set(db, (perDb = new Map()));
  const key = JSON.stringify(site.settings);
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
    // A background rebuild that fails is retried on the next request; the stale model stays.
    e.building.catch(() => {});
  }
  if (ready && now - ready.at < MODEL_MAX_STALE_MS) return ready.model;
  return entry.building!;
}

/** Drop cached models (after an import or a send update). */
export function invalidateOutreach(db: Db, siteId?: string): void {
  const perDb = cache.get(db);
  if (!perDb) return;
  if (siteId) perDb.delete(siteId);
  else perDb.clear();
}

export type { RollupBy };
