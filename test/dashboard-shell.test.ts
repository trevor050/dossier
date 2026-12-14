// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRESETS } from '../src/presets.js';
import { activeArea, activeSection, areas, BAR_MAX, phoneBar, sectionsInBar, siteSections } from '../ui/src/lib/nav.js';
import { decide, IDLE_MS, isBusy, RETRY_MS, startFreshness, type FreshnessDeps } from '../ui/src/lib/freshness.js';
import { applySiteTheme, readSiteTheme, tokenProperty } from '../ui/src/lib/theme.js';

const config = (preset: 'full' | 'analytics', outreach: boolean, inbox: boolean) => ({ preset, outreach, inbox });

describe('one shell: destinations per preset', () => {
  it('business keeps its four areas in the bar and Site tabs in-page', () => {
    const c = config('full', true, true);
    expect(areas(c)).toEqual(['today', 'outreach', 'site', 'inbox']);
    expect(phoneBar(c)).toEqual({ kind: 'areas', items: ['today', 'outreach', 'site', 'inbox'] });
    expect(sectionsInBar(c)).toBe(false);
  });

  it('every shipped preset gets a bar of 2 to 5 items, never a lone Site item', () => {
    for (const p of Object.values(PRESETS)) {
      const bar = phoneBar(p.dashboard, [{ id: 'product', label: 'Product' }]);
      const count = bar.kind === 'areas' ? bar.items.length : bar.items.length + (bar.more.length ? 1 : 0);
      expect(count, p.name).toBeGreaterThanOrEqual(2);
      expect(count, p.name).toBeLessThanOrEqual(BAR_MAX);
    }
  });

  it('analytics-only promotes Site sections to the bar and the rest to More, boards last', () => {
    const c = config('analytics', false, false);
    expect(areas(c)).toEqual(['site']);
    expect(sectionsInBar(c)).toBe(true);
    const bar = phoneBar(c, [{ id: 'growth', label: 'Growth' }]);
    expect(bar.kind).toBe('sections');
    if (bar.kind !== 'sections') return;
    expect(bar.items.map((s) => s.id)).toEqual(['overview', 'pages', 'visits', 'problems']);
    expect(bar.more.map((m) => `${m.kind}:${m.id}`)).toEqual(['section:audience', 'section:signals', 'section:paths', 'section:changes', 'board:growth']);
    // Every section is reachable from the bar or the sheet.
    expect([...bar.items.map((s) => s.id), ...bar.more.map((m) => m.id)].sort()).toEqual([...siteSections('analytics').map((s) => s.id), 'growth'].sort());
  });

  it('analytics with an extra module keeps an area bar (Site tabs stay in-page)', () => {
    const c = config('analytics', false, true);
    expect(phoneBar(c)).toEqual({ kind: 'areas', items: ['site', 'inbox'] });
    expect(sectionsInBar(c)).toBe(false);
  });

  it('full preset without outreach or inbox still has Today, so the bar lists areas', () => {
    expect(phoneBar(config('full', false, false))).toEqual({ kind: 'areas', items: ['today', 'site'] });
  });

  it('maps routes to the active area and section', () => {
    const list = areas(config('full', true, true));
    expect(activeArea([], list)).toBe('today');
    expect(activeArea(['person', 'x'], list)).toBe('outreach');
    expect(activeArea(['explore'], list)).toBe('site');
    expect(activeArea([], areas(config('analytics', false, false)))).toBe('site');
    expect(activeArea(['today'], areas(config('analytics', false, false)))).toBe('site');
    expect(activeSection([], 'analytics')).toBe('overview');
    expect(activeSection(['site', 'page'], 'analytics')).toBe('pages');
    expect(activeSection(['site', 'signals'], 'analytics')).toBe('signals');
    expect(activeSection(['site', 'signals'], 'full')).toBe('overview');
    expect(activeSection(['site', 'board', 'growth'], 'analytics')).toBe('board');
    expect(activeSection(['boards', 'growth'], 'analytics')).toBe('board');
  });
});

describe('self-updating UI: decision', () => {
  const base = { current: 'a', latest: 'b', attempted: null, busy: false, canRecord: true };
  it('reloads for a new build, waits while busy, never retries the same build', () => {
    expect(decide(base)).toBe('reload');
    expect(decide({ ...base, latest: 'a' })).toBe('current');
    expect(decide({ ...base, latest: null })).toBe('current');
    expect(decide({ ...base, busy: true })).toBe('wait');
    expect(decide({ ...base, attempted: 'b' })).toBe('stuck');
    expect(decide({ ...base, attempted: 'b', busy: true })).toBe('stuck');
    // An older failed attempt does not block a newer build.
    expect(decide({ ...base, latest: 'c', attempted: 'b' })).toBe('reload');
    // Without somewhere to record the attempt a reload could loop: never reload.
    expect(decide({ ...base, canRecord: false })).toBe('stuck');
  });

  it('counts focused fields, open dialogs and menus, unsaved text and marked drafts as busy', () => {
    document.body.innerHTML = '<input id="q"><button id="b">x</button><input id="c" type="checkbox">';
    expect(isBusy(document)).toBe(false);
    (document.getElementById('q') as HTMLInputElement).focus();
    expect(isBusy(document)).toBe(true);
    (document.getElementById('b') as HTMLButtonElement).focus();
    expect(isBusy(document)).toBe(false);
    (document.getElementById('c') as HTMLInputElement).focus();
    expect(isBusy(document)).toBe(false);
    for (const html of ['<dialog open></dialog>', '<div role="menu"></div>', '<div data-hold-reload></div>']) {
      document.body.innerHTML = html;
      expect(isBusy(document), html).toBe(true);
    }
    document.body.innerHTML = '<textarea></textarea>';
    expect(isBusy(document)).toBe(false);
    (document.querySelector('textarea') as HTMLTextAreaElement).value = 'half a note';
    expect(isBusy(document)).toBe(true);
  });
});

