/** One site's visit-log event, in the reference engine's field format. */
export interface OutreachEvent {
  /** ISO 8601 event timestamp. */
  ts?: string | null;
  /** Event kind (view, nf, lookup, scan, contact, form, chat, etc.). */
  k?: string | null;
  /** Page path and landing query. */
  p?: string | null;
  q?: string | null;
  /** Session id. Server events can omit it. */
  s?: string | null;
  /** UTC-day network hash. This is never a raw IP address. */
  n?: string | null;
  /** Visitor network organization, except on lookup events where it describes the scanned target. */
  org?: string | null;
  /** Visitor network organization on lookup events. */
  norg?: string | null;
  asn?: string | number | null;
  city?: string | null;
  /** Region and country codes. */
  rg?: string | null;
  c?: string | null;
  /** Site hostname. */
  h?: string | null;
  staff?: boolean;
  bot?: boolean;
  /** Event detail, for example submit, start or vmsg. */
  e?: string | null;
  /** Scanned domain on lookup and scan events. */
  d?: string | null;
  /** Optional pre-parsed timestamp (Date or milliseconds since epoch). */
  _t?: Date | number | null;
  [key: string]: unknown;
}

export function eventTime(e: OutreachEvent): number {
  if (e._t instanceof Date) return e._t.getTime();
  if (typeof e._t === "number") return e._t;
  return e.ts ? Date.parse(e.ts) : NaN;
}

export function utcDay(ts: Date | number | string | null | undefined): string {
  if (typeof ts === "string" && /^\d{4}-\d{2}-\d{2}T.*Z$/.test(ts)) return ts.slice(0, 10);
  const date = new Date(ts || 0);
  return ts && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : String(ts || "").slice(0, 10);
}

const defaultStaffHosts = ["demosite.aen.tech"];
const staffKey = (e: OutreachEvent) => `${utcDay(e._t ?? e.ts)}:${e.n}`;

/** Keys encode the UTC date and network hash, so a hash never excludes another day. */
export type StaffNetworks = ReadonlySet<string>;

export function staffNetworks(events: readonly OutreachEvent[], hosts: readonly string[] = defaultStaffHosts): StaffNetworks {
  const staffHosts = new Set(hosts.map(h => h.trim().toLowerCase()).filter(Boolean));
  const networks = new Set<string>();
  for (const e of events) {
    if (e.n && staffHosts.has(e.h?.toLowerCase() ?? "")) networks.add(staffKey(e));
  }
  return networks;
}

export function isStaff(e: OutreachEvent, networks?: StaffNetworks): boolean {
  return e.staff === true || Boolean(networks?.size && e.n && networks.has(staffKey(e)));
}

export const visitorOrg = (e: OutreachEvent) => e.k === "lookup" ? e.norg : e.org;
const normalizedPath = (p: string | null | undefined) => p ? (p.split("?")[0]!.replace(/\/+$/, "") || "/") : null;
const scanDomain = (e: OutreachEvent) => (e.d ?? "").toLowerCase();

const JOIN_ANCHOR_MS = 120_000;
const JOIN_PAGE_MS = 1_800_000;
const JOIN_SKEW_MS = 5_000;

type SessionEvents = Record<string, OutreachEvent[]>;
export type JoinedEvents = [sessions: SessionEvents, attached: SessionEvents, orphans: OutreachEvent[]];
export type OutreachUnit = [id: string, events: OutreachEvent[]];

interface Activity {
  sid: string;
  time: number;
  start: number;
}

interface NetworkActivities {
  views: Map<string, Activity[]>;
  scans: Map<string, Activity[]>;
  forms: Map<string, Activity[]>;
  anyForm: Activity[];
}

function insert<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function closest(list: Activity[] | undefined, time: number, maxBefore: number, maxAfter: number): string | undefined {
  if (!list?.length) return undefined;
  let left = 0;
  let right = list.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (list[mid]!.time < time) left = mid + 1;
    else right = mid;
  }
  let distance = Infinity;
  let best: string | undefined;
  for (const step of [-1, 1]) {
    for (let i = step < 0 ? left - 1 : left; i >= 0 && i < list.length; i += step) {
      const a = list[i]!;
      const gap = Math.abs(a.time - time);
      if (gap > distance || gap > (step < 0 ? maxBefore : maxAfter)) break;
      if (a.start > time) continue;
      if (gap < distance || best === undefined || a.sid < best) {
        distance = gap;
        best = a.sid;
      }
    }
  }
  return best;
}

