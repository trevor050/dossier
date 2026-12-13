import { createHash } from 'node:crypto';
import type { Db } from '../server/db.js';
import { resolveLinkId } from '../server/links.js';
import { MESSAGE_LIMITS, storeMessage, type Delivery, type FieldValue, type MessageInput, type MessageSender } from '../server/messages.js';
import { makeDisplayName } from '../server/names.js';
import { moduleOffMessage, staffHosts, type Site } from '../server/sites.js';
import { storedEventType } from '../server/validate.js';

/**
 * Beacon-log importer
 * -------------------
 * Brings the archive of a homegrown beacon pipeline into a Dossier site: `visits.jsonl`
 * (one `[visit]` JSON line per beacon or server event) and `inbox.jsonl` (form submissions
 * and chat lines). Lines are keyed by a hash of their exact text (the archive never stores
 * the same text twice), so re-running over a growing file never duplicates anything.
 *
 * Each run reads the whole file (it is small: about 1 MB per month), finds the lines past the
 * saved offset and rebuilds only the sessions they touch: the session row, one `session_pages`
 * row per page view (timing from `leave` lines, sections from `sect` lines) and every event of
 * the session, replaced as a whole. A rebuild is deterministic, so a session that grows over
 * several runs ends up exactly as if it had been imported in one go.
 *
 * Mapping (log `k` -> Dossier):
 *   view     -> session_pages row; `visit` event (first view) or `pageview` event (later views)
 *   leave    -> active time and scroll of the latest view of that path
 *   sect     -> sections of that view (deltas, summed like the reference report)
 *   click    -> click_link (links, tel:, mailto:) or click_target (buttons)
 *   vital    -> one web_vitals event per view
 *   error    -> js_error, nf -> not_found, form -> form_start | form_submit | form_invalid
 *   chat     -> chat_* (vmsg = visitor message, omsg = reply shown)
 *   scan     -> scan (domain_searched), scan_report_viewed, scan_brief_downloaded
 *   lookup   -> server event `lookup` (scanner lookups), contact -> server event `contact`
 *
 * Server lines carry no session id: they are joined with the reference report's own rule
 * (same daily network hash; a contact after a form submit on its page within 120 s, else a
 * visit to its page within 30 minutes; lines without a page: any visit of that network within
 * 30 minutes of its last line). Team traffic follows the reference too: a network that opened
 * a team host (the site's `staff_hosts`, or `--team-host`) on a UTC day is a team network that day.
 *
 * The log never stores IPs: its `n` is already a daily network hash. Dossier stores it as
 * `nh_aen_<n>` (sessions and events), and visitors are cookieless `cl_aen_<n>` (one per network
 * per day, the reference's notion of a person). The `aen` id prefix is fixed: imported rows
 * already carry it, and changing it would duplicate every session on the next rebuild.
 */

const DEVICE_CLASSES = new Set(['iphone', 'ipad', 'android', 'other']);
const TOKEN_RE = /^[a-z0-9]{6,12}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const FORM_WINDOW_S = 120;
const PAGE_WINDOW_S = 1800;

export type BeaconLine = {
  /** Stable id: hash of the exact line text. */
  id: string;
  /** Byte offset of the line's end in its file. */
  end: number;
  t: number;
  ts: string;
  k: string;
  d: Record<string, unknown>;
};

export type ImportState = {
  version: 1;
  visits: { offset: number; head: string };
  inbox: { offset: number; head: string };
  /** `<UTC day>|<n>` of every team network seen so far. */
  teamNets: string[];
};

export type ImportStats = {
  lines: number;
  newLines: number;
  badLines: number;
  sessions: number;
  rebuilt: number;
  serverEvents: number;
  serverAttached: number;
  qaSkipped: number;
  /** Tabs without a page view, left out. */
  viewless: number;
  /** Imported sessions removed by a full run because they are no longer imported. */
  removed: number;
  teamNets: number;
  messages: number;
  messagesNew: number;
  full: boolean;
};

export type ImportOptions = {
  /** Hosts only the team can open (default: the site's `staff_hosts`). */
  teamHosts?: string[];
  /** Ignore the saved state and rebuild everything (still idempotent). */
  full?: boolean;
  /** Called with progress lines. */
  log?: (msg: string) => void;
};

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** An IANA time zone name ("America/New_York", "UTC"), else null. */
const tzName = (v: unknown): string | null => (typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(v) && v.length <= 64 ? v : null);
/** Fingerprint of a file's first bytes (up to 1 KB, never more than the saved offset): a replaced file is re-read whole. */
const head = (text: string, offset: number) => sha(Buffer.from(text, 'utf8').subarray(0, Math.min(1024, offset)).toString('latin1'));

/** Parse JSON lines, oldest first. `end` = byte offset just past the line. */
export function parseLines(text: string): { lines: BeaconLine[]; bad: number } {
  const lines: BeaconLine[] = [];
  let bad = 0;
  let pos = 0;
  const total = Buffer.byteLength(text, 'utf8');
  for (const raw of text.split('\n')) {
    pos += Buffer.byteLength(raw, 'utf8') + 1;
    const l = raw.trim();
    if (!l) continue;
    let d: unknown;
    try {
      d = JSON.parse(l);
    } catch {
      bad++;
      continue;
    }
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      bad++;
      continue;
    }
    const o = d as Record<string, unknown>;
    const t = typeof o.ts === 'string' ? Date.parse(o.ts) : NaN;
    if (!Number.isFinite(t)) {
      bad++;
      continue;
    }
    lines.push({ id: sha(l).slice(0, 24), end: Math.min(pos, total), t, ts: new Date(t).toISOString(), k: String(o.k ?? o.kind ?? ''), d: o });
  }
  lines.sort((a, b) => a.t - b.t || a.end - b.end);
  return { lines, bad };
}

