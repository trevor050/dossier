import { eventTime, isStaff, joinServerEvents, staffNetworks, units, visitorOrg } from "./events.js";
import type { OutreachEvent, StaffNetworks } from "./events.js";
import { tokenOf } from "./links.js";
import {
  allowedDomain, domainOf, inferSegment, isChecked, manifestLocation, notesDomains, orgCore,
  parseWhen, placeKey, SCHOOL_WORDS, splitList, TOWN_WORDS, words,
} from "./manifest.js";
import type { ArmSegments, Manifest } from "./manifest.js";
import { Prospect } from "./prospect.js";
import type { Send } from "./prospect.js";
import type { OutreachMap } from "./links.js";

const MS_HOUR = 3_600_000;
const CITY_WINDOW = 14 * 24 * MS_HOUR;
const K12_HOURS = 72;
const K12_WINDOW = K12_HOURS * MS_HOUR;
export const UNCONFIRMED_CAP = 0.5;
export const ATTRIBUTE_MIN = 0.6;
const AMBIGUOUS_MARGIN = 0.2;
const AMBIGUOUS_MIN = 0.4;

/** Evidence strength classes, strongest first: a tracked link, a scan of an own domain, the network organization, the town. */
export type SignalTier = "token" | "scan" | "org" | "town";

export interface Signal {
  tier: SignalTier;
  prospect: Prospect;
  confidence: number;
  reason: string;
  /** Token signals: the token and when it was first used. */
  token?: string;
  time?: number;
}

export interface Match {
  prospect: Prospect;
  confidence: number;
  reasons: string[];
  confirmed_send: boolean;
  token: boolean;
  tokens: string[];
}

export type Resolution =
  | { status: "matched"; prospect: Prospect; confidence: number; reasons: string[]; candidates: Match[] }
  | { status: "ambiguous" | "none"; prospect: null; confidence: number; reasons: string[]; candidates: Match[] };

export interface MatchOptions {
  now?: Date | number;
  staffNets?: StaffNetworks;
}

export interface AttributionOptions {
  threshold?: number;
  staffNets?: StaffNetworks;
  /** Called once per unit (session or orphan network group) after it is resolved. Does not change the result. */
  onUnit?: (unit: UnitResult) => void;
}

/** One unit's resolution, for callers that need per-visit detail (dashboards, timelines). */
export interface UnitResult {
  unit: string;
  events: readonly OutreachEvent[];
  resolution: Resolution;
  /** The send a matched unit counts for, as keyed in `ProspectAttribution.sends`. */
  sendKey: string | null;
  converted: boolean;
  linkOpened: boolean;
}

/** Where a site's visitors are expected to be. Visits from elsewhere through a token suggest a forward. */
export interface HomeRegion {
  /** Region codes or names as the geo data reports them, compared case-insensitively. */
  regions: readonly string[];
  /** Country code of the home region. */
  country: string;
  /** Human label used in reasons, e.g. "Vermont". */
  label: string;
}

export interface BookOptions {
  /** Treat planned times as sent (manifests whose sends were not confirmed one by one). */
  assumePlannedSent?: boolean;
  /** Hosts only the team opens: networks that opened one that UTC day are excluded. Default none. */
  staffHosts?: readonly string[];
  /** Pages that only campaign recipients are expected to open (city and K-12 signals). Default none. */
  campaignPages?: Iterable<string>;
  /** The sender's own domains: never a prospect's domain, and a scan of one never points at a prospect. Default none. */
  ownDomains?: Iterable<string>;
  /** Home region for the city signal bonus and forward detection; null (the default) disables both. */
  homeRegion?: HomeRegion | null;
  /** Arm-name prefixes that decide a prospect's segment (see `inferSegment`). Default none. */
  armSegments?: ArmSegments;
  /**
   * Names of shared K-12 networks (a state research and education network, for example). A visit
   * from one is never matched by organization name, and on campaign pages it hints at the school
   * prospects sent to in the last 72 hours. Default none.
   */
  k12Networks?: Iterable<string>;
}

interface SendAttribution {
  inferred_visits: number;
  inferred_converted: boolean;
  link_opened: boolean;
}

