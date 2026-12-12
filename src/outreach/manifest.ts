import { basename, extname } from "node:path";

const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "outlook.com", "hotmail.com", "live.com", "aol.com", "icloud.com",
  "me.com", "msn.com", "comcast.net", "verizon.net", "optonline.net", "protonmail.com", "proton.me",
]);
const PLACE_SUFFIX = new Set("township twp borough boro town city village of the".split(" "));
export const SCHOOL_WORDS = new Set("school schools district sd boe education regional charter vocational technical k12 academy high elementary public".split(" "));
export const TOWN_WORDS = new Set("township twp borough boro town city village municipal municipality county police fire library authority government".split(" "));
const LEGAL_WORDS = "inc llc llp pc pa co corp corporation company ltd group and the of board dist net network consolidated services communications";
const GENERIC = new Set([...SCHOOL_WORDS, ...TOWN_WORDS, ...LEGAL_WORDS.split(" ")]);
const SCHOOL_SEGMENT = new Set("school schools district sd boe education charter academy".split(" "));
const TRUE = new Set(["1", "y", "yes", "true", "x", "booked"]);
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b/gi;

export const words = (s: string | null | undefined): string[] => s?.toLowerCase().replaceAll("&", " and ").match(/[a-z0-9]+/g) ?? [];
export const placeKey = (s: string | null | undefined) => words(s).filter(w => !PLACE_SUFFIX.has(w)).join(" ");
export const orgCore = (s: string) => words(s).filter(w => !GENERIC.has(w)).join(" ");

export function orgPlaces(org: string): Set<string> {
  if (words(org).includes("county")) return new Set();
  return new Set([org, ...org.split("-")].map(orgCore).filter(Boolean));
}

export type Segment = "school" | "town" | "business";

/** Arm-name prefixes that decide a prospect's segment before its organization name, checked in order. */
export type ArmSegments = ReadonlyArray<readonly [prefix: string, segment: Segment]>;

/** Parse `PREFIX:segment` pairs (comma separated), e.g. `K12:school,TOWN:town`. Invalid pairs are dropped. */
export function parseArmSegments(value: string | null | undefined): ArmSegments {
  const out: Array<[string, Segment]> = [];
  for (const pair of (value ?? "").split(",")) {
    const [prefix = "", segment = ""] = pair.split(":").map(x => x.trim());
    const seg = segment.toLowerCase();
    if (prefix && (seg === "school" || seg === "town" || seg === "business")) out.push([prefix.toUpperCase(), seg]);
  }
  return out;
}

/** A prospect's segment: the first matching arm prefix, else words in the organization name. */
export function inferSegment(arm = "", org = "", armSegments: ArmSegments = []): Segment {
  const a = arm.toUpperCase();
  for (const [prefix, segment] of armSegments) if (a.startsWith(prefix)) return segment;
  const w = words(org);
  if (w.some(x => SCHOOL_SEGMENT.has(x))) return "school";
  if (w.some(x => TOWN_WORDS.has(x))) return "town";
  return "business";
}

export function domainOf(email: string | undefined): string {
  const e = (email ?? "").trim().toLowerCase();
  const at = e.lastIndexOf("@");
  return at < 0 ? "" : e.slice(at + 1);
}

export const splitList = (s = "") => s.split(/[;,\s]+/).filter(Boolean);
export const notesDomains = (s = "") => s.toLowerCase().match(DOMAIN_RE) ?? [];
/** A domain that can identify a prospect: not empty, not free mail, not one of the sender's own domains. */
export const allowedDomain = (d: string, own?: ReadonlySet<string>) => Boolean(d) && !FREEMAIL.has(d) && !own?.has(d);
export const isChecked = (s = "") => TRUE.has(s.toLowerCase());

const easternOffset = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", timeZoneName: "longOffset",
});
const easternDateFormatter = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short" });
export const easternDate = (t: Date) => easternDateFormatter.format(t);
export const iso = (t: Date | null) => t ? t.toISOString().replace(/\.\d{3}Z$/, "Z") : null;

function offsetAt(t: number): number {
  const zone = easternOffset.formatToParts(t).find(p => p.type === "timeZoneName")?.value;
  const m = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(zone ?? "");
  return m ? (m[1] === "-" ? -1 : 1) * (+m[2]! * 3600 + +m[3]! * 60 + +(m[4] ?? 0)) * 1000 : 0;
}

const DAY_MS = 86_400_000;

function easternWallTime(wall: number): Date {
  // Try the earlier offset first. Python zoneinfo uses fold=0 for repeated times
  // and the pre-transition offset for wall times skipped by spring-forward.
  const earlier = wall - offsetAt(wall - DAY_MS);
  const later = wall - offsetAt(wall + DAY_MS);
  if (earlier + offsetAt(earlier) === wall || later + offsetAt(later) !== wall) return new Date(earlier);
  return new Date(later);
}

const ISO_DATE_TIME = /^(\d{4})-?(\d\d)-?(\d\d)(?:.([0-9]{2})(?::?([0-9]{2}))?(?::?([0-9]{2}))?(?:[.,]([0-9]+))?(?:(Z)|([+-])(\d\d)(?::?(\d\d))?(?::?(\d\d))?(?:[.,](\d+))?)?)?$/;

