import { isIP } from 'node:net';
import { scrubErrorData } from '../error-scrub.js';
import { truncateIp } from './ipstore.js';
import { isCookielessVid, relayPageviewId } from './cookieless-ids.js';
import { cleanId, cleanString, LIMITS, parseCollect, type CollectInput, type Result } from './validate.js';

export type RelayIds = { vid: string; sid: string; net: string };
export type RelayNetwork = { asn?: number; org?: string; country?: string };
export type RelayEnrichment = RelayNetwork & { prefix?: string };

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const EVENT_FIELDS: Record<string, string> = {
  visit: 'title path', pageview: 'path pvid',
  section_view: 'section label', section_enter: 'section', scroll_depth: 'pct',
  web_vitals: 'lcp inp cls fcp ttfb path', perf: 'ttfb_ms load_ms', not_found: 'path referrer',
  click_target: 'target group host path label', click_link: 'host path label', hover: 'target ms',
  js_error: 'message source line col unhandled',
  form_start: 'form engaged_ms', form_submit: 'form engaged_ms', form_invalid: 'form field',
};
const CHAT_FIELDS = 'event from engaged_ms ms reason';
const NUMBER_FIELDS = new Set('pct lcp inp cls fcp ttfb ttfb_ms load_ms ms line col engaged_ms inputs'.split(' '));

function trackerEventData(type: string, value: unknown, pageviewScope: string): Record<string, unknown> | undefined {
  const data = record(value);
  if (!data) return undefined;
  const known = type === 'chat' || type.startsWith('chat_') ? CHAT_FIELDS : Object.hasOwn(EVENT_FIELDS, type) ? EVENT_FIELDS[type] : '';
  const result: Record<string, unknown> = {};
  for (const key of ['inputs', ...(known?.split(' ').filter(Boolean) ?? [])]) {
    const value = data[key];
    if (NUMBER_FIELDS.has(key)) {
      if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
    } else if (key === 'pvid') {
      const id = cleanId(value);
      if (id) result[key] = relayPageviewId(pageviewScope, id);
    } else if (key === 'unhandled') {
      if (typeof value === 'boolean') result[key] = value;
    } else if (typeof value === 'string') result[key] = value;
  }
  // Retain click/conversion classification without copying the contact address or number.
  if ((type === 'click_link' || type === 'click_target') && (result.host === 'mailto' || result.host === 'tel')) delete result.path;
  return Object.keys(result).length ? (type === 'js_error' ? scrubErrorData(result) : result) : undefined;
}

function scalarFields(value: unknown, keys: string): Record<string, string | number | boolean> | undefined {
  const input = record(value);
  if (!input) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const key of keys.split(' ')) {
    const value = input[key];
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) out[key] = value;
  }
  return out;
}

function decodeEscapes(text: string): string {
  return text.replace(/(?:%[\da-f]{2})+/gi, (part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
}

function containsNetworkAddress(text: string): boolean {
  const candidates = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b|[\da-f]*(?::[\da-f.]*){2,}/gi);
  return candidates?.some((address) => isIP(address) !== 0) ?? false;
}

export function hasNetworkAddress(text: string): boolean {
  return containsNetworkAddress(decodeEscapes(text));
}

/** Recognize literal addresses even in fields such as an error string or a page URL. */
export function hasPersonalAddress(text: string): boolean {
  const decoded = decodeEscapes(text);
  return /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/i.test(decoded) || containsNetworkAddress(decoded);
}

export function hasRelayAddressInMetadata(ua: string, lang: string, org = ''): boolean {
  // Product/version tokens in UAs can look like IPv4 addresses (e.g. Chrome/131.0.0.0).
  return [ua.replace(/\b[\w.-]+\/\d+(?:\.\d+){1,3}\b/g, ''), lang, org].some(hasPersonalAddress);
}

export function relayIds(value: unknown): RelayIds | null {
  const ids = record(value);
  if (!ids || !isCookielessVid(ids.vid) ||
      typeof ids.sid !== 'string' || !/^cs_[\w-]{24}$/.test(ids.sid) ||
      typeof ids.net !== 'string' || !/^nh_[\w-]{22}$/.test(ids.net)) return null;
  return { vid: ids.vid, sid: ids.sid, net: ids.net };
}

export function relayPrefix(ip: string): string | null {
  const prefix = truncateIp(ip);
  return prefix ? `${prefix}/${prefix.includes(':') ? '48' : '24'}` : null;
}

export function parseRelayEnrichment(value: unknown): RelayEnrichment | null {
  if (value == null) return {};
  const input = record(value);
  if (!input) return null;
  const { prefix, asn, org, country } = input;
  if (prefix !== undefined) {
    if (typeof prefix !== 'string' || prefix.length > 64 || relayPrefix(prefix.split('/')[0]!) !== prefix ||
        asn !== undefined || org !== undefined || country !== undefined) return null;
    return { prefix };
  }
  if (asn !== undefined && (typeof asn !== 'number' || !Number.isInteger(asn) || asn < 1 || asn > 0xffffffff)) return null;
  if (org !== undefined && typeof org !== 'string') return null;
  if (country !== undefined && (typeof country !== 'string' || !/^[A-Za-z]{2}$/.test(country))) return null;
  return { asn, org: cleanString(org, 120) ?? undefined, country: country?.toUpperCase() };
}

/** Project tracker fields for the wire. Repeated page summaries still share their nonce. */
export function relayTrackerBody(wire: Record<string, unknown>, ids: RelayIds, pageviewScope = ids.sid): Record<string, unknown> {
  const { events } = wire;
  const summary = record(wire.summary);
  const pvid = cleanId(summary?.pageview_id);
  const dwell = (value: unknown) => Array.isArray(value) ? value.map((d) => scalarFields(d, 'key seconds label')) : undefined;
  return {
    ...scalarFields(wire, 'page referrer is_mobile orientation internal link_pending'),
    vid: ids.vid, sid: ids.sid, cookieless: true,
    client: scalarFields(wire.client, 'webdriver screen tz lang'),
    summary: summary ? {
      ...scalarFields(summary, 'seq started_at session_seconds active_seconds idle_seconds interactions first_interaction_seconds overlays_unique max_scroll_pct'),
      pageview_id: pvid ? relayPageviewId(pageviewScope, pvid) : undefined,
      sections: dwell(summary.sections), overlays: dwell(summary.overlays),
      pages: Array.isArray(summary.pages) ? summary.pages.filter((p) => typeof p === 'string') : undefined,
    } : undefined,
    events: Array.isArray(events) ? events.map((value) => {
      const event = record(value);
      if (!event || typeof event.type !== 'string') return null;
      return { ...scalarFields(event, 'type ts seq'), data: trackerEventData(event.type, event.data, pageviewScope) };
    }) : undefined,
  };
}

/** Reuse the browser validator. Only server-derived identity is passed to the writer. */
export function parseRelayCollect(body: unknown, ids: RelayIds): Result<CollectInput> {
  const wire = record(body);
  if (!wire) return { ok: false, error: 'body must be an object' };
  if (Array.isArray(wire.events) && wire.events.length > LIMITS.eventsPerRequest) return parseCollect({ ...wire, vid: ids.vid, sid: ids.sid });
  const projected = relayTrackerBody(wire, ids);
  if (hasPersonalAddress(JSON.stringify(projected))) return { ok: false, error: 'personal address in relay payload' };
  return parseCollect(projected);
}