export interface ProspectAttribution extends SendAttribution {
  best: number;
  last: string | null;
  reasons: string[];
  forwarded_suspect: boolean;
  forwarded_reasons: string[];
  sends: Record<string, SendAttribution>;
}

export interface Attribution {
  by_prospect: Record<string, ProspectAttribution>;
  ambiguous: Array<{
    unit: string;
    last: string | null;
    inferred_converted: boolean;
    candidates: Array<{ pid: string; label: string; confidence: number; reasons: string[] }>;
  }>;
}

export type RollupBy = "arm" | "sender" | "sender_domain" | "campaign" | "segment";

export type RollupRow<By extends RollupBy> = Record<By, string> & {
  sent: number;
  bounced: number;
  replied: number;
  calls_booked: number;
  planned_unconfirmed: number;
  reply_rate: number;
  inferred_visited_prospects: number;
  inferred_visits: number;
  inferred_conversions: number;
  inferred_link_opens: number;
  inferred_visit_rate: number;
};

const newSendAttribution = (): SendAttribution => ({ inferred_visits: 0, inferred_converted: false, link_opened: false });

function recordVisit(row: SendAttribution, converted: boolean, link: boolean): void {
  row.inferred_visits++;
  row.inferred_converted ||= converted;
  row.link_opened ||= link;
}

function round3(value: number): number {
  // The exactly representable half cases need Python's round-half-to-even.
  if (Number.isInteger(value * 16) && value * 1000 % 1 === 0.5) {
    const lower = Math.floor(value * 1000);
    return (lower + lower % 2) / 1000;
  }
  return Number(value.toFixed(3));
}

function indexProspect(index: Map<string, Prospect[]>, key: string, p: Prospect): void {
  const group = index.get(key);
  if (group) group.push(p);
  else index.set(key, [p]);
}

function addDomains(p: Prospect, domains: string[], own: ReadonlySet<string>): void {
  for (const d of domains) if (allowedDomain(d, own)) p.domains.add(d);
}

function addTowns(p: Prospect, towns: string[]): void {
  for (const town of towns) {
    const place = placeKey(town);
    if (place) p.listedTowns.add(place);
  }
}

