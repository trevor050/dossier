import { resolveCodes } from '../dashboard/source.js';
import type { Goal } from '../config.js';
import type { Db } from '../db.js';
import type { Dwell } from '../../protocol.js';
import { sessionScope } from '../scope.js';
import { attribute, landingParams, normPath, ownHostMatcher, stripHost, type Attribution } from './channel.js';
import { dayKey, dayStart } from './range.js';
import { howSegment, whoSegment, type HowSegment, type WhoSegment } from './segments.js';
import { CURATED, HUMAN_ELIGIBLE_KINDS, isCloudProvider, loadNetworkTypes, type NetworkKind, type NetworkType } from '../networks.js';

/**
 * Visit facts
 * -----------
 * The site-wide views are computed from one compact record per visit (session): where it
 * came from, its page sequence with per-page engaged time and scroll, its conversions and,
 * on request, other events placed on the page they happened on. Three indexed queries
 * build them (sessions by site and start, their page loads, their events); everything
 * else is arithmetic in `report.ts`.
 *
 * Page views: one per page load (session_pages) plus one per in-app navigation
 * (`pageview` events). Engaged time and scroll belong to a page load, so they are
 * attributed to a page view only when the load showed a single page.
 */

export type PageView = {
  path: string;
  ts: number;
  /** Engaged seconds for this page view (null when the load showed several pages or never reported). */
  active: number | null;
  scroll: number | null;
  sections: Dwell[] | null;
};

/** `view` is the index of the page view the event happened on. */
export type VisitEvent = { ts: number; type: string; page: string; view: number; data: Record<string, unknown> | null; server: boolean };

/** `confirmed`: reported by the server (a contact form the server accepted), not by the browser. */
export type Conversion = { ts: number; page: string; confirmed?: boolean };

export type Click = { ts: number; page: string; label: string; target: string; type: 'phone' | 'email' | 'outbound' | 'link' | 'button' };

export type Visit = {
  sid: string;
  vid: string;
  start: number;
  last: number;
  host: string | null;
  landing: string;
  landingRaw: string | null;
  referrer: string | null;
  attribution: Attribution;
  /**
   * `width`: screen width, else viewport (display and the email-scanner pattern). `screen` and
   * `viewport` separately (0 or missing = unknown). `iphone`: the stored device class (`class:
   * 'iphone'`, from a tracker that reports a device class) or the stored user agent says iPhone or
   * iPod (absent when no user agent is stored, as for imported visits without one).
   */
  device: { type: string; browser: string; os: string; width: number | null; screen?: number | null; viewport?: number | null; iphone?: boolean };
  geo: { country: string | null; region: string | null; city: string | null };
  org: string | null;
  asn: number | null;
  isBot: boolean;
  staff: boolean;
  views: PageView[];
  /** Engaged seconds over the whole visit; null when no page load reported timing. */
  engaged: number | null;
  /** Conversion type -> first time and page. Types: goal names, `tel`, `mailto`. */
  conversions: Map<string, Conversion>;
  events: VisitEvent[];
  clicks: Click[];
  name: string | null;
  linkLabel: string | null;
  linkId?: string | null;
  linkCode?: string | null;
  /** Explicit tracker link tag, independent of a generic utm_campaign value. */
  linkTagged?: boolean;
  who: WhoSegment;
  how: HowSegment;
  /** The outreach model credits this visit to a prospect we are working (see analytics/prospects.ts); set by loadSegment. */
  prospect?: { pid: string; label: string } | null;
  /** `linkLabel` came from the site's `labels` source:<code> (a source such as an email signature), not a link or send. */
  sourceLabelled?: boolean;
  /** The visitor (or, for cookieless visits, a named organization's network) was seen on an earlier day. */
  returning: boolean;
  /** Pointer or key interactions reported by the tracker, plus clicks and form events. */
  interactions: number;
  /** Network kind for the visit's ASN (network_types, else the curated seed), or null when unknown. */
  network: Pick<NetworkType, 'kind' | 'sources'> | null;
  /** How the network counts for the quality tiers (computed once, with the org-name segment before it is overridden). */
  netVerdict?: NetVerdict | null;
  signals: VisitSignals;
  tier: Tier;
  /** Why the visit got its tier, in words. */
  tierReason: string;
};

/** Browser and network evidence used by the quality tiers. All coarse; none of it identifies a person. */
export type VisitSignals = {
  /** The browser reported `navigator.webdriver` (it is being driven by automation). */
  webdriver: boolean;
  /** IANA time zone the browser reported, and the one of its network (Cloudflare's IP location). */
  browserTz: string | null;
  networkTz: string | null;
  /** Touch support the browser reported (null when not reported). */
  touch: boolean | null;
  /** Real (trusted) pointer, key, touch and wheel events counted by the tracker (null when not reported). */
  inputs: number | null;
  /**
   * Clicks and form events that do not count as a person: a form start the form itself timed
   * under 1.5 s after the page opened (autofocus), and, for events from trackers that report
   * input (signal version 2), ones within 1.5 s of their page load or with no real input before them.
   */
  implausible: number;
  /** Interaction evidence that does: plausible clicks and form events, deliberate input reported by the tracker, 3+ real input events. */
  evidence: number;
  /** Diagnostic automation hints (device, browser, time zone, implausible input). One alone never excludes. */
  flags: string[];
};

export const NO_SIGNALS: VisitSignals = { webdriver: false, browserTz: null, networkTz: null, touch: null, inputs: null, implausible: 0, evidence: 0, flags: [] };

/** Interaction events this close to their page load are page-load pokes (autofocus, scripted fills), not a person. */
export const QUICK_INTERACTION_MS = 1500;
/** Real input events needed before tracker input counts alone are human evidence. */
export const MIN_INPUT_EVENTS = 3;
/** Reading that escapes a (non-cloud) hosting network: scroll depth and engaged seconds. */
export const READ_SCROLL_PCT = 25;
export const READ_SECONDS = 10;

