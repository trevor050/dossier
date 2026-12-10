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
import type { Strip } from './site';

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
export const useOverview = (range: Range, seg?: string) =>
  useQuery({ queryKey: ['overview', range, seg ?? ''], queryFn: () => get<OverviewData>('analytics.overview', { range, seg }), staleTime: STALE });
export const useContent = (range: Range, seg?: string) =>
  useQuery({ queryKey: ['content', range, seg ?? ''], queryFn: () => get<ContentData>('analytics.content', { range, seg }), staleTime: STALE });
export const useAcquisition = (range: Range, seg?: string) =>
  useQuery({ queryKey: ['acquisition', range, seg ?? ''], queryFn: () => get<AcquisitionData>('analytics.acquisition', { range, seg }), staleTime: STALE });
export const useQuality = (range: Range, seg?: string) =>
  useQuery({ queryKey: ['quality', range, seg ?? ''], queryFn: () => get<QualityData>('analytics.quality', { range, seg }), staleTime: STALE });
export const useVisits = (range: Range, filters: { q?: string; org?: string; pg?: string; src?: string; seg?: string; sid?: string; qt?: string; offset?: number } = {}) =>
  useQuery({
    queryKey: ['visits', range, filters],
    queryFn: () => get<VisitsData>('analytics.visits', { range, ...filters }),
    staleTime: STALE,
  });

/** Every visit in range (the visits route pages by 40). The prototype's raw material for the Site model. */
export const useAllVisits = (range: Range, seg?: string) =>
  useQuery({
    queryKey: ['all-visits', range, seg ?? ''],
    queryFn: async () => {
      const first = await get<VisitsData>('analytics.visits', { range, seg });
      const size = first.stories.length || 1;
      const offsets: number[] = [];
      for (let o = size; o < Math.min(first.total, 2000); o += size) offsets.push(o);
      const rest: VisitsData[] = [];
      for (let i = 0; i < offsets.length; i += 6) {
        rest.push(...(await Promise.all(offsets.slice(i, i + 6).map((offset) => get<VisitsData>('analytics.visits', { range, seg, offset })))));
      }
      const seen = new Set<string>();
      const stories = [first, ...rest].flatMap((r) => r.stories).filter((s) => !seen.has(s.sid) && !!seen.add(s.sid));
      return { total: first.total, summary: first.summary, stories };
    },
    staleTime: 5 * STALE,
  });

export type AttentionData = { total: number; strips: Strip[]; sections_since: string | null };
export const useAttention = (range: Range, seg?: string, pg?: string) =>
  useQuery({ queryKey: ['attention', range, seg ?? '', pg ?? ''], queryFn: () => get<AttentionData>('analytics.attention', { range, seg, pg }), staleTime: STALE });

export type PageDetail = {
  path: string;
  from: Array<{ key: string; visits: number }>;
  next: Array<{ key: string; visits: number }>;
  clicks: Array<{ label: string; target: string; type: string; clicks: number; visits: number }>;
  vitals: Array<{ metric: string; p75: number | null; samples: number }>;
};
export const usePageDetail = (path: string | null, range: Range, seg?: string) =>
  useQuery({ queryKey: ['page', path, range, seg ?? ''], queryFn: () => get<PageDetail>('analytics.page', { path: path!, range, seg }), enabled: !!path, staleTime: STALE });

export type DeploysRaw = { deploys: Array<{ at: string; sha: string }>; commits: Array<{ at: string; sha: string; title: string; files: string[] }> };
export const useDeploys = () =>
  useQuery({
    queryKey: ['deploys'],
    queryFn: async (): Promise<DeploysRaw> => {
      if (fixtureMode !== 'off') {
        const { fixture } = await import('../fixtures');
        return fixture('deploys', {}, fixtureMode) as DeploysRaw;
      }
      const res = await fetch(import.meta.env.DEV ? '/__dev/deploys' : `${BASE}?api=deploys&site=${SITE}`);
      if (!res.ok) throw new ApiError(res.status, 'Deploy history unavailable');
      return res.json() as Promise<DeploysRaw>;
    },
    staleTime: 10 * STALE,
    retry: 0,
  });

export type LinkRow = { id: string; slug: string; label: string | null };
export const useLinks = () =>
  useQuery({
    queryKey: ['links'],
    queryFn: async () => (fixtureMode !== 'off' ? { links: [] as LinkRow[] } : get<{ links: LinkRow[] }>('links')),
    staleTime: 10 * STALE,
  });