function partitionEvents(events: readonly OutreachEvent[], staffNets?: StaffNetworks) {
  const sessions = new Map<string, OutreachEvent[]>();
  const loose: OutreachEvent[] = [];
  const networks = new Map<string, NetworkActivities>();
  for (const e of events) {
    if (e.bot || isStaff(e, staffNets)) continue;
    if (e.s) insert(sessions, e.s, e);
    else {
      loose.push(e);
      if (e.n && !networks.has(e.n)) {
        networks.set(e.n, { views: new Map(), scans: new Map(), forms: new Map(), anyForm: [] });
      }
    }
  }
  const attached = new Map<string, OutreachEvent[]>();
  if (!networks.size) return { sessions, attached, orphans: loose };

  for (const [sid, evs] of sessions) {
    if (!evs.some(e => e.n && networks.has(e.n))) continue;
    const times = evs.map(eventTime);
    let start = Infinity;
    for (const time of times) if (time < start) start = time;
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i]!;
      const net = e.n ? networks.get(e.n) : undefined;
      const time = times[i]!;
      if (!net || !Number.isFinite(time)) continue;
      const activity = { sid, time, start };
      const page = normalizedPath(e.p);
      if (e.k === "view" && page) insert(net.views, page, activity);
      if (e.k === "scan") insert(net.scans, scanDomain(e), activity);
      if (e.k === "form" && e.e === "submit") {
        net.anyForm.push(activity);
        if (page) insert(net.forms, page, activity);
      }
    }
  }

  for (const net of networks.values()) {
    for (const list of [net.anyForm, ...net.views.values(), ...net.scans.values(), ...net.forms.values()]) {
      list.sort((a, b) => a.time - b.time);
    }
  }
  const orphans: OutreachEvent[] = [];
  for (const e of loose) {
    const time = eventTime(e);
    const network = e.n ? networks.get(e.n) : undefined;
    if (!Number.isFinite(time) || !network) {
      orphans.push(e);
      continue;
    }
    const lookup = e.k === "lookup";
    const page = lookup ? "/scan" : normalizedPath(e.p);
    const anchors = lookup ? network.scans.get(scanDomain(e)) : page ? network.forms.get(page) : network.anyForm;
    const sid = closest(anchors, time, JOIN_ANCHOR_MS, JOIN_SKEW_MS)
      ?? (page ? closest(network.views.get(page), time, JOIN_PAGE_MS, 0) : undefined);
    if (sid === undefined) orphans.push(e);
    else insert(attached, sid, e);
  }
  return { sessions, attached, orphans };
}

/** Join each server event once, by network and nearest eligible anchor or prior page view. */
export function joinServerEvents(events: readonly OutreachEvent[], staffNets?: StaffNetworks): JoinedEvents {
  const { sessions, attached, orphans } = partitionEvents(events, staffNets);
  return [Object.fromEntries(sessions), Object.fromEntries(attached), orphans];
}

/** Browser sessions and their attached lines, followed by orphan server-event groups. */
export function units(events: readonly OutreachEvent[], staffNets?: StaffNetworks): OutreachUnit[] {
  const { sessions, attached, orphans } = partitionEvents(events, staffNets);
  const result: OutreachUnit[] = [];
  for (const [sid, evs] of sessions) {
    const extra = attached.get(sid);
    result.push(["s:" + sid, extra ? evs.concat(extra) : evs]);
  }
  const grouped = new Map<string | OutreachEvent, OutreachEvent[]>();
  for (const e of orphans) insert(grouped, e.n || e, e);
  let anonymous = 0;
  const keys = new Set(orphans.map(e => e.n).filter(Boolean));
  for (const [key, evs] of grouped) {
    if (typeof key === "string") result.push(["n:" + key, evs]);
    else {
      let id: string;
      do id = `anonymous:${++anonymous}`; while (keys.has(id));
      result.push(["n:" + id, evs]);
    }
  }
  return result;
}