/** Reference path normalization: no query/hash, no trailing slash, lower case, 120 chars. */
export function normPath(p: unknown): string {
  if (typeof p !== 'string' || !p) return '(unknown)';
  let raw = p.split('?')[0]!.split('#')[0] || '/';
  if (raw.length > 1 && raw.endsWith('/')) raw = raw.replace(/\/+$/, '') || '/';
  return raw.slice(0, 120).toLowerCase();
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);
const teamKey = (l: BeaconLine) => (str(l.d.n) ? `${utcDay(l.t)}|${l.d.n}` : null);
export const netHashOf = (n: unknown) => (typeof n === 'string' && /^[A-Za-z0-9]{4,64}$/.test(n) ? `nh_aen_${n}` : null);
export const sidOf = (s: string) => `aen_${ID_RE.test(s) ? s : sha(s).slice(0, 32)}`;
export const vidOf = (n: string | null, s: string) => `cl_aen_${n && /^[A-Za-z0-9]{4,64}$/.test(n) ? n : sha(s).slice(0, 16)}`;

function isQaSession(lines: BeaconLine[]): boolean {
  return lines.some((l) => typeof l.d.q === 'string' && l.d.q.includes('qa-test'));
}

type SessionRef = { key: string; first: number; last: number; nets: Set<string>; submits: Array<[number, string]>; paths: Set<string> };

/**
 * Group lines into sessions and join the sessionless (server) lines, exactly as the reference
 * report does. Returns the session line lists (server lines included) and the unattached lines.
 */
export function planSessions(lines: BeaconLine[]) {
  const sessions = new Map<string, BeaconLine[]>();
  const orphans: BeaconLine[] = [];
  let qaSkipped = 0;
  for (const l of lines) {
    if (l.k === 'lookup' && l.d.d === 'qa-test') {
      qaSkipped++;
      continue;
    }
    const s = str(l.d.s);
    if (s) {
      const list = sessions.get(s);
      if (list) list.push(l);
      else sessions.set(s, [l]);
    } else orphans.push(l);
  }
  // QA probes are left out, and so are tabs that never reported a page view (only a leave,
  // vital or section line): the reference report never counts those as visits, and a Dossier
  // session always starts with a page load.
  let viewless = 0;
  for (const [s, list] of sessions) {
    if (isQaSession(list)) {
      qaSkipped += list.length;
      sessions.delete(s);
    } else if (!list.some((l) => l.k === 'view')) {
      viewless++;
      sessions.delete(s);
    }
  }
  const byNet = new Map<string, SessionRef[]>();
  for (const [key, evs] of sessions) {
    const ref: SessionRef = {
      key,
      first: evs[0]!.t,
      last: evs[evs.length - 1]!.t,
      nets: new Set(evs.map((e) => str(e.d.n)).filter((n): n is string => !!n)),
      submits: evs.filter((e) => e.k === 'form' && e.d.e === 'submit').map((e) => [e.t, normPath(e.d.p)] as [number, string]),
      paths: new Set(evs.filter((e) => e.k === 'view').map((e) => normPath(e.d.p))),
    };
    for (const n of ref.nets) {
      const list = byNet.get(n);
      if (list) list.push(ref);
      else byNet.set(n, [ref]);
    }
  }
  const join = (l: { t: number; n: unknown; page: unknown }, formLine: boolean): { key: string; rule: 'form' | 'page' } | null => {
    const cands = byNet.get(String(l.n ?? '')) ?? [];
    const p = l.page ? normPath(l.page) : null;
    const t = l.t / 1000;
    let best: [number, string, 'form' | 'page'] | null = null;
    if (formLine && p) {
      for (const c of cands)
        for (const [st, sp] of c.submits) {
          const s = st / 1000;
          if (sp === p && s - 5 <= t && t <= s + FORM_WINDOW_S && (!best || s > best[0])) best = [s, c.key, 'form'];
        }
      if (!best)
        for (const c of cands)
          if (c.paths.has(p) && c.first / 1000 - 60 <= t && t <= c.last / 1000 + PAGE_WINDOW_S && (!best || c.first / 1000 > best[0]))
            best = [c.first / 1000, c.key, 'page'];
    }
    if (!best && !p)
      for (const c of cands)
        if (c.first / 1000 - 60 <= t && t <= c.last / 1000 + PAGE_WINDOW_S && (!best || c.first / 1000 > best[0])) best = [c.first / 1000, c.key, 'page'];
    return best ? { key: best[1], rule: best[2] } : null;
  };
  const joinedBy = new Map<string, 'form' | 'page'>();
  const loose: BeaconLine[] = [];
  for (const l of orphans) {
    const j = join({ t: l.t, n: l.d.n, page: l.d.p ?? l.d.page }, l.k === 'contact');
    if (j) {
      sessions.get(j.key)!.push(l);
      joinedBy.set(l.id, j.rule);
    } else loose.push(l);
  }
  for (const list of sessions.values()) list.sort((a, b) => a.t - b.t || a.end - b.end);
  return { sessions, loose, joinedBy, qaSkipped, viewless, join };
}