function loadProspects(outreach: OutreachMap, manifests: readonly Manifest[], options: BookOptions): Prospect[] {
  const assume = options.assumePlannedSent ?? false;
  const ownDomains = ownDomainSet(options.ownDomains);
  const armSegments = options.armSegments ?? [];
  const byEmail = new Map<string, Prospect>();
  const extra: Prospect[] = [];
  for (const { stem, date, rows } of manifests) {
    for (const r of rows) {
      const email = (r.contact_email ?? "").toLowerCase();
      if (!email.includes("@")) continue;
      const p = byEmail.get(email) ?? new Prospect(email);
      byEmail.set(email, p);
      p.name = r.contact_name || p.name;
      p.title = r.contact_title || p.title;
      p.org = r.org_name || p.org;
      p.arm = r.arm || p.arm;
      p.sender = r.sender_mailbox || p.sender;
      p.segment = inferSegment(p.arm, p.org, armSegments);
      const { county, towns } = manifestLocation(r);
      p.county = county.replace(/\s*county$/i, "") || p.county;
      addTowns(p, towns);
      p.cc = [...new Set([...p.cc, ...splitList(r.cc_emails).map(c => c.toLowerCase()).filter(c => c.includes("@"))])].sort();
      const sites = splitList(`${r.website ?? ""} ${r.domains ?? ""}`).map(d => d.toLowerCase().replace(/^https?:\/\/|\/.*$|^www\./g, ""));
      addDomains(p, [domainOf(email), ...p.cc.map(domainOf), ...notesDomains(r.notes), ...sites], ownDomains);
      p.replyType = r.reply_type || p.replyType;
      const planned = parseWhen("", date, r.send_window_et);
      const sent = r.sent_at ? parseWhen(r.sent_at) : assume ? planned : null;
      p.sends.push({
        manifest: stem, order: r.send_order ?? "", arm: r.arm ?? "", campaign: r.arm ?? "",
        sender: r.sender_mailbox ?? "", token: null, sent, planned: sent ?? planned,
        bounced: isChecked(r.bounced), replied: isChecked(r.replied), call_booked: isChecked(r.call_booked),
        reply_type: r.reply_type ?? "",
      });
    }
  }

  for (const [token, o] of Object.entries(outreach ?? {})) {
    if (!o || typeof o !== "object" || Array.isArray(o)) continue;
    const email = String(o.email ?? "").toLowerCase();
    let p = byEmail.get(email);
    if (!p) {
      p = new Prospect(email, token);
      p.name = o.name ?? "";
      p.org = o.org ?? "";
      p.title = o.title ?? "";
      p.segment = o.segment || inferSegment(o.arm || o.campaign, p.org, armSegments);
      p.county = o.county ?? "";
      addTowns(p, o.towns ?? []);
      if (email) byEmail.set(email, p);
      else extra.push(p);
    } else if (!p.tokens.includes(token)) {
      p.tokens.push(token);
      p.token ||= token;
    }
    addDomains(p, [domainOf(email), ...(o.cc ?? []).map(domainOf), ...(o.domains ?? []).map(d => String(d).toLowerCase())], ownDomains);
    const arm = o.arm ?? "";
    const own = p.sends.find(s => s.token === null && o.manifest && s.manifest === o.manifest && (!arm || s.arm === arm));
    if (own) {
      own.token = token;
      own.campaign = o.campaign || own.campaign || own.arm;
      continue;
    }
    const planned = parseWhen(o.planned_at, o.sent || null, "09:00");
    const sent = o.sent_at ? parseWhen(o.sent_at) : assume ? planned : null;
    p.sends.push({
      manifest: o.manifest || "outreach.json", order: "", arm, campaign: o.campaign || arm, sender: o.sender ?? "",
      token, sent, planned: sent ?? planned, bounced: false, replied: false, call_booked: false, reply_type: "",
    });
  }

  const prospects = [...byEmail.values(), ...extra];
  for (const p of prospects) {
    p.finishPlaces();
    const last = p.latestSend();
    if (last) {
      p.arm = last.arm || p.arm;
      p.sender = last.sender || p.sender;
      p.campaign = last.campaign || last.arm || p.campaign;
    }
    p.bounced = p.sends.some(s => s.bounced);
    p.replied = p.sends.some(s => s.replied);
    p.callBooked = p.sends.some(s => s.call_booked);
  }
  return prospects;
}

const pageKey = (path: string | null | undefined) => path?.replace(/\/+$/, "") ?? "";
const ownDomainSet = (domains: Iterable<string> | undefined): ReadonlySet<string> => new Set([...(domains ?? [])].map(d => d.toLowerCase()));
/** A network or organization name as space-joined words, padded so `includes` matches whole words. */
const nameKey = (name: string | null | undefined) => ` ${words(name).join(" ")} `;

function afterSend(p: Prospect, first: number, limit = Infinity): [within: boolean, note: string] {
  const confirmed = p.confirmedSend;
  let hasTime = false;
  let within = false;
  for (const send of p.sends) {
    const time = confirmed ? send.sent : send.planned;
    if (!time) continue;
    hasTime = true;
    const gap = first - time.getTime();
    if (gap >= 0 && gap <= limit) within = true;
  }
  if (!hasTime) return [true, " (no send time)"];
  return [within, confirmed ? "" : " (send not confirmed)"];
}

function firstTime(events: readonly OutreachEvent[]): number {
  let first = Infinity;
  for (const e of events) {
    const time = eventTime(e);
    if (time < first) first = time;
  }
  return first === Infinity ? NaN : first;
}

/** True when a unit's events include a conversion: contact, chat start or visitor message, or a form submit. */
export function isConverted(evs: readonly OutreachEvent[]): boolean {
  return evs.some(e => e.k === "contact" || (e.k === "chat" && (e.e === "start" || e.e === "vmsg")) || (e.k === "form" && e.e === "submit"));
}

/** Key of a send in `ProspectAttribution.sends`. */
export function sendKey(p: Prospect, s: Send): string {
  // Stored sends carry their row id, which is unique even when two sends share manifest, order and token.
  if (s.id !== undefined) return `${p.pid}|#${s.id}`;
  return `${p.pid}|${s.manifest}|${s.order}|${s.token ?? ""}`;
}