function parseSendTime(s: string): Date | null {
  const m = ISO_DATE_TIME.exec(s);
  if (!m) return null;
  const [, y, mo, d, h = "0", min = "0", sec = "0", fraction = "", z, sign, oh = "0", om = "0", os = "0", of = ""] = m;
  const date = new Date(0);
  date.setUTCFullYear(+y!, +mo! - 1, +d!);
  date.setUTCHours(+h, +min, +sec, +(fraction + "000").slice(0, 3));
  if (+y! === 0 || date.getUTCDate() !== +d! || date.getUTCMonth() !== +mo! - 1 || +h >= 24 || +min >= 60 || +sec >= 60) return null;
  const wall = date.getTime();
  if (z) return date;
  if (!sign) return easternWallTime(wall);
  const offset = (+oh * 3600 + +om * 60 + +os) * 1000 + +(of + "000").slice(0, 3);
  return offset >= DAY_MS ? null : new Date(wall - (sign === "-" ? -offset : offset));
}

/** Parse an explicit send timestamp or fall back to the manifest's Eastern send window. */
export function parseWhen(sentAt?: string | null, manifestDate?: string | null, window?: string | null): Date | null {
  const explicit = sentAt ? parseSendTime(sentAt.trim()) : null;
  if (explicit || !manifestDate) return explicit;
  const hm = /^(\d{1,2}):(\d{2})/.exec(window?.trim() ?? "");
  const hour = hm ? hm[1]!.padStart(2, "0") : "09";
  const fallback = parseSendTime(`${manifestDate}T${hour}:${hm?.[2] ?? "00"}`);
  if (!fallback) throw new RangeError(`Invalid manifest send window for ${manifestDate}`);
  return fallback;
}

export type CsvRow = Record<string, string>;

export interface Manifest {
  stem: string;
  date: string | null;
  rows: CsvRow[];
}

/** Read CSV text with BOM, quoted fields, escaped quotes, and embedded line breaks. */
export function readCsv(text: string): { headers: string[]; rows: CsvRow[] } {
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let started = false;
  for (let i = text.startsWith("\uFEFF") ? 1 : 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && !started) {
      quoted = true;
      started = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
      started = false;
    } else if (c === "\r" || c === "\n") {
      if (started || row.length) records.push([...row, field]);
      if (c === "\r" && text[i + 1] === "\n") i++;
      row = [];
      field = "";
      started = false;
    } else {
      field += c;
      started = true;
    }
  }
  if (started || row.length) records.push([...row, field]);
  const [headers = [], ...data] = records;
  return { headers, rows: data.map(values => Object.fromEntries(headers.map((h, i) => [h, values[i] ?? ""]))) };
}

export const normHeader = (s: string) => s.trim().toLowerCase().replace(/[\s_-]+/g, "");

const MANIFEST_ALIASES: Record<string, string> = {
  sendorder: "send_order", sendwindowet: "send_window_et", sendwindow: "send_window_et",
  sendermailbox: "sender_mailbox", sender: "sender_mailbox", arm: "arm", sourceref: "source_ref",
  orgname: "org_name", org: "org_name", organization: "org_name", organisation: "org_name", county: "county",
  contactname: "contact_name", name: "contact_name", fullname: "contact_name", contacttitle: "contact_title",
  title: "contact_title", jobtitle: "contact_title", contactemail: "contact_email", email: "contact_email",
  emailaddress: "contact_email", ccemails: "cc_emails", cc: "cc_emails", sentat: "sent_at", bounced: "bounced",
  replied: "replied", replytype: "reply_type", callbooked: "call_booked", notes: "notes", town: "town",
  towns: "towns", website: "website", domains: "domains",
};

/** Derive the manifest id and planned date from the source filename. */
export function parseManifest(filename: string, csv: string): Manifest {
  const stem = basename(filename, extname(filename));
  const date = /^\d{4}-\d{2}-\d{2}/.exec(stem)?.[0] ?? null;
  const { rows } = readCsv(csv);
  return {
    stem, date,
    rows: rows.map(row => {
      const entries = Object.entries(row).map(([k, v]) => [k.trim().toLowerCase(), v.trim()] as const);
      const result = Object.fromEntries(entries);
      for (const [k, v] of entries) {
        const canonical = Object.hasOwn(MANIFEST_ALIASES, normHeader(k)) ? MANIFEST_ALIASES[normHeader(k)] : undefined;
        if (canonical && !Object.hasOwn(result, canonical)) result[canonical] = v;
      }
      return result;
    }),
  };
}

export function manifestLocation(row: CsvRow): { county: string; towns: string[] } {
  const raw = row.county ?? "";
  const slash = raw.indexOf("/");
  const county = slash < 0 ? raw : raw.slice(0, slash);
  const towns = [...(row.towns || row.town || "").split(/[;,]/), slash < 0 ? "" : raw.slice(slash + 1)];
  return { county: county.trim(), towns: towns.map(t => t.trim()).filter(Boolean) };
}
