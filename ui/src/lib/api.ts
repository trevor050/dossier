import { dashboard } from './dashboard';
import { useQueries, useQuery } from '@tanstack/react-query';
import type {
  AcquisitionData,
  CampaignsData,
  ContentData,
  InboxData,
  OverviewData,
  ProspectDetail,
  ProspectRow,
  ProspectsData,
  QualityData,
  Range,
  Send,
  SendAnalytics,
  VisitsData,
} from './types';
import { configurePages, viewsOf, pageStats, paths, problems, type Strip, type Deploy, type Compare, type PageStat, type PathRow, type Problem } from './site';
import { TEAM, configureTeam, configureArms, type Org, type Person, type Task, type Upcoming } from './model';
import { configureTimezone } from './format';
import { setMe } from './local';
import { hydrateTaskStates, type TaskState, type TaskPatch } from './local';

/** `?fixtures=1` (or VITE_FIXTURES=1) serves synthetic data; `?fixtures=worst` the stress set. */
/**
 * Who is signed in. Cloudflare Access serves the identity-provider profile (with the display name)
 * at /cdn-cgi/access/get-identity; its first name picks the teammate. The server's email match
 * (`me` on outreach.graph) is the fallback, for example when Access is not in front of Dossier.
 */
let serverMe: string | null = null;
let accessName: string | null = null;
function resolveMe() {
  const first = accessName?.trim().split(/\s+/)[0]?.toLowerCase();
  const byName = first ? TEAM.find((m) => m !== 'Unassigned' && m.toLowerCase() === first) : undefined;
  const me = byName ?? (serverMe && TEAM.includes(serverMe) ? serverMe : 'Unassigned');
  setMe(me, accessName);
}
export function loadAccessIdentity() {
  if (__DOSSIER_EMBED__) return;
  fetch('/cdn-cgi/access/get-identity', { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { name?: unknown } | null) => {
      if (typeof j?.name === 'string' && j.name.trim()) { accessName = j.name.trim(); resolveMe(); }
    })
    .catch(() => { /* not behind Access: the server's match stands */ });
}

export const fixtureMode: 'off' | 'demo' | 'worst' | 'empty' = __DOSSIER_EMBED__
  ? 'off'
  : (() => {
      const p = new URLSearchParams(location.search).get('fixtures');
      if (p === 'worst' || p === 'empty') return p;
      if (p === '1' || p === 'demo' || import.meta.env.VITE_FIXTURES === '1') return 'demo';
      return 'off';
    })();

export let SITE: string = __DOSSIER_EMBED__
  ? 'default'
  : new URLSearchParams(location.search).get('site') ?? import.meta.env.VITE_SITE ?? document.querySelector<HTMLMetaElement>('meta[name="dossier-default-site"]')?.content ?? 'default';
export const ATTIO_URL: string | null = import.meta.env.VITE_ATTIO_URL ?? null;

/**
 * Embed mode (`@trevor050/dossier/embed`): the host owns the network. Every request is
 * `fetcher(route, { site, ...params })`; the host proxies it to the admin API (`?api=<route>&...params`).
 */
export type Fetcher = (route: string, params: Record<string, string>) => Promise<unknown>;
let hostFetcher: Fetcher | null = null;
export function configureEmbedClient(site: string, fetcher: Fetcher) {
  SITE = site;
  hostFetcher = fetcher;
}

/** Same-origin admin API. In production Dossier serves this app at its admin path. */
const base = () => (import.meta.env.DEV ? '/api/admin' : location.pathname);

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function get<T>(route: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  if (fixtureMode !== 'off') {
    const { fixture } = await import('../fixtures');
    await new Promise((r) => setTimeout(r, 180));
    return fixture(route, params, fixtureMode) as T;
  }
  const q: Record<string, string> = { site: SITE };
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q[k] = String(v);
  const data = __DOSSIER_EMBED__ ? await viaHost(route, q) : await sameOrigin(route, q);
  const tz = data.timezone || data.tz || data.window?.tz;
  if (tz) configureTimezone(tz);
  if (data.page_groups)configurePages(data.page_groups);
  if (data.team) { configureTeam(data.team, data.site_name ?? ''); serverMe = data.me ?? null; resolveMe(); }
  return data as T;
}