class ForwardEvidence {
  constructor(private readonly home: HomeRegion | null) {}
  private readonly cities = new Set<string>();
  private readonly networkByDay = new Map<string, string>();
  private readonly outside = new Set<string>();
  private severalNetworks = false;

  add(e: OutreachEvent): void {
    if (e.n && !this.severalNetworks) {
      const day = e.ts?.slice(0, 10) ?? "";
      const network = this.networkByDay.get(day);
      if (network && network !== e.n) this.severalNetworks = true;
      else this.networkByDay.set(day, e.n);
    }
    if (e.city) this.cities.add(e.city);
    const home = this.home;
    if (!home) return;
    const rg = e.rg?.toUpperCase();
    const country = e.c?.toUpperCase();
    if ((country && country !== home.country.toUpperCase()) || (rg && !home.regions.some(r => r.toUpperCase() === rg))) {
      this.outside.add(`used from ${[e.city, e.rg, e.c].filter(Boolean).join(", ")}, outside ${home.label}`);
    }
  }

  reasons(): string[] {
    const reasons = [...this.outside];
    if (this.severalNetworks) reasons.push("used from more than one network on the same day");
    if (this.cities.size > 1) reasons.push(`used from ${this.cities.size} cities (${[...this.cities].sort().join(", ")})`);
    return reasons;
  }
}

interface OrgSignal {
  prospect: Prospect;
  confidence: number;
  reason: string;
}

export function resolve(matches: Match[], threshold = ATTRIBUTE_MIN): Resolution {
  const live = matches.filter(m => m.confirmed_send);
  const top = live[0];
  if (!top) return { status: "none", prospect: null, confidence: 0, reasons: [], candidates: matches };
  const tokened = live.filter(m => m.token);
  const winner = tokened.length === 1 ? tokened[0] : undefined;
  if (winner) {
    return { status: "matched", prospect: winner.prospect, confidence: winner.confidence, reasons: winner.reasons, candidates: [winner] };
  }
  const rivals = live.slice(1).filter(m => m.confidence >= Math.max(top.confidence - AMBIGUOUS_MARGIN, AMBIGUOUS_MIN));
  if (top.confidence >= threshold && !rivals.length) {
    return { status: "matched", prospect: top.prospect, confidence: top.confidence, reasons: top.reasons, candidates: [top] };
  }
  if (top.confidence >= AMBIGUOUS_MIN && rivals.length) {
    return { status: "ambiguous", prospect: null, confidence: top.confidence, reasons: [], candidates: [top, ...rivals] };
  }
  return { status: "none", prospect: null, confidence: top.confidence, reasons: [], candidates: matches };
}

/** One site's prospect book. Construct a new book when the outreach map or manifests change. */
export class Book {
  readonly prospects: Prospect[];
  readonly byToken = new Map<string, Prospect>();
  readonly byPid = new Map<string, Prospect>();
  readonly byEmail = new Map<string, Prospect>();
  readonly countyOfPlace = new Map<string, string>();
  private readonly byPlace = new Map<string, Prospect[]>();
  private readonly byDomain = new Map<string, Prospect[]>();
  private readonly index = new Map<Prospect, number>();
  private readonly orgSignals = new Map<string, OrgSignal[]>();
  private readonly tokenLengths: number[];
  private readonly campaignPages: ReadonlySet<string>;
  private readonly ownDomains: ReadonlySet<string>;
  private readonly home: HomeRegion | null;
  private readonly homeRegions: ReadonlySet<string>;
  private readonly k12Networks: ReadonlyArray<{ key: string; label: string }>;