describe('self-updating UI: runtime', () => {
  let stop = () => {};
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    document.head.innerHTML = '<meta name="dossier-build" content="aaa">';
    document.body.innerHTML = '';
  });
  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  const deps = (latest: string | null, over: Partial<FreshnessDeps> = {}) => {
    const reload = vi.fn();
    const fetchBuild = vi.fn(async () => latest);
    return { reload, fetchBuild, deps: { win: window, doc: document, storage: sessionStorage, fetchBuild, reload, now: () => Date.now(), ...over } as FreshnessDeps };
  };
  const pageshow = () => window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));

  it('reloads on return when a newer build is live, keeping the route', async () => {
    location.hash = '#/site/visits?r=7d';
    const d = deps('bbb');
    stop = startFreshness(d.deps);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(d.reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem('dossier.reload')!)).toMatchObject({ target: 'bbb', hash: '#/site/visits?r=7d' });
  });

  it('does nothing while the build is current', async () => {
    const d = deps('aaa');
    stop = startFreshness(d.deps);
    pageshow();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(d.fetchBuild).toHaveBeenCalled();
    expect(d.reload).not.toHaveBeenCalled();
  });

  it('stops after one reload when the reload still serves the old build (no loop)', async () => {
    const first = deps('bbb');
    stop = startFreshness(first.deps);
    pageshow();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.reload).toHaveBeenCalledTimes(1);
    stop();
    // The "reloaded" page is still build aaa (a cache in between kept the old page).
    const second = deps('bbb');
    stop = startFreshness(second.deps);
    pageshow();
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    pageshow();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.reload).not.toHaveBeenCalled();
  });

  it('clears its record once the reload delivered the new build', async () => {
    sessionStorage.setItem('dossier.reload', JSON.stringify({ target: 'aaa', hash: '#/other', y: 0 }));
    const d = deps('aaa');
    stop = startFreshness(d.deps);
    expect(sessionStorage.getItem('dossier.reload')).toBeNull();
  });

  it('defers while the user is typing, then reloads once they are idle', async () => {
    document.body.innerHTML = '<input id="q">';
    const input = document.getElementById('q') as HTMLInputElement;
    input.focus();
    const d = deps('bbb');
    stop = startFreshness(d.deps);
    pageshow();
    await vi.advanceTimersByTimeAsync(RETRY_MS * 5);
    expect(d.reload).not.toHaveBeenCalled();
    input.blur();
    window.dispatchEvent(new Event('keydown'));
    await vi.advanceTimersByTimeAsync(RETRY_MS);
    expect(d.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(IDLE_MS + RETRY_MS);
    expect(d.reload).toHaveBeenCalledTimes(1);
  });

  it('never reloads without session storage to record the attempt', async () => {
    const d = deps('bbb', { storage: null });
    stop = startFreshness(d.deps);
    pageshow();
    await vi.advanceTimersByTimeAsync(0);
    expect(d.reload).not.toHaveBeenCalled();
  });

  it('is inert on a page without a build stamp (dev server, fixtures)', async () => {
    document.head.innerHTML = '';
    const d = deps('bbb');
    stop = startFreshness(d.deps);
    pageshow();
    await vi.advanceTimersByTimeAsync(0);
    expect(d.fetchBuild).not.toHaveBeenCalled();
  });
});

describe('site theme in the standalone page', () => {
  afterEach(() => {
    document.head.innerHTML = '';
    document.documentElement.removeAttribute('data-theme');
  });

  it('maps token names the way the embed does', () => {
    expect(tokenProperty('paper')).toBe('--color-paper');
    expect(tokenProperty('color-viz-3')).toBe('--color-viz-3');
    expect(tokenProperty('--font-sans')).toBe('--font-sans');
    expect(tokenProperty('Paper; x')).toBeNull();
  });

  it('reads the meta and adds light and dark rules after the defaults', () => {
    const meta = document.createElement('meta');
    meta.name = 'dossier-theme';
    meta.content = JSON.stringify({ light: { accent: '#b4532a', 'viz-1': '#b4532a' }, dark: { accent: '#e07a4f' } });
    document.head.append(meta);
    applySiteTheme(document, readSiteTheme(document));
    const sheet = document.querySelector<HTMLStyleElement>('style[data-dossier-theme]')!.sheet!;
    const light = sheet.cssRules[0] as CSSStyleRule;
    expect(light.selectorText).toBe(':root');
    expect(light.style.getPropertyValue('--color-accent')).toBe('#b4532a');
    expect(light.style.getPropertyValue('--color-viz-1')).toBe('#b4532a');
    const dark = sheet.cssRules[2] as CSSStyleRule;
    expect(dark.selectorText.replace(/"/g, "'")).toBe(":root[data-theme='dark']");
    const media = sheet.cssRules[1] as CSSMediaRule;
    expect(media.media.mediaText).toContain('prefers-color-scheme: dark');
    expect((media.cssRules[0] as CSSStyleRule).style.getPropertyValue('--color-accent')).toBe('#e07a4f');
    expect(dark.style.getPropertyValue('--color-accent')).toBe('#e07a4f');
    expect(sheet.cssRules.length).toBe(3);
  });

  it('does nothing without a theme, or with a meta that is not one', () => {
    applySiteTheme(document, readSiteTheme(document));
    const meta = document.createElement('meta');
    meta.name = 'dossier-theme';
    meta.content = '[1,2';
    document.head.append(meta);
    applySiteTheme(document, readSiteTheme(document));
    expect(document.querySelector('style[data-dossier-theme]')).toBeNull();
  });
});
