import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, Suspense, lazy, useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { configureEmbedClient } from '../lib/api';
import { navigate, setMemoryRoute, useRoute, type Route } from '../lib/route';
import css from './embed.css?inline';
import type * as Public from './public';
import { applyTheme, hostFont } from './theme';

export type * from './public';

/**
 * Each view the embed can mount: the route heads it answers and the lazily loaded component.
 * Views are code-split, so a host that mounts `site` never downloads anything else.
 */
const VIEWS: Record<Public.DossierView, { heads: string[]; home: string; Component: ReturnType<typeof lazy<(p: { route: Route }) => React.ReactNode>> }> = {
  site: { heads: ['site', 'explore'], home: '#/site', Component: lazy(() => import('./site-view')) },
};

let live = false;
const owned = new WeakMap<HTMLElement, ShadowRoot>();
let sheet: CSSStyleSheet | null = null;

function fail(message: string): never {
  throw new TypeError(`mountDossier: ${message}`);
}

function validate(element: unknown, o: Public.DossierMountOptions) {
  if (!(element instanceof HTMLElement)) fail('element must be an HTMLElement.');
  if (!o || typeof o !== 'object') fail('options are required.');
  if (typeof o.site !== 'string' || !o.site.trim()) fail('options.site must be a site id.');
  if (!Array.isArray(o.views) || !o.views.length) fail('options.views must list at least one view.');
  for (const v of o.views) if (!Object.hasOwn(VIEWS, v)) fail(`unknown view "${String(v)}". Available: ${Object.keys(VIEWS).join(', ')}.`);
  if (typeof o.fetcher !== 'function') fail('options.fetcher must be a function.');
  if (o.navigate !== undefined && typeof o.navigate !== 'function') fail('options.navigate must be a function.');
  checkTheme(o.theme);
}

function checkTheme(theme: Public.DossierTheme | undefined) {
  if (!theme || (theme.mode !== 'light' && theme.mode !== 'dark')) fail("theme.mode must be 'light' or 'dark'.");
}

function attachStyles(shadow: ShadowRoot) {
  if ('adoptedStyleSheets' in shadow && typeof CSSStyleSheet === 'function' && 'replaceSync' in CSSStyleSheet.prototype) {
    try {
      if (!sheet) {
        const s = new CSSStyleSheet();
        s.replaceSync(css);
        sheet = s;
      }
      shadow.adoptedStyleSheets = [sheet];
      return;
    } catch {
      /* fall back to a style element */
    }
  }
  const style = document.createElement('style');
  style.textContent = css;
  shadow.append(style);
}

function EmbedApp({ views, root }: { views: Public.DossierView[]; root: HTMLElement }) {
  const route = useRoute();
  const view = views.find((v) => VIEWS[v].heads.includes(route.path[0] ?? '')) ?? views[0]!;
  const { Component } = VIEWS[view];
  const path = route.path.join('/');
  const first = useRef(true);
  useEffect(() => {
    // A new section starts at its top, like a page change, but never scroll the host on mount.
    if (first.current) {
      first.current = false;
      return;
    }
    if (root.getBoundingClientRect().top < 0) root.scrollIntoView({ block: 'start' });
  }, [path, root]);
  return (
    <Suspense fallback={<div aria-busy="true" className="min-h-40" />}>
      <Component route={route} />
    </Suspense>
  );
}

export const mountDossier: typeof Public.mountDossier = (element, options) => {
  validate(element, options);
  if (live) fail('another Dossier embed is mounted on this page. Unmount it first.');
  const existing = element.shadowRoot ?? owned.get(element);
  if (existing && owned.get(element) !== existing) fail('element already has a shadow root.');
  const shadow = existing ?? element.attachShadow({ mode: 'open' });
  owned.set(element, shadow);
  live = true;

  attachStyles(shadow);
  const root = document.createElement('div');
  root.className = 'dossier-embed';
  shadow.append(root);
  let themed = applyTheme(root, options.theme, hostFont(getComputedStyle(element).fontFamily));

  configureEmbedClient(options.site.trim(), options.fetcher);
  const views = [...new Set(options.views)];
  const home = VIEWS[views[0]!].home;
  setMemoryRoute(options.route || home, options.navigate ?? null);

  // In-app links are `#/site/...` anchors: follow them in memory, never on the host's location.
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const a = (e.target as Element | null)?.closest?.('a[href]');
    const href = a?.getAttribute('href');
    if (!href?.startsWith('#')) return;
    e.preventDefault();
    navigate(href);
  };
  // A middle click would open the host page with an embed route in a new tab.
  const onAux = (e: MouseEvent) => {
    if ((e.target as Element | null)?.closest?.('a[href^="#"]')) e.preventDefault();
  };
  shadow.addEventListener('click', onClick as EventListener);
  shadow.addEventListener('auxclick', onAux as EventListener);

  const client = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } } });
  const reactRoot = createRoot(root);
  reactRoot.render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <EmbedApp views={views} root={root} />
      </QueryClientProvider>
    </StrictMode>,
  );

  let mounted = true;
  return {
    update(next) {
      if (!mounted || !next) return;
      if (next.theme !== undefined) {
        checkTheme(next.theme);
        themed = applyTheme(root, next.theme, hostFont(getComputedStyle(element).fontFamily), themed);
      }
      if (typeof next.route === 'string' && next.route) setMemoryRoute(next.route);
    },
    unmount() {
      if (!mounted) return;
      mounted = false;
      reactRoot.unmount();
      client.clear();
      shadow.removeEventListener('click', onClick as EventListener);
      shadow.removeEventListener('auxclick', onAux as EventListener);
      shadow.replaceChildren();
      if ('adoptedStyleSheets' in shadow) shadow.adoptedStyleSheets = [];
      setMemoryRoute('#/', null);
      live = false;
    },
  };
};
