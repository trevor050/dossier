import type { ComponentType } from 'preact';
import type { HashState } from './state.js';

/**
 * View registry
 * -------------
 * Every tab in the dashboard is a registered view. A view module calls `registerView` at
 * import time and is imported once from `dashboard/views/index.ts`:
 *
 *   registerView({ id: 'inbox', label: 'Inbox', order: 10, component: InboxView });
 *
 * The shell renders the tab bar from the registry (sorted by `order`), routes `#t=<id>`
 * (and any `routes` aliases) to the component, and hands it a `ViewContext` with the
 * selected site, range and filters. Views fetch with `useApi(route, ctx.query)` so every
 * request carries the same site/range/host/bots/staff parameters.
 *
 * Strips (`registerStrip`) render between the tab bar and the page on every tab, e.g.
 * "Hot right now". They return null when there is nothing to show.
 */

export type SiteBrand = {
  /** Image URL or data: URL shown before the name. */
  logo: string | null;
  accent: string | null;
  accent2: string | null;
};

export type SiteInfo = {
  id: string;
  name: string;
  hosts: string[];
  team: boolean;
  brand: SiteBrand;
  timezone: string | null;
  /** Query parameter of this site's links (`to`, or the first of its link_params). */
  link_param?: string;
  /** The site has outreach sends (Prospects and Campaigns tabs). */
  outreach?: boolean;
  /** The site's preset (src/presets.ts), or null for a 0.5.1 site. */
  preset?: string | null;
  /** Modules on for the site. Tabs of modules that are off are hidden. */
  modules?: Partial<Record<'outreach' | 'inbox' | 'alerts' | 'replay' | 'relay' | 'embed' | 'metrics', boolean>>;
};

export type Status = {
  demo: boolean;
  authed: boolean;
  auth_via: 'demo' | 'token' | 'access' | null;
  email: string | null;
  auth_modes: Array<'token' | 'cloudflare-access'>;
  access_configured: boolean;
  db_configured: boolean;
  token_configured: boolean;
  token_too_short: boolean;
  sites: SiteInfo[];
  team_exclusion: boolean;
};

export type RangeKey = 'today' | '7d' | '30d' | '90d' | 'all';

export type ViewContext = {
  status: Status;
  site: SiteInfo;
  range: RangeKey;
  /** The range in days, for 0.3-style APIs that take `days`. */
  days: number;
  /** Host filter ('' = every host of the site). */
  host: string;
  bots: boolean;
  staff: boolean;
  /** The full hash state; view-local keys (drill-downs, sorts, filters) live here too. */
  hash: HashState;
  /** Standard parameters for site-scoped analytics requests. */
  query: { range: RangeKey; seg?: string; qt?: string; host?: string; bots?: boolean; staff?: boolean; refresh?: number };
  /** Segment filter ('' = everyone). */
  segment: string;
  /** Quality filter: '' = likely humans (default), 'all', 'engaged'. */
  quality: string;
};

export type ViewDef = {
  id: string;
  label: string;
  /** Tab position. Built-ins use multiples of 10 (overview 10, people 20, inbox 25, ...). */
  order: number;
  component: ComponentType<{ ctx: ViewContext }>;
  /** Extra `t=` values this view handles without a tab of their own (e.g. person, session). */
  routes?: string[];
  /** Routable but not shown in the tab bar. */
  hidden?: boolean;
  /** Small count after the label (e.g. unread messages). Return null for none. */
  badge?: ComponentType<{ ctx: ViewContext }>;
  /** Show the tab only for some sites (e.g. when a feature is configured). Default: always. */
  when?: (ctx: ViewContext) => boolean;
  /** Which tab is highlighted when this view's alias routes are open. Default: this view. */
  tab?: string;
};

export type StripDef = { id: string; order: number; component: ComponentType<{ ctx: ViewContext }> };

const views = new Map<string, ViewDef>();
const strips = new Map<string, StripDef>();

export function registerView(def: ViewDef): void {
  views.set(def.id, def);
}

export function registerStrip(def: StripDef): void {
  strips.set(def.id, def);
}

export function allViews(): ViewDef[] {
  return [...views.values()].sort((a, b) => a.order - b.order);
}

export function allStrips(): StripDef[] {
  return [...strips.values()].sort((a, b) => a.order - b.order);
}

/** The view for a `t=` value (its id or one of its routes). */
export function viewFor(t: string | undefined): ViewDef | undefined {
  if (!t) return undefined;
  return views.get(t) ?? [...views.values()].find((v) => v.routes?.includes(t));
}
