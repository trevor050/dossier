import { readFileSync } from "node:fs";
import { isIP, isIPv6 } from "node:net";
import { join } from "node:path";

export type NetworkOrg = { asn: number; org?: string };

const MAGIC = "IPORG001";
const HEADER_BYTES = 32;
const ORG_MAX = 80;

type Table = {
  v4Starts: Uint32Array;
  v4Idx: Uint32Array;
  v6Starts: BigUint64Array;
  v6Idx: Uint32Array;
  asns: Uint32Array;
  nameOffsets: Uint32Array;
  names: Uint8Array;
  builtAt: number;
};

/* ------------------------------------------------------------------ */
/* Address parsing                                                     */
/* ------------------------------------------------------------------ */

function parseV4(ip: string): number | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
}

/** Eight 16-bit groups, or undefined. Accepts "::" compression and a trailing dotted IPv4. */
function parseV6Groups(ip: string): number[] | undefined {
  const address = ip.split("%")[0]!;
  if (!isIPv6(address)) return undefined;
  const halves = address.split("::");
  if (halves.length > 2) return undefined;
  const expand = (part: string) => {
    if (!part) return [] as number[];
    const groups: number[] = [];
    for (const piece of part.split(":")) {
      if (piece.includes(".")) {
        const v4 = parseV4(piece);
        if (v4 === undefined) return undefined;
        groups.push(Math.floor(v4 / 65536), v4 % 65536);
      } else {
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };
  const head = expand(halves[0]!);
  const tail = halves.length === 2 ? expand(halves[1]!) : [];
  if (!head || !tail) return undefined;
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return undefined;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

const SHIFT32 = BigInt(32);
const ONE = BigInt(1);

/** Upper 64 bits of an IPv6 address. Routed prefixes are /48 or shorter, so this is enough to place it. */
function v6High64(groups: number[]): bigint {
  const hi = (groups[0]! * 65536 + groups[1]!) >>> 0;
  const lo = (groups[2]! * 65536 + groups[3]!) >>> 0;
  return (BigInt(hi) << SHIFT32) | BigInt(lo);
}

/** IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible forms resolve as IPv4. */
function mappedV4(groups: number[]): number | undefined {
  if (groups.slice(0, 5).some((g) => g !== 0)) return undefined;
  if (groups[5] !== 0xffff) return undefined;
  return groups[6]! * 65536 + groups[7]!;
}

/* ------------------------------------------------------------------ */
/* Org name normalization                                              */
/* ------------------------------------------------------------------ */

const SMALL_WORDS = new Set(["of", "and", "the", "for", "at", "in", "on", "de", "du", "la", "del"]);
const KEEP_UPPER = new Set(["LLC", "LLP", "LP", "USA", "US", "NJ", "NY", "PA", "IT", "ISP", "K12", "BOE", "ESC", "ESA", "SA", "AG", "BV", "AB", "NV", "PLC", "CUNY", "SUNY", "IBM", "AT&T"]);

/** Title-cases an ALL-CAPS name, keeping known acronyms and vowel-less short tokens (NJ, LLC). */
function softenCaps(name: string) {
  // Single-token names ("NJTRANSIT") are usually brands; leave them alone.
  if (/[a-z]/.test(name) || !/[A-Z]{4,}/.test(name) || !name.includes(" ")) return name;
  return name
    .split(" ")
    .map((word, i) => {
      const bare = word.replace(/[^A-Za-z0-9&]/g, "");
      if (KEEP_UPPER.has(bare) || (bare.length <= 3 && !/[AEIOUY]/.test(bare))) return word;
      const lower = word.toLowerCase();
      if (i > 0 && SMALL_WORDS.has(lower)) return lower;
      return lower.replace(/(^|[-/(.'])([a-z])/g, (_, sep: string, ch: string) => sep + ch.toUpperCase());
    })
    .join(" ");
}

/**
 * Turns a registry AS description into a readable organization name.
 *   "CLOUDFLARENET - Cloudflare, Inc."          -> "Cloudflare, Inc."
 *   "HALLHOST-AS Warren Hall"  (RIPE style)     -> "Warren Hall"
 *   "MONTCLAIR-PUBLIC-SCHOOLS - Montclair Board of Education, US" -> "Montclair Board of Education"
 *   "WILPATERSON - WILLIAM PATERSON UNIVERSITY" -> "William Paterson University"
 */
export function normalizeOrgName(raw: string, country?: string): string | undefined {
  let text = raw.replace(/\s+/g, " ").trim();
  if (!text || /^not routed$/i.test(text)) return undefined;
  const handle = text.split(" ")[0]!;
  const dash = text.indexOf(" - ");
  if (dash > 0) {
    text = text.slice(dash + 3).trim();
  } else if (text.includes(" ")) {
    // RIPE/AFRINIC format: "<AS-NAME> <Org>". The AS name never contains spaces.
    text = text.slice(handle.length + 1).trim();
  }
  if (country && /^[A-Z]{2}$/i.test(country)) {
    const suffix = new RegExp(`,\\s*${country}$`, "i");
    text = text.replace(suffix, "").trim();
  }
  return tidyOrgName(text) ?? handle;
}

/** Whitespace, trailing punctuation, ALL-CAPS and length cleanup for a plain organization name. */
export function tidyOrgName(raw: string): string | undefined {
  const text = softenCaps(raw.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").replace(/[\s,;-]+$/, "").trim());
  if (!text) return undefined;
  return text.length > ORG_MAX ? text.slice(0, ORG_MAX).trimEnd() : text;
}

/* ------------------------------------------------------------------ */
/* Encoding (build time)                                               */
/* ------------------------------------------------------------------ */

/**
 * Sweeps sorted ranges into "start -> ASN index" breakpoints. Uncovered space
 * gets index 0, adjacent ranges of the same ASN merge, and overlaps (IPv6
 * prefixes that collapse to the same upper 64 bits) keep the earlier range.
 */
function flatten(ranges: Array<[bigint, bigint, number]>, indexOf: Map<number, number>, max: bigint) {
  // Same start: the wider range first, so the narrower one is skipped as covered.
  ranges.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0));
  const starts: bigint[] = [];
  const idx: number[] = [];
  const push = (start: bigint, id: number) => {
    if (start > max || (idx.length > 0 && idx[idx.length - 1] === id)) return;
    starts.push(start);
    idx.push(id);
  };
  let cursor = BigInt(0);
  for (const [start, end, asn] of ranges) {
    if (end < cursor) continue;
    const from = start > cursor ? start : cursor;
    if (from > cursor) push(cursor, 0);
    push(from, indexOf.get(asn) ?? 0);
    cursor = end + ONE;
  }
  push(cursor, 0);
  return { starts, idx: Uint32Array.from(idx) };
}

export type RangeRow = { start: string; end: string; asn: number; name?: string };

/**
 * Compacts IP ranges into the binary table. Each family is stored as sorted
 * range starts plus an index into the ASN table (0 = unannounced gap), so a
 * lookup is one binary search and nothing else.
 */
export function encodeIpOrg(rows: Iterable<RangeRow>, builtAt = Math.floor(Date.now() / 1000)): Uint8Array {
  const asnNames = new Map<number, string>();
  const v4: Array<[number, number, number]> = [];
  const v6: Array<[bigint, bigint, number]> = [];

  for (const row of rows) {
    if (!Number.isInteger(row.asn) || row.asn <= 0 || row.asn > 0xffffffff) continue;
    const known = asnNames.get(row.asn);
    if (row.name ? !known || known === `AS${row.asn}` : !known) asnNames.set(row.asn, row.name || `AS${row.asn}`);
    const s4 = parseV4(row.start);
    const e4 = parseV4(row.end);
    if (s4 !== undefined && e4 !== undefined) {
      if (s4 <= e4) v4.push([s4, e4, row.asn]);
      continue;
    }
    const sg = parseV6Groups(row.start);
    const eg = parseV6Groups(row.end);
    if (sg && eg) {
      const s = v6High64(sg);
      const e = v6High64(eg);
      if (s <= e) v6.push([s, e, row.asn]);
    }
  }

  const asns = Uint32Array.from([...asnNames.keys()].sort((a, b) => a - b));
  const indexOf = new Map<number, number>();
  asns.forEach((asn, i) => indexOf.set(asn, i + 1));

  const f4 = flatten(v4.map(([s, e, asn]) => [BigInt(s), BigInt(e), asn] as [bigint, bigint, number]), indexOf, BigInt(0xffffffff));
  const f6 = flatten(v6, indexOf, (ONE << BigInt(64)) - ONE);
  const v4Starts = Uint32Array.from(f4.starts, (v) => Number(v));
  const v6Starts = BigUint64Array.from(f6.starts);

  const encoder = new TextEncoder();
  const nameBytes: Uint8Array[] = [];
  const nameOffsets = new Uint32Array(asns.length + 1);
  let offset = 0;
  asns.forEach((asn, i) => {
    const bytes = encoder.encode(asnNames.get(asn) ?? "");
    nameBytes.push(bytes);
    nameOffsets[i] = offset;
    offset += bytes.length;
  });
  nameOffsets[asns.length] = offset;

  const align = (n: number) => (n + 7) & ~7;
  const sections: Array<{ bytes: Uint8Array }> = [
    { bytes: new Uint8Array(v4Starts.buffer) },
    { bytes: new Uint8Array(f4.idx.buffer) },
    { bytes: new Uint8Array(v6Starts.buffer) },
    { bytes: new Uint8Array(f6.idx.buffer) },
    { bytes: new Uint8Array(asns.buffer) },
    { bytes: new Uint8Array(nameOffsets.buffer) },
  ];
  let size = HEADER_BYTES;
  for (const section of sections) size = align(size) + section.bytes.length;
  size = align(size) + offset;

  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(encoder.encode(MAGIC), 0);
  view.setUint32(8, v4Starts.length, true);
  view.setUint32(12, v6Starts.length, true);
  view.setUint32(16, asns.length, true);
  view.setUint32(20, offset, true);
  view.setUint32(24, builtAt >>> 0, true);
  let cursor = HEADER_BYTES;
  for (const section of sections) {
    cursor = align(cursor);
    out.set(section.bytes, cursor);
    cursor += section.bytes.length;
  }
  cursor = align(cursor);
  for (const bytes of nameBytes) {
    out.set(bytes, cursor);
    cursor += bytes.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Decoding (runtime)                                                  */
/* ------------------------------------------------------------------ */

export function decodeIpOrg(input: Uint8Array): Table | undefined {
  if (input.length < HEADER_BYTES) return undefined;
  if (new TextDecoder().decode(input.subarray(0, 8)) !== MAGIC) return undefined;
  // Typed-array views need 8-byte alignment; copy only if the buffer is not aligned.
  const bytes = input.byteOffset % 8 === 0 ? input : input.slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const v4Count = view.getUint32(8, true);
  const v6Count = view.getUint32(12, true);
  const asnCount = view.getUint32(16, true);
  const namesLength = view.getUint32(20, true);
  const builtAt = view.getUint32(24, true);
  const align = (n: number) => (n + 7) & ~7;
  let cursor = HEADER_BYTES;
  const take = <T>(make: (offset: number) => T, byteLength: number) => {
    cursor = align(cursor);
    if (cursor + byteLength > bytes.byteLength) throw new RangeError("ip-org table truncated");
    const value = make(bytes.byteOffset + cursor);
    cursor += byteLength;
    return value;
  };
  const buf = bytes.buffer;
  const table: Table = {
    v4Starts: take((o) => new Uint32Array(buf, o, v4Count), v4Count * 4),
    v4Idx: take((o) => new Uint32Array(buf, o, v4Count), v4Count * 4),
    v6Starts: take((o) => new BigUint64Array(buf, o, v6Count), v6Count * 8),
    v6Idx: take((o) => new Uint32Array(buf, o, v6Count), v6Count * 4),
    asns: take((o) => new Uint32Array(buf, o, asnCount), asnCount * 4),
    nameOffsets: take((o) => new Uint32Array(buf, o, asnCount + 1), (asnCount + 1) * 4),
    names: take((o) => new Uint8Array(buf, o, namesLength), namesLength),
    builtAt,
  };
  return table;
}

/** Index of the last element <= value, or -1. */
function floorIndex<T extends number | bigint>(sorted: ArrayLike<T>, value: T) {
  let lo = 0;
  let hi = sorted.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= value) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

const decoder = new TextDecoder();

function entry(table: Table, id: number): NetworkOrg | undefined {
  if (id <= 0 || id > table.asns.length) return undefined;
  const i = id - 1;
  const org = decoder.decode(table.names.subarray(table.nameOffsets[i], table.nameOffsets[i + 1]));
  return { asn: table.asns[i]!, org: org || undefined };
}

/** Looks an address up in a decoded table. Exported for tests; use lookupNetwork in app code. */
export function lookupInTable(table: Table, ip: string): NetworkOrg | undefined {
  const family = isIP(ip);
  if (family === 4) {
    const v4 = parseV4(ip);
    if (v4 === undefined) return undefined;
    const i = floorIndex(table.v4Starts, v4);
    return i < 0 ? undefined : entry(table, table.v4Idx[i]!);
  }
  if (family === 6) {
    const groups = parseV6Groups(ip);
    if (!groups) return undefined;
    const v4 = mappedV4(groups);
    if (v4 !== undefined) {
      const i = floorIndex(table.v4Starts, v4);
      return i < 0 ? undefined : entry(table, table.v4Idx[i]!);
    }
    const i = floorIndex(table.v6Starts, v6High64(groups));
    return i < 0 ? undefined : entry(table, table.v6Idx[i]!);
  }
  return undefined;
}

export function orgForAsnInTable(table: Table, asn: number): string | undefined {
  const i = floorIndex(table.asns, asn);
  if (i < 0 || table.asns[i] !== asn) return undefined;
  return entry(table, i + 1)?.org;
}

/* ------------------------------------------------------------------ */
/* Lazy singleton                                                      */
/* ------------------------------------------------------------------ */

let loaded: Table | null | undefined;
let loadInfo: { ms: number; bytes: number; builtAt?: string; error?: string } | undefined;

/** Loads the table once. Returns undefined (and stays that way) when the file is missing or bad. */
export function loadIpOrg(): Table | undefined {
  if (loaded !== undefined) return loaded ?? undefined;
  const started = performance.now();
  const path = process.env.DOSSIER_ASN_DATA || join(/* turbopackIgnore: true */ process.cwd(), "data", "dossier-asn.bin");
  try {
    const file = readFileSync(path);
    const table = decodeIpOrg(file);
    if (!table) throw new Error("unrecognized format");
    loaded = table;
    loadInfo = { ms: Math.round(performance.now() - started), bytes: file.byteLength, builtAt: new Date(table.builtAt * 1000).toISOString() };
  } catch (error) {
    loaded = null;
    const code = (error as NodeJS.ErrnoException)?.code;
    loadInfo = { ms: Math.round(performance.now() - started), bytes: 0, error: code ?? (error instanceof Error ? error.message : "load failed") };
    if (code !== "ENOENT") console.warn(`[dossier-asn] table unavailable: ${loadInfo.error}`);
  }
  return loaded ?? undefined;
}

export function ipOrgStatus() {
  return loadInfo;
}

/** Test hook: forget the cached table so the next lookup reloads from IP_ORG_DATA. */
export function resetIpOrg() {
  loaded = undefined;
  loadInfo = undefined;
}

export function lookupNetwork(ip: string): NetworkOrg | undefined {
  try {
    const table = loadIpOrg();
    return table ? lookupInTable(table, ip.trim()) : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the organization name for an address, when available. */
export function networkOrg(ip: string): string | undefined {
  return lookupNetwork(ip)?.org;
}

export type NetworkClass = 'consumer ISP' | 'mobile' | 'hosting' | 'education network' | 'unknown';

/** Heuristic classification of registry names, not a statement of ownership. */
export function classifyNetwork(org: string | null | undefined): NetworkClass {
  if (!org) return 'unknown';
  const name = org.toLowerCase();
  if (/university|college|school|education|research and education|njedge|internet2|\bk12\b/.test(name)) return 'education network';
  if (/mobile|wireless|cellular|t-mobile|verizon business.*wireless/.test(name)) return 'mobile';
  if (/hosting|cloudflare|amazon|google cloud|microsoft|digitalocean|ovh|hetzner|linode|vultr|datacenter|data center/.test(name)) return 'hosting';
  if (/comcast|xfinity|verizon|spectrum|charter communications|cox communications|frontier communications|broadband|cablevision|altice|at&t/.test(name)) return 'consumer ISP';
  return 'unknown';
}
