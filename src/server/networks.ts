import { decodeIpOrg, lookupInTable } from './asn.js';
import type { Db } from './db.js';
import { inTransaction } from './db.js';

/**
 * Network intelligence
 * --------------------
 * Which autonomous systems (ASNs) are clouds, hosting and VPN providers, kept in the
 * `network_types` table and refreshed from public sources by `dossier networks refresh`.
 * Visits carry their ASN (local ASN table at collection, or the importer's source), so the
 * quality tiers can tell a visit from a datacenter apart from one from a home, school or
 * phone network at read time.
 *
 * Kinds:
 *   hosting  cloud, hosting, colocation or CDN network: not where people browse from. The
 *            big clouds (CLOUD_ASNS, or any ASN a cloud's published ranges map to) are strict;
 *            other hosting may be an office or district egress, and real reading escapes it.
 *   vpn      consumer VPN or privacy network: shared by people, human-eligible.
 *   relay    privacy relay a browser uses on behalf of a person (iCloud Private Relay egress
 *            partners). Human-eligible.
 *   gateway  secure web gateway or filtering proxy (Zscaler, Umbrella, iboss, ...): schools,
 *            towns and companies route their people through these. Human-eligible. Sites add
 *            their own known egress ASNs with the `network_allow` setting.
 *
 * Sources (licenses and notices in docs/network-sources.md): a curated seed of the major cloud
 * providers' ASNs (verified against registry names), X4BNet lists_vpn datacenter ASNs (MIT,
 * X4B / Mathew Heard), brianhama/bad-asn-list (MIT, Brian Hamachek), and the providers' own
 * published IP ranges, mapped to ASNs with the local ASN table when one is available.
 *
 * Refresh is fail-safe: every feed is validated (shape, minimum size, at least half of the
 * last good size, ASN coverage for ranges). A feed that fails keeps its last good payload
 * (stored in `network_sources.data`, vetoes included), and the table is swapped in one
 * transaction only when every required list has fresh or last good data.
 */

export type NetworkKind = 'hosting' | 'vpn' | 'relay' | 'gateway';
export type NetworkType = { asn: number; kind: NetworkKind; sources: string[]; name?: string | null };

/** Kinds that never exclude a visit on their own: people browse through them. */
export const HUMAN_ELIGIBLE_KINDS: ReadonlySet<NetworkKind> = new Set(['vpn', 'relay', 'gateway']);

export type SourceInfo = { id: string; label: string; url: string; license: string; required?: boolean };

export const NETWORK_SOURCES: SourceInfo[] = [
  { id: 'curated', label: 'Curated cloud, relay and gateway ASNs', url: 'src/server/networks.ts', license: 'MIT (Dossier)' },
  { id: 'x4bnet', label: 'X4BNet lists_vpn datacenter ASNs', url: 'https://raw.githubusercontent.com/X4BNet/lists_vpn/main/input/datacenter/ASN.txt', license: 'MIT, Copyright (c) 2026 X4B (Mathew Heard)', required: true },
  { id: 'bad-asn-list', label: 'brianhama/bad-asn-list', url: 'https://raw.githubusercontent.com/brianhama/bad-asn-list/master/bad-asn-list.csv', license: 'MIT, Copyright (c) 2025 Brian Hamachek', required: true },
  { id: 'ranges:aws', label: 'AWS ip-ranges.json', url: 'https://ip-ranges.amazonaws.com/ip-ranges.json', license: 'Published by AWS for public use' },
  { id: 'ranges:google', label: 'Google Cloud cloud.json', url: 'https://www.gstatic.com/ipranges/cloud.json', license: 'Published by Google for public use' },
  { id: 'ranges:oracle', label: 'Oracle Cloud public_ip_ranges.json', url: 'https://docs.oracle.com/en-us/iaas/tools/public_ip_ranges.json', license: 'Published by Oracle for public use' },
  { id: 'ranges:digitalocean', label: 'DigitalOcean geofeed', url: 'https://digitalocean.com/geo/google.csv', license: 'Published geofeed (RFC 8805)' },
  { id: 'ranges:linode', label: 'Akamai Connected Cloud (Linode) geofeed', url: 'https://geoip.linode.com/', license: 'Published geofeed (RFC 8805)' },
  { id: 'ranges:azure', label: 'Azure service tags (public cloud)', url: 'https://www.microsoft.com/en-us/download/details.aspx?id=56519', license: 'Published by Microsoft for public use' },
];

