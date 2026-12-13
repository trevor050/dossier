import { isIP } from 'node:net';
import type { decodeIpOrg } from './server/asn.js';
import { cookielessCandidates, cookielessSiteKey, hashNetwork, networkOf, normalizeIp, previousUtcDay, utcDay } from './server/cookieless-ids.js';
import { collectPathAllowed, parsePathPolicy, referrerForPolicy, type PathPolicy } from './server/paths.js';
import { parseRelayEnrichment, record, relayPrefix, relayTrackerBody, scrubRelayMetadata, type RelayNetwork } from './server/relay-payload.js';
import { RELAY_LANG_CHARS, RELAY_UA_CHARS, RELAY_WIRE_BYTES, relayBodyTooLarge, relaySourceUrl } from './server/relay-limits.js';
import { LIMITS, parseCollect } from './server/validate.js';
import { isRelayCollectorDetail, type RelayInvalidDetail } from './relay-errors.js';

export type { RelayInvalidDetail } from './relay-errors.js';

type AsnTable = NonNullable<ReturnType<typeof decodeIpOrg>>;

export type RelayOptions = {
  url: string | URL;
  serverKey: string | undefined;
  site: string;
  /** Fetch today's salt and read yesterday's if it exists. Return null for missing history. */
  dailySalt: (utcDay: string) => Buffer | null | Promise<Buffer | null>;
  timeoutMs?: number;
  paths?: PathPolicy;
  /** Trusted outbound headers, evaluated for each attempt. Content-Type is reserved. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  fetch?: typeof globalThis.fetch;
  /** Use a local lookup, decoded 0.4 ASN table, or its binary data instead of sending a prefix. */
  asnLookup?: AsnTable | Uint8Array | ((ip: string) => RelayNetwork | undefined | Promise<RelayNetwork | undefined>);
};

export type RelayMeta = {
  ip: string;
  userAgent?: string;
  acceptLanguage?: string;
  gpc?: boolean | string | number;
  dnt?: boolean | string | number;
  now?: Date | number;
  /** Trusted host or HTTP(S) origin of the tracked page. Required for the default site. */
  host?: string;
  enrich?: RelayNetwork;
};

export type RelayResult =
  | { sent: true; reason?: never; detail?: never }
  | { sent: false; reason: 'gpc' | 'dnt' | 'path' | 'salt' | 'http' | 'timeout'; detail?: never }
  | { sent: false; reason: 'invalid'; detail: RelayInvalidDetail };

function invalid(detail: RelayInvalidDetail): RelayResult {
  return { sent: false, reason: 'invalid', detail };
}

function signalEnabled(value: RelayMeta['gpc']): boolean {
  return value === true || value === 1 || value === '1';
}