  constructor(prospects: Iterable<Prospect> = [], private readonly options: BookOptions = {}) {
    this.prospects = Array.from(prospects);
    this.campaignPages = new Set([...(options.campaignPages ?? [])].map(p => pageKey(p)));
    this.ownDomains = ownDomainSet(options.ownDomains);
    this.home = options.homeRegion ?? null;
    this.k12Networks = [...(options.k12Networks ?? [])].map(label => ({ key: nameKey(label), label: label.trim() })).filter(n => n.key.trim());
    this.homeRegions = new Set(this.home?.regions.map(r => r.toUpperCase()) ?? []);
    const tokenLengths = new Set<number>();
    for (const [i, p] of this.prospects.entries()) {
      if (!this.index.has(p)) this.index.set(p, i);
      this.byPid.set(p.pid, p);
      if (p.email && !this.byEmail.has(p.email.toLowerCase())) this.byEmail.set(p.email.toLowerCase(), p);
      for (const token of p.tokens.length ? p.tokens : p.token ? [p.token] : []) {
        if (!this.byToken.has(token)) this.byToken.set(token, p);
        if (p.tokens.includes(token)) tokenLengths.add(token.length);
      }
      for (const place of p.places) {
        if (p.county && !this.countyOfPlace.has(place)) this.countyOfPlace.set(place, p.county);
        indexProspect(this.byPlace, place, p);
      }
      for (const domain of p.domains) indexProspect(this.byDomain, domain, p);
      // Warm the cache once per prospect rather than normalizing names in every match.
      void p.orgKey;
    }
    this.tokenLengths = [...tokenLengths];
  }

  static load(outreach: OutreachMap = {}, manifests: readonly Manifest[] = [], options: BookOptions = {}): Book {
    return new Book(loadProspects(outreach, manifests, options), options);
  }

  static resolve = resolve;
  static joinServerEvents = joinServerEvents;
  static units = units;

  resolve = resolve;

  domainMatch(domain: string): Prospect[] {
    let d = domain.trim().toLowerCase().replace(/\.+$/, "");
    if (!d || this.ownDomains.has(d)) return [];
    const hits = new Set<Prospect>();
    while (d) {
      for (const p of this.byDomain.get(d) ?? []) hits.add(p);
      const dot = d.indexOf(".");
      if (dot < 0) break;
      d = d.slice(dot + 1);
    }
    return [...hits].sort((a, b) => this.index.get(a)! - this.index.get(b)!);
  }

  /** The configured shared K-12 network this organization name belongs to, if any. */
  private k12Network(org: string | null | undefined): string | null {
    if (!org || !this.k12Networks.length) return null;
    const key = nameKey(org);
    return this.k12Networks.find(n => key.includes(n.key))?.label ?? null;
  }

  private organizationSignals(org: string): OrgSignal[] {
    const cached = this.orgSignals.get(org);
    if (cached) return cached;
    const signals: OrgSignal[] = [];
    const vcore = orgCore(org);
    const vwords = words(org);
    if (vcore && !this.k12Network(org)) {
      const vset = new Set(vcore.split(" "));
      const vtype = vwords.some(w => SCHOOL_WORDS.has(w) && w !== "public" && w !== "high") ? "school"
        : vwords.some(w => TOWN_WORDS.has(w) && w !== "county") ? "town" : null;
      const body = vtype && !vwords.includes("county");
      for (const p of this.prospects) {
        const { core, words: pset } = p.orgKey;
        let confidence = 0;
        let reason = "";
        if (core && core === vcore) {
          confidence = 0.85;
          reason = `network organization "${org}" matches ${p.org}`;
        } else if (body && p.segment === vtype && [...p.places].some(place => ` ${vcore} `.includes(` ${place} `))) {
          confidence = 0.7;
          reason = `network organization "${org}" is a ${vtype} body in ${[...p.places].sort().join(", ")}`;
        } else if (core && pset.size >= 2 && vset.size >= 2) {
          let shared = 0;
          for (const word of pset) if (vset.has(word)) shared++;
          if (shared >= 2 && shared / (pset.size + vset.size - shared) >= 0.5) {
            confidence = 0.6;
            reason = `network organization "${org}" resembles ${p.org}`;
          }
        }
        if (confidence) signals.push({ prospect: p, confidence, reason });
      }
    }
    // Bound the cache when ingest contains many unique network organization labels.
    if (this.orgSignals.size >= 4096) this.orgSignals.clear();
    this.orgSignals.set(org, signals);
    return signals;
  }

  private isCampaignPage(path: string | null | undefined): boolean {
    return this.campaignPages.has(pageKey(path));
  }