/**
 * Curated seed. Every number was checked against its registry name (iptoasn, PeeringDB) on
 * 2026-12-10. Hosting entries also appear in the community lists most of the time; the seed
 * guarantees the big clouds even when a list drops them, and it is the only source of the
 * human-eligible relay and gateway kinds (which win over any list). `cloud` groups are strict.
 */
export const CURATED: Array<{ provider: string; kind: NetworkKind; cloud?: boolean; asns: number[] }> = [
  { provider: 'Amazon Web Services', kind: 'hosting', cloud: true, asns: [16509, 14618, 8987, 7224] },
  { provider: 'Google (Cloud and crawlers)', kind: 'hosting', cloud: true, asns: [15169, 396982, 19527, 139070, 16550] },
  { provider: 'Microsoft (Azure and mail scanning)', kind: 'hosting', cloud: true, asns: [8075, 8068, 8069, 12076] },
  { provider: 'Oracle Cloud', kind: 'hosting', cloud: true, asns: [31898] },
  { provider: 'DigitalOcean', kind: 'hosting', cloud: true, asns: [14061] },
  { provider: 'Akamai Connected Cloud (Linode) and Akamai CDN', kind: 'hosting', cloud: true, asns: [63949, 20940, 16625] },
  { provider: 'Hetzner', kind: 'hosting', cloud: true, asns: [24940, 213230] },
  { provider: 'OVHcloud', kind: 'hosting', cloud: true, asns: [16276, 35540] },
  { provider: 'Tencent Cloud', kind: 'hosting', cloud: true, asns: [132203, 45090] },
  { provider: 'Alibaba Cloud', kind: 'hosting', cloud: true, asns: [45102, 37963, 134963] },
  { provider: 'Huawei Cloud', kind: 'hosting', cloud: true, asns: [136907, 55990] },
  { provider: 'Vultr', kind: 'hosting', cloud: true, asns: [20473] },
  { provider: 'Contabo', kind: 'hosting', cloud: true, asns: [51167, 40021, 141995] },
  { provider: 'Scaleway', kind: 'hosting', cloud: true, asns: [12876] },
  { provider: 'Leaseweb', kind: 'hosting', asns: [60781, 396362, 28753, 30633] },
  { provider: 'M247', kind: 'hosting', asns: [9009] },
  { provider: 'Clouvider', kind: 'hosting', asns: [62240] },
  { provider: 'Datacamp / CDN77', kind: 'hosting', asns: [60068] },
  { provider: 'IONOS', kind: 'hosting', asns: [8560] },
  { provider: 'GoDaddy and Unified Layer', kind: 'hosting', asns: [26496, 398101, 46606] },
  { provider: 'Hostinger', kind: 'hosting', asns: [47583] },
  { provider: 'Zenlayer', kind: 'hosting', asns: [21859] },
  { provider: 'Other US hosting (ColoCrossing, ServerMania, FranTech, Namecheap, Liquid Web, Hostwinds)', kind: 'hosting', asns: [36352, 55286, 53667, 22612, 32244, 54290] },
  { provider: 'Cloudflare WARP / Spectrum', kind: 'vpn', asns: [209242] },
  // iCloud Private Relay egress partners.
  { provider: 'iCloud Private Relay egress (Cloudflare, Akamai, Fastly)', kind: 'relay', asns: [13335, 36183, 54113] },
  {
    provider: 'Secure web gateways (Zscaler, Cisco Umbrella, Netskope, iboss, Forcepoint, Menlo, Skyhigh, Prisma Access, Cato, ContentKeeper)',
    kind: 'gateway',
    asns: [22616, 53444, 53813, 62044, 36692, 25605, 55256, 137922, 202276, 396253, 13448, 42465, 44444, 62654, 14600, 2763, 54538, 64280, 396421, 13150, 138627, 136020, 398946],
  },
];

/** The big clouds: a visit from one needs real interaction, whatever it read. */
export const CLOUD_ASNS: ReadonlySet<number> = new Set(CURATED.filter((g) => g.cloud).flatMap((g) => g.asns));

/** True for a cloud provider: curated as one, or announced the cloud's own published ranges. */
export const isCloudProvider = (asn: number | null | undefined, sources: readonly string[] = []) =>
  (asn != null && CLOUD_ASNS.has(asn)) || sources.some((s) => s.startsWith('ranges:'));

