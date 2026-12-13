import { isIP } from 'node:net';
import type { decodeIpOrg } from './server/asn.js';
import { cookielessBucketSid, cookielessSiteKey, cookielessVid, hashNetwork, networkOf, normalizeIp, utcDay } from './server/cookieless-ids.js';
import { collectPathAllowed, parsePathPolicy, type PathPolicy } from './server/paths.js';
import { hasPersonalAddress, hasRelayAddressInMetadata, parseRelayEnrichment, record, relayPrefix, relayTrackerBody, type RelayNetwork } from './server/relay-payload.js';
import { LIMITS, parseCollect } from './server/validate.js';

type AsnTable = NonNullable<ReturnType<typeof decodeIpOrg>>;

export type RelayOptions = {
  url: string | URL;
  serverKey: string | undefined;
  site: string;
  dailySalt: (utcDay: string) => Buffer | Promise<Buffer>;
  timeoutMs?: number;
  paths?: PathPolicy;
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
  /** Host of the tracked page, including its port if present. Used only for the default site. */
  host?: string;
  enrich?: RelayNetwork;
};

export type RelayResult = { sent: boolean; reason?: 'gpc' | 'dnt' | 'invalid' | 'path' | 'salt' | 'http' | 'timeout' };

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
      if (!url || !/^dsk_[\w-]{43}$/.test(serverKey ?? '') || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(site) ||
          (options.paths !== undefined && !paths) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return { sent: false, reason: 'invalid' };
      const ip = normalizeIp(meta.ip);
      const network = ip && isIP(ip) ? networkOf(ip) : null;
      const prefix = network && ip ? relayPrefix(ip) : null;
      const now = new Date(meta.now ?? Date.now());
      if (!ip || !network || !prefix || !Number.isFinite(now.getTime()) || Buffer.byteLength(bodyText) > LIMITS.collectBodyBytes) {
        return { sent: false, reason: 'invalid' };
      }
      const raw = record(JSON.parse(bodyText));
      const parsed = parseCollect(raw, now.getTime());
      if (!raw || !parsed.ok || parsed.value.internal) return { sent: false, reason: 'invalid' };
      if (!collectPathAllowed(paths, parsed.value)) return { sent: false, reason: 'path' };

      const timeout = new Promise<RelayResult>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ sent: false, reason: 'timeout' });
        }, timeoutMs);
      });
      const send = async (): Promise<RelayResult> => {
        let salt: string;
        try {
          const bytes = await dailySalt(utcDay(now));
          if (!Buffer.isBuffer(bytes) || bytes.length !== 32) return { sent: false, reason: 'salt' };
          salt = bytes.toString('base64url');
        } catch {
          return { sent: false, reason: 'salt' };
        }
        const ua = (meta.userAgent ?? '').slice(0, 500);
        const lang = (meta.acceptLanguage ?? '').slice(0, 200);
        const vid = cookielessVid(salt, cookielessSiteKey(site, meta.host ?? url!.host), ip, ua);
        const sid = cookielessBucketSid(vid, now);
        const net = hashNetwork(salt, network);
        let enrich = parseRelayEnrichment(meta.enrich);
        if (enrich?.prefix) return { sent: false, reason: 'invalid' };
        if (!meta.enrich) {
          if (typeof asnLookup === 'function') enrich = parseRelayEnrichment(await asnLookup(ip));
          else if (asnLookup) {
            const { decodeIpOrg, lookupInTable } = await import('./server/asn.js');
            const table = asnLookup instanceof Uint8Array ? decodeIpOrg(asnLookup) : asnLookup;
            if (!table) return { sent: false, reason: 'invalid' };
            enrich = parseRelayEnrichment(lookupInTable(table, ip));
          } else enrich = { prefix };
        }
        if (!enrich) return { sent: false, reason: 'invalid' };
        // Forward the tracker envelope with server-derived identity. Discard unknown top-level fields.
        const ids = { vid, sid, net };
        const body = relayTrackerBody(raw, ids);
        if (hasPersonalAddress(JSON.stringify(body)) || hasRelayAddressInMetadata(ua, lang, enrich.org)) return { sent: false, reason: 'invalid' };
        if (paths) {
          const projected = parseCollect(body, now.getTime());
          if (!projected.ok || !collectPathAllowed(paths, projected.value)) return { sent: false, reason: 'path' };
        }
        const wire = JSON.stringify({ site, ids, enrich, ua, lang, body });
        for (let attempt = 0; attempt < 2; attempt++) {
          if (controller.signal.aborted) return { sent: false, reason: 'timeout' };
          const response = await fetch(url!, {
            method: 'POST', redirect: 'error', signal: controller.signal,
            headers: { authorization: `Bearer ${serverKey}`, 'content-type': 'application/json' },
            body: wire,
          });
          void response.body?.cancel().catch(() => {});
          if (response.ok) return { sent: true };
          if (response.status < 500 || response.status >= 600) break;
        }
        return { sent: false, reason: 'http' };
      };
      return await Promise.race([send().catch((): RelayResult => ({ sent: false, reason: controller.signal.aborted ? 'timeout' : 'http' })), timeout]);
    } catch {
      return { sent: false, reason: 'invalid' };
    } finally {
      clearTimeout(timer);
    }
  }

  return { forward };
}