type Json = any;

async function sameOrigin(route: string, q: Record<string, string>): Promise<Json> {
  const res = await fetch(`${base()}?${new URLSearchParams({ api: route, ...q })}`, { credentials: 'same-origin' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ApiError(res.status, res.status === 401 ? 'Signed out' : body.slice(0, 160) || res.statusText);
  }
  return res.json();
}

/** The host's fetcher; a rejection with a numeric `status` becomes an ApiError like a failed fetch. */
async function viaHost(route: string, q: Record<string, string>): Promise<Json> {
  if (!hostFetcher) throw new ApiError(0, 'Dossier embed is not mounted.');
  let data: unknown;
  try {
    data = await hostFetcher(route, q);
  } catch (err) {
    const status = typeof (err as { status?: unknown } | null)?.status === 'number' ? (err as { status: number }).status : 0;
    const message = err instanceof Error ? err.message : String(err);
    throw new ApiError(status, status === 401 ? 'Signed out' : message.slice(0, 160) || 'Request failed');
  }
  if (!data || typeof data !== 'object') throw new ApiError(0, `No data for ${route}.`);
  return data;
}

const STALE = 60_000;

export const useSends = (enabled = true) => useQuery({enabled,  queryKey: ['sends'], queryFn: () => get<{ sends: Send[] }>('sends'), staleTime: STALE });
export const useSendAnalytics = (enabled = true) =>
  useQuery({enabled,  queryKey: ['send_analytics'], queryFn: () => get<{ sends: SendAnalytics[] }>('send_analytics'), staleTime: STALE });
export const useProspects = (enabled = true) =>
  useQuery({enabled,  queryKey: ['prospects'], queryFn: () => get<ProspectsData>('prospects', { range: 'all' }), staleTime: STALE });
export const useProspect = (pid: string | null) =>
  useQuery({ queryKey: ['prospect', pid], queryFn: () => get<ProspectDetail>('prospect', { id: pid! }), enabled: !!pid, staleTime: STALE });
export const useCampaigns = (enabled = true) =>
  useQuery({enabled,  queryKey: ['campaigns'], queryFn: () => get<CampaignsData>('campaigns', { range: 'all' }), staleTime: STALE });
export const useInbox = (q?: string, enabled = true) =>
  useQuery({enabled,  queryKey: ['inbox', q ?? ''], queryFn: () => get<InboxData>('inbox', { q, limit: 100 }), staleTime: STALE });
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
export const usePageDetail = (path: string | null, range: Range, seg?: string, enabled = true) =>
  useQuery({ queryKey: ['page', path, range, seg ?? ''], queryFn: () => get<PageDetail>('analytics.page', { path: path!, range, seg }), enabled: !!path && enabled, staleTime: STALE });

export type DeploysRaw = { deploys: Array<Deploy>; commits?: Array<{ at: string; sha: string; title: string; files: string[] }> };
export const useDeploys = () =>
  useQuery({
    queryKey: ['deploys'],
    queryFn: async (): Promise<DeploysRaw> => {
      if (fixtureMode !== 'off') {
        const { fixture } = await import('../fixtures');
        return fixture('deploys', {}, fixtureMode) as DeploysRaw;
      }
      return get<DeploysRaw>('deploys');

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

export type ServerTasks = { generated: string; tasks: Array<Task & {state: {state:TaskState['state']|null;until:string|null;owner:Task['owner']|null;updated_at:string;updated_by:string}|null}>; upcoming: Upcoming[]; partial:string[]; counts:Record<string,unknown> };
export const useServerTasks = () => useQuery({queryKey:['tasks',SITE],enabled:fixtureMode==='off',queryFn:async()=>{
  const data=await get<ServerTasks>('tasks');
  hydrateTaskStates(Object.fromEntries(data.tasks.filter((t)=>t.state).map((t)=>[t.id,{state:t.state!.state??undefined,until:t.state!.until?Date.parse(t.state!.until):undefined,owner:t.state!.owner??undefined,at:Date.parse(t.state!.updated_at)}])));
  return data;
},staleTime:5000,refetchInterval:10000});

export async function postTask(id:string,patch:TaskPatch) {
  if (__DOSSIER_EMBED__) throw new ApiError(403,'The embedded dashboard is read-only.');
  const res=await fetch(`${base()}?${new URLSearchParams({api:'task',site:SITE})}`,{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},
    body:JSON.stringify({id,...patch})});
  if (!res.ok) throw new ApiError(res.status,'Could not save task state. Your change was rolled back.');
}

export type SiteData = {total:number;stories?:VisitsData['stories'];summary:{visits:number;people:number;converted:number;deep:number};pages:Array<PageStat & {verdict?:string;from:PageDetail['from'];clicks:PageDetail['clicks'];strip:Strip|null}>;strips:Strip[];paths:{converting:PathRow[];convertingTotal:number;leaving:PathRow[];leavingTotal:number};problems:Problem[];quality:QualityData;truncated:boolean};
export const useSiteReport=(range:Range,seg?:string,enabled=true)=>useQuery({enabled,queryKey:['site-report',SITE,range,seg??''],queryFn:async()=>{
  if (fixtureMode==='off') return get<SiteData>('analytics.site',{range,seg});
  const [visits,attention,quality]=await Promise.all([get<VisitsData>('analytics.visits',{range,seg}),get<AttentionData>('analytics.attention',{range,seg}),get<QualityData>('analytics.quality',{range,seg})]);
  const pages=pageStats(viewsOf(visits.stories));
  return {total:visits.total,summary:{visits:visits.total,people:0,converted:visits.stories.filter(s=>s.conversions.length).length,deep:visits.stories.filter(s=>s.steps.filter(x=>x.kind==='page').length>1||(s.engaged??0)>=30).length},stories:visits.stories,pages,strips:attention.strips??[],paths:paths(visits.stories),problems:problems(pages,quality),quality,truncated:false} as SiteData;
},staleTime:STALE});
export const useCompare=(at:string|undefined,days:number,seg?:string,path?:string)=>useQuery({queryKey:['compare',SITE,at,days,seg??'',path??''],enabled:!!at&&fixtureMode==='off',queryFn:()=>get<{comparisons:Compare[]}>('analytics.compare',{at,days,seg,path}),staleTime:STALE});

export const useServerGraph=(enabled = true)=>useQuery({enabled, queryKey:['graph',SITE],queryFn:async()=>{
  const data=await get<{orgs:Org[];people:Person[];sends:Send[];signals:SendAnalytics[];prospects:ProspectRow[];non_cold_arms:string[]}>('outreach.graph');
  configureArms(data.non_cold_arms);
  return data;
},staleTime:STALE});

/** Full stories for specific visits (org pages), any age. */
export const useVisitStories = (sids: string[]) =>
  useQueries({
    queries: sids.map((sid) => ({ queryKey: ['visit-story', SITE, sid], queryFn: () => get<VisitsData>('analytics.visits', { range: 'all', sid }), staleTime: STALE })),
    combine: (rs) => new Map(rs.flatMap((r) => r.data?.stories ?? []).map((s) => [s.sid, s] as const)),
  });
export const useSiteVisits=(range:Range,seg:string|undefined,filters:Record<string,string|undefined>,offset=0,live=false)=>useQuery({
  queryKey:['site-visits',SITE,range,seg??'',filters,offset],
  queryFn:()=>get<VisitsData>('analytics.visits',{range,seg,...filters,offset}),
  staleTime:STALE, refetchInterval:live ? STALE : false,
});

export type SiteInfo = { id: string; name: string; brand?: { logo: string | null; accent: string | null }; boards?: Array<{ id: string; label: string }> };
/** The current site's name and brand (logo from site settings `brand_logo`; null = Dossier's default mark). */
export const useSiteBrand = () =>
  useQuery({
    queryKey: ['sites'],
    queryFn: async () => {
      if (fixtureMode !== 'off') return { name: 'Example Co', logo: null as string | null, boards: [] as Array<{ id: string; label: string }> };
      const r = await get<{ sites: SiteInfo[] }>('sites');
      const site = r.sites.find((x) => x.id === SITE);
      return { name: dashboard.name || site?.name || SITE, logo: site?.brand?.logo ?? null, boards: site?.boards ?? [] };
    },
    staleTime: 30 * STALE,
  });