/** A provider range set must put at least this many distinct prefixes in one ASN to mark it. */
const MIN_RANGE_PREFIXES = 2;
/** Minimum share of a provider's prefixes the ASN table must place, else the table is stale. */
const MIN_RANGE_COVERAGE = 0.5;
/** A fresh list must keep at least this share of its last good size (a cut-off download is shorter). */
const MIN_LIST_SHARE = 0.85;
/** Published range sets change more from week to week. */
const MIN_RANGE_SHARE = 0.5;
/** Absolute minimum entries for each community list. */
const MIN_LIST_ROWS = 200;

/* ------------------------------------------------------------------ */
/* Parsers (pure, tested)                                              */
/* ------------------------------------------------------------------ */

const asnOf = (s: string): number | null => {
  const n = Number(s.replace(/^AS/i, ''));
  return Number.isInteger(n) && n > 0 && n <= 0xffffffff ? n : null;
};

/** X4BNet `ASN.txt`: `AS123 # comment` includes, `-AS123` excludes (residential ISPs they took out). */
export function parseX4b(text: string): { include: Set<number>; exclude: Set<number> } {
  const include = new Set<number>();
  const exclude = new Set<number>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = /^(-?)AS(\d+)$/i.exec(line);
    if (!m) continue;
    const asn = asnOf(m[2]!);
    if (asn) (m[1] ? exclude : include).add(asn);
  }
  for (const asn of exclude) include.delete(asn);
  return { include, exclude };
}

