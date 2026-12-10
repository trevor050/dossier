import { useMemo } from 'react';
import { useLinks, useCampaigns, useContent, useInbox, useOverview, useProspects, useQuality, useSendAnalytics, useSends } from './api';
import { buildGraph, deriveTasks, type Graph, type Task, type Upcoming } from './model';
import type { Send, SendAnalytics, ProspectRow } from './types';

const SITE_HOSTS = ['aeneastech.com', 'www.aeneastech.com'];

export type GraphState = { graph: Graph | null; sends: Send[]; signals: SendAnalytics[]; prospects: ProspectRow[]; loading: boolean; error: unknown; refetch: () => void };

/** Outreach data joined into one graph. Signals and prospects are optional enrichments. */
export function useGraph(): GraphState {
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

export function useTasks(): { tasks: Task[]; upcoming: Upcoming[]; loading: boolean; error: unknown; partial: string[]; refetch: () => void; graph: Graph | null } {
  const g = useGraph();
  const inbox = useInbox();
  const campaigns = useCampaigns();
  const content = useContent('30d');
  const overview = useOverview('30d');
  const quality = useQuality('7d');
  const out = useMemo(() => {
    if (!g.graph) return { tasks: [], upcoming: [] };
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
      siteHosts: SITE_HOSTS,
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
    loading: g.loading || inbox.isPending,
    error: g.error,
    partial,
    refetch: () => {
      g.refetch();
      void inbox.refetch();
    },
  };
}

/** Link codes Dossier knows (named links and outreach sends), lowercased code -> label. */
export function useLinkCodes(): Map<string, string> {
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
