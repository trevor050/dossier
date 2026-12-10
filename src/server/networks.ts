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
 *   hosting  cloud, hosting, colocation or CDN network: not where people browse from
 *   vpn      consumer VPN or privacy network (people, but also automation)
 *   relay    privacy relay a browser uses on behalf of a person (iCloud Private Relay egress
 *            partners). Only counts as a relay for Safari; any other browser on it is treated
 *            like `vpn`.
 *   gateway  secure web gateway or filtering proxy (Zscaler, Umbrella, iboss, ...): schools,
 *            towns and companies route their people through these. Human-eligible.
 *
 * Sources (all free to use; licenses in NETWORK_SOURCES): a curated seed of the major cloud
 * providers' ASNs (verified against registry names), X4BNet lists_vpn datacenter ASNs,
 * brianhama/bad-asn-list, the providers' own published IP ranges (mapped to ASNs with the
 * local ASN table when one is available) and PeeringDB network types (used only to veto a
 * community-list hit on an education or government network).
 */

export type NetworkKind = 'hosting' | 'vpn' | 'relay' | 'gateway';
export type NetworkType = { asn: number; kind: NetworkKind; sources: string[]; name?: string | null };

/** Kinds that never exclude a visit on their own: people browse through them. */
export const HUMAN_ELIGIBLE_KINDS: ReadonlySet<NetworkKind> = new Set(['relay', 'gateway']);

export type SourceInfo = { id: string; label: string; url: string; license: string };