/** brianhama/bad-asn-list CSV: `ASN,Entity` header, then `123,"Name"`. */
export function parseBadAsnList(text: string): Set<number> {
  const out = new Set<number>();
  for (const line of text.split(/\r?\n/).slice(1)) {
    const asn = asnOf(line.split(',')[0]?.replace(/"/g, '').trim() ?? '');
    if (asn) out.add(asn);
  }
  return out;
}

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const cidrs = (values: unknown[]) => values.filter((v): v is string => typeof v === 'string' && /^[0-9a-f:.]+\/\d{1,3}$/i.test(v));

/** Published ranges by provider format. Each returns CIDR strings. */
export const RANGE_PARSERS: Record<string, (body: string) => string[]> = {
  'ranges:aws': (body) => {
    const j = JSON.parse(body) as Json;
    return cidrs([...list(j.prefixes).map((p) => p.ip_prefix), ...list(j.ipv6_prefixes).map((p) => p.ipv6_prefix)]);
  },
  'ranges:google': (body) => cidrs(list((JSON.parse(body) as Json).prefixes).map((p) => p.ipv4Prefix ?? p.ipv6Prefix)),
  'ranges:oracle': (body) => cidrs(list((JSON.parse(body) as Json).regions).flatMap((r) => list(r.cidrs).map((c) => c.cidr))),
  'ranges:digitalocean': (body) => cidrs(body.split(/\r?\n/).map((l) => l.split(',')[0]?.trim())),
  'ranges:linode': (body) => cidrs(body.split(/\r?\n/).filter((l) => !l.startsWith('#')).map((l) => l.split(',')[0]?.trim())),
  'ranges:azure': (body) =>
    cidrs(list((JSON.parse(body) as Json).values).flatMap((v) => (Array.isArray((v.properties as Json | undefined)?.addressPrefixes) ? ((v.properties as Json).addressPrefixes as unknown[]) : []))),
};

/** The Azure download page links a weekly file whose name changes; find it. */
export function azureDownloadUrl(page: string): string | null {
  return /https:\/\/download\.microsoft\.com\/download\/[^"'\s]+ServiceTags_Public_\d+\.json/.exec(page)?.[0] ?? null;
}

/** First address of a CIDR, for an ASN lookup. */
export function cidrStart(cidr: string): string {
  return cidr.split('/')[0]!;
}

/** Canonical form for dedupe: lowercase, IPv4 octets without leading zeros, IPv6 via URL parsing. */
export function normalizeCidr(cidr: string): string | null {
  const [addr, bits] = cidr.trim().toLowerCase().split('/');
  if (!addr || bits === undefined || !/^\d{1,3}$/.test(bits)) return null;
  if (addr.includes(':')) {
    try {
      const host = new URL(`http://[${addr}]/`).hostname.slice(1, -1);
      return Number(bits) <= 128 ? `${host}/${Number(bits)}` : null;
    } catch {
      return null;
    }
  }
  const parts = addr.split('.');
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255) || Number(bits) > 32) return null;
  return `${parts.map(Number).join('.')}/${Number(bits)}`;
}

/* ------------------------------------------------------------------ */
/* Merge                                                               */
/* ------------------------------------------------------------------ */

export type SourceStatus = { id: string; ok: boolean; rows: number; error?: string; usedLastGood?: boolean };
export type CollectInput = {
  x4b?: { include: Set<number>; exclude: Set<number> };
  badAsn?: Set<number>;
  /** Source id -> ASN -> number of the provider's distinct prefixes announced by it. */
  ranges?: Map<string, Map<number, number>>;
};

/** Combines every source into one row per ASN. Pure. */
export function mergeNetworkTypes(input: CollectInput): { types: Map<number, NetworkType>; vetoed: number[] } {
  const types = new Map<number, NetworkType>();
  const curated = new Set<number>();
  const add = (asn: number, kind: NetworkKind, source: string) => {
    const cur = types.get(asn);
    if (!cur) types.set(asn, { asn, kind, sources: [source] });
    else if (!cur.sources.includes(source)) cur.sources.push(source);
  };
  for (const group of CURATED) for (const asn of group.asns) {
    curated.add(asn);
    add(asn, group.kind, 'curated');
  }
  for (const asn of input.x4b?.include ?? []) add(asn, 'hosting', 'x4bnet');
  for (const asn of input.badAsn ?? []) add(asn, 'hosting', 'bad-asn-list');
  for (const [source, counts] of input.ranges ?? []) for (const [asn, n] of counts) if (n >= MIN_RANGE_PREFIXES) add(asn, 'hosting', source);
  // X4BNet's own exclusions are residential ISPs it took out: they win over every list but the seed.
  const vetoed: number[] = [];
  for (const asn of [...types.keys()]) {
    if (!curated.has(asn) && input.x4b?.exclude.has(asn)) {
      types.delete(asn);
      vetoed.push(asn);
    }
  }
  return { types, vetoed };
}

/* ------------------------------------------------------------------ */
/* Refresh                                                             */
/* ------------------------------------------------------------------ */

export type RefreshOptions = {
  fetch?: typeof fetch;
  /** Local ASN table (`dossier enrich build-asn`) for mapping published ranges to ASNs. */
  asnData?: Uint8Array;
  log?: (msg: string) => void;
  timeoutMs?: number;
};

export type RefreshResult = { rows: number; byKind: Record<string, number>; vetoed: number; sources: SourceStatus[] };

const sourceUrl = (id: string) => NETWORK_SOURCES.find((s) => s.id === id)!.url;

/** Payloads kept as the last good copy of each feed (JSON-safe). */
export type X4bPayload = { include: number[]; exclude: number[] };
type ListPayload = { asns: number[] };
type RangePayload = { prefixes: number; counts: Array<[number, number]> };
type LastGood = { data: unknown; rows: number };

export class FeedError extends Error {}

/** Validates a feed's size against an absolute minimum and its last good size. */
function checkSize(rows: number, min: number, last: LastGood | undefined, share: number) {
  if (rows < min) throw new FeedError(`only ${rows} entries (minimum ${min})`);
  if (last && rows < Math.ceil(last.rows * share)) throw new FeedError(`only ${rows} entries, last good had ${last.rows}`);
}

/**
 * X4BNet keeps its residential exclusions at the end of the file, so a truncated download loses
 * them first and the other list would then mark those ASNs as hosting. Additions and removals are
 * judged separately: losing an exclusion is only accepted when the list did not also shrink.
 */
export function checkX4bAgainstLastGood(fresh: { include: Set<number>; exclude: Set<number> }, last: X4bPayload | undefined) {
  if (!last) return;
  const lost = last.exclude.filter((asn) => !fresh.exclude.has(asn));
  if (lost.length && fresh.include.size < last.include.length) {
    throw new FeedError(`exclusions ${lost.map((a) => `AS${a}`).join(', ')} missing from a shorter list (truncated download?)`);
  }
}

/** Maps a provider's distinct prefixes to ASNs; refuses a stale table that places too few of them. */
export function mapRanges(cidrList: string[], lookup: (ip: string) => number | undefined): RangePayload {
  const distinct = new Set<string>();
  for (const c of cidrList) {
    const n = normalizeCidr(c);
    if (n) distinct.add(n);
  }
  const counts = new Map<number, number>();
  let mapped = 0;
  for (const cidr of distinct) {
    const asn = lookup(cidrStart(cidr));
    if (!asn) continue;
    mapped++;
    counts.set(asn, (counts.get(asn) ?? 0) + 1);
  }
  if (!distinct.size) throw new FeedError('no prefixes');
  if (mapped / distinct.size < MIN_RANGE_COVERAGE) throw new FeedError(`ASN table placed only ${mapped} of ${distinct.size} prefixes`);
  return { prefixes: distinct.size, counts: [...counts.entries()] };
}

async function lastGoodPayloads(db: Db): Promise<Map<string, LastGood>> {
  const { rows } = await db.query<{ source: string; data: unknown; good_rows: number | null }>(
    `SELECT source, data, good_rows FROM network_sources WHERE data IS NOT NULL`,
  );
  return new Map(rows.map((r) => [r.source, { data: r.data, rows: Number(r.good_rows ?? 0) }]));
}

/**
 * Downloads and validates every feed, falls back to each feed's last good payload, and replaces
 * `network_types` in one transaction. Throws (table untouched) when a required list has neither.
 */
export async function refreshNetworks(db: Db, opts: RefreshOptions = {}): Promise<RefreshResult> {
  const get = opts.fetch ?? fetch;
  const log = opts.log ?? (() => {});
  const timeout = opts.timeoutMs ?? 60_000;
  const last = await lastGoodPayloads(db);
  const statuses: SourceStatus[] = [{ id: 'curated', ok: true, rows: CURATED.reduce((n, g) => n + g.asns.length, 0) }];
  const fresh = new Map<string, { data: unknown; rows: number }>();
  const text = async (url: string) => {
    const res = await get(url, { signal: AbortSignal.timeout(timeout), headers: { 'user-agent': 'dossier-networks-refresh' } });
    if (!res.ok) throw new FeedError(`HTTP ${res.status}`);
    return res.text();
  };
  /** Fresh payload when it validates, else the last good one, else undefined. */
  const feed = async <T>(id: string, load: (lastGood: LastGood | undefined) => Promise<{ data: T; rows: number }>): Promise<T | undefined> => {
    const lastGood = last.get(id);
    try {
      const got = await load(lastGood);
      fresh.set(id, got);
      statuses.push({ id, ok: true, rows: got.rows });
      log(`  ${id}: ${got.rows}`);
      return got.data;
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 200);
      statuses.push({ id, ok: false, rows: 0, error: message, usedLastGood: !!lastGood });
      log(`  ${id}: failed (${message})${lastGood ? `, using last good (${lastGood.rows})` : ''}`);
      return lastGood?.data as T | undefined;
    }
  };

  const x4b = await feed<X4bPayload>('x4bnet', async (lastGood) => {
    const body = await text(sourceUrl('x4bnet'));
    const parsed = parseX4b(body);
    checkSize(parsed.include.size, MIN_LIST_ROWS, lastGood, MIN_LIST_SHARE);
    checkX4bAgainstLastGood(parsed, lastGood?.data as X4bPayload | undefined);
    return { data: { include: [...parsed.include], exclude: [...parsed.exclude] }, rows: parsed.include.size };
  });
  const bad = await feed<ListPayload>('bad-asn-list', async (lastGood) => {
    const body = await text(sourceUrl('bad-asn-list'));
    if (!/^ASN,Entity\s*$/m.test(body.split(/\r?\n/)[0] ?? '')) throw new FeedError('unexpected header');
    const parsed = parseBadAsnList(body);
    checkSize(parsed.size, MIN_LIST_ROWS, lastGood, MIN_LIST_SHARE);
    return { data: { asns: [...parsed] }, rows: parsed.size };
  });
  const missing = NETWORK_SOURCES.filter((s) => s.required && !(s.id === 'x4bnet' ? x4b : s.id === 'bad-asn-list' ? bad : true));
  if (missing.length) throw new Error(`required list ${missing.map((s) => s.id).join(', ')} unavailable and no last good copy; network_types left unchanged`);

  const input: CollectInput = {
    x4b: { include: new Set(x4b!.include), exclude: new Set(x4b!.exclude) },
    badAsn: new Set(bad!.asns),
    ranges: new Map(),
  };
  const table = opts.asnData ? decodeIpOrg(opts.asnData) : undefined;
  if (opts.asnData && !table) throw new Error('ASN data file is not a Dossier ASN table');
  for (const id of Object.keys(RANGE_PARSERS)) {
    const payload = table
      ? await feed<RangePayload>(id, async (lastGood) => {
          let url = sourceUrl(id);
          if (id === 'ranges:azure') {
            const found = azureDownloadUrl(await text(url));
            if (!found) throw new FeedError('download link not found');
            url = found;
          }
          let list: string[];
          try {
            list = RANGE_PARSERS[id]!(await text(url));
          } catch (error) {
            if (error instanceof FeedError) throw error;
            throw new FeedError(`unreadable feed (${error instanceof Error ? error.message : 'parse error'})`);
          }
          const mapped = mapRanges(list, (ip) => lookupInTable(table, ip)?.asn);
          checkSize(mapped.prefixes, 1, lastGood, MIN_RANGE_SHARE);
          return { data: mapped, rows: mapped.prefixes };
        })
      : (last.get(id)?.data as RangePayload | undefined);
    if (payload) input.ranges!.set(id, new Map(payload.counts));
  }

  const { types, vetoed } = mergeNetworkTypes(input);
  await writeNetworkTypes(db, [...types.values()], statuses, fresh);
  const byKind: Record<string, number> = {};
  for (const t of types.values()) byKind[t.kind] = (byKind[t.kind] ?? 0) + 1;
  return { rows: types.size, byKind, vetoed: vetoed.length, sources: statuses };
}

