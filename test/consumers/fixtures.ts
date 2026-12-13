/**
 * One fixture per real consumer shape. Names, hosts and data are invented (this repo is public);
 * the shapes are the real ones: what each consumer configures, which modules it uses, which tabs
 * and routes it expects, and which it must never see.
 */
import type { ModuleName } from '../../src/presets.js';

export type ConsumerFixture = {
  name: string;
  site: { id: string; name: string; hosts: string[]; settings: Record<string, unknown> };
  /** Modules on for this consumer; every other module must be invisible. */
  modules: ModuleName[];
  /** React dashboard flags the consumer's page gets. */
  dashboard: { preset: 'full' | 'analytics'; outreach: boolean; inbox: boolean };
  /** Classic dashboard tabs. */
  tabs: { present: string[]; absent: string[] };
  /** Admin GET routes that must answer 200 and 404 for this site. */
  routes: { ok: string[]; notFound: string[] };
};

const CORE_TABS = ['brief', 'visits', 'people', 'sources', 'attention', 'quality', 'live'];
const ANALYTICS_ROUTES = ['analytics.overview', 'analytics.site', 'analytics.pulse', 'analytics.visits', 'sites', 'deploys'];

/** A personal static site: named links sent to people, heading sections, link notifications. */
export const personalSite: ConsumerFixture = {
  name: 'personal static site',
  site: {
    id: 'folio',
    name: 'Example Folio',
    hosts: ['folio.example'],
    settings: { preset: 'personal', notify_url: 'https://notify.example/hooks/folio', notify_format: 'json' },
  },
  modules: [],
  dashboard: { preset: 'analytics', outreach: false, inbox: false },
  tabs: { present: CORE_TABS, absent: ['inbox', 'prospects', 'campaigns', 'accounts'] },
  routes: {
    ok: [...ANALYTICS_ROUTES, 'links', 'overview'],
    notFound: ['inbox', 'inbox_badge', 'prospects', 'campaigns', 'accounts', 'hot', 'outreach.graph', 'waves', 'tasks', 'alerts', 'alert_deliveries', 'metrics.registry', 'signals.list', 'boards'],
  },
};

/** A self-hosted B2B site: cookieless analytics, inbox (forms + chat), outreach and CRM, alerts, team exclusion. */
export const businessSite: ConsumerFixture = {
  name: 'self-hosted B2B site',
  site: {
    id: 'trade',
    name: 'Example Trade Co',
    hosts: ['trade.example'],
    settings: { preset: 'business', team_members: 'Alex,Sam', goals: 'contact:Contact form' },
  },
  modules: ['outreach', 'inbox', 'alerts'],
  dashboard: { preset: 'full', outreach: true, inbox: true },
  tabs: { present: [...CORE_TABS, 'inbox', 'prospects', 'campaigns', 'accounts'], absent: [] },
  routes: {
    ok: [...ANALYTICS_ROUTES, 'inbox', 'inbox_badge', 'prospects', 'campaigns', 'accounts', 'hot', 'outreach.graph', 'tasks', 'alerts'],
    notFound: ['replay', 'metrics.registry', 'signals.list', 'boards'],
  },
};

/** A product with a backend and signed-in users: relay ingest, read token + embed, metrics and boards. */
export const productSite: ConsumerFixture = {
  name: 'product with a backend',
  site: {
    id: 'app',
    name: 'Example App',
    hosts: ['app.example'],
    settings: { preset: 'product', paths: JSON.stringify({ allow: ['/', '/pricing', '/blog/**'], deny: ['/app/**'] }) },
  },
  modules: ['relay', 'embed', 'metrics'],
  dashboard: { preset: 'analytics', outreach: false, inbox: false },
  tabs: { present: CORE_TABS, absent: ['inbox', 'prospects', 'campaigns', 'accounts'] },
  routes: {
    ok: ANALYTICS_ROUTES,
    notFound: ['inbox', 'inbox_badge', 'prospects', 'campaigns', 'hot', 'outreach.graph', 'waves', 'tasks', 'alerts', 'replay'],
  },
};