/**
 * Quality tiers, first match wins. "Likely humans" (the default everywhere) are the last
 * four: a visit only drops out for positive evidence it is automated or empty. Known bots and
 * webdriver are final; a server-confirmed conversion is never excluded by anything after them.
 * The other rules share one escape: real interaction evidence (`VisitSignals.evidence`).
 */
export type Tier = 'bot' | 'automated' | 'datacenter' | 'email-scanner' | 'foreign' | 'no-signal' | 'bounced' | 'light' | 'engaged' | 'converted';
export const HUMAN_TIERS: ReadonlySet<Tier> = new Set(['bounced', 'light', 'engaged', 'converted']);
export const TIER_LABELS: Record<Tier, string> = {
  bot: 'Known bot',
  automated: 'Automated browser',
  datacenter: 'Cloud or datacenter network, no real interaction',
  'email-scanner': 'Email scanner (likely)',
  foreign: 'Outside home countries, no interaction',
  'no-signal': 'No signal',
  bounced: 'Bounced in under 3 s',
  light: 'Light',
  engaged: 'Engaged',
  converted: 'Converted',
};

type TierFacts = Pick<Visit, 'isBot' | 'conversions' | 'who' | 'interactions' | 'geo' | 'engaged' | 'views'> &
  Partial<Pick<Visit, 'landingRaw' | 'attribution' | 'device' | 'clicks' | 'events' | 'linkId' | 'linkTagged' | 'network' | 'netVerdict' | 'signals' | 'asn' | 'start'>>;

/** Human evidence: the plausibility-checked count when the loader computed one, else the raw interaction count. */
export const evidenceOf = (v: Pick<TierFacts, 'interactions' | 'signals'>) => (v.signals ? v.signals.evidence : v.interactions);

/** Conservative, read-time heuristic. Missing scroll/timing evidence means abstain. */
export function likelyEmailScanner(v: TierFacts): boolean {
  const p=landingParams(v.landingRaw??null);
  const email=p.get('utm_source')?.trim().toLowerCase()==='email' || v.attribution?.channel==='Email';
  const tagged=v.linkTagged===true || !!v.linkId || v.attribution?.channel==='Link';
  const d=v.device;
  if ((!email&&!tagged) || !d || d.type!=='desktop' || d.os!=='Windows' || d.browser!=='Chrome' || d.width!==1920) return false;
  if (v.isBot || v.conversions.size || evidenceOf(v)>0 || (!v.signals && (v.clicks?.length || v.events?.some((e)=>isInteractionEvent(e.type))))) return false;
  if (v.views.length!==1 || v.engaged==null || v.engaged<14 || v.engaged>50) return false;
  const view=v.views[0]!;
  return view.scroll===0 && !(view.sections??[]).slice(1).some((s)=>s.seconds>0);
}

/**
 * Two distinct encoded fragment URLs on one page, visited in quick succession, are a
 * common crawler signature: fragments normally stay in the browser instead of being
 * requested as part of a path. Require actual timing and no reported input, clicks,
 * forms, scrolling, or conversions. Missing interaction instrumentation is not proof
 * of a person, but missing timing is not proof of a crawl either.
 */
