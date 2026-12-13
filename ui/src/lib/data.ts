import { useMemo } from 'react';
import { fixtureMode, useServerGraph, useServerTasks, useLinks, useCampaigns, useContent, useInbox, useOverview, useProspects, useQuality, useSendAnalytics, useSends } from './api';
import { dashboard } from './dashboard';
import { buildGraph, configureTeam, deriveTasks, type Graph, type Task, type Upcoming } from './model';
import { useLocal } from './local';
import type { Send, SendAnalytics, ProspectRow } from './types';

/** Synthetic team and task owners for `?fixtures=` mode (production gets them from the server). */
const FIXTURE_OWNERS: Record<string, string> = { outreach: 'Alex', inbox: 'Alex', site: 'Sam' };
if (fixtureMode !== 'off') configureTeam(['Unassigned', 'Alex', 'Sam'], 'Example Co');

export type GraphState = { graph: Graph | null; sends: Send[]; signals: SendAnalytics[]; prospects: ProspectRow[]; loading: boolean; error: unknown; refetch: () => void };
const disabledGraph: GraphState = { graph: null, sends: [], signals: [], prospects: [], loading: false, error: null, refetch: () => {} };
const emptyGraph = buildGraph([], [], []);
const noCodes = new Map<string, string>();

const visibleTask = (task: Task) => task.group === 'site' || dashboard[task.group];
const visiblePartial = (source: string) => dashboard.inbox || !/^inbox\b/i.test(source);

/** Outreach data joined into one graph. Signals and prospects are optional enrichments. */
function usePrototypeGraph(): GraphState {
  const s = useSends(dashboard.outreach);
  const a = useSendAnalytics(dashboard.outreach);
  const p = useProspects(dashboard.outreach);
  const sends = s.data?.sends;
  const signals = a.data?.sends;
  const prospects = p.data?.prospects;
  const graph = useMemo(() => (sends ? buildGraph(sends, signals ?? [], prospects ?? []) : null), [sends, signals, prospects]);
  if (!dashboard.outreach) return disabledGraph;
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

/** The embed shows site analytics only: no outreach graph is requested or bundled. */
const NO_GRAPH: GraphState = { graph: null, sends: [], signals: [], prospects: [], loading: false, error: null, refetch: () => {} };

export function useGraph():GraphState {
  if(__DOSSIER_EMBED__) return NO_GRAPH;
  if(fixtureMode!=='off') return usePrototypeGraph();
  const q=useServerGraph(dashboard.outreach);
  const graph=useMemo(()=>{
    if(!dashboard.outreach || !q.data) return null;
    const people=new Map(q.data.people.map((p)=>[p.key,p]));
    return {people,orgs:new Map(q.data.orgs.map((o)=>[o.key,o])),byEmail:new Map(q.data.people.filter((p)=>p.email).map((p)=>[p.email!.toLowerCase(),p])),bySendId:new Map(q.data.people.flatMap((p)=>p.sends.map((s)=>[s.id,p] as const)))};
  },[q.data]);
  if (!dashboard.outreach) return disabledGraph;
  return {graph,sends:q.data?.sends??[],signals:q.data?.signals??[],prospects:q.data?.prospects??[],loading:q.isPending,error:q.error,refetch:()=>{void q.refetch();}};
}
export function useTasks() {
  if(fixtureMode!=='off') return usePrototypeTasks();
  const q=useServerTasks();
  const local=useLocal();
  const g=useGraph();
  return {
    tasks: q.data?.tasks.filter(visibleTask) ?? [],
    upcoming: dashboard.outreach ? q.data?.upcoming ?? [] : [],
    graph: g.graph,
    loading: q.isPending,
    error: local.error ?? q.error,
    partial: q.data?.partial.filter(visiblePartial) ?? [],
    refetch: () => { void q.refetch(); g.refetch(); },
  };
}

function usePrototypeTasks(): { tasks: Task[]; upcoming: Upcoming[]; loading: boolean; error: unknown; partial: string[]; refetch: () => void; graph: Graph | null } {
  const g = useGraph();
  const inbox = useInbox(undefined, dashboard.inbox);
  const campaigns = useCampaigns(dashboard.outreach);
  const content = useContent('30d');
  const overview = useOverview('30d');
  const quality = useQuality('7d');
  const out = useMemo(() => {
    const graph = dashboard.outreach ? g.graph : emptyGraph;
    if (!graph) return { tasks: [], upcoming: [] };
    return deriveTasks({
      graph,
      sends: g.sends,
      signals: g.signals,
      prospects: g.prospects,
      inbox: dashboard.inbox ? inbox.data?.items ?? [] : [],
      campaigns: dashboard.outreach ? campaigns.data ?? null : null,
      content: content.data ?? null,
      overview: overview.data ?? null,
      quality: quality.data ?? null,
      siteHosts: [],
      owners: FIXTURE_OWNERS,
    });
  }, [g.graph, g.sends, g.signals, g.prospects, inbox.data, campaigns.data, content.data, overview.data, quality.data]);
  const partial = [
    dashboard.inbox && inbox.error && 'inbox',
    content.error && 'pages',
    overview.error && 'traffic',
    quality.error && 'page speed',
  ].filter(Boolean) as string[];
  return {
    tasks: out.tasks.filter(visibleTask),
    upcoming: dashboard.outreach ? out.upcoming : [],
    graph: g.graph,
    loading: g.loading || (dashboard.inbox && inbox.isPending),
    error:g.error,
    partial,
    refetch: () => {
      g.refetch();
      if (dashboard.inbox) void inbox.refetch();
    },
  };
}

/** Link codes Dossier knows (named links and outreach sends), lowercased code -> label. */
export function useLinkCodes(): Map<string, string> {
  if (fixtureMode === 'off') return noCodes;
  const links = useLinks();
  const sends = useSends(dashboard.outreach);
  return useMemo(() => {
    const m = new Map<string, string>();
    if (dashboard.outreach) {
      for (const s of sends.data?.sends ?? []) if (s.link_id) m.set(s.link_id.toLowerCase(), [s.name, s.org].filter(Boolean).join(', ') || s.link_id);
    }
    for (const l of links.data?.links ?? []) {
      if (l.label) {
        m.set(l.id.toLowerCase(), l.label);
        m.set(l.slug.toLowerCase(), l.label);
      }
    }
    return m;
  }, [links.data, sends.data]);
}