export function createRelay(options: RelayOptions): { forward(bodyText: string, meta: RelayMeta): Promise<RelayResult> } {
  let url: URL | undefined;
  try {
    const candidate = new URL(options.url);
    if (['https:', 'http:'].includes(candidate.protocol) && !candidate.username && !candidate.password) {
      candidate.searchParams.set('kind', 'relay');
      candidate.hash = '';
      url = candidate;
    }
  } catch {
    // Invalid configuration is reported through forward's result.
  }
  const { site, serverKey, dailySalt, asnLookup } = options;
  const paths = parsePathPolicy(options.paths);
  const timeoutMs = options.timeoutMs ?? 1500;

  async function forward(bodyText: string, meta: RelayMeta): Promise<RelayResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      if (signalEnabled(meta.gpc)) return { sent: false, reason: 'gpc' };
      if (signalEnabled(meta.dnt)) return { sent: false, reason: 'dnt' };
      if (!url) return invalid('url');
      if (!serverKey || !/^dsk_[\w-]{43}$/.test(serverKey)) return invalid('server_key');
      if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(site)) return invalid('site');
      if (options.paths !== undefined && !paths) return invalid('paths');
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return invalid('timeout_ms');
      const source = relaySourceUrl(meta.host);
      if ((site === 'default' || meta.host !== undefined) && !source) return invalid('host');
      const ip = normalizeIp(meta.ip);
      const network = ip && isIP(ip) ? networkOf(ip) : null;
      const prefix = network && ip ? relayPrefix(ip) : null;
      const now = new Date(meta.now ?? Date.now());
      if (!ip || !network || !prefix) return invalid('ip');
      if (!Number.isFinite(now.getTime())) return invalid('now');
      if (typeof bodyText !== 'string') return invalid('body_shape');
      if (Buffer.byteLength(bodyText) > LIMITS.collectBodyBytes) return invalid('body_size');
      let raw;
      try {
        raw = record(JSON.parse(bodyText));
      } catch {
        return invalid('body_json');
      }
      if (!raw) return invalid('body_shape');
      const parsed = parseCollect(raw, now.getTime());
      if (!parsed.ok) return invalid(parsed.detail);
      if (parsed.value.internal) return invalid('internal');
      if (!collectPathAllowed(paths, parsed.value)) return { sent: false, reason: 'path' };

      const timeout = new Promise<RelayResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ sent: false, reason: 'timeout' });
        }, timeoutMs);
      });
      const send = async (): Promise<RelayResult> => {
        let salt: string;
        let previousSalt: string | null;
        try {
          const [bytes, previous] = await Promise.all([dailySalt(utcDay(now)), dailySalt(previousUtcDay(now))]);
          if (!Buffer.isBuffer(bytes) || bytes.length !== 32) return { sent: false, reason: 'salt' };
          if (previous !== null && (!Buffer.isBuffer(previous) || previous.length !== 32)) return { sent: false, reason: 'salt' };
          salt = bytes.toString('base64url');
          previousSalt = previous?.toString('base64url') ?? null;
        } catch {
          return { sent: false, reason: 'salt' };
        }
        const userAgent = (meta.userAgent ?? '').slice(0, RELAY_UA_CHARS);
        const { vid, sid, previousVid } = cookielessCandidates(salt, previousSalt, cookielessSiteKey(site, source?.host ?? ''), ip, userAgent, now);
        const net = hashNetwork(salt, network);
        let enrich = parseRelayEnrichment(meta.enrich);
        if (enrich?.prefix) return invalid('enrichment');
        if (!meta.enrich) {
          if (typeof asnLookup === 'function') enrich = parseRelayEnrichment(await asnLookup(ip));
          else if (asnLookup) {
            const { decodeIpOrg, lookupInTable } = await import('./server/asn.js');
            const table = asnLookup instanceof Uint8Array ? decodeIpOrg(asnLookup) : asnLookup;
            if (!table) return invalid('asn_table');
            enrich = parseRelayEnrichment(lookupInTable(table, ip));
          } else enrich = { prefix };
        }
        if (!enrich) return invalid('enrichment');
        const { ua, lang, org } = scrubRelayMetadata(userAgent, (meta.acceptLanguage ?? '').slice(0, RELAY_LANG_CHARS), enrich.org);
        const allowedReferrer = referrerForPolicy(parsed.value.referrer, paths, (host) => source?.hostname.replace(/\.$/, '') === host, false);
        // Keep the path until the collector applies its independent policy. Queries and fragments stay on the host.
        const referrer = allowedReferrer ? new URL(allowedReferrer) : null;
        raw.referrer = referrer ? referrer.origin + referrer.pathname : undefined;
        // Forward the tracker envelope with server-derived identity. Discard unknown top-level fields.
        const ids = { vid, sid, net };
        // Keep the page-view nonce stable while the collector decides whether to reuse an older session.
        const body = relayTrackerBody(raw, ids, serverKey);
        if (relayBodyTooLarge(body)) return invalid('body_size');
        if (paths) {
          const projected = parseCollect(body, now.getTime());
          if (!projected.ok || !collectPathAllowed(paths, projected.value)) return { sent: false, reason: 'path' };
        }
        const wire = JSON.stringify({ site, ids, previousVid: previousVid ?? undefined, host: source?.origin, enrich: { ...enrich, org }, ua, lang, body });
        if (Buffer.byteLength(wire) > RELAY_WIRE_BYTES) return invalid('envelope_size');
        for (let attempt = 0; attempt < 2; attempt++) {
          if (controller.signal.aborted) return { sent: false, reason: 'timeout' };
          let headers: Headers;
          try {
            const extra = options.headers ? record(await options.headers()) : {};
            if (!extra || Object.values(extra).some((value) => typeof value !== 'string')) return invalid('headers');
            headers = new Headers(extra as Record<string, string>);
          } catch {
            return invalid('headers');
          }
          if (headers.has('content-type')) return invalid('content_type');
          headers.set('content-type', 'application/json');
          if (!headers.has('x-dossier-key')) {
            if (headers.has('authorization')) headers.set('x-dossier-key', serverKey);
            else headers.set('authorization', `Bearer ${serverKey}`);
          }
          if (controller.signal.aborted) return { sent: false, reason: 'timeout' };
          const response = await (options.fetch ?? globalThis.fetch)(url, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers, body: wire,
          });
          if (response.status === 400 || response.status === 413) {
            const error = record(await response.json().catch(() => null));
            if (error?.error === 'invalid' && isRelayCollectorDetail(error.detail)) return invalid(error.detail);
            return { sent: false, reason: 'http' };
          }
          void response.body?.cancel().catch(() => {});
          if (response.ok) return { sent: true };
          if (response.status === 429 && attempt === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            continue;
          }
          if (response.status < 500 || response.status >= 600) break;
        }
        return { sent: false, reason: 'http' };
      };
      return await Promise.race([send().catch((): RelayResult => ({ sent: false, reason: controller.signal.aborted ? 'timeout' : 'http' })), timeout]);
    } catch {
      return invalid('input');
    } finally {
      clearTimeout(timer);
    }
  }

  return { forward };
}