  match(events: readonly OutreachEvent[], options: MatchOptions = {}): Match[] {
    const found = new Map<string, { prospect: Prospect; miss: number; reasons: string[]; tokens: Map<string, number> }>();
    for (const { prospect: p, confidence, reason, token, time } of this.matchSignals(events, options)) {
      let f = found.get(p.pid);
      if (!f) {
        f = { prospect: p, miss: 1, reasons: [], tokens: new Map() };
        found.set(p.pid, f);
      }
      f.miss *= 1 - confidence;
      f.reasons.push(reason);
      if (token !== undefined && time !== undefined) f.tokens.set(token, time);
    }

    const out: Match[] = [];
    for (const f of found.values()) {
      let confirmed = f.prospect.confirmedSend;
      for (const [tok, time] of f.tokens) {
        if (confirmed) break;
        const own = f.prospect.sends.filter(s => s.token === tok);
        confirmed = (own.length ? own : f.prospect.sends).some(s => s.planned && s.planned.getTime() <= time);
      }
      const conf = 1 - f.miss;
      out.push({
        prospect: f.prospect, confidence: round3(confirmed ? conf : Math.min(conf, UNCONFIRMED_CAP)), reasons: f.reasons,
        confirmed_send: confirmed, token: f.tokens.size > 0, tokens: [...f.tokens.keys()].sort(),
      });
    }
    return out.sort((a, b) => b.confidence - a.confidence || Number(b.confirmed_send) - Number(a.confirmed_send));
  }

  /**
   * The individual signals behind `match`, in the order `match` combines them, each with its
   * tier. Callers with their own resolution policy (tier precedence, send-time gating) use this.
   */
  matchSignals(events: readonly OutreachEvent[], { now, staffNets }: MatchOptions = {}): Signal[] {
    const usable = events.filter(e => !e.bot && !isStaff(e, staffNets));
    if (!usable.length) return [];
    let first = Infinity;
    const campaignPages = new Set<string>();
    const cities = new Set<string>();
    const orgs = new Set<string>();
    const tokens = new Map<string, number>();
    const scans = new Set<string>();
    let home = false;
    for (const e of usable) {
      const time = eventTime(e);
      if (time < first) first = time;
      if (e.p && (e.k === "view" || e.k === "nf") && this.isCampaignPage(e.p)) campaignPages.add(e.p);
      if (e.city) cities.add(e.city);
      const rg = e.rg?.toUpperCase();
      home ||= rg !== undefined && this.homeRegions.has(rg);
      const org = visitorOrg(e);
      if (org) orgs.add(org);
      if (e.k === "view" && e.q && Number.isFinite(time)) {
        const token = tokenOf(e.q);
        if (token && time < (tokens.get(token) ?? Infinity)) tokens.set(token, time);
      }
      if ((e.k === "lookup" || e.k === "scan") && e.d) scans.add(e.d.toLowerCase());
    }
    if (first === Infinity) first = now instanceof Date ? now.getTime() : now ?? NaN;

    const signals: Signal[] = [];
    const add = (tier: SignalTier, p: Prospect, confidence: number, reason: string, token?: string, time?: number) => {
      signals.push(token !== undefined ? { tier, prospect: p, confidence, reason, token, time } : { tier, prospect: p, confidence, reason });
    };
    for (const [token, time] of tokens) {
      const p = this.byToken.get(token);
      if (p) add("token", p, 0.99, `their link was opened (token ${token}; a forward looks the same)`, token, time);
    }
    for (const domain of scans) {
      for (const p of this.domainMatch(domain)) {
        const [within, note] = afterSend(p, first);
        add("scan", p, within ? 0.95 : 0.6,
          `${domain} was scanned, a domain tied to ${p.org || p.email}` + (note || (within ? "" : " (before our email)")));
      }
    }
    for (const org of orgs) {
      for (const { prospect: p, confidence, reason } of this.organizationSignals(org)) {
        const [within, note] = afterSend(p, first);
        add("org", p, within ? confidence : confidence * 0.6, reason + (note || (within ? "" : " (before our email)")));
      }
    }
    const pages = [...campaignPages].sort().join(", ");
    for (const city of cities) {
      const key = placeKey(city);
      const hits = key ? (this.byPlace.get(key) ?? []).filter(p => !p.bounced) : [];
      for (const p of hits) {
        const [within, note] = afterSend(p, first, CITY_WINDOW);
        if (!within) continue;
        let confidence = 0.35 + (home ? 0.15 : 0) + (pages ? 0.15 : 0);
        if (p.sends.some(s => {
          const time = s.sent ?? s.planned;
          const gap = time ? first - time.getTime() : NaN;
          return gap >= 0 && gap <= K12_WINDOW;
        })) confidence += 0.05;
        confidence = Math.min(confidence, 0.7) / Math.sqrt(hits.length);
        let reason = `visitor city ${city}${home ? `, ${this.home!.regions[0]}` : ""} is ${p.org || "their town"}'s town`;
        if (pages) reason += `, viewed ${pages}`;
        if (hits.length > 1) reason += ` (one of ${hits.length} prospects there)`;
        add("town", p, confidence, reason + note);
      }
    }
    if ([...orgs].some(o => this.k12Network(o))) {
      const hint = this.k12Hint(usable);
      if (hint?.county) for (const p of hint.candidates) add("town", p, 0.25 / Math.sqrt(hint.candidates.length), hint.reason);
    }
    return signals;
  }

