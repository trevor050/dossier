import { useMemo } from 'react';
import { fixtureMode, useServerGraph, useServerTasks, useLinks, useCampaigns, useContent, useInbox, useOverview, useProspects, useQuality, useSendAnalytics, useSends } from './api';
import { buildGraph, configureTeam, deriveTasks, type Graph, type Task, type Upcoming } from './model';
import { useLocal } from './local';
import type { Send, SendAnalytics, ProspectRow } from './types';

/** Synthetic team and task owners for `?fixtures=` mode (production gets them from the server). */
const FIXTURE_OWNERS: Record<string, string> = { outreach: 'Alex', inbox: 'Alex', site: 'Sam' };
if (fixtureMode !== 'off') configureTeam(['Unassigned', 'Alex', 'Sam'], 'Example Co');

export type GraphState = { graph: Graph | null; sends: Send[]; signals: SendAnalytics[]; prospects: ProspectRow[]; loading: boolean; error: unknown; refetch: () => void };

/** Outreach data joined into one graph. Signals and prospects are optional enrichments. */
function usePrototypeGraph(): GraphState {
  const s = useSends();
  const a = useSendAnalytics();
  const p = useProspects();
  const sends = s.data?.sends;
  const signals = a.data?.sends;
  const prospects = p.data?.prospects;
  const graph = useMemo(() => (sends ? buildGraph(sends, signals ?? [], prospects ?? []) : null), [sends, signals, prospects]);
  return {
    graph,
    sends: sends ?? [],
    signals: signals ?? [],
    prospects: prospects ?? [],
    loading: s.isPending,
    error: s.error,
    refetch: () => {
      void s.refetch();
      void a.refetch();
      void p.refetch();
    },
  };
}

export function useGraph():GraphState {
  if(fixtureMode!=='off') return usePrototypeGraph();
  const q=useServerGraph();
  const graph=useMemo(()=>{
    if(!q.data) return null;
    const people=new Map(q.data.people.map((p)=>[p.key,p]));
    return {people,orgs:new Map(q.data.orgs.map((o)=>[o.key,o])),byEmail:new Map(q.data.people.filter((p)=>p.email).map((p)=>[p.email!.toLowerCase(),p])),bySendId:new Map(q.data.people.flatMap((p)=>p.sends.map((s)=>[s.id,p] as const)))};
  },[q.data]);
  return {graph,sends:q.data?.sends??[],signals:q.data?.signals??[],prospects:q.data?.prospects??[],loading:q.isPending,error:q.error,refetch:()=>{void q.refetch();}};
}
export function useTasks() {
  if(fixtureMode!=='off') return usePrototypeTasks();
  const q=useServerTasks();
  const local=useLocal();
  const g=useGraph();
  return {tasks:q.data?.tasks??[],upcoming:q.data?.upcoming??[],graph:g.graph,loading:q.isPending,error:local.error??q.error,partial:q.data?.partial??[],refetch:()=>{void q.refetch();g.refetch();}};
}

function usePrototypeTasks(): { tasks: Task[]; upcoming: Upcoming[]; loading: boolean; error: unknown; partial: string[]; refetch: () => void; graph: Graph | null } {
  const g = useGraph();
  const inbox = useInbox();
  const campaigns = useCampaigns();
  const content = useContent('30d');
  const overview = useOverview('30d');
  const quality = useQuality('7d');
  const out = useMemo(() => {
    if (fixtureMode === 'off' || !g.graph) return { tasks: [], upcoming: [] };
    return deriveTasks({
      graph: g.graph,
      sends: g.sends,
      signals: g.signals,
      prospects: g.prospects,
      inbox: inbox.data?.items ?? [],
      campaigns: campaigns.data ?? null,
      content: content.data ?? null,
      overview: overview.data ?? null,
      quality: quality.data ?? null,
      siteHosts: [],
      owners: FIXTURE_OWNERS,
    });
  }, [g.graph, g.sends, g.signals, g.prospects, inbox.data, campaigns.data, content.data, overview.data, quality.data]);
  const partial = [
    inbox.error && 'inbox',
    content.error && 'pages',
    overview.error && 'traffic',
    quality.error && 'page speed',
  ].filter(Boolean) as string[];
  return {
    ...out,
    graph: g.graph,
    loading:g.loading || inbox.isPending,
    error:g.error,
    partial,
    refetch: () => {
      g.refetch();
      void inbox.refetch();
    },
  };
}

/** Link codes Dossier knows (named links and outreach sends), lowercased code -> label. */
export function useLinkCodes(): Map<string, string> {
  if (fixtureMode==='off') return new Map();
  const links = useLinks();
  const sends = useSends();
  return useMemo(() => {
    const m = new Map<string, string>();
    for (const s of sends.data?.sends ?? []) if (s.link_id) m.set(s.link_id.toLowerCase(), [s.name, s.org].filter(Boolean).join(', ') || s.link_id);
    for (const l of links.data?.links ?? []) {
      if (l.label) {
        m.set(l.id.toLowerCase(), l.label);
        m.set(l.slug.toLowerCase(), l.label);
      }
    }
    return m;
  }, [links.data, sends.data]);
}
