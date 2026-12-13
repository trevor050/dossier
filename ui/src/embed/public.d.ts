/** Public types of `@trevor050/dossier/embed`. Copied to dist/embed/index.d.ts by the build. */

/** Views the embed can show. `site`: overview, pages, paths, changes, problems, visits, visit detail, raw tables. */
export type DossierView = 'site';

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
  /** Views to include, in order; the first is the default. */
  views: DossierView[];
  fetcher: DossierFetcher;
  theme: DossierTheme;
  /** Host-owned URL state: called with the embed's route (`#/site/pages?r=30d`) after each in-app navigation. */
  navigate?: (hash: string, options: DossierNavigateOptions) => void;
  /** Initial route, for example one the host restored from its own URL. Defaults to the first view. */
  route?: string;
}

export interface DossierHandle {
  /** Change the theme, or move to a route (for example after the host's back button); `navigate` is not called for it. */
  update(next: { theme?: DossierTheme; route?: string }): void;
  /** Unmount, clear cached data and empty the shadow root. The element can be mounted again. */
  unmount(): void;
}

/** Mount Dossier inside `element` (in a shadow root it owns). One embed per page at a time. */
export declare function mountDossier(element: HTMLElement, options: DossierMountOptions): DossierHandle;
