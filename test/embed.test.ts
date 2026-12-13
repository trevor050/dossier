// @vitest-environment happy-dom
// The built embed (dist/embed, from `npm run build` / build-assets): networking only through the host's
// fetcher, no reads or writes of the host's location or history, a shadow root with its own styles,
// theme tokens, and a clean mount/unmount lifecycle.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DossierFetcher, DossierHandle, DossierMountOptions } from '../dist/embed/index.js';

const { mountDossier, supportedViews } = await import('../dist/embed/index.js');

const kpis = { visits: 3, people: 2, pageviews: 5, median_engaged: 14, bounce_rate: 0.3, conversions: 1, conversion_rate: 0.33 };
const DATA: Record<string, unknown> = {
  'analytics.overview': { kpis, prev: null, trend: [], conversions: [{ type: 'contact', label: 'Contact form', visits: 1 }], channels: [], insights: [] },
  'analytics.visits': { total: 0, summary: { visits: 0, people: 0, median_engaged: null, pages_per_visit: 0, converted: 0 }, stories: [], offset: 0 },
  'analytics.content': { pages: [{ path: '/pricing', views: 4, visits: 3, entries: 2, exits: 1, median_engaged: 20 }] },
  'analytics.acquisition': { channels: [], sources: [{ channel: 'Search', source: 'example-search', visits: 2, engaged_rate: 0.5, conversions: 0, conversion_rate: 0 }] },
  'analytics.site': {
    total: 0,
    summary: { visits: 0, people: 0, converted: 0, deep: 0 },
    pages: [],
    strips: [],
    paths: { converting: [], convertingTotal: 0, leaving: [], leavingTotal: 0 },
    problems: [],
    quality: { vitals: [], vitals_by_page: [] },
    truncated: false,
  },
};

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await tick(20);
  }
}

let host: HTMLElement;
let handle: DossierHandle | null = null;
let calls: Array<{ route: string; params: Record<string, string> }>;
let fetcher: DossierFetcher;
const net = vi.fn(() => Promise.reject(new Error('the embed must not use fetch')));

function mount(extra: Partial<DossierMountOptions> = {}) {
  handle = mountDossier(host, { site: 'acme', views: ['site'], fetcher, theme: { mode: 'light' }, ...extra });
  return handle;
}
const shadow = () => host.shadowRoot!;
const text = () => shadow().textContent ?? '';

beforeEach(() => {
  calls = [];
  fetcher = vi.fn(async (route: string, params: Record<string, string>) => {
    calls.push({ route, params });
    if (!(route in DATA)) throw Object.assign(new Error('Forbidden'), { status: 403 });
    return DATA[route];
  });
  net.mockClear();
  vi.stubGlobal('fetch', net);
  history.replaceState(null, '', '/hq/analytics#host-state');
  host = document.createElement('section');
  document.body.append(host);
});

afterEach(() => {
  handle?.unmount();
  handle = null;
  host.remove();
  vi.unstubAllGlobals();
});