export function likelyFragmentCrawler(v: TierFacts): boolean {
  if (v.conversions.size || v.interactions > 0 || (v.signals?.inputs ?? 0) > 0 ||
      (v.signals?.implausible ?? 0) > 0 || evidenceOf(v) > 0 ||
      v.clicks?.length || v.events?.some((e) => isInteractionEvent(e.type))) return false;
  if ((v.engaged ?? 0) >= 10 || v.views.some((p) =>
    (p.active ?? 0) > 3 || (p.scroll ?? 0) > 0 || (p.sections ?? []).slice(1).some((s) => s.seconds > 0))) return false;
  for (let i = 1; i < v.views.length; i++) {
    const a = v.views[i - 1]!;
    const b = v.views[i]!;
    const ma = /^(.*?)%23([^/?#]+)$/i.exec(a.path);
    const mb = /^(.*?)%23([^/?#]+)$/i.exec(b.path);
    if (!ma || !mb || ma[1] !== mb[1] || ma[2] === mb[2]) continue;
    if (a.active == null || b.active == null || a.active < 0 || b.active < 0 || a.active > 3 || b.active > 3) continue;
    if (b.ts < a.ts || b.ts - a.ts > 5000) continue;
    return true;
  }
  return false;
}

const CURATED_KIND = new Map<number, NetworkKind>(CURATED.flatMap((g) => g.asns.map((asn): [number, NetworkKind] => [asn, g.kind])));

/** The curated seed's entry for an ASN: the fallback before (or without) a `networks refresh`. */
export function curatedNetwork(asn: number | null | undefined): Pick<NetworkType, 'kind' | 'sources'> | null {
  const kind = asn == null ? undefined : CURATED_KIND.get(asn);
  return kind ? { kind, sources: ['curated'] } : null;
}

/**
 * How the visit's network counts. `exclude` with `strict`: a big cloud (real interaction
 * required). `exclude` without `strict`: other hosting, which may be an office or district
 * egress (real reading also escapes). Not `exclude`: a network people browse through. Null
 * when nothing is known.
 */
export type NetVerdict = { exclude: boolean; strict: boolean; label: string };

const PUBLIC_SECTOR: ReadonlySet<WhoSegment> = new Set(['k12', 'gov', 'higher-ed']);

export function networkVerdict(v: Pick<TierFacts, 'network' | 'who' | 'device' | 'asn'>, allow: ReadonlySet<number> = new Set()): NetVerdict | null {
  if (v.asn != null && allow.has(v.asn)) return { exclude: false, strict: false, label: 'network the site lists as its own people' };
  const kind = v.network?.kind;
  if (kind === 'relay' && v.device?.browser === 'Safari') return { exclude: false, strict: false, label: 'privacy relay (iCloud Private Relay)' };
  if (kind === 'gateway') return { exclude: false, strict: false, label: 'secure web gateway' };
  if (kind && HUMAN_ELIGIBLE_KINDS.has(kind)) return { exclude: false, strict: false, label: 'VPN or privacy network' };
  if (kind === 'hosting') {
    if (isCloudProvider(v.asn, v.network?.sources)) return { exclude: true, strict: true, label: 'cloud provider network' };
    // Community lists sometimes carry a district's or town's own egress: trust its registered name.
    if (PUBLIC_SECTOR.has(v.who)) return { exclude: false, strict: false, label: 'school or government network (by name)' };
    return { exclude: true, strict: false, label: 'hosting network' };
  }
  if (v.who === 'hosting') return { exclude: true, strict: false, label: 'hosting network (by name)' };
  return null;
}

/** Scrolled at least a quarter of a page and stayed 10 s or more: a reader, even without input. */
export const readTheSite = (v: Pick<TierFacts, 'views' | 'engaged'>) =>
  (v.engaged ?? 0) >= READ_SECONDS && v.views.some((p) => (p.scroll ?? 0) >= READ_SCROLL_PCT);

/** A browser that claims to be a device it cannot be. */
export function deviceMismatch(v: Pick<TierFacts, 'device' | 'signals'>): string | null {
  const d = v.device;
  if (!d) return null;
  const mobileOs = d.os === 'iOS' || d.os === 'Android';
  if (mobileOs && v.signals?.touch === false) return 'phone or tablet browser without touch support';
  // A browser that reports touch is not a desktop pretending to be a phone (Android TVs, big tablets,
  // iPads). An iPhone proven by its user agent is `impossibleDevice` (hard) instead.
  if (v.signals?.touch !== true && !impossibleDevice(v) && ((d.os === 'iOS' && widest(d) > MAX_IOS_WIDTH) || (d.os === 'Android' && widest(d) > 1600))) return 'phone or tablet browser with a desktop-size window';
  return null;
}

/**
 * Widest window an iPhone can report, with margin, in CSS px (iPhones top out near 932 landscape).
 * Only a user agent that names the iPhone proves the device (the stored UA, or a device class a
 * beacon derived from it): iPads (13" Pro "More Space" is about 1590 px) and mobile-mode iPad web
 * views also report iOS. Imported visits with neither carry no proof, so for them the width stays
 * a soft diagnostic (`deviceMismatch`).
 */
export const MAX_IOS_WIDTH = 1400;

/** A device that cannot exist: a user agent naming the iPhone with a desktop-size window. Hard evidence on its own. */
export function impossibleDevice(v: Pick<TierFacts, 'device'>): string | null {
  const d = v.device;
  return d?.iphone === true && d.type === 'mobile' && widest(d) > MAX_IOS_WIDTH ? 'iPhone browser with a window wider than any iPhone' : null;
}

/** The widest of the reported widths (screen and viewport are judged separately). */
const widest = (d: Pick<Visit['device'], 'width' | 'screen' | 'viewport'>) => Math.max(d.width ?? 0, d.screen ?? 0, d.viewport ?? 0);

const offsetFormats = new Map<string, Intl.DateTimeFormat | null>();
/** UTC offset in minutes of an IANA zone at a moment, or null for an unknown zone. */
export function tzOffsetMinutes(tz: string, at: number): number | null {
  let f = offsetFormats.get(tz);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' });
    } catch {
      f = null;
    }
    if (offsetFormats.size < 1000) offsetFormats.set(tz, f);
  }
  if (!f) return null;
  const name = f.formatToParts(new Date(at)).find((p) => p.type === 'timeZoneName')?.value ?? '';
  if (name === 'GMT') return 0;
  const m = /^GMT([+-])(\d{2}):(\d{2})$/.exec(name);
  return m ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : null;
}

/** Browser and network time zones more than an hour apart at the visit (neighboring zones and DST edges pass). */
export function tzMismatch(v: Pick<TierFacts, 'signals' | 'start'>): string | null {
  const b = v.signals?.browserTz;
  const n = v.signals?.networkTz;
  if (!b || !n || b === n) return null;
  const at = v.start ?? Date.now();
  const bo = tzOffsetMinutes(b, at);
  const no = tzOffsetMinutes(n, at);
  if (bo == null || no == null || Math.abs(bo - no) <= 60) return null;
  return 'browser time zone does not match its network location';
}

const NO_INPUT = 'no click, typing or real input';

/**
 * Diagnostic automation hints. Each one alone has innocent explanations (travel, an unusual
 * browser, a tablet, an autofocused field), so a visit is only excluded when two agree.
 */
export function automationFlags(v: TierFacts, net: NetVerdict | null): string[] {
  const flags: string[] = [];
  const device = deviceMismatch(v);
  if (device) flags.push(device);
  if (v.device?.os === 'Other' && v.device.browser === 'Other') flags.push('unrecognized browser and operating system');
  // Relays and gateways move the network's location away from the person.
  if (!(net && !net.exclude)) {
    const tz = tzMismatch(v);
    if (tz) flags.push(tz);
  }
  if (evidenceOf(v) === 0 && (v.signals?.implausible ?? 0) > 0) flags.push('only input came within 1.5 s of the page load or without real input before it');
  return flags;
}

export function tierOf(v: TierFacts, homeCountries: string[], allow?: ReadonlySet<number>): [Tier, string] {
  const human = evidenceOf(v) > 0;
  const pokes = !human && (v.signals?.implausible ?? 0) > 0 ? ' (its only input came within 1.5 s of the page load or without any real input before it)' : '';
  if (v.isBot) return ['bot', 'known bot user agent, or flagged as automated by the tracker'];
  if (v.signals?.webdriver) return ['automated', 'browser reported navigator.webdriver (driven by automation)'];
  if ([...v.conversions.values()].some((c) => c.confirmed)) return ['converted', 'the server confirmed a conversion (a contact form it accepted)'];
  const impossible = impossibleDevice(v);
  if (impossible) return ['automated', impossible];
  const net = v.netVerdict !== undefined && !allow ? v.netVerdict : networkVerdict(v, allow);
  if (net?.exclude && !human && (net.strict || !readTheSite(v))) {
    return ['datacenter', `${net.label}; ${NO_INPUT}${net.strict ? '' : ' or reading'}${pokes}`];
  }
  if (v.conversions.size) return ['converted', 'reached a goal or clicked a phone or email link'];
  if (likelyFragmentCrawler(v)) return ['automated', 'distinct encoded-fragment paths visited within 5 seconds, each with at most 3 seconds of activity and no reported interaction'];
  if (likelyEmailScanner(v)) return ['email-scanner', 'email or tracked link; one page, 1920px Windows Chrome, 14–50s, zero scroll and no interaction or section progress beyond the first'];
  const flags = v.signals?.flags ?? automationFlags(v, net);
  if (flags.length >= 2 && !human) return ['automated', `${flags.join(' + ')}; ${NO_INPUT}`];
  if (homeCountries.length && v.geo.country && !homeCountries.includes(v.geo.country.toUpperCase()) && !human) {
    return ['foreign', `came from ${v.geo.country}, outside the site's home countries, and never clicked or typed${pokes}`];
  }
  if (v.engaged == null && !human && v.views.length <= 1) return ['no-signal', 'reported no time on page and no interaction'];
  if (v.views.length <= 1 && (v.engaged ?? 0) < 3) return ['bounced', 'one page, under 3 seconds'];
  if ((v.engaged ?? 0) >= 10 || v.views.length >= 2) return ['engaged', (v.engaged ?? 0) >= 10 ? '10 seconds or more of engaged time' : 'two or more pages'];
  return ['light', 'one page, 3 to 10 seconds'];
}

export type VisitQuery = {
  siteId: string;
  from: Date;
  to: Date;
  includeBots: boolean;
  includeStaff: boolean;
  host: string | null;
  goals: Goal[];
  ownHosts: string[];
  /** Extra event types to attach to each visit (with their page). */
  eventTypes?: string[];
  clicks?: boolean;
  /** Time zone for "seen on an earlier day". Default UTC. */
  tz?: string;
  /** ISO country codes for the "outside home countries" tier (empty = no such tier). */
  homeCountries?: string[];
  /** ASNs the site lists as its own people's networks (`network_allow`): never excluded for their network. */
  networkAllow?: number[];
  /** Lowercase link or utm_campaign code -> label for codes Dossier has no link for (`labels` entries `source:<code>`). */
  sourceLabels?: Record<string, string>;
  /** Session cap (tests); default MAX_SESSIONS. */
  maxSessions?: number;
  /** Cap on detail rows kept (tests); default MAX_KEPT_EVENTS. */
  maxKeptEvents?: number;
  /** Rows per keyset page (tests); default 10,000. */
  pageRows?: number;
  /** Only these sessions (still subject to site, window, bots, team and host). */
  onlySids?: string[];
};

export const CONTACT_CONVERSIONS = { tel: 'Phone clicks', mailto: 'Email clicks' } as const;

/** Events that count as interaction evidence: clicks and any form event. */
export const INTERACTION_EVENT_SQL = `(e.type IN ('click_link', 'click_target') OR e.type LIKE 'form\\_%')`;
export const isInteractionEvent = (type: string) => type === 'click_link' || type === 'click_target' || type.startsWith('form_');

/** Sessions per request. Beyond it the response says `truncated` and the dashboard shows it. */
const MAX_SESSIONS = 100_000;
/** Event rows kept for detail (stories, actions, clicks). Counts and conversions are exact beyond it. */
const MAX_KEPT_EVENTS = 300_000;

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const ms = (v: unknown): number => (v instanceof Date ? v.getTime() : Date.parse(String(v)));

function screenWidth(screen: unknown): number | null {
  const m = typeof screen === 'string' ? /^(\d{2,5})x\d{2,5}$/.exec(screen) : null;
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}

/** A positive pixel width, else null (0 means the browser did not say). */
const pixels = (v: unknown): number | null => {
  const n = num(v);
  return n != null && n > 0 ? n : null;
};

export function clickOf(data: Record<string, unknown> | null, isOwn: (h: string) => boolean): Omit<Click, 'ts' | 'page'> {
  const host = str(data?.host);
  const path = str(data?.path) ?? '';
  const named = str(data?.target);
  let type: Click['type'];
  let target: string;
  if (host === 'tel') {
    type = 'phone';
    target = `tel:${path.replace(/[^\d+]/g, '')}`;
  } else if (host === 'mailto') {
    type = 'email';
    target = `mailto:${safeDecode(path).toLowerCase()}`;
  } else if (host) {
    type = isOwn(host) ? 'link' : 'outbound';
    target = type === 'link' ? normPath(path) : `${stripHost(host)}${path === '/' ? '' : path}`.slice(0, 120);
  } else {
    type = 'button';
    target = '(button)';
  }
  // data-track name first, then the visible label the tracker reads (since 0.4), then the destination.
  const text = str(data?.label);
  return { type, target, label: (named ?? text ?? (type === 'link' ? target : type === 'button' ? '(unnamed)' : target)).slice(0, 80) };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Index of the page view showing at `ts` (the last one that started at or before it). */
/**
 * The page view an event happened on. Browser events carry the page they were sent from
 * (since 0.4 the tracker sends the outgoing page's events with that page when the visitor
 * navigates in-app), so the latest view of that page at or before the event wins. Without
 * a page, the view that started at or before the event (no tolerance: a click that causes
 * a navigation belongs to the page it was on).
 */
export function viewAt(views: PageView[], ts: number, page?: string | null): number {
  if (page) {
    let match = -1;
    // Never a page that started after the event: an old tracker sends a batch with the page
    // it is on when the batch leaves, which can be later than the click it carries.
    for (let j = 0; j < views.length; j++) if (views[j]!.path === page && views[j]!.ts <= ts) match = j;
    if (match >= 0) return match;
  }
  let i = 0;
  for (let j = 0; j < views.length; j++) if (views[j]!.ts <= ts) i = j;
  return i;
}

export async function loadVisits(db: Db, q: VisitQuery): Promise<{ visits: Visit[]; truncated: boolean }> {
  const scope = sessionScope({ siteId: q.siteId, from: q.from, to: q.to, includeBots: q.includeBots, includeStaff: q.includeStaff }, 's');
  const hostParam = scope.params.length + 1;
  const where = `${scope.where} AND ($${hostParam}::text IS NULL OR s.host = $${hostParam}::text)
    AND ($${hostParam + 1}::text[] IS NULL OR s.sid = ANY($${hostParam + 1}::text[]))`;
  const params = [...scope.params, q.host, q.onlySids ?? null];
  const isOwn = ownHostMatcher(q.ownHosts);

  const { rows: sessions } = await db.query<Record<string, unknown>>(
    `SELECT s.sid, s.vid, s.started_at, s.updated_at, s.page, s.referrer, s.device, s.geo, s.ipinfo, s.net_org, s.net_asn, s.user_agent,
            s.host, s.link_id, s.ref_tag, COALESCE(s.is_bot, false) AS is_bot, s.staff, l.label AS link_label,
            CASE WHEN v.cookieless THEN v.label ELSE COALESCE(v.label, v.display_name) END AS name
       FROM sessions s
       LEFT JOIN links l ON l.id = s.link_id
       LEFT JOIN visitors v ON v.vid = s.vid
      WHERE ${where}
      ORDER BY s.started_at
      LIMIT ${(q.maxSessions ?? MAX_SESSIONS) + 1}`,
    params,
  );
  const cap = q.maxSessions ?? MAX_SESSIONS;
  const sessionsTruncated = sessions.length > cap;
  if (sessionsTruncated) sessions.length = cap;
  if (!sessions.length) return { visits: [], truncated: sessionsTruncated };

  // Child facts are read for the selected sessions only, and bounded by the window's end:
  // a comparison period ending at noon must not see clicks made at 12:02. Page-load
  // summaries are cumulative, so a load that started before the end keeps the timing it
  // eventually reported (documented for the prior-period comparison).
  //
  // Both child queries are paged by key (never a single unbounded result) and folded into
  // per-visit accumulators as rows arrive. Counts and conversions stay exact however many
  // events a range has; only the rows kept for detail (stories, actions, clicks) are capped,
  // and reaching that cap marks the result truncated.
  const sids = sessions.map((r) => String(r.sid));
  const goalNames = q.goals.map((g) => g.name);
  const extra = [...new Set([...(q.eventTypes ?? []), ...(q.clicks ? ['click_target', 'click_link'] : [])])];
  const keepCap = q.maxKeptEvents ?? MAX_KEPT_EVENTS;
  let kept = 0;
  let detailTotal = 0;
  let truncated = sessionsTruncated;

  type Row = Record<string, unknown>;
  type Acc = { loads: Row[]; pageviews: Row[]; firsts: Map<string, Row>; rows: Row[]; interactions: number; quick: number; blind: number };
  const accs = new Map<string, Acc>();
  for (const sid of sids) accs.set(sid, { loads: [], pageviews: [], firsts: new Map(), rows: [], interactions: 0, quick: 0, blind: 0 });
  const keep = (list: Row[], r: Row) => {
    if (kept >= keepCap) {
      truncated = true;
      return;
    }
    kept++;
    list.push(r);
  };

  const BATCH = 2000;
  const PAGE = q.pageRows ?? 10_000;
  for (let i = 0; i < sids.length; i += BATCH) {
    const batch = sids.slice(i, i + BATCH);
    let after: Row | null = null;
    for (;;) {
      const { rows }: { rows: Row[] } = await db.query<Row>(
        `SELECT sp.sid, sp.pvid, sp.started_at, sp.started_at::text AS k_ts, sp.page,
                sp.summary->'active_seconds' AS active, sp.summary->'max_scroll_pct' AS scroll, sp.summary->'sections' AS sections,
                sp.summary->'interactions' AS interactions, sp.summary->'inputs' AS inputs
           FROM session_pages sp
          WHERE sp.sid = ANY($1::text[]) AND sp.started_at <= $2::timestamptz
            AND ($3::text IS NULL OR (sp.sid, sp.started_at, sp.pvid) > ($3::text, $4::timestamptz, $5::text))
          ORDER BY sp.sid, sp.started_at, sp.pvid
          LIMIT ${PAGE}`,
        [batch, q.to.toISOString(), after ? String(after.sid) : null, after ? String(after.k_ts) : null, after ? String(after.pvid) : null],
      );
      for (const r of rows) accs.get(String(r.sid))?.loads.push(r);
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1]!;
    }
    // Conversions need only the first event of each goal type (and of phone/email clicks)
    // per visit, and interactions only a count: both are aggregated in SQL, so a range with
    // millions of goal or click events transfers one row per visit and type.
    // One event can be two conversions (a configured `click_link` goal that is also a phone
    // click), so each branch emits its own key before the first row per visit and key is taken.
    // The first event is kept for attribution; `confirmed` looks at every event of that key (a
    // browser-reported goal may come before the server's confirmation of the same goal).
    const firsts = await db.query<Row>(
      `SELECT DISTINCT ON (f.sid, f.k) f.sid, f.k, f.ts, f.type, f.data, f.page, f.source,
              bool_or(f.source = 'server') OVER (PARTITION BY f.sid, f.k) AS confirmed
         FROM (SELECT e.sid, e.ts, e.type, e.data, e.page, e.source, e.id, e.type AS k
                 FROM events e
                WHERE e.sid = ANY($1::text[]) AND e.ts <= $2::timestamptz AND ($3::boolean OR e.staff = false)
                  AND e.type = ANY($4::text[])
               UNION ALL
               SELECT e.sid, e.ts, e.type, e.data, e.page, e.source, e.id, e.data->>'host' AS k
                 FROM events e
                WHERE e.sid = ANY($1::text[]) AND e.ts <= $2::timestamptz AND ($3::boolean OR e.staff = false)
                  AND e.type IN ('click_link', 'click_target') AND e.data->>'host' IN ('tel', 'mailto')) f
        ORDER BY f.sid, f.k, f.ts, f.id`,
      [batch, q.to.toISOString(), q.includeStaff, goalNames],
    );
    for (const r of firsts.rows) accs.get(String(r.sid))?.firsts.set(String(r.k), r);
    // Interaction evidence for the quality tier: every click and every form event, whatever the
    // view asked for (so a visit gets the same tier on every tab). INTERACTION_EVENT_SQL and
    // isInteractionEvent are the same rule. Neither of these is a person:
    // `quick`: a form start the form itself timed under QUICK_INTERACTION_MS (autofocus fires one
    //   on every load), or an event from a signal-version-2 tracker (it carries `inputs`) within
    //   QUICK_INTERACTION_MS of the latest page load before it. Older events keep their meaning.
    // `blind`: an event reporting zero real input events before it (version 2 only).
    const counts = await db.query<{ sid: string; n: number; quick: number; blind: number }>(
      `SELECT e.sid, COUNT(*)::int AS n,
              COUNT(*) FILTER (WHERE x.quick)::int AS quick,
              COUNT(*) FILTER (WHERE NOT x.quick AND x.blind)::int AS blind
         FROM events e
         LEFT JOIN LATERAL (
           SELECT sp.started_at FROM session_pages sp
            WHERE sp.sid = e.sid AND sp.started_at <= e.ts
            ORDER BY sp.started_at DESC LIMIT 1) p ON true
         CROSS JOIN LATERAL (SELECT
           COALESCE(CASE WHEN jsonb_typeof(e.data->'engaged_ms') = 'number' THEN (e.data->>'engaged_ms')::float8 < $4
                         WHEN jsonb_typeof(e.data->'inputs') = 'number' THEN e.ts - p.started_at < make_interval(secs => $4 / 1000.0)
                         ELSE false END, false) AS quick,
           COALESCE(jsonb_typeof(e.data->'inputs') = 'number' AND (e.data->>'inputs')::float8 <= 0, false) AS blind) x
        WHERE e.sid = ANY($1::text[]) AND e.ts <= $2::timestamptz AND ($3::boolean OR e.staff = false)
          AND ${INTERACTION_EVENT_SQL}
        GROUP BY e.sid`,
      [batch, q.to.toISOString(), q.includeStaff, QUICK_INTERACTION_MS],
    );
    for (const r of counts.rows) {
      const acc = accs.get(String(r.sid));
      if (!acc) continue;
      acc.interactions += Number(r.n);
      acc.quick += Number(r.quick);
      acc.blind += Number(r.blind);
    }
    // Page views and the detail rows asked for are streamed in key order; once the detail cap
    // is reached only page views are read (they are never dropped).
    after = null;
    for (;;) {
      const streamTypes = kept >= keepCap ? ['pageview'] : ['pageview', ...extra];
      const { rows }: { rows: Row[] } = await db.query<Row>(
        `SELECT e.id, e.sid, e.ts, e.ts::text AS k_ts, e.type, e.data, e.page, e.source
           FROM events e
          WHERE e.sid = ANY($1::text[]) AND e.ts <= $2::timestamptz
            AND ($3::boolean OR e.staff = false)
            AND e.type = ANY($4::text[])
            AND ($5::text IS NULL OR (e.sid, e.ts, e.id) > ($5::text, $6::timestamptz, $7::bigint))
          ORDER BY e.sid, e.ts, e.id
          LIMIT ${PAGE}`,
        [batch, q.to.toISOString(), q.includeStaff, streamTypes, after ? String(after.sid) : null, after ? String(after.k_ts) : null, after ? String(after.id) : null],
      );
      for (const r of rows) {
        const acc = accs.get(String(r.sid));
        if (!acc) continue;
        if (r.type === 'pageview') acc.pageviews.push(r);
        else keep(acc.rows, r);
      }
      if (rows.length < PAGE) break;
      after = rows[rows.length - 1]!;
    }
    if (extra.length) {
      const { rows } = await db.query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM events e
          WHERE e.sid = ANY($1::text[]) AND e.ts <= $2::timestamptz AND ($3::boolean OR e.staff = false) AND e.type = ANY($4::text[])`,
        [batch, q.to.toISOString(), q.includeStaff, extra],
      );
      detailTotal += Number(rows[0]?.n ?? 0);
    }
  }
  // Some detail rows were left out: say so (counts and conversions above stay exact).
  if (detailTotal > kept) truncated = true;

  const codes = sessions.map((s) => {
    const raw = typeof s.page === 'string' ? s.page : '';
    try {
      const u = new URL(raw, 'https://site.invalid');
      return String(s.link_id ?? s.ref_tag ?? u.searchParams.get('utm_campaign') ?? '');
    } catch { return String(s.link_id ?? s.ref_tag ?? ''); }
  });
  const resolved = await resolveCodes(db,q.siteId,codes.filter(Boolean));
  const visits: Visit[] = [];
  for (const [sessionIndex, s] of sessions.entries()) {
    const sid = String(s.sid);
    const start = ms(s.started_at);
    const device = (s.device ?? {}) as Record<string, unknown>;
    const geo = (s.geo ?? {}) as Record<string, unknown>;
    const ipinfo = (s.ipinfo ?? {}) as Record<string, unknown>;
    const acc = accs.get(sid)!;
    const sLoads = acc.loads;

    // Page timeline: page loads plus in-app navigations, in time order.
    type Entry = { ts: number; path: string; load: Record<string, unknown> | null };
    const entries: Entry[] = sLoads.map((l) => ({ ts: ms(l.started_at), path: normPath(str(l.page) ?? str(s.page)), load: l }));
    const loadIds = new Set(sLoads.map((l) => String(l.pvid)));
    for (const e of acc.pageviews) {
      const d = (e.data ?? {}) as Record<string, unknown>;
      // Since 0.4 an in-app navigation starts its own page view; its summary row stands for it.
      if (typeof d.pvid === 'string' && loadIds.has(d.pvid)) continue;
      entries.push({ ts: ms(e.ts), path: normPath(str(d.path) ?? str(e.page)), load: null });
    }
    if (!entries.length) entries.push({ ts: start, path: normPath(str(s.page)), load: null });
    entries.sort((a, b) => a.ts - b.ts || (a.load ? -1 : 1));
    // How many pages each load showed decides whether its timing belongs to one page.
    const pagesPerLoad = new Map<Record<string, unknown>, number>();
    let current: Record<string, unknown> | null = null;
    const views: PageView[] = [];
    const owners: Array<Record<string, unknown> | null> = [];
    for (const e of entries) {
      if (e.load) current = e.load;
      const prev = views[views.length - 1];
      if (prev && prev.path === e.path && (!e.load || owners[owners.length - 1] === e.load || !owners[owners.length - 1])) {
        // The same page again (a stripped query string, a duplicate report): one view.
        if (e.load && !owners[owners.length - 1]) {
          owners[owners.length - 1] = e.load;
          pagesPerLoad.set(e.load, (pagesPerLoad.get(e.load) ?? 0) + 1);
        }
        continue;
      }
      views.push({ path: e.path, ts: e.ts, active: null, scroll: null, sections: null });
      owners.push(e.load ?? current);
      if (current) pagesPerLoad.set(current, (pagesPerLoad.get(current) ?? 0) + 1);
    }
    let engaged: number | null = null;
    let interactions = acc.interactions;
    let deliberate = 0;
    let inputs: number | null = null;
    for (const l of sLoads) {
      const a = num(l.active);
      if (a != null) engaged = (engaged ?? 0) + a;
      deliberate += num(l.interactions) ?? 0;
      const n = num(l.inputs);
      if (n != null) inputs = (inputs ?? 0) + n;
    }
    interactions += deliberate;
    const implausible = acc.quick + acc.blind;
    const signals: VisitSignals = {
      webdriver: device.webdriver === true,
      browserTz: str(device.tz),
      networkTz: str(geo.tz),
      touch: typeof device.touch === 'boolean' ? device.touch : null,
      inputs,
      implausible,
      evidence: acc.interactions - implausible + deliberate + (inputs != null && inputs >= MIN_INPUT_EVENTS ? inputs : 0),
      flags: [],
    };
    views.forEach((v, i) => {
      const l = owners[i];
      if (!l || pagesPerLoad.get(l) !== 1) return;
      v.active = num(l.active);
      v.scroll = num(l.scroll);
      v.sections = Array.isArray(l.sections) ? (l.sections as Dwell[]) : null;
    });

    const viewOf = (e: Record<string, unknown>): number => viewAt(views, ms(e.ts), str(e.page) ? normPath(str(e.page)) : null);
    const pageOf = (e: Record<string, unknown>): string => {
      if (e.source === 'server' && str(e.page)) return normPath(str(e.page));
      return views[viewOf(e)]?.path ?? normPath(str(s.page));
    };
    const conversions = new Map<string, Conversion>();
    for (const [type, e] of acc.firsts) conversions.set(type, { ts: ms(e.ts), page: pageOf(e), ...(e.confirmed === true ? { confirmed: true } : {}) });
    const visitEvents: VisitEvent[] = [];
    const clicks: Click[] = [];
    for (const e of acc.rows) {
      const type = String(e.type);
      const ts = ms(e.ts);
      const data = (e.data ?? null) as Record<string, unknown> | null;
      if (type === 'click_link' || type === 'click_target') {
        clicks.push({ ts, page: pageOf(e), ...clickOf(data, isOwn) });
        continue;
      }
      visitEvents.push({ ts, type, page: pageOf(e), view: viewOf(e), data, server: e.source === 'server' });
    }

    visits.push({
      sid,
      vid: String(s.vid),
      start,
      last: ms(s.updated_at),
      host: str(s.host),
      landing: views[0]?.path ?? normPath(str(s.page)),
      landingRaw: str(s.page),
      referrer: str(s.referrer),
      attribution: attribute({ page: str(s.page), referrer: str(s.referrer), linkLabel: str(s.link_label), isOwnHost: isOwn }),
      device: {
        type: str(device.type) ?? 'unknown',
        browser: str(device.browser) ?? 'Other',
        os: str(device.os) ?? 'Other',
        width: screenWidth(device.screen) ?? pixels(device.viewport),
        screen: screenWidth(device.screen),
        viewport: pixels(device.viewport),
        ...(device.class === 'iphone' || (typeof s.user_agent === 'string' && /\b(iPhone|iPod)\b/.test(s.user_agent) && !/iPad/.test(s.user_agent)) ? { iphone: true } : {}),
      },
      geo: { country: str(geo.country), region: str(geo.region), city: str(geo.city) },
      org: str(s.net_org) ?? str(ipinfo.org),
      asn: num(s.net_asn),
      isBot: s.is_bot === true,
      staff: s.staff === true,
      views,
      engaged,
      conversions,
      events: visitEvents,
      clicks,
      name: str(s.name),
      linkLabel: str(s.link_label) ?? resolved.get(codes[sessionIndex]!.toLowerCase())?.label ?? (codes[sessionIndex] ? q.sourceLabels?.[codes[sessionIndex]!.toLowerCase()] : undefined) ?? null,
      sourceLabelled: !str(s.link_label) && !resolved.get(codes[sessionIndex]!.toLowerCase())?.label && !!codes[sessionIndex] && !!q.sourceLabels?.[codes[sessionIndex]!.toLowerCase()],
      linkId: resolved.get(codes[sessionIndex]!.toLowerCase())?.id ?? str(s.link_id),
      linkCode: codes[sessionIndex] || null,
      linkTagged: !!s.link_id || !!s.ref_tag,
      who: whoSegment(str(s.net_org) ?? str(ipinfo.org)),
      how: 'direct',
      returning: false,
      interactions,
      network: null,
      signals,
      tier: 'light',
      tierReason: '',
    });
  }
  const home = (q.homeCountries ?? []).map((c) => c.toUpperCase());
  const networks = await loadNetworkTypes(db, visits.map((v) => v.asn ?? 0));
  const allow = new Set(q.networkAllow ?? []);
  for (const v of visits) {
    v.network = (v.asn != null ? networks.get(v.asn) : undefined) ?? curatedNetwork(v.asn);
    v.netVerdict = networkVerdict(v, allow);
    v.signals.flags = automationFlags(v, v.netVerdict);
    if (v.netVerdict?.exclude) v.who = 'hosting';
    else if (v.netVerdict && v.who === 'hosting') v.who = 'unknown';
    v.how = howSegment(v.attribution.channel);
    [v.tier, v.tierReason] = tierOf(v, home);
  }
  await markReturning(db, q.siteId, visits, q.tz ?? 'UTC', q.includeStaff);
  return { visits, truncated };
}

const NAMED_ORG: ReadonlySet<WhoSegment> = new Set(['k12', 'gov', 'higher-ed', 'business']);

/**
 * Returning = seen on an earlier day in eligible human history: bots never establish a
 * prior visit, and team traffic only does when team traffic is included.
 */
async function markReturning(db: Db, siteId: string, visits: Visit[], tz: string, includeStaff: boolean): Promise<void> {
  if (!visits.length) return;
  const vids = [...new Set(visits.map((v) => v.vid))];
  const orgs = [...new Set(visits.filter((v) => v.org && NAMED_ORG.has(v.who)).map((v) => v.org!))];
  const firstVid = new Map<string, number>();
  const firstOrg = new Map<string, number>();
  for (let i = 0; i < vids.length; i += 5000) {
    const { rows } = await db.query<{ vid: string; first: Date | string }>(
      `SELECT vid, MIN(started_at) AS first FROM sessions
        WHERE site_id = $1 AND vid = ANY($2::text[]) AND NOT COALESCE(is_bot, false) AND ($3::boolean OR staff = false)
        GROUP BY vid`,
      [siteId, vids.slice(i, i + 5000), includeStaff],
    );
    for (const r of rows) firstVid.set(r.vid, ms(r.first));
  }
  if (orgs.length) {
    const { rows } = await db.query<{ net_org: string; first: Date | string }>(
      `SELECT net_org, MIN(started_at) AS first FROM sessions
        WHERE site_id = $1 AND net_org = ANY($2::text[]) AND NOT COALESCE(is_bot, false) AND ($3::boolean OR staff = false)
        GROUP BY net_org`,
      [siteId, orgs, includeStaff],
    );
    for (const r of rows) firstOrg.set(r.net_org, ms(r.first));
  }
  const dayStarts = new Map<string, number>();
  for (const v of visits) {
    const key = dayKey(v.start, tz);
    let start = dayStarts.get(key);
    if (start === undefined) {
      start = dayStart(key, tz).getTime();
      dayStarts.set(key, start);
    }
    const fv = firstVid.get(v.vid);
    const fo = v.org && NAMED_ORG.has(v.who) ? firstOrg.get(v.org) : undefined;
    v.returning = (fv !== undefined && fv < start) || (fo !== undefined && fo < start);
  }
}

/** Server events with a goal name that matched no visit (e.g. a contact form the backend accepted). */
export async function unattachedGoals(db: Db, q: Pick<VisitQuery, 'siteId' | 'from' | 'to' | 'includeStaff' | 'goals'>) {
  if (!q.goals.length) return new Map<string, number>();
  const { rows } = await db.query<{ type: string; n: number }>(
    `SELECT type, COUNT(*)::int AS n FROM events
      WHERE site_id = $1 AND sid IS NULL AND ts > $2::timestamptz AND ts <= $3::timestamptz
        AND ($4::boolean OR staff = false) AND type = ANY($5::text[])
      GROUP BY type`,
    [q.siteId, q.from.toISOString(), q.to.toISOString(), q.includeStaff, q.goals.map((g) => g.name)],
  );
  return new Map(rows.map((r) => [r.type, Number(r.n)]));
}

/** When the site's data starts (first session), for "all" ranges and comparison gating. */
export async function firstSessionAt(db: Db, siteId: string): Promise<Date | null> {
  const { rows } = await db.query<{ first: Date | string | null }>(`SELECT MIN(started_at) AS first FROM sessions WHERE site_id = $1`, [siteId]);
  const v = rows[0]?.first;
  return v ? new Date(v instanceof Date ? v : String(v)) : null;
}

/** When each event type was first recorded on the site ("tracking since"). */
export async function trackingSince(db: Db, siteId: string, types: string[]): Promise<Record<string, string | null>> {
  if (!types.length) return {};
  const out: Record<string, string | null> = Object.fromEntries(types.map((t) => [t, null]));
  for (const t of types) {
    const { rows } = await db.query<{ first: Date | string | null }>(`SELECT MIN(ts) AS first FROM events WHERE site_id = $1 AND type = $2`, [siteId, t]);
    const v = rows[0]?.first;
    out[t] = v ? new Date(v instanceof Date ? v : String(v)).toISOString() : null;
  }
  return out;
}


/** Visits per tier, how many the current filter keeps, and (for excluded tiers) why, most common reason first. */
export function qualityPopulation(all: Visit[], included: Visit[]) {
  const counts = new Map<Tier, number>();
  const visible = new Map<Tier, number>();
  const reasons = new Map<Tier, Map<string, number>>();
  for (const v of all) {
    counts.set(v.tier, (counts.get(v.tier) ?? 0) + 1);
    if (HUMAN_TIERS.has(v.tier)) continue;
    const byReason = reasons.get(v.tier) ?? new Map<string, number>();
    byReason.set(v.tierReason, (byReason.get(v.tierReason) ?? 0) + 1);
    reasons.set(v.tier, byReason);
  }
  for (const v of included) visible.set(v.tier, (visible.get(v.tier) ?? 0) + 1);
  return {
    total: all.length,
    included: included.length,
    tiers: (Object.keys(TIER_LABELS) as Tier[])
      .filter((key) => counts.has(key))
      .map((key) => ({
        key,
        label: TIER_LABELS[key],
        visits: counts.get(key)!,
        included: visible.get(key) ?? 0,
        ...(reasons.has(key)
          ? { reasons: [...reasons.get(key)!.entries()].sort((a, b) => b[1] - a[1]).map(([reason, visits]) => ({ reason, visits })) }
          : {}),
      })),
  };
}