export const NETWORK_SOURCES: SourceInfo[] = [
  { id: 'curated', label: 'Curated cloud, relay and gateway ASNs', url: 'src/server/networks.ts', license: 'MIT (Dossier)' },
  { id: 'x4bnet', label: 'X4BNet lists_vpn datacenter ASNs', url: 'https://raw.githubusercontent.com/X4BNet/lists_vpn/main/input/datacenter/ASN.txt', license: 'MIT' },
  { id: 'bad-asn-list', label: 'brianhama/bad-asn-list', url: 'https://raw.githubusercontent.com/brianhama/bad-asn-list/master/bad-asn-list.csv', license: 'MIT' },
  { id: 'peeringdb', label: 'PeeringDB network types (veto only)', url: 'https://www.peeringdb.com/api/net?fields=asn,info_type,info_types', license: 'PeeringDB Acceptable Use Policy (free use with attribution)' },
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
 * human-eligible relay and gateway kinds (which win over any list).
 */
export const CURATED: Array<{ provider: string; kind: NetworkKind; asns: number[] }> = [
  { provider: 'Amazon Web Services', kind: 'hosting', asns: [16509, 14618, 8987, 7224] },
  { provider: 'Google (Cloud and crawlers)', kind: 'hosting', asns: [15169, 396982, 19527, 139070, 16550] },
  { provider: 'Microsoft (Azure and mail scanning)', kind: 'hosting', asns: [8075, 8068, 8069, 12076] },
  { provider: 'Oracle Cloud', kind: 'hosting', asns: [31898] },
  { provider: 'DigitalOcean', kind: 'hosting', asns: [14061] },
  { provider: 'Akamai Connected Cloud (Linode) and Akamai CDN', kind: 'hosting', asns: [63949, 20940, 16625] },
  { provider: 'Hetzner', kind: 'hosting', asns: [24940, 213230] },
  { provider: 'OVHcloud', kind: 'hosting', asns: [16276, 35540] },
  { provider: 'Tencent Cloud', kind: 'hosting', asns: [132203, 45090] },
  { provider: 'Alibaba Cloud', kind: 'hosting', asns: [45102, 37963, 134963] },
  { provider: 'Huawei Cloud', kind: 'hosting', asns: [136907, 55990] },
  { provider: 'Vultr', kind: 'hosting', asns: [20473] },
  { provider: 'Contabo', kind: 'hosting', asns: [51167, 40021, 141995] },
  { provider: 'Leaseweb', kind: 'hosting', asns: [60781, 396362, 28753, 30633] },
  { provider: 'Scaleway', kind: 'hosting', asns: [12876] },
  { provider: 'M247', kind: 'hosting', asns: [9009] },
  { provider: 'Clouvider', kind: 'hosting', asns: [62240] },
  { provider: 'Datacamp / CDN77', kind: 'hosting', asns: [60068] },
  { provider: 'IONOS', kind: 'hosting', asns: [8560] },
  { provider: 'GoDaddy and Unified Layer', kind: 'hosting', asns: [26496, 398101, 46606] },
  { provider: 'Hostinger', kind: 'hosting', asns: [47583] },
  { provider: 'Zenlayer', kind: 'hosting', asns: [21859] },
  { provider: 'Other US hosting (ColoCrossing, ServerMania, FranTech, Namecheap, Liquid Web, Hostwinds)', kind: 'hosting', asns: [36352, 55286, 53667, 22612, 32244, 54290] },
  { provider: 'Cloudflare WARP / Spectrum', kind: 'vpn', asns: [209242] },
  // iCloud Private Relay egress partners. Safari only (see `relay` above).
  { provider: 'iCloud Private Relay egress (Cloudflare, Akamai, Fastly)', kind: 'relay', asns: [13335, 36183, 54113] },
  {
    provider: 'Secure web gateways (Zscaler, Cisco Umbrella, Netskope, iboss, Forcepoint, Menlo, Skyhigh, Prisma Access, Cato, ContentKeeper)',
    kind: 'gateway',
    asns: [22616, 53444, 53813, 62044, 36692, 25605, 55256, 137922, 202276, 396253, 13448, 42465, 44444, 62654, 14600, 2763, 54538, 64280, 396421, 13150, 138627, 136020, 398946],
  },
];

/** PeeringDB types that veto a community-list hit (never the curated seed). */
const VETO_TYPES = new Set(['Educational/Research', 'Government']);
/** A provider range set must put at least this many prefixes in one ASN to mark it. */
const MIN_RANGE_PREFIXES = 2;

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

/** PeeringDB `/api/net` JSON -> ASN -> its declared network types. */
export function parsePeeringDb(json: unknown): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) return out;
  for (const row of data as Array<Record<string, unknown>>) {
    const asn = typeof row.asn === 'number' ? asnOf(String(row.asn)) : null;
    if (!asn) continue;
    const types = Array.isArray(row.info_types) ? row.info_types.filter((t): t is string => typeof t === 'string') : [];
    if (typeof row.info_type === 'string' && row.info_type && !types.includes(row.info_type)) types.push(row.info_type);
    out.set(asn, types);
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

/* ------------------------------------------------------------------ */
/* Merge                                                               */
/* ------------------------------------------------------------------ */

export type SourceStatus = { id: string; ok: boolean; rows: number; error?: string };
export type CollectInput = {
  x4b?: { include: Set<number>; exclude: Set<number> };
  badAsn?: Set<number>;
  peeringDb?: Map<number, string[]>;
  /** Source id -> ASN -> number of the provider's prefixes announced by it. */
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
  const vetoed: number[] = [];
  for (const asn of [...types.keys()]) {
    if (curated.has(asn)) continue;
    const peering = input.peeringDb?.get(asn) ?? [];
    if (input.x4b?.exclude.has(asn) || peering.some((t) => VETO_TYPES.has(t))) {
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

/** Downloads every source and replaces `network_types`. Keeps the old table when no community list could be read. */
export async function refreshNetworks(db: Db, opts: RefreshOptions = {}): Promise<RefreshResult> {
  const get = opts.fetch ?? fetch;
  const log = opts.log ?? (() => {});
  const timeout = opts.timeoutMs ?? 60_000;
  const statuses: SourceStatus[] = [{ id: 'curated', ok: true, rows: CURATED.reduce((n, g) => n + g.asns.length, 0) }];
  const text = async (url: string) => {
    const res = await get(url, { signal: AbortSignal.timeout(timeout), headers: { 'user-agent': 'dossier-networks-refresh' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  };
  const attempt = async <T>(id: string, fn: () => Promise<T>, size: (v: T) => number): Promise<T | undefined> => {
    try {
      const value = await fn();
      statuses.push({ id, ok: true, rows: size(value) });
      log(`  ${id}: ${size(value)}`);
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      statuses.push({ id, ok: false, rows: 0, error: message.slice(0, 200) });
      log(`  ${id}: failed (${message})`);
      return undefined;
    }
  };

  const input: CollectInput = {};
  input.x4b = await attempt('x4bnet', async () => parseX4b(await text(sourceUrl('x4bnet'))), (v) => v.include.size);
  input.badAsn = await attempt('bad-asn-list', async () => parseBadAsnList(await text(sourceUrl('bad-asn-list'))), (v) => v.size);
  input.peeringDb = await attempt('peeringdb', async () => parsePeeringDb(JSON.parse(await text(sourceUrl('peeringdb')))), (v) => v.size);
  if (!input.x4b?.include.size && !input.badAsn?.size) throw new Error('no community ASN list could be read; network_types left unchanged');

  if (opts.asnData) {
    const table = decodeIpOrg(opts.asnData);
    if (!table) throw new Error('ASN data file is not a Dossier ASN table');
    input.ranges = new Map();
    for (const id of Object.keys(RANGE_PARSERS)) {
      const counts = await attempt(
        id,
        async () => {
          let url = sourceUrl(id);
          if (id === 'ranges:azure') {
            const found = azureDownloadUrl(await text(url));
            if (!found) throw new Error('download link not found');
            url = found;
          }
          const counts = new Map<number, number>();
          for (const cidr of RANGE_PARSERS[id]!(await text(url))) {
            const asn = lookupInTable(table, cidrStart(cidr))?.asn;
            if (asn) counts.set(asn, (counts.get(asn) ?? 0) + 1);
          }
          if (!counts.size) throw new Error('no prefixes mapped');
          return counts;
        },
        (v) => [...v.values()].filter((n) => n >= MIN_RANGE_PREFIXES).length,
      );
      if (counts) input.ranges.set(id, counts);
    }
  }

  const { types, vetoed } = mergeNetworkTypes(input);
  await writeNetworkTypes(db, [...types.values()], statuses);
  const byKind: Record<string, number> = {};
  for (const t of types.values()) byKind[t.kind] = (byKind[t.kind] ?? 0) + 1;
  return { rows: types.size, byKind, vetoed: vetoed.length, sources: statuses };
}

export async function writeNetworkTypes(db: Db, rows: NetworkType[], statuses: SourceStatus[]): Promise<void> {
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
      await tx.query(
        `INSERT INTO network_sources (source, ok, rows, error, fetched_at) VALUES ($1, $2, $3, $4, NOW())
           ON CONFLICT (source) DO UPDATE SET ok = EXCLUDED.ok, rows = EXCLUDED.rows, error = EXCLUDED.error, fetched_at = EXCLUDED.fetched_at`,
        [s.id, s.ok, s.rows, s.error ?? null],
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
  const { rows: sources } = await db.query<{ source: string; ok: boolean; rows: number; error: string | null; fetched_at: Date }>(
    `SELECT source, ok, rows, error, fetched_at FROM network_sources ORDER BY source`,
  );
  return { kinds, sources };
}