describe('mountDossier', () => {
  it('fetches only through the host fetcher, scoped to the site, and leaves the host page alone', async () => {
    const headBefore = document.head.innerHTML;
    const pushes = vi.spyOn(history, 'pushState');
    const replaces = vi.spyOn(history, 'replaceState');
    mount();
    await until(() => text().includes('Visits') && text().includes('Contact form'));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.params.site === 'acme')).toBe(true);
    expect(calls.map((c) => c.route)).toContain('analytics.overview');
    expect(calls.some((c) => /^(outreach|tasks|inbox|sends|prospect)/.test(c.route))).toBe(false);
    expect(net).not.toHaveBeenCalled();
    expect(location.hash).toBe('#host-state');
    expect(pushes).not.toHaveBeenCalled();
    expect(replaces).not.toHaveBeenCalled();
    expect(document.head.innerHTML).toBe(headBefore);
    expect(document.adoptedStyleSheets ?? []).toHaveLength(0);
    const styled = (shadow().adoptedStyleSheets?.length ?? 0) > 0 || !!shadow().querySelector('style');
    expect(styled).toBe(true);
  });

  it('follows in-app links in memory and reports them to navigate', async () => {
    const navigate = vi.fn();
    mount({ navigate });
    await until(() => !!shadow().querySelector('a[href^="#/site/pages"]'));
    shadow().querySelector<HTMLAnchorElement>('a[href^="#/site/pages"]')!.click();
    await until(() => calls.some((c) => c.route === 'analytics.site'));
    expect(navigate).toHaveBeenCalledWith('#/site/pages', { replace: false });
    expect(location.hash).toBe('#host-state');
    expect(shadow().querySelector('a[aria-current="page"]')?.textContent).toContain('Pages');
  });

  it('restores a host-provided route and moves on update without echoing navigate', async () => {
    const navigate = vi.fn();
    mount({ navigate, route: '#/site/problems' });
    await until(() => shadow().querySelector('a[aria-current="page"]')?.textContent?.includes('Problems') ?? false);
    handle!.update({ route: '#/site/paths' });
    await until(() => shadow().querySelector('a[aria-current="page"]')?.textContent?.includes('Paths') ?? false);
    expect(navigate).not.toHaveBeenCalled();
  });

  it('applies the theme mode and token overrides on the embed root', async () => {
    mount({ theme: { mode: 'dark', tokens: { paper: '#f6f1e7', 'color-accent': '#b5532a', '--font-sans': 'Inter, sans-serif', 'not a token': 'red', ink: '' } } });
    const root = shadow().querySelector<HTMLElement>('.dossier-embed')!;
    expect(root.dataset.theme).toBe('dark');
    expect(root.style.getPropertyValue('--color-paper')).toBe('#f6f1e7');
    expect(root.style.getPropertyValue('--color-accent')).toBe('#b5532a');
    expect(root.style.getPropertyValue('--font-sans')).toBe('Inter, sans-serif');
    expect(root.style.getPropertyValue('--color-ink')).toBe('');
    handle!.update({ theme: { mode: 'light' } });
    expect(root.dataset.theme).toBe('light');
    expect(root.style.getPropertyValue('--color-paper')).toBe('');
  });

  it('shows a fetcher rejection as an error, with its status', async () => {
    fetcher = vi.fn(async () => {
      throw Object.assign(new Error('expired'), { status: 401 });
    });
    mount();
    await until(() => text().includes('Could not load this'), 5000);
    expect(text()).toContain('Signed out');
    expect(net).not.toHaveBeenCalled();
  });

  it('validates options, allows one embed at a time, and can mount again after unmount', async () => {
    expect(() => mountDossier(host, { site: 'acme', views: ['outreach' as 'site'], fetcher, theme: { mode: 'light' } })).toThrow(/unknown view "outreach"/);
    expect(() => mountDossier(host, { site: '', views: ['site'], fetcher, theme: { mode: 'light' } })).toThrow(/site/);
    expect(() => mountDossier(host, { site: 'acme', views: ['site'], fetcher, theme: { mode: 'dim' as 'light' } })).toThrow(/theme\.mode/);
    const first = mount();
    const other = document.createElement('div');
    document.body.append(other);
    expect(() => mountDossier(other, { site: 'acme', views: ['site'], fetcher, theme: { mode: 'light' } })).toThrow(/another Dossier embed/);
    other.remove();
    first.unmount();
    expect(shadow().childNodes).toHaveLength(0);
    first.unmount();
    first.update({ theme: { mode: 'dark' } });
    handle = mount();
    await until(() => text().includes('Visits'));
  });

  it('takes dashboard options from the mount, never from the host document', async () => {
    // A host page that happens to carry the standalone dashboard's meta tags must not configure the embed.
    const metas = [['preset', 'full'], ['outreach', 'true']].map(([k, v]) => {
      const m = document.createElement('meta');
      m.name = `dossier-dashboard-${k}`;
      m.content = v!;
      document.head.append(m);
      return m;
    });
    try {
      const h = mount({ views: ['analytics'], route: '#/site/overview' });
      await until(() => calls.some((c) => c.route === 'analytics.pulse'));
      const tabs = () => [...shadow().querySelectorAll('nav[aria-label="Site"] a')].map((a) => a.textContent?.trim());
      await until(() => tabs().includes('Audience'));
      expect(tabs()).toEqual(expect.arrayContaining(['Overview', 'Audience', 'Engagement', 'Pages']));
      expect(shadow().querySelector('.analytics-site')).not.toBeNull();
      expect(text()).not.toContain('Target buyers');
      expect(calls.find((c) => c.route === 'analytics.pulse')!.params).toMatchObject({ site: 'acme', range: '30d' });

      calls.length = 0;
      h.update({ dashboard: { defaultRange: '7d' } });
      await until(() => calls.some((c) => c.route === 'analytics.pulse' && c.params.range === '7d'));
      expect(() => h.update({ dashboard: { preset: 'full' } })).toThrow(/does not match view "analytics"/);
    } finally {
      for (const m of metas) m.remove();
    }
  });

  it('shows outreach-only UI only when the host enables outreach', async () => {
    const h = mount({ route: '#/site/pages' });
    await until(() => text().includes('7 days'));
    expect(text()).not.toContain('Target buyers');
    h.update({ dashboard: { outreach: true } });
    await until(() => text().includes('Target buyers'));
    h.update({ dashboard: {} });
    await until(() => !text().includes('Target buyers'));
    expect(calls.every((c) => /^(analytics\.[a-z]+|sites|deploys)$/.test(c.route))).toBe(true);
  });

  it('rejects mixed presets and malformed dashboard options', () => {
    const base = { site: 'acme', fetcher, theme: { mode: 'light' as const } };
    expect(() => mountDossier(host, { ...base, views: ['site', 'analytics'] })).toThrow(/mount one of them/);
    expect(supportedViews).toEqual(['site', 'analytics']);
    expect(Object.isFrozen(supportedViews)).toBe(true);
    expect(() => mountDossier(host, { ...base, views: ['site'], dashboard: { preset: 'analytics' } })).toThrow(/does not match/);
    expect(() => mountDossier(host, { ...base, views: ['site'], dashboard: { outreach: 'yes' as unknown as boolean } })).toThrow(/boolean/);
    expect(() => mountDossier(host, { ...base, views: ['site'], dashboard: { defaultRange: '1y' as '7d' } })).toThrow(/defaultRange/);
    expect(() => mountDossier(host, { ...base, views: ['site'], dashboard: { tasks: true } as object })).toThrow(/unknown dashboard option/);
    expect(host.shadowRoot).toBeNull();
  });
});