export async function writeNetworkTypes(
  db: Db,
  rows: NetworkType[],
  statuses: SourceStatus[],
  fresh: Map<string, { data: unknown; rows: number }> = new Map(),
): Promise<void> {
  await inTransaction(db, async (tx) => {
    await tx.query(`DELETE FROM network_types`);
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      await tx.query(
        `INSERT INTO network_types (asn, kind, sources)
         SELECT t.asn, t.kind, string_to_array(t.src, ',') FROM UNNEST($1::bigint[], $2::text[], $3::text[]) AS t(asn, kind, src)
         ON CONFLICT (asn) DO NOTHING`,
        [chunk.map((r) => r.asn), chunk.map((r) => r.kind), chunk.map((r) => r.sources.join(','))],
      );
    }
    for (const s of statuses) {
      const good = fresh.get(s.id);
      // A failed attempt records its error but keeps the last good payload.
      await tx.query(
        `INSERT INTO network_sources (source, ok, rows, error, fetched_at, data, good_rows, good_at)
           VALUES ($1, $2, $3, $4, NOW(), $5::jsonb, $6, CASE WHEN $5::jsonb IS NULL THEN NULL ELSE NOW() END)
         ON CONFLICT (source) DO UPDATE SET ok = EXCLUDED.ok, rows = EXCLUDED.rows, error = EXCLUDED.error, fetched_at = EXCLUDED.fetched_at,
           data = COALESCE(EXCLUDED.data, network_sources.data),
           good_rows = COALESCE(EXCLUDED.good_rows, network_sources.good_rows),
           good_at = COALESCE(EXCLUDED.good_at, network_sources.good_at)`,
        [s.id, s.ok, s.rows, s.error ?? null, good ? JSON.stringify(good.data) : null, good ? good.rows : null],
      );
    }
  });
}

