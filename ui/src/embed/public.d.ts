/** Public types of `@trevor050/dossier/embed`. Copied to dist/embed/index.d.ts by the build. */

/**
 * Views the embed can show. Both are the Site surface (`#/site/...` routes), so mount one of them:
 * - `site`: overview, pages, paths, changes, problems, visits, visit detail, raw tables.
 * - `analytics`: the analytics preset: activity overview, audience, engagement, visitor log, pages, paths,
 *   changes, problems.
 */
export type DossierView = 'site' | 'analytics';

/** Presentation options, the embed's equivalent of the admin handler's `dashboard` option. */
export interface DossierDashboard {
  /** Defaults to the view: `analytics` for the `analytics` view, else `full`. Must agree with the view. */
  preset?: 'full' | 'analytics';
  /** Outreach-only UI inside the Site surface, such as the "Target buyers" filter. Default false. */
  outreach?: boolean;
  /** Inbox-only UI. The embed has no inbox view; accepted for parity with the admin option. Default false. */
  inbox?: boolean;
  /** Display name of the site. */
  name?: string;
  /** Range the analytics preset opens with. Default `30d`. */
  defaultRange?: 'today' | '7d' | '30d' | '90d' | 'all';
}

/**
 * One admin API call. `route` is the admin API route (`analytics.site`, `analytics.visits`, `sites`, `deploys`, ...);
 * `params` always carries `site` plus the route's query parameters. The host proxies it as
 * `GET <dossier>/api/admin?api=<route>&<params>` with a read token and resolves with the parsed JSON body.
 * Reject to show an error; a rejection with a numeric `status` (for example 401) is shown like an HTTP error.
 */
export type DossierFetcher = (route: string, params: Record<string, string>) => Promise<unknown>;

export interface DossierTheme {
  mode: 'light' | 'dark';
  /**
   * Overrides for the UI's design tokens, by name: `paper`, `ink`, `accent` (short for `--color-paper` ...),
   * or a full token name such as `color-viz-onward`, `font-sans`, `radius-card`. Values are CSS values.
   */
  tokens?: Partial<Record<string, string>>;
}

export interface DossierNavigateOptions {
  /** True when the change only refines the current view (filters, range) and should replace the history entry. */
  replace: boolean;
}

export interface DossierMountOptions {
  /** Site id. Sent as `params.site` on every fetcher call. */
  site: string;
  /**
   * Views to include, in order; the first is the default. Today every view is the Site surface, so list
   * exactly one (`site` or `analytics`); listing both throws. Both open at the home route `#/site`.
   */
  views: DossierView[];
  fetcher: DossierFetcher;
  theme: DossierTheme;
  /** Host-owned URL state: called with the embed's route (`#/site/pages?r=30d`) after each in-app navigation. */
  navigate?: (hash: string, options: DossierNavigateOptions) => void;
  /** Initial route, for example one the host restored from its own URL. Defaults to the first view. */
  route?: string;
  dashboard?: DossierDashboard;
}

export interface DossierHandle {
  /**
   * Change the theme, move to a route (for example after the host's back button; `navigate` is not called for it),
   * or replace the dashboard options (unset keys return to their defaults; the view re-renders, loaded data is kept).
   */
  update(next: { theme?: DossierTheme; route?: string; dashboard?: DossierDashboard }): void;
  /** Unmount, clear cached data and empty the shadow root. The element can be mounted again. */
  unmount(): void;
}

/** The views this build can mount, for feature detection before `mountDossier` (which throws on others). */
export declare const supportedViews: readonly DossierView[];

/** Mount Dossier inside `element` (in a shadow root it owns). One embed per page at a time. */
export declare function mountDossier(element: HTMLElement, options: DossierMountOptions): DossierHandle;
