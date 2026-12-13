import { LIMITS } from './validate.js';

export const RELAY_UA_CHARS = 500;
export const RELAY_LANG_CHARS = 200;
export const RELAY_ORG_CHARS = 120;
export const RELAY_HOST_CHARS = 253;

/** Accept a host or an HTTP(S) origin. A bare :80 or :443 uses its standard scheme. */
export function relaySourceUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const host = value.trim();
  try {
    const scheme = host.endsWith(':80') ? 'http' : 'https';
    const url = new URL(host.includes('://') ? host : `${scheme}://${host}`);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length <= RELAY_HOST_CHARS &&
      !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

// Bound the stream by the largest projected tracker body plus a complete wire envelope.
// A JSON-escaped code unit can take six bytes. The enrichment form with an org is the largest.
const maxMetadata = {
  site: 's'.repeat(40), ids: { vid: `cl_${'v'.repeat(24)}`, sid: `cs_${'s'.repeat(24)}`, net: `nh_${'n'.repeat(22)}` },
  previousVid: `cl_${'v'.repeat(24)}`, host: `https://${'h'.repeat(RELAY_HOST_CHARS)}:65535`,
  ua: '\0'.repeat(RELAY_UA_CHARS), lang: '\0'.repeat(RELAY_LANG_CHARS),
  enrich: { asn: 0xffffffff, org: '\0'.repeat(RELAY_ORG_CHARS), country: 'XX' }, body: null,
};

export const RELAY_WIRE_BYTES = LIMITS.collectBodyBytes + Buffer.byteLength(JSON.stringify(maxMetadata)) - 'null'.length;

export function relayBodyTooLarge(body: Record<string, unknown>): boolean {
  return Buffer.byteLength(JSON.stringify(body)) > LIMITS.collectBodyBytes;
}
