import type { Range } from './types';
import { href, useRoute } from './route';

export type Metric = 'visits' | 'people' | 'views' | 'engaged' | 'conversions';
type Totals = Record<Metric, number>;
type Summary = Totals & { seconds: number | null; returning: number };
export type Bucket = Record<Metric, number | null> & { key: string; previous: Totals | null };
export type Breakdown = { label: string; visits: number; engaged: number; conversions: number };
export type Pulse = {
  tz: string;
  range: string;
  from: string;
  to: string;
  firstData: string | null;
  truncated: boolean;
  hourly: boolean;
  quality: {
    total: number;
    included: number;
    tiers: Array<{
      key: string;
      label: string;
      visits: number;
      included: number;
      reasons?: Array<{ reason: string; visits: number }>;
    }>;
  };
  current: Summary;
  previous: Summary | null;
  series: Bucket[];
  hours: number[][];
  pages: Array<{
    path: string;
    label: string;
    views: number;
    visits: number;
    seconds: number | null;
    deep: number;
    exits: number;
  }>;
  sources: Breakdown[];
  networks: Breakdown[];
  places: Breakdown[];
  devices: Breakdown[];
  campaigns: Breakdown[];
  actions: Array<{
    key: string;
    label: string;
    visits: number;
    count: number;
    page: string;
    subject?: string;
    subjectLabel?: string;
  }>;
  sections: Array<{ key: string; label: string; page: string; visits: number; seconds: number }>;
};
export const visitsUrl = (range: Range, filters: Record<string, string | undefined> = {}) =>
  href('/site/visits', { r: range, ...filters });
export const dimensions = {
  sources: ['Sources', 'sourceLabel'],
  campaigns: ['Campaigns', 'campaign'],
  places: ['Locations', 'place'],
  networks: ['Networks', 'network'],
  devices: ['Devices', 'device'],
} as const;
export type Dimension = keyof typeof dimensions;
export function audience(query: URLSearchParams): Record<string, string> {
  const by = query.get('by');
  const match = query.get('match');
  if (!match || !by || !Object.hasOwn(dimensions, by)) return {};
  return { [dimensions[by as Dimension][1]]: match };
}
export function useDrilldown() {
  const { query } = useRoute();
  const scope = audience(query);
  return (range: Range, filters: Record<string, string | undefined> = {}) =>
    visitsUrl(range, { ...scope, ...filters });
}
export const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const clockHour = (i: number) => (i % 12 || 12) + (i < 12 ? 'am' : 'pm');
export function localLabel(key: string) {
  if (key.includes('T')) return clockHour(Number(key.slice(11, 13)));
  const d = new Date(key + 'T12:00:00Z');
  return Number.isNaN(d.getTime())
    ? key
    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}