  k12Hint(events: readonly OutreachEvent[]): { county: string | null; candidates: Prospect[]; reason: string } | null {
    const network = events.map(e => this.k12Network(visitorOrg(e))).find(Boolean);
    if (!network || !events.some(e => e.k === "view" && this.isCampaignPage(e.p))) return null;
    const first = firstTime(events);
    const recent = this.prospects.filter(p => p.segment === "school" && !p.bounced && p.sends.some(s => {
      const gap = s.sent ? first - s.sent.getTime() : NaN;
      return gap >= 0 && gap <= K12_WINDOW;
    }));
    if (!recent.length) return null;
    let county: string | undefined;
    for (const e of events) {
      county = this.countyOfPlace.get(placeKey(e.city));
      if (county) break;
    }
    if (county) {
      const key = county.toLowerCase();
      const candidates = recent.filter(p => p.county.toLowerCase() === key);
      if (candidates.length) return {
        county, candidates, reason: `${network} (K-12 network) on campaign pages from ${county} County within ${K12_HOURS} h of a school send`,
      };
    }
    return {
      county: null, candidates: recent,
      reason: `${network} (K-12 network) on campaign pages within ${K12_HOURS} h of a school send: one of ${recent.length} K-12 prospects`,
    };
  }

  forwardedSuspect(_prospect: Prospect, tokenEvents: readonly OutreachEvent[]): string[] {
    const evidence = new ForwardEvidence(this.home);
    for (const e of tokenEvents) evidence.add(e);
    return evidence.reasons();
  }