/** `<UTC day>|n` of networks that opened a team host that day (reference `staff_networks`). */
export function teamNetworks(lines: BeaconLine[], teamHosts: string[]): Set<string> {
  const hosts = new Set(teamHosts.map((h) => h.toLowerCase()));
  const out = new Set<string>();
  for (const l of lines) {
    const key = teamKey(l);
    if (key && hosts.has(String(l.d.h ?? '').toLowerCase())) out.add(key);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// One session -> rows
// ---------------------------------------------------------------------------------------------

export type BuiltEvent = { ts: string; type: string; data: Record<string, unknown> | null; page: string | null; staff: boolean; netHash: string | null; source: 'browser' | 'server'; joinedBy: string | null; org: string | null; asn: number | null };
export type BuiltPage = { pvid: string; startedAt: string; updatedAt: string; page: string; summary: Record<string, unknown> };
export type BuiltSession = {
  sid: string;
  vid: string;
  startedAt: string;
  updatedAt: string;
  page: string;
  referrer: string | null;
  host: string | null;
  device: Record<string, unknown>;
  isMobile: boolean;
  geo: Record<string, unknown> | null;
  org: string | null;
  asn: number | null;
  isBot: boolean;
  staff: boolean;
  netHash: string | null;
  token: string | null;
  activeSeconds: number | null;
  sessionSeconds: number;
  maxScroll: number | null;
  pages: string[];
  sections: Array<{ key: string; seconds: number }> | null;
  loads: BuiltPage[];
  events: BuiltEvent[];
};

function clickEvent(l: BeaconLine, host: string | null, path: string, fallbackHost: string): { type: string; data: Record<string, unknown> } {
  const dest = String(l.d.d ?? '').trim();
  const label = str(l.d.l)?.trim().slice(0, 120) ?? null;
  const withLabel = (d: Record<string, unknown>) => (label ? { ...d, label } : d);
  const low = dest.toLowerCase();
  if (low.startsWith('tel:')) return { type: 'click_link', data: withLabel({ host: 'tel', path: dest.slice(4).slice(0, 300) }) };
  if (low.startsWith('mailto:')) return { type: 'click_link', data: withLabel({ host: 'mailto', path: dest.slice(7).slice(0, 300) }) };
  if (!dest || low === 'button') return { type: 'click_target', data: withLabel({}) };
  try {
    const u = new URL(dest, `https://${host || fallbackHost}${path.startsWith('/') ? path : '/'}`);
    if (u.protocol === 'http:' || u.protocol === 'https:') return { type: 'click_link', data: withLabel({ host: u.host, path: u.pathname.slice(0, 300) }) };
  } catch {
    /* fall through */
  }
  return { type: 'click_target', data: withLabel({ target: dest.slice(0, 120) }) };
}

const CHAT_MAP: Record<string, Record<string, unknown>> = {
  vmsg: { event: 'message', from: 'visitor' },
  omsg: { event: 'message', from: 'bot' },
};

/** Build the rows of one session from its lines (sorted). Pure: same lines, same rows. */
export function buildSession(key: string, lines: BeaconLine[], ctx: { teamNets: Set<string>; teamHosts: Set<string>; joinedBy: Map<string, string>; siteHost?: string }): BuiltSession {
  const views = lines.filter((l) => l.k === 'view');
  const firstLine = lines[0]!;
  const first = views[0] ?? firstLine;
  const n = str(first.d.n) ?? str(lines.find((l) => str(l.d.n))?.d.n);
  const sid = sidOf(key);
  const vid = vidOf(n, key);
  const host = str(first.d.h) ?? str(lines.find((l) => str(l.d.h))?.d.h);
  const isTeamLine = (l: BeaconLine) => {
    const k = teamKey(l);
    return l.d.staff === true || ctx.teamHosts.has(String(l.d.h ?? '').toLowerCase()) || (k !== null && ctx.teamNets.has(k));
  };
  const orgLine = lines.find((l) => str(l.k === 'lookup' ? l.d.norg : l.d.org));
  const org = orgLine ? (str(orgLine.k === 'lookup' ? orgLine.d.norg : orgLine.d.org) ?? '').slice(0, 120) : null;
  const asn = orgLine ? num(orgLine.d.asn) ?? (typeof orgLine.d.asn === 'string' && /^\d+$/.test(orgLine.d.asn) ? Number(orgLine.d.asn) : null) : null;
  const q = str(first.d.q);
  const params = new URLSearchParams((q ?? '').replace(/^\?/, ''));
  const tokenRaw = (params.get('o') ?? '').toLowerCase();
  const token = TOKEN_RE.test(tokenRaw) ? tokenRaw : null;
  const landingPath = str(first.d.p) ?? '/';
  const landing = (landingPath + (q ? (q.startsWith('?') ? q : `?${q}`) : '')).slice(0, 500);
  const ref = str(first.d.r);
  const referrer = ref ? (/^https?:\/\//i.test(ref) ? ref : ref === 'internal' ? null : `https://${ref}/`) : null;
  const w = num(first.d.w);
  const dv = str(first.d.dv) ?? 'desktop';
  const device: Record<string, unknown> = { type: dv, browser: str(first.d.browser) ?? 'Other', os: str(first.d.os) ?? 'Other' };
  if (w) device.viewport = Math.round(w);
  // Browser signals for the quality tiers (beacon since 2026-12-10): automation flag, the
  // browser's own time zone and touch support. Coarse values only.
  if (views.some((l) => l.d.wd === 1 || l.d.wd === true)) device.webdriver = true;
  const browserTz = tzName(first.d.tz);
  if (browserTz) device.tz = browserTz;
  if (first.d.tp === 0 || first.d.tp === 1) device.touch = first.d.tp === 1;
  // Coarse device class from the server's user agent parse (beacon since 2026-12-10): iphone,
  // ipad, android or other. The only proof that an iOS visit is an iPhone (the raw UA is not logged).
  const dc = str(first.d.dc);
  if (dc && DEVICE_CLASSES.has(dc)) device.class = dc;
  const networkTz = tzName(first.d.ntz);
  const geo =
    first.d.c || first.d.rg || first.d.city || networkTz
      ? { country: str(first.d.c), region: str(first.d.rg), city: str(first.d.city), ...(networkTz ? { tz: networkTz } : {}) }
      : null;

  // Page views and what belongs to each (timing, scroll, sections, vitals).
  type ViewAcc = {
    line: BeaconLine; pvid: string; path: string; active: number | null; scroll: number | null; sections: Map<string, [number, number]>;
    vitals: Record<string, number>; vitalsAt: number; updated: number;
    /** Real input events (cumulative per page view on each leave line), first input ms, focused ms. */
    inputs: number | null; firstInput: number | null; focused: number | null;
  };
  const accs: ViewAcc[] = views.map((v) => ({ line: v, pvid: `aen${v.id}`, path: normPath(v.d.p), active: null, scroll: null, sections: new Map(), vitals: {}, vitalsAt: 0, updated: v.t, inputs: null, firstInput: null, focused: null }));
  const viewFor = (l: BeaconLine): ViewAcc | null => {
    const p = l.d.p ? normPath(l.d.p) : null;
    let same: ViewAcc | null = null;
    let any: ViewAcc | null = null;
    for (const a of accs) {
      if (a.line.t > l.t) break;
      any = a;
      if (p && a.path === p) same = a;
    }
    return same ?? any ?? accs[0] ?? null;
  };
  let engagedMs: number | null = null;
  let maxScroll: number | null = null;
  const events: BuiltEvent[] = [];
  const ev = (l: BeaconLine, type: string, data: Record<string, unknown> | null, page: string | null, source: 'browser' | 'server' = 'browser') =>
    events.push({
      ts: l.ts,
      type,
      data,
      page,
      staff: isTeamLine(l),
      netHash: netHashOf(l.d.n),
      source,
      joinedBy: source === 'server' ? (ctx.joinedBy.get(l.id) ?? null) : null,
      org: str(l.k === 'lookup' ? l.d.norg : l.d.org)?.slice(0, 120) ?? null,
      asn: num(l.d.asn),
    });

  // Later views are in-app navigations: each is its own page view (the 0.4 tracker's shape).
  let current = landingPath;
  for (const l of lines) {
    const d = l.d;
    const p = str(d.p);
    const page = p ?? current;
    switch (l.k) {
      case 'view': {
        current = p ?? current;
        const acc = accs.find((a) => a.line === l)!;
        if (acc === accs[0]) ev(l, 'visit', { path: landing }, landing);
        else ev(l, 'pageview', { path: (p ?? '/').slice(0, 300), pvid: acc.pvid }, p);
        break;
      }
      case 'leave': {
        const ms = num(d.ms) ?? 0;
        engagedMs = (engagedMs ?? 0) + ms;
        const acc = viewFor(l);
        if (acc) {
          acc.active = (acc.active ?? 0) + ms / 1000;
          acc.updated = Math.max(acc.updated, l.t);
          const sc = num(d.sc);
          if (sc != null) acc.scroll = Math.max(acc.scroll ?? 0, Math.max(0, Math.min(100, Math.round(sc))));
          const inputs = num(d.in);
          if (inputs != null) acc.inputs = Math.max(acc.inputs ?? 0, inputs);
          const fi = num(d.fi);
          if (fi != null) acc.firstInput = Math.min(acc.firstInput ?? fi, fi);
          const fm = num(d.fm);
          if (fm != null) acc.focused = (acc.focused ?? 0) + fm;
        }
        const sc = num(d.sc);
        if (sc != null) maxScroll = Math.max(maxScroll ?? 0, Math.max(0, Math.min(100, Math.round(sc))));
        break;
      }
      case 'sect': {
        const acc = viewFor(l);
        if (!acc) break;
        String(d.sx ?? '')
          .split('|')
          .slice(0, 40)
          .forEach((x, i) => {
            const at = x.lastIndexOf('~');
            if (at < 0) return;
            const name = x.slice(0, at).trim().slice(0, 40) || '(unnamed)';
            const ms = Math.max(0, Math.floor(Number(x.slice(at + 1))));
            if (!Number.isFinite(ms)) return;
            const cur = acc.sections.get(name);
            acc.sections.set(name, cur ? [cur[0] + ms, Math.min(cur[1], i)] : [ms, i]);
          });
        acc.updated = Math.max(acc.updated, l.t);
        break;
      }
      case 'vital': {
        const acc = viewFor(l);
        const m = str(d.e)?.toUpperCase();
        const v = num(d.v);
        if (acc && m && v != null && ['LCP', 'INP', 'CLS', 'FCP', 'TTFB'].includes(m)) {
          acc.vitals[m.toLowerCase()] = v;
          acc.vitalsAt = Math.max(acc.vitalsAt, l.t);
        }
        break;
      }
      case 'click': {
        const c = clickEvent(l, str(d.h) ?? host, page, ctx.siteHost ?? 'site.invalid');
        if (num(d.in) != null) c.data = { ...(c.data ?? {}), inputs: num(d.in) };
        ev(l, c.type, c.data, page);
        break;
      }
      case 'chat': {
        const e = str(d.e) ?? '';
        const data: Record<string, unknown> = { ...(CHAT_MAP[e] ?? { event: e }) };
        if (num(d.ms) != null) data.ms = num(d.ms);
        if (str(d.l)) data.reason = str(d.l)!.slice(0, 80);
        ev(l, storedEventType('chat', data), data, page);
        break;
      }
      case 'form': {
        const e = str(d.e);
        if (e !== 'start' && e !== 'submit' && e !== 'invalid') break;
        const data: Record<string, unknown> = { form: (str(d.d) ?? 'form').slice(0, 60) };
        if (e === 'start' && num(d.ms) != null) data.engaged_ms = Math.round(num(d.ms)!);
        if (e === 'invalid' && str(d.l)) data.field = str(d.l)!.slice(0, 60);
        // Real input events on the page before this form event (beacon since 2026-12-10).
        if (num(d.in) != null) data.inputs = num(d.in);
        ev(l, `form_${e}`, data, page);
        break;
      }
      case 'error':
        ev(l, 'js_error', { message: (str(d.l) ?? '(no message)').slice(0, 300), ...(str(d.d) ? { source: str(d.d)!.slice(0, 200) } : {}) }, page);
        break;
      case 'nf': {
        const r = str(d.r);
        ev(l, 'not_found', r ? { path: page, referrer: r.slice(0, 120) } : { path: page }, page);
        break;
      }
      case 'scan': {
        const e = (str(d.e) ?? 'domain_searched').slice(0, 40);
        const data: Record<string, unknown> = { event: e };
        if (str(d.d)) data.domain = str(d.d)!.toLowerCase().slice(0, 253);
        ev(l, e === 'domain_searched' ? 'scan' : `scan_${e.replace(/[^a-z0-9_]/gi, '_')}`, data, page);
        break;
      }
      case 'lookup': {
        const data: Record<string, unknown> = {};
        if (str(d.d)) data.domain = str(d.d)!.toLowerCase().slice(0, 253);
        if (str(d.o)) data.outcome = str(d.o);
        if (str(d.st)) data.status = str(d.st);
        if (str(d.g)) data.grade = str(d.g);
        if (num(d.v) != null) data.score = num(d.v);
        if (str(d.org)) data.org = str(d.org)!.slice(0, 120);
        if (str(d.norg)) data.norg = str(d.norg)!.slice(0, 120);
        ev(l, 'lookup', data, p, 'server');
        break;
      }
      case 'contact':
        ev(l, 'contact', { topic: (str(d.e) ?? 'contact').slice(0, 40) }, p, 'server');
        break;
      default:
        break;
    }
  }
  for (const a of accs) {
    if (!Object.keys(a.vitals).length) continue;
    const at = new Date(a.vitalsAt).toISOString();
    events.push({ ts: at, type: 'web_vitals', data: { ...a.vitals, path: a.path }, page: a.line.d.p ? String(a.line.d.p) : a.path, staff: isTeamLine(a.line), netHash: netHashOf(a.line.d.n), source: 'browser', joinedBy: null, org: str(a.line.d.org), asn: num(a.line.d.asn) });
  }
  events.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

  const loads: BuiltPage[] = accs.map((a, i) => {
    const summary: Record<string, unknown> = { pages: [a.path] };
    if (a.active != null) summary.active_seconds = Math.round(a.active * 10) / 10;
    if (a.scroll != null) summary.max_scroll_pct = a.scroll;
    if (a.inputs != null) summary.inputs = a.inputs;
    if (a.firstInput != null) summary.first_input_ms = Math.round(a.firstInput);
    if (a.focused != null) summary.focused_seconds = Math.round(a.focused / 100) / 10;
    if (a.sections.size)
      summary.sections = [...a.sections.entries()].sort((x, y) => x[1][1] - y[1][1]).map(([key, [ms]]) => ({ key, seconds: Math.round(ms / 100) / 10 }));
    return { pvid: a.pvid, startedAt: a.line.ts, updatedAt: new Date(a.updated).toISOString(), page: i === 0 ? landing : (str(a.line.d.p) ?? '/').slice(0, 500), summary };
  });
  const sectionTotals = new Map<string, number>();
  for (const a of accs) for (const [k, [ms]] of a.sections) sectionTotals.set(k, (sectionTotals.get(k) ?? 0) + ms);
  const last = lines[lines.length - 1]!;
  return {
    sid,
    vid,
    startedAt: firstLine.ts,
    updatedAt: last.ts,
    page: landing,
    referrer,
    host,
    device,
    isMobile: dv !== 'desktop',
    geo,
    org,
    asn,
    isBot: first.d.bot === true,
    staff: lines.some(isTeamLine),
    netHash: netHashOf(n),
    token,
    activeSeconds: engagedMs == null ? null : Math.round(engagedMs / 1000),
    sessionSeconds: Math.round((last.t - firstLine.t) / 1000),
    maxScroll,
    pages: [...new Set(accs.map((a) => a.path))],
    sections: sectionTotals.size ? [...sectionTotals.entries()].map(([key, ms]) => ({ key, seconds: Math.round(ms / 100) / 10 })) : null,
    loads,
    events,
  };
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

async function writeSession(db: Db, siteId: string, s: BuiltSession, linkId: string | null): Promise<void> {
  await db.query(
    `INSERT INTO visitors (vid, display_name, first_user_agent, last_user_agent, first_referrer, last_referrer, cookieless, site_id, first_seen_at, last_seen_at)
     VALUES ($1, $2, NULL, NULL, $3, $3, true, $4, $5, $6)
     ON CONFLICT (vid) DO UPDATE SET first_seen_at = LEAST(visitors.first_seen_at, EXCLUDED.first_seen_at),
                                     last_seen_at = GREATEST(visitors.last_seen_at, EXCLUDED.last_seen_at)
     WHERE visitors.site_id = EXCLUDED.site_id`,
    [s.vid, makeDisplayName(s.vid), s.referrer, siteId, s.startedAt, s.updatedAt],
  );
  const cols = [
    s.sid, s.vid, s.startedAt, s.updatedAt, s.referrer, s.page, s.isMobile, s.geo ? JSON.stringify(s.geo) : null, JSON.stringify(s.device),
    s.isBot ? 90 : 0, s.isBot ? 'flagged as a bot by the beacon log' : '', s.isBot, siteId, s.staff, s.host, s.org, s.asn, s.netHash,
    linkId, s.token, s.activeSeconds, s.sessionSeconds, s.maxScroll, JSON.stringify(s.pages), s.sections ? JSON.stringify(s.sections) : null,
    s.events.length,
  ];
  const { rows } = await db.query(
    `INSERT INTO sessions (sid, vid, started_at, updated_at, referrer, page, is_mobile, geo, device, bot_score, bot_reasons, is_bot,
                           cookieless, site_id, staff, host, net_org, net_asn, net_hash, link_id, ref_tag, active_seconds, session_seconds,
                           max_scroll_pct, pages, sections, event_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12, true, $13, $14, $15, $16, $17::int, $18, $19, $20, $21::int, $22::int,
             $23::int, $24::jsonb, $25::jsonb, $26::int)
     ON CONFLICT (sid) DO UPDATE SET vid = EXCLUDED.vid, started_at = EXCLUDED.started_at, updated_at = EXCLUDED.updated_at,
       referrer = EXCLUDED.referrer, page = EXCLUDED.page, is_mobile = EXCLUDED.is_mobile, geo = EXCLUDED.geo, device = EXCLUDED.device,
       bot_score = EXCLUDED.bot_score, bot_reasons = EXCLUDED.bot_reasons, is_bot = EXCLUDED.is_bot, staff = EXCLUDED.staff,
       host = EXCLUDED.host, net_org = EXCLUDED.net_org, net_asn = EXCLUDED.net_asn, net_hash = EXCLUDED.net_hash,
       link_id = EXCLUDED.link_id, ref_tag = EXCLUDED.ref_tag, active_seconds = EXCLUDED.active_seconds,
       session_seconds = EXCLUDED.session_seconds, max_scroll_pct = EXCLUDED.max_scroll_pct, pages = EXCLUDED.pages,
       sections = EXCLUDED.sections, event_count = EXCLUDED.event_count
     WHERE sessions.site_id = EXCLUDED.site_id
     RETURNING sid`,
    cols,
  );
  if (!rows.length) throw new Error(`session ${s.sid} belongs to another site`);
  await db.query(`DELETE FROM session_pages WHERE sid = $1`, [s.sid]);
  for (const p of s.loads) {
    await db.query(
      `INSERT INTO session_pages (sid, pvid, seq, started_at, updated_at, page, summary, site_id) VALUES ($1, $2, 1, $3, $4, $5, $6::jsonb, $7)`,
      [s.sid, p.pvid, p.startedAt, p.updatedAt, p.page, JSON.stringify(p.summary), siteId],
    );
  }
  await db.query(`DELETE FROM events WHERE sid = $1`, [s.sid]);
  await insertEvents(db, siteId, s.sid, s.vid, s.events);
}

async function insertEvents(db: Db, siteId: string, sid: string | null, vid: string | null, events: BuiltEvent[]): Promise<void> {
  for (let i = 0; i < events.length; i += 200) {
    const chunk = events.slice(i, i + 200);
    const values: unknown[] = [];
    const rows = chunk.map((e) => {
      const b = values.length;
      values.push(sid, vid, e.ts, e.type, e.data ? JSON.stringify(e.data) : null, siteId, e.staff, e.page, e.netHash, e.source, e.joinedBy, e.org, e.asn);
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}::jsonb, $${b + 6}, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}, $${b + 11}, $${b + 12}, $${b + 13}::int)`;
    });
    await db.query(
      `INSERT INTO events (sid, vid, ts, type, data, site_id, staff, page, net_hash, source, joined_by, net_org, net_asn) VALUES ${rows.join(', ')}`,
      values,
    );
  }
}

/** Unattached server events are keyed by (site, ts, type, data): re-imports never add a second copy. */
async function writeLooseEvent(db: Db, siteId: string, e: BuiltEvent): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM events WHERE site_id = $1 AND source = 'server' AND ts = $2::timestamptz AND type = $3 AND data IS NOT DISTINCT FROM $4::jsonb LIMIT 1`,
    [siteId, e.ts, e.type, e.data ? JSON.stringify(e.data) : null],
  );
  if (rows.length) return false;
  await insertEvents(db, siteId, null, null, [e]);
  return true;
}

// ---------------------------------------------------------------------------------------------
// Inbox
// ---------------------------------------------------------------------------------------------

const clip = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const FIELD_KEYS = ['source', 'campaign', 'orgType', 'role', 'recipient', 'need'];

export function inboxMessage(e: Record<string, unknown>, sid: string | null, staff: boolean): MessageInput | null {
  const id = clip(e.id, 128);
  const t = typeof e.ts === 'string' ? Date.parse(e.ts) : NaN;
  if (!id || !Number.isFinite(t)) return null;
  const kind = e.kind === 'chat' ? 'chat' : 'form';
  const fields: Record<string, FieldValue> = {};
  for (const k of FIELD_KEYS) {
    const v = clip(e[k], MESSAGE_LIMITS.fieldValueChars);
    if (v) fields[k] = v;
  }
  if (e.form_data && typeof e.form_data === 'object' && !Array.isArray(e.form_data)) {
    for (const [k, v] of Object.entries(e.form_data as Record<string, unknown>)) {
      if (Object.keys(fields).length >= MESSAGE_LIMITS.fieldKeys) break;
      const key = k.slice(0, MESSAGE_LIMITS.fieldKeyChars);
      if (typeof v === 'string' && v.trim()) fields[key] = v.trim().slice(0, MESSAGE_LIMITS.fieldValueChars);
      else if (typeof v === 'number' || typeof v === 'boolean') fields[key] = v;
    }
  }
  const from = (['visitor', 'operator', 'bot', 'form'] as const).includes(e.from as MessageSender) ? (e.from as MessageSender) : kind === 'chat' ? 'visitor' : 'form';
  const delivery = (['sent', 'send_failed', 'not_sent'] as const).includes(e.delivery as Delivery) ? (e.delivery as Delivery) : null;
  return {
    externalId: id,
    kind,
    ts: new Date(t),
    thread: kind === 'chat' ? clip(e.cid, 128) : null,
    from,
    topic: clip(e.topic, MESSAGE_LIMITS.topicChars),
    topicLabel: clip(e.topicLabel, MESSAGE_LIMITS.topicLabelChars),
    subject: clip(e.subject, MESSAGE_LIMITS.subjectChars),
    name: clip(e.name, MESSAGE_LIMITS.nameChars),
    email: clip(e.email, MESSAGE_LIMITS.emailChars),
    org: clip(e.organization, MESSAGE_LIMITS.orgChars),
    phone: clip(e.phone, MESSAGE_LIMITS.phoneChars),
    fields: Object.keys(fields).length ? fields : null,
    body: clip(e.message, MESSAGE_LIMITS.bodyChars),
    page: clip(e.page, 500),
    delivery,
    provider: clip(e.provider, MESSAGE_LIMITS.providerChars),
    staff,
    sid,
    vid: null,
    ip: null,
    host: clip(e.h, 255),
    city: clip(e.city, 80),
    region: clip(e.rg, 80),
    country: clip(e.c, 8),
  };
}

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------

export function emptyState(): ImportState {
  return { version: 1, visits: { offset: 0, head: '' }, inbox: { offset: 0, head: '' }, teamNets: [] };
}

/**
 * Import (or continue importing) a beacon-log archive into `site`. Returns the next state to
 * save; the caller persists it only after this resolves, so a failed run is simply redone.
 */
export async function importBeaconLog(
  db: Db,
  site: Site,
  input: { visits: string; inbox?: string | null },
  prev: ImportState | null,
  opts: ImportOptions = {},
): Promise<{ state: ImportState; stats: ImportStats }> {
  // Refused before anything is read or written, so no offset advances past unimported lines.
  const inboxOff = input.inbox != null ? moduleOffMessage(site, 'inbox') : null;
  if (inboxOff) throw new Error(inboxOff);
  const log = opts.log ?? (() => {});
  const teamHosts = (opts.teamHosts ?? staffHosts(site.settings)).map((h) => h.toLowerCase());
  const state = prev && prev.version === 1 ? prev : emptyState();
  const visitsBytes = Buffer.byteLength(input.visits, 'utf8');
  const full =
    opts.full === true || !prev || state.visits.offset > visitsBytes || (state.visits.offset > 0 && state.visits.head !== head(input.visits, state.visits.offset));

  const { lines, bad } = parseLines(input.visits);
  const fresh = full ? lines : lines.filter((l) => l.end > state.visits.offset);
  const teamNets = teamNetworks(lines, teamHosts);
  const newTeam = full ? [...teamNets] : [...teamNets].filter((k) => !state.teamNets.includes(k));
  const plan = planSessions(lines);
  // Relative click targets on lines without a host resolve against the site's first exact host.
  const siteHost = site.hosts.find((h) => !h.includes('*')) ?? undefined;
  const ctx = { teamNets, teamHosts: new Set(teamHosts), joinedBy: plan.joinedBy as Map<string, string>, siteHost };

  // Sessions to rebuild: those with a new line (a joined server line counts for its session) and
  // those with a line on a network that just became a team network.
  const lineSession = new Map<string, string>();
  for (const [key, list] of plan.sessions) for (const l of list) lineSession.set(l.id, key);
  const touched = new Set<string>();
  for (const l of fresh) {
    const key = lineSession.get(l.id);
    if (key) touched.add(key);
  }
  if (newTeam.length) {
    const nets = new Set(newTeam);
    for (const [key, list] of plan.sessions) if (list.some((l) => nets.has(teamKey(l) ?? ''))) touched.add(key);
  }

  // Team networks, recorded the way the collector records them (by day and network hash).
  for (const k of newTeam) {
    const [day, n] = k.split('|');
    const hash = netHashOf(n);
    if (hash) await db.query(`INSERT INTO team_networks (day, net_hash, source) VALUES ($1::date, $2, 'beacon-log-import') ON CONFLICT (day, net_hash) DO NOTHING`, [day, hash]);
  }

  let rebuilt = 0;
  let serverAttached = 0;
  for (const key of touched) {
    const list = plan.sessions.get(key)!;
    const built = buildSession(key, list, ctx);
    const linkId = built.token ? await resolveLinkId(db, site.id, built.token) : null;
    // A server line that was stored unattached before its session existed: drop that copy.
    for (const e of built.events)
      if (e.source === 'server')
        await db.query(`DELETE FROM events WHERE site_id = $1 AND sid IS NULL AND source = 'server' AND ts = $2::timestamptz AND type = $3`, [site.id, e.ts, e.type]);
    await writeSession(db, site.id, built, linkId);
    serverAttached += built.events.filter((e) => e.source === 'server').length;
    if (++rebuilt % 500 === 0) log(`  ${rebuilt}/${touched.size} sessions`);
  }

  // A full run also removes imported sessions the current rules no longer produce.
  let removed = 0;
  if (full) {
    const keep = [...plan.sessions.keys()].map(sidOf);
    const { rows } = await db.query(
      `DELETE FROM sessions WHERE site_id = $1 AND sid LIKE 'aen\\_%' AND NOT (sid = ANY($2::text[])) RETURNING sid`,
      [site.id, keep],
    );
    removed = rows.length;
  }

  let serverEvents = 0;
  const freshIds = new Set(fresh.map((l) => l.id));
  for (const l of plan.loose) {
    if (!freshIds.has(l.id) || (l.k !== 'lookup' && l.k !== 'contact')) continue;
    const b = buildSession(`loose-${l.id}`, [l], ctx).events.find((e) => e.source === 'server');
    if (b && (await writeLooseEvent(db, site.id, b))) serverEvents++;
  }

  // Inbox.
  let messages = 0;
  let messagesNew = 0;
  const inboxState = { offset: 0, head: '' };
  if (input.inbox != null) {
    const text = input.inbox;
    const bytes = Buffer.byteLength(text, 'utf8');
    const inboxFull = full || state.inbox.offset > bytes || (state.inbox.offset > 0 && state.inbox.head !== head(text, state.inbox.offset));
    let pos = 0;
    for (const raw of text.split('\n')) {
      pos += Buffer.byteLength(raw, 'utf8') + 1;
      if (!raw.trim() || (!inboxFull && pos <= state.inbox.offset)) continue;
      let e: Record<string, unknown>;
      try {
        e = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!e || typeof e !== 'object') continue;
      const t = typeof e.ts === 'string' ? Date.parse(e.ts) : NaN;
      if (!Number.isFinite(t)) continue;
      const cid = str(e.cid);
      let key: string | null = null;
      if (e.kind === 'chat' && cid && plan.sessions.has(cid)) key = cid;
      else if (str(e.n)) key = plan.join({ t, n: e.n, page: e.page ?? e.p }, true)?.key ?? null;
      const tk = str(e.n) ? `${utcDay(t)}|${e.n}` : null;
      const staff = e.staff === true || teamHosts.includes(String(e.h ?? '').toLowerCase()) || (tk !== null && teamNets.has(tk));
      const m = inboxMessage(e, key ? sidOf(key) : null, staff);
      if (!m) continue;
      messages++;
      const res = await storeMessage(db, site, m, { quiet: true });
      if (!res.duplicate) messagesNew++;
    }
    inboxState.offset = bytes;
    inboxState.head = head(text, bytes);
  }

  return {
    state: {
      version: 1,
      visits: { offset: visitsBytes, head: head(input.visits, visitsBytes) },
      inbox: input.inbox != null ? inboxState : state.inbox,
      teamNets: [...teamNets].sort(),
    },
    stats: {
      lines: lines.length,
      newLines: fresh.length,
      badLines: bad,
      sessions: plan.sessions.size,
      rebuilt,
      serverEvents,
      serverAttached,
      qaSkipped: plan.qaSkipped,
      viewless: plan.viewless,
      removed,
      teamNets: teamNets.size,
      messages,
      messagesNew,
      full,
    },
  };
}