/** Kind and sources for the ASNs asked for (unknown ASNs are absent). */
export async function loadNetworkTypes(db: Db, asns: Iterable<number>): Promise<Map<number, NetworkType>> {
  const wanted = [...new Set([...asns].filter((a) => Number.isInteger(a) && a > 0))];
  const out = new Map<number, NetworkType>();
  if (!wanted.length) return out;
  const { rows } = await db.query<{ asn: string | number; kind: NetworkKind; sources: string[] }>(
    `SELECT asn, kind, sources FROM network_types WHERE asn = ANY($1::bigint[])`,
    [wanted],
  );
  for (const r of rows) out.set(Number(r.asn), { asn: Number(r.asn), kind: r.kind, sources: r.sources ?? [] });
  return out;
}

export async function networkStatus(db: Db) {
  const { rows: kinds } = await db.query<{ kind: string; n: number }>(`SELECT kind, COUNT(*)::int AS n FROM network_types GROUP BY kind ORDER BY kind`);
  const { rows: sources } = await db.query<{ source: string; ok: boolean; rows: number; error: string | null; fetched_at: Date; good_rows: number | null; good_at: Date | null }>(
    `SELECT source, ok, rows, error, fetched_at, good_rows, good_at FROM network_sources ORDER BY source`,
  );
  return { kinds, sources };
}