  attributeAll(events: readonly OutreachEvent[], options: AttributionOptions = {}): Attribution {
    const staffNets = options.staffNets ?? staffNetworks(events, this.options.staffHosts);
    const byProspect = new Map<string, ProspectAttribution>();
    const ambiguous: Attribution["ambiguous"] = [];
    const forward = new Map<string, ForwardEvidence>();
    for (const [unit, evs] of units(events, staffNets)) {
      // Gather forwarding evidence from all token-bearing units, including units
      // attributed elsewhere or left unassigned. This preserves the legacy substring test.
      const tokenPids = new Set<string>();
      for (const e of evs) {
        if (e.k !== "view" || !e.q || !this.tokenLengths.length) continue;
        const q = e.q.toLowerCase();
        for (let pos = q.indexOf("o="); pos >= 0; pos = q.indexOf("o=", pos + 2)) {
          for (const len of this.tokenLengths) {
            const p = this.byToken.get(q.slice(pos + 2, pos + 2 + len));
            if (p?.tokens.length) tokenPids.add(p.pid);
          }
        }
      }
      for (const pid of tokenPids) {
        let evidence = forward.get(pid);
        if (!evidence) {
          evidence = new ForwardEvidence(this.home);
          forward.set(pid, evidence);
        }
        for (const e of evs) evidence.add(e);
      }

      const res = resolve(this.match(evs), options.threshold);
      if (res.status === "none") {
        options.onUnit?.({ unit, events: evs, resolution: res, sendKey: null, converted: isConverted(evs), linkOpened: false });
        continue;
      }
      const converted = isConverted(evs);
      let last: string | null = null;
      for (const e of evs) {
        if (e.ts && (!last || e.ts > last)) last = e.ts;
      }
      if (res.status === "ambiguous") {
        options.onUnit?.({ unit, events: evs, resolution: res, sendKey: null, converted, linkOpened: false });
        ambiguous.push({
          unit, last, inferred_converted: converted,
          candidates: res.candidates.map(m => ({
            pid: m.prospect.pid, label: m.prospect.label(), confidence: m.confidence, reasons: m.reasons,
          })),
        });
        continue;
      }
      const p = res.prospect!;
      let a = byProspect.get(p.pid);
      if (!a) {
        a = { ...newSendAttribution(), best: 0, last: null, reasons: [], forwarded_suspect: false, forwarded_reasons: [], sends: {} };
        byProspect.set(p.pid, a);
      }
      const link = res.reasons.some(r => r.startsWith("their link was opened"));
      recordVisit(a, converted, link);
      a.best = Math.max(a.best, res.confidence);
      if (last && (!a.last || last > a.last)) a.last = last;
      for (const r of res.reasons) if (!a.reasons.includes(r)) a.reasons.push(r);
      const snd = p.sendFor(res.candidates[0]?.tokens[0], firstTime(evs));
      const key = snd ? sendKey(p, snd) : null;
      if (key) {
        const sa = a.sends[key] ??= newSendAttribution();
        recordVisit(sa, converted, link);
      }
      options.onUnit?.({ unit, events: evs, resolution: res, sendKey: key, converted, linkOpened: link });
    }
    for (const [pid, a] of byProspect) {
      a.forwarded_reasons = forward.get(pid)?.reasons() ?? [];
      a.forwarded_suspect = a.forwarded_reasons.length > 0;
    }
    return { by_prospect: Object.fromEntries(byProspect), ambiguous };
  }

  attribute(events: readonly OutreachEvent[], options?: AttributionOptions): Attribution["by_prospect"] {
    return this.attributeAll(events, options).by_prospect;
  }

  rollup<By extends RollupBy = "arm">(attribution: Attribution["by_prospect"], by: By = "arm" as By): RollupRow<By>[] {
    const rows = new Map<string, RollupRow<By>>();
    for (const p of new Set(this.prospects)) {
      const a = Object.hasOwn(attribution, p.pid) ? attribution[p.pid] : undefined;
      for (const s of p.sends) {
        const fields = {
          arm: s.arm || p.arm, sender: s.sender || p.sender, sender_domain: domainOf(s.sender || p.sender),
          campaign: s.campaign || s.arm || p.campaign || p.arm, segment: p.segment,
        };
        const key = (fields[by] ?? fields.arm) || "(none)";
        let r = rows.get(key);
        if (!r) {
          r = {
            [by]: key, sent: 0, bounced: 0, replied: 0, calls_booked: 0, planned_unconfirmed: 0, reply_rate: 0,
            inferred_visited_prospects: 0, inferred_visits: 0, inferred_conversions: 0, inferred_link_opens: 0, inferred_visit_rate: 0,
          } as RollupRow<By>;
          rows.set(key, r);
        }
        if (!s.sent) {
          r.planned_unconfirmed++;
          continue;
        }
        r.sent++;
        r.bounced += Number(s.bounced);
        r.replied += Number(s.replied);
        r.calls_booked += Number(s.call_booked);
        const sa = a?.sends[sendKey(p, s)];
        if (sa) {
          r.inferred_visited_prospects++;
          r.inferred_visits += sa.inferred_visits;
          r.inferred_conversions += Number(sa.inferred_converted);
          r.inferred_link_opens += Number(sa.link_opened);
        }
      }
    }
    return [...rows.keys()].sort().map(key => {
      const row = rows.get(key)!;
      const delivered = row.sent - row.bounced;
      row.reply_rate = delivered > 0 ? round3(row.replied / delivered) : 0;
      row.inferred_visit_rate = delivered > 0 ? round3(row.inferred_visited_prospects / delivered) : 0;
      return row;
    });
  }
}
