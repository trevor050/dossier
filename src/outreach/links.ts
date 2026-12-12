import { createHmac } from "node:crypto";
import {
  easternDate, inferSegment, iso, manifestLocation, normHeader, notesDomains, parseWhen, readCsv, splitList,
} from "./manifest.js";
import type { ArmSegments, CsvRow, Manifest } from "./manifest.js";

export interface OutreachEntry {
  name?: string;
  org?: string;
  email?: string;
  title?: string;
  campaign?: string;
  arm?: string;
  segment?: string;
  sender?: string;
  county?: string;
  towns?: string[];
  cc?: string[];
  domains?: string[];
  manifest?: string;
  sent?: string;
  sent_at?: string;
  planned_at?: string;
  [key: string]: unknown;
}

export type OutreachMap = Record<string, OutreachEntry>;

export const TOKEN_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
type Secret = string | Uint8Array;

/** Legacy Crockford base32 encoding of the first 40 bits of HMAC-SHA256. */
export function makeToken(secret: Secret, email: string, campaign: string, attempt = 0): string {
  const key = `${email.trim().toLowerCase()}|${campaign.trim()}${attempt ? `|${attempt}` : ""}`;
  const bits = createHmac("sha256", secret).update(key).digest().readUIntBE(0, 5);
  let token = "";
  for (let i = 7; i >= 0; i--) token += TOKEN_ALPHABET[Math.floor(bits / 32 ** i) % 32];
  return token;
}

const ownerKey = (email = "", campaign = "") => JSON.stringify([email.trim().toLowerCase(), campaign.trim()]);

export function assignToken(secret: Secret, email: string, campaign: string, outreach: OutreachMap): [string, number] {
  const owner = ownerKey(email, campaign);
  for (let attempt = 0; attempt < 50; attempt++) {
    const token = makeToken(secret, email, campaign, attempt);
    const existing = outreach[token];
    if (!existing || ownerKey(existing.email, existing.campaign) === owner) return [token, attempt];
  }
  throw new Error("Could not find a free outreach token after 50 attempts");
}

export function tokenOf(query: string): string | undefined {
  return /(?:^|[?&])o=([0-9a-z]{4,32})(?:&|$)/.exec(query.toLowerCase())?.[1];
}

export function buildLink(base: string, page: string, token: string, campaign: string, utm = true): string {
  const path = page.startsWith("/") ? page : "/" + page;
  const q = new URLSearchParams([["o", token]]);
  if (utm) {
    q.set("utm_source", "email");
    q.set("utm_medium", "outreach");
    if (campaign) q.set("utm_campaign", campaign);
  }
  // Python urlencode leaves '~' unescaped and escapes '*'.
  const query = q.toString().replaceAll("%7E", "~").replaceAll("*", "%2A");
  return `${base.replace(/\/+$/, "")}${path}?${query}`;
}

const ALIASES = {
  name: ["name", "fullname", "contact", "contactname", "prospect", "person"],
  first: ["first", "firstname", "givenname", "fname"],
  last: ["last", "lastname", "surname", "familyname", "lname"],
  email: ["email", "emailaddress", "e-mail", "mail", "workemail"],
  org: ["org", "organization", "organisation", "company", "account", "district", "school", "town", "municipality", "agency", "entity", "companyname", "orgname"],
  title: ["title", "jobtitle", "role", "position"],
  segment: ["segment", "type", "orgtype", "vertical", "sector"],
  campaign: ["campaign", "campaignname", "sequence"],
};
type Field = keyof typeof ALIASES;

export function mapColumns(headers: readonly string[]): Partial<Record<Field, string>> {
  const names = new Map(headers.map(h => [normHeader(h), h]));
  const found: Partial<Record<Field, string>> = {};
  for (const field of Object.keys(ALIASES) as Field[]) {
    for (const alias of ALIASES[field]) {
      const source = names.get(normHeader(alias));
      if (source !== undefined) {
        found[field] = source;
        break;
      }
    }
  }
  return found;
}

const SEGMENT_WORDS = {
  school: ["school", "k12", "k-12", "district", "education", "edu", "boe"],
  town: ["town", "township", "municipal", "municipality", "borough", "city", "county", "government", "gov", "public agency", "agency", "village", "jif"],
  business: ["business", "company", "smb", "commercial", "private", "corp"],
};

export function normalizeSegment(value: string): string {
  const v = value.trim().toLowerCase();
  if (Object.hasOwn(SEGMENT_WORDS, v)) return v;
  return Object.entries(SEGMENT_WORDS).find(([, words]) => words.some(w => v.includes(w)))?.[0] ?? v;
}

interface ImportOptions {
  secret: Secret;
  outreach?: OutreachMap;
  campaign?: string;
  /** Site origin the links point at, e.g. `https://www.example.com`. */
  base: string;
  utm?: boolean;
}

interface ManifestImportOptions extends ImportOptions {
  /** Landing page for every row; otherwise the first `armPages` prefix match, else `/`. */
  page?: string;
  /** Landing page by arm-name prefix, checked in order, e.g. `[["K12", "/k12-offer"]]`. */
  armPages?: ReadonlyArray<readonly [prefix: string, page: string]>;
  armSegments?: ArmSegments;
  /** The sender's own domains, never recorded as a prospect domain. */
  ownDomains?: Iterable<string>;
}

