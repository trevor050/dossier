import { useQuery } from '@tanstack/react-query';
import type {
  AcquisitionData,
  CampaignsData,
  ContentData,
  InboxData,
  OverviewData,
  ProspectDetail,
  ProspectsData,
  QualityData,
  Range,
  Send,
  SendAnalytics,
  VisitsData,
} from './types';

/** `?fixtures=1` (or VITE_FIXTURES=1) serves synthetic data; `?fixtures=worst` the stress set. */
export const fixtureMode: 'off' | 'demo' | 'worst' | 'empty' = (() => {
  const p = new URLSearchParams(location.search).get('fixtures');
  if (p === 'worst' || p === 'empty') return p;
  if (p === '1' || p === 'demo' || import.meta.env.VITE_FIXTURES === '1') return 'demo';
  return 'off';
})();

export const SITE = new URLSearchParams(location.search).get('site') ?? import.meta.env.VITE_SITE ?? 'aentech';
export const ATTIO_URL: string | null = import.meta.env.VITE_ATTIO_URL ?? null;

/** Same-origin admin API. In production Dossier serves this app at its admin path. */
const BASE = import.meta.env.DEV ? '/api/admin' : location.pathname;

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function get<T>(route: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  if (fixtureMode !== 'off') {
    const { fixture } = await import('../fixtures');
    await new Promise((r) => setTimeout(r, 180));
    return fixture(route, params, fixtureMode) as T;
  }
  const q = new URLSearchParams({ api: route, site: SITE });
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const res = await fetch(`${BASE}?${q}`, { credentials: 'same-origin' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ApiError(res.status, res.status === 401 ? 'Signed out' : body.slice(0, 160) || res.statusText);
  }
  return res.json() as Promise<T>;
}

const STALE = 60_000;

export const useSends = () => useQuery({ queryKey: ['sends'], queryFn: () => get<{ sends: Send[] }>('sends'), staleTime: STALE });
export const useSendAnalytics = () =>
  useQuery({ queryKey: ['send_analytics'], queryFn: () => get<{ sends: SendAnalytics[] }>('send_analytics'), staleTime: STALE });
export const useProspects = () =>
  useQuery({ queryKey: ['prospects'], queryFn: () => get<ProspectsData>('prospects', { range: 'all' }), staleTime: STALE });
export const useProspect = (pid: string | null) =>
  useQuery({ queryKey: ['prospect', pid], queryFn: () => get<ProspectDetail>('prospect', { id: pid! }), enabled: !!pid, staleTime: STALE });
export const useCampaigns = () =>
  useQuery({ queryKey: ['campaigns'], queryFn: () => get<CampaignsData>('campaigns', { range: 'all' }), staleTime: STALE });
export const useInbox = (q?: string) =>
  useQuery({ queryKey: ['inbox', q ?? ''], queryFn: () => get<InboxData>('inbox', { q, limit: 100 }), staleTime: STALE });
export const useOverview = (range: Range) =>
  useQuery({ queryKey: ['overview', range], queryFn: () => get<OverviewData>('analytics.overview', { range }), staleTime: STALE });
export const useContent = (range: Range) =>
  useQuery({ queryKey: ['content', range], queryFn: () => get<ContentData>('analytics.content', { range }), staleTime: STALE });
export const useAcquisition = (range: Range) =>
  useQuery({ queryKey: ['acquisition', range], queryFn: () => get<AcquisitionData>('analytics.acquisition', { range }), staleTime: STALE });
export const useQuality = (range: Range) =>
  useQuery({ queryKey: ['quality', range], queryFn: () => get<QualityData>('analytics.quality', { range }), staleTime: STALE });
export const useVisits = (range: Range, filters: { q?: string; org?: string; pg?: string; src?: string; seg?: string; sid?: string; qt?: string; offset?: number } = {}) =>
  useQuery({
    queryKey: ['visits', range, filters],
    queryFn: () => get<VisitsData>('analytics.visits', { range, ...filters }),
    staleTime: STALE,
  });
