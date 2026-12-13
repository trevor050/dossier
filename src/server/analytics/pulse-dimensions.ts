import { hourKey } from './range.js';
import type { Visit } from './visits.js';

export function pulseSourceLabel(v: Visit): string {
  const { channel, source } = v.attribution;
  if (v.sourceLabelled && v.linkLabel) return `${channel}: ${v.linkLabel}`;
  // Named link labels can identify individual contacts, so aggregate them as Link.
  if (channel === 'Direct' || channel === 'Link') return channel;
  return `${channel}: ${source}`;
}

export function pulseCampaignLabel(v: Visit): string | null {
  const name = v.attribution.campaign?.name;
  return name && name !== '(none)' ? name : null;
}

export const pulseNetworkLabel = (v: Visit) => v.org || 'Unknown';
export const pulsePlaceLabel = (v: Visit) => [v.geo.city, v.geo.region, v.geo.country].filter(Boolean).join(', ') || 'Unknown';
export const pulseDeviceLabel = (v: Visit) => [v.device.type, v.device.browser, v.device.os].filter(Boolean).join(' · ');
export const pulseEngaged = (v: Visit) => (v.engaged ?? 0) >= 10 || v.views.length >= 2;

export function pulseLocalTime(timestamp: number, timezone: string) {
  const bucket = hourKey(timestamp, timezone);
  const localDate = new Date(`${bucket.slice(0, 10)}T00:00:00Z`);
  return { bucket, weekday: (localDate.getUTCDay() + 6) % 7, hour: Number(bucket.slice(-2)) };
}