interface ImportStats {
  rows: number;
  new: number;
  updated: number;
  unchanged: number;
  skipped: number;
}

function setEntry(outreach: OutreachMap, token: string, old: OutreachEntry | undefined, entry: OutreachEntry, stats: ImportStats) {
  if (!old) stats.new++;
  else if (Object.keys(entry).every(k => {
    const v = entry[k];
    const prev = old[k];
    return v === prev || (Array.isArray(v) && Array.isArray(prev) && v.length === prev.length && v.every((x, i) => x === prev[i]));
  })) stats.unchanged++;
  else stats.updated++;
  outreach[token] = entry;
}

const emptyStats = (): ImportStats => ({ rows: 0, new: 0, updated: 0, unchanged: 0, skipped: 0 });

/** Merge manifest contacts into an outreach map and produce their link columns. */
export function importManifest(manifests: readonly Manifest[], options: ManifestImportOptions) {
  const own = new Set([...(options.ownDomains ?? [])].map(d => d.toLowerCase()));
  const outreach = { ...options.outreach };
  const stats = emptyStats();
  const rows: CsvRow[] = [];
  for (const manifest of manifests) {
    for (const row of manifest.rows) {
      stats.rows++;
      const email = row.contact_email ?? "";
      const arm = row.arm ?? "";
      const campaign = options.campaign || arm;
      if (!email.includes("@") || !campaign) {
        stats.skipped++;
        rows.push({ ...row, token: "", link: "" });
        continue;
      }
      const [token] = assignToken(options.secret, email, campaign, outreach);
      const upper = arm.toUpperCase();
      const page = options.page || options.armPages?.find(([prefix]) => upper.startsWith(prefix.toUpperCase()))?.[1] || "/";
      rows.push({ ...row, token, link: buildLink(options.base, page, token, campaign, options.utm ?? false) });

      const sent = parseWhen(row.sent_at);
      const planned = parseWhen("", manifest.date, row.send_window_et);
      const { county, towns } = manifestLocation(row);
      const entry: OutreachEntry = {
        name: row.contact_name ?? "", org: row.org_name ?? "", email,
        title: row.contact_title ?? "", campaign, arm, segment: inferSegment(arm, row.org_name, options.armSegments),
        sender: row.sender_mailbox ?? "", county, towns,
        cc: splitList(row.cc_emails).filter(c => c.includes("@")),
        domains: [...new Set(notesDomains(row.notes).filter(d => !own.has(d)))].sort(),
        manifest: manifest.stem, sent_at: iso(sent) ?? "", planned_at: iso(planned) ?? "",
        sent: sent ? easternDate(sent) : "",
      };
      const old = outreach[token];
      const merged = { ...old };
      for (const [k, v] of Object.entries(entry)) {
        if ((Array.isArray(v) ? v.length : v) || !Object.hasOwn(merged, k)) merged[k] = v;
      }
      if (old?.sent) merged.sent = old.sent;
      setEntry(outreach, token, old, merged, stats);
    }
  }
  return { outreach, rows, stats };
}

/** Import the legacy prospects CSV format. The supplied 'sent' date is legacy plan metadata. */
export function importProspects(csv: string, options: ImportOptions & {
  segment?: string; pages?: readonly string[]; sent: string;
}) {
  const { headers, rows: input } = readCsv(csv);
  const cols = mapColumns(headers);
  if (cols.email === undefined) throw new Error("No email column in prospects CSV");
  const get = (row: CsvRow, field: Field) => (row[cols[field] ?? ""] ?? "").trim();
  const pages = options.pages?.length ? options.pages : ["/"];
  const linkColumns = pages.length > 1 ? pages.map(page =>
    `link_${page.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "home"}`) : [];
  const outreach = { ...options.outreach };
  const stats = { ...emptyStats(), collisions: 0 };
  const rows = input.map(row => {
    stats.rows++;
    const email = get(row, "email");
    const campaign = get(row, "campaign") || options.campaign || "";
    const segment = normalizeSegment(get(row, "segment") || options.segment || "");
    const name = get(row, "name") || [get(row, "first"), get(row, "last")].filter(Boolean).join(" ");
    if (!email.includes("@") || !campaign) {
      stats.skipped++;
      return { ...row, token: "", link: "", ...Object.fromEntries(linkColumns.map(c => [c, ""])) };
    }
    const [token, attempt] = assignToken(options.secret, email, campaign, outreach);
    if (attempt) stats.collisions++;
    const linkFor = (page: string) => buildLink(options.base, page, token, campaign, options.utm ?? true);
    const entry = { name, org: get(row, "org"), email, title: get(row, "title"), campaign, segment };
    const old = outreach[token];
    const merged = { ...old };
    for (const [k, v] of Object.entries(entry)) if (v) merged[k] = v;
    if (!Object.hasOwn(merged, "sent")) merged.sent = options.sent;
    setEntry(outreach, token, old, merged, stats);
    return { ...row, token, link: linkFor(pages[0]!), ...Object.fromEntries(linkColumns.map((c, i) => [c, linkFor(pages[i]!)])) };
  });
  return { outreach, rows: rows as CsvRow[], stats, linkColumns };
}
