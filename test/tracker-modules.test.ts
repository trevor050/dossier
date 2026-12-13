// @vitest-environment happy-dom
// Lazy tracker modules (errors, forms, vitals, chat): loaded only when their option is on, and
// events from before a module loaded are reported exactly as if it had been there all along.
import { Storage } from 'happy-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { init, moduleChunks, type Dossier, type DossierOptions, type ModuleLoader, type TrackerModules } from '../src/client/core.js';
import { initDossier, optIn } from '../src/client/index.js';
import { setOptOutCookie } from '../src/client/privacy.js';
import { CLIENT_ASSETS } from '../src/generated/client-assets.js';
import { TRACKER_CHUNKS, trackerChunks, type TrackerChunk } from '../src/presets.js';
import { writesDuring } from './browser-helpers.js';

// See client.test.ts: Node 25+ shadows happy-dom's storages with unusable globals.
for (const name of ['localStorage', 'sessionStorage'] as const) {
  let missing = true;
  try {
    missing = typeof (globalThis as Record<string, unknown>)[name] === 'undefined';
  } catch {
    /* Node 25+ throws without --localstorage-file */
  }
  if (missing) Object.defineProperty(globalThis, name, { value: new Storage(), configurable: true, writable: true });
}

type Ev = { type: string; ts: string; seq: number; data: Record<string, unknown> };
type Sent = { url: string; body: Record<string, unknown> };
let sent: Sent[];
let handle: Dossier | null = null;

const events = (type?: string): Ev[] =>
  sent.flatMap((s) => (s.body.events as Ev[] | undefined) ?? []).filter((e) => !type || e.type === type);
/** Events in the collector's order (ts, then seq), as stored and shown. */
const ordered = (type?: string): Ev[] => events(type).sort((a, b) => a.ts.localeCompare(b.ts) || a.seq - b.seq);
const chatPosts = () => sent.filter((s) => s.url.includes('kind=chat')).map((s) => s.body);
const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};
const clearCookies = () => {
  for (const c of document.cookie.split(';').map((x) => x.trim()).filter(Boolean)) {
    document.cookie = `${c.split('=')[0]}=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/`;
  }
};
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

// ---- module loaders -----------------------------------------------------------

const imports: { [K in TrackerChunk]: () => Promise<TrackerModules[K]> } = {
  errors: () => import('../src/client/modules/errors.js'),
  forms: () => import('../src/client/modules/forms.js'),
  vitals: () => import('../src/client/modules/vitals.js'),
  chat: () => import('../src/client/modules/chat.js'),
};
const real = ((name: TrackerChunk) => imports[name]()) as ModuleLoader;

/** A loader that records what was asked for and holds every module until `open()`. */
function gatedLoader(base: ModuleLoader = real) {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const calls: TrackerChunk[] = [];
  const load = ((name: TrackerChunk, endpoint: string) => {
    calls.push(name);
    return gate.then(() => base(name, endpoint));
  }) as ModuleLoader;
  return { load, calls, open };
}

// ---- PerformanceObserver with buffered entries (like the browser's) -----------------

type Entry = Record<string, unknown>;
class BufferedObserver {
  static supportedEntryTypes = ['paint', 'largest-contentful-paint', 'layout-shift', 'event', 'first-input'];
  static all: BufferedObserver[] = [];
  static timeline: Array<{ type: string; entry: Entry }> = [];
  type = '';
  pending: Entry[] = [];
  connected = true;
  constructor(private readonly cb: (list: { getEntries: () => Entry[] }) => void) {
    BufferedObserver.all.push(this);
  }
  observe(init: { type: string; buffered?: boolean }) {
    this.type = init.type;
    if (init.buffered) this.pending.push(...BufferedObserver.timeline.filter((t) => t.type === init.type).map((t) => t.entry));
  }
  takeRecords() {
    return this.pending.splice(0);
  }
  disconnect() {
    this.connected = false;
  }
  /** A new entry: delivered to live observers, and kept for later `buffered` observers. */
  static emit(type: string, entry: Entry) {
    BufferedObserver.timeline.push({ type, entry });
    for (const o of BufferedObserver.all) if (o.type === type && o.connected) o.cb({ getEntries: () => [entry] });
  }
}

beforeAll(async () => {
  // Cache the module graph so "preloaded" runs are really loaded before the first event.
  await Promise.all(Object.values(imports).map((f) => f()));
});

beforeEach(() => {
  sent = [];
  localStorage.clear();
  sessionStorage.clear();
  clearCookies();
  history.replaceState(null, '', '/');
  document.body.innerHTML = '';
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  for (const [k, v] of Object.entries({ globalPrivacyControl: false, doNotTrack: null, sendBeacon: undefined })) {
    Object.defineProperty(navigator, k, { value: v, configurable: true });
  }
  BufferedObserver.all = [];
  BufferedObserver.timeline = [];
  vi.stubGlobal('PerformanceObserver', BufferedObserver);
  vi.spyOn(performance, 'getEntriesByType').mockImplementation(((type: string) =>
    type === 'navigation' ? [{ responseStart: 182.4, loadEventStart: 900 }] : []) as unknown as typeof performance.getEntriesByType);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  handle?.stop();
  handle = null;
  window.dossier?.stop();
  delete window.dossier;
  delete window.__dossierModules;
  setOptOutCookie(null);
  optIn();
  clearCookies();
  setVisibility('visible');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---- (a) which modules load --------------------------------------------------------

describe('module selection', () => {
  it('uses the same rule as trackerChunks (the size budget) for every option combination', () => {
    const values = [undefined, true, false];
    for (const errors of values) for (const forms of values) for (const vitals of values) for (const chatCapture of values) {
      const o = { errors, forms, vitals, chatCapture };
      expect(moduleChunks(o)).toEqual(trackerChunks(o));
    }
    expect([...TRACKER_CHUNKS].sort()).toEqual(Object.keys(imports).sort());
  });

  it('never requests a module whose option is off', async () => {
    const cases: Array<[DossierOptions, TrackerChunk[]]> = [
      [{}, ['errors']],
      [{ errors: false }, []],
      [{ forms: true }, ['forms', 'errors']],
      [{ vitals: true, errors: false }, ['vitals']],
      [{ chatCapture: true, forms: true }, ['forms', 'chat', 'errors']],
    ];
    for (const [opts, expected] of cases) {
      const { load, calls, open } = gatedLoader();
      handle = init({ sections: false, ...opts }, load);
      open();
      // Activity for every module: only the selected ones may load.
      document.body.innerHTML = '<form><input name="a"></form>';
      document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
      window.dispatchEvent(new Event('pagehide'));
      await handle.flush();
      expect(calls, JSON.stringify(opts)).toEqual(expected);
      handle.stop();
      handle = null;
    }
  });

  it('requests errors only on the first error', async () => {
    const { load, calls, open } = gatedLoader();
    handle = init({ sections: false, forms: true }, load);
    open();
    await handle.flush();
    expect(calls).toEqual(['forms']);
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
    window.dispatchEvent(new ErrorEvent('error', { message: 'again' }));
    await handle.flush();
    expect(calls).toEqual(['forms', 'errors']);
    expect(events('js_error').map((e) => e.data.message)).toEqual(['boom', 'again']);
  });

  it('loads chat on the first chat() call when chatCapture is off', async () => {
    const { load, calls, open } = gatedLoader();
    handle = init({ sections: false, errors: false }, load);
    open();
    await handle.flush();
    expect(calls).toEqual([]);
    handle.chat({ event: 'open' });
    handle.chat({ event: 'close' });
    await handle.flush();
    expect(calls).toEqual(['chat']);
    expect(events('chat').map((e) => e.data.event)).toEqual(['open', 'close']);
  });
});

// ---- (b) lazy loading reports exactly what an already-loaded module reports -----------------

describe('events from before a module loaded', () => {
  /** One page load with every module on; `preload` waits for the modules before anything happens. */
  async function scenario(preload: boolean) {
    sent = [];
    BufferedObserver.all = [];
    BufferedObserver.timeline = [];
    history.replaceState(null, '', '/pricing');
    document.body.innerHTML = '<form data-dossier-form="contact"><input name="email" required><button>Send</button></form>';
    vi.setSystemTime(new Date('2026-03-01T12:00:00.000Z'));
    BufferedObserver.emit('paint', { name: 'first-contentful-paint', startTime: 410.6 });
    const { load, calls, open } = gatedLoader();
    handle = init({ sections: false, forms: true, vitals: true, chatCapture: true }, load);
    if (preload) {
      open();
      await tick();
    }
    const step = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const input = document.querySelector('input')!;
    step(1200);
    input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    step(300);
    input.dispatchEvent(new Event('invalid'));
    step(100);
    input.dispatchEvent(new Event('invalid')); // same second: not reported
    step(100);
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    step(100);
    window.dispatchEvent(new ErrorEvent('error', { message: 'Failed for a@example.test', filename: `${location.origin}/app.js?x=1`, lineno: 3, colno: 9 }));
    window.dispatchEvent(new ErrorEvent('error', { message: '' })); // resource error
    const rejection = new Event('unhandledrejection') as Event & { reason: unknown };
    rejection.reason = new TypeError('nope');
    step(50);
    window.dispatchEvent(rejection);
    BufferedObserver.emit('largest-contentful-paint', { startTime: 1250.2 });
    BufferedObserver.emit('layout-shift', { startTime: 1000, value: 0.05, hadRecentInput: false });
    step(100);
    handle.chat({ event: 'click' });
    step(250);
    handle.chat({ event: 'ready' });
    step(100);
    handle.chat({ event: 'message', from: 'visitor', text: 'hello', thread: 'conv-123456' });
    handle.chat({ event: 'form', fields: { email: 'me@example.test', n: 2 } });
    step(100);
    setVisibility('hidden');
    window.dispatchEvent(new Event('pagehide'));
    step(100);
    if (!preload) open();
    await handle.flush();
    handle.stop();
    handle = null;
    setVisibility('visible');
    const stable = ({ vid: _v, sid: _s, pageview_id: _p, ...rest }: Record<string, unknown>) => rest;
    return {
      calls,
      events: ordered().filter((e) => e.type !== 'visit').map(({ type, ts, data }) => ({ type, ts, data })),
      chat: chatPosts().map(stable),
    };
  }

  it('sends the same events, data and timestamps as modules that were already loaded', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const loaded = await scenario(true);
    const lazy = await scenario(false);
    expect(lazy).toEqual(loaded);
    expect(loaded.calls).toEqual(['forms', 'vitals', 'chat', 'errors']); // errors: on the first error
    const t = (ms: number) => new Date(Date.parse('2026-03-01T12:00:00.000Z') + ms).toISOString();
    expect(loaded.events).toEqual([
      { type: 'form_start', ts: t(1200), data: { form: 'contact', engaged_ms: 1200 } },
      { type: 'form_invalid', ts: t(1500), data: { form: 'contact', field: 'email' } },
      { type: 'form_submit', ts: t(1700), data: { form: 'contact' } },
      { type: 'js_error', ts: t(1800), data: { message: 'Failed for [email]', source: '/app.js', line: 3, col: 9 } },
      { type: 'js_error', ts: t(1850), data: { message: 'TypeError: nope', unhandled: true } },
      { type: 'chat', ts: t(1950), data: { event: 'click', engaged_ms: 1950 } },
      { type: 'chat', ts: t(2200), data: { event: 'ready', ms: 250 } },
      { type: 'chat', ts: t(2300), data: { event: 'message', from: 'visitor' } },
      { type: 'chat', ts: t(2300), data: { event: 'form' } },
      { type: 'web_vitals', ts: t(2400), data: { fcp: 411, lcp: 1250, cls: 0.05, ttfb: 182, path: '/pricing' } },
    ]);
    expect(loaded.chat).toEqual([
      { page: '/pricing', ts: t(2300), event: 'message', from: 'visitor', thread: 'conv-123456', text: 'hello' },
      { page: '/pricing', ts: t(2300), event: 'form', fields: { email: 'me@example.test', n: 2 } },
    ]);
  });

  it('reports events from a page view the visitor has left with that page, as loaded modules do', async () => {
    const run = async (preload: boolean) => {
      sent = [];
      history.replaceState(null, '', '/contact');
      document.body.innerHTML = '<form id="contact"><input name="email"></form>';
      const { load, open } = gatedLoader();
      handle = init({ sections: false, forms: true }, load);
      if (preload) {
        open();
        await handle.flush();
      }
      document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
      window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
      history.pushState(null, '', '/thanks');
      handle.track('after');
      open();
      await handle.flush();
      const pageOf = (type: string) => sent.find((s) => (s.body.events as Ev[] | undefined)?.some((e) => e.type === type))?.body.page;
      const out = { submit: pageOf('form_submit'), error: pageOf('js_error'), after: pageOf('after') };
      handle.stop();
      handle = null;
      return out;
    };
    const loaded = await run(true);
    expect(loaded).toEqual({ submit: '/contact', error: '/contact', after: '/thanks' });
    expect(await run(false)).toEqual(loaded);
  });

  it('flushes vitals once when the module loads after the page was hidden', async () => {
    const { load, open } = gatedLoader();
    handle = init({ sections: false, errors: false, vitals: true }, load);
    setVisibility('hidden');
    setVisibility('visible');
    setVisibility('hidden');
    expect(events('web_vitals')).toEqual([]);
    open();
    await tick();
    // Sent right away (the page may be going away), without waiting for flush().
    expect(events('web_vitals').map((e) => e.data)).toEqual([{ cls: 0, ttfb: 182, path: '/' }]);
    window.dispatchEvent(new Event('pagehide'));
    await handle.flush();
    expect(events('web_vitals')).toHaveLength(1);
  });

  it('keeps the buffers small: at most 10 errors wait for the errors module', async () => {
    const { load, open } = gatedLoader();
    handle = init({ sections: false }, load);
    for (let i = 0; i < 30; i++) window.dispatchEvent(new ErrorEvent('error', { message: `same` }));
    for (let i = 0; i < 30; i++) window.dispatchEvent(new ErrorEvent('error', { message: `e${i}` }));
    open();
    await handle.flush();
    expect(events('js_error').map((e) => e.data.message)).toEqual(['same']); // the other 9 buffered were duplicates
  });
});

// ---- (e) stop, opt-out and failures before a module loads ---------------------------------

describe('before a module loads', () => {
  const spied = () => {
    const spies = {
      errors: vi.fn(),
      forms: vi.fn(),
      vitals: vi.fn(),
      chat: vi.fn(),
    };
    const load = (async (name: TrackerChunk, endpoint: string) => {
      const m = (await real(name, endpoint)) as unknown as Record<string, (...a: unknown[]) => unknown>;
      return { ...m, [name]: (...a: unknown[]) => (spies[name](), m[name]!(...a)) };
    }) as ModuleLoader;
    return { spies, load };
  };

  for (const how of ['stop', 'optOut'] as const) {
    it(`${how}() keeps modules from starting`, async () => {
      const { spies, load } = spied();
      const gated = gatedLoader(load);
      document.body.innerHTML = '<form><input name="a"></form>';
      handle = init({ sections: false, forms: true, vitals: true, chatCapture: true }, gated.load);
      document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
      handle.chat({ event: 'message', text: 'hi' });
      handle[how]();
      const posts = sent.length;
      gated.open();
      await tick();
      expect(gated.calls).toEqual(['forms', 'vitals', 'chat', 'errors']);
      for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled();
      window.dispatchEvent(new ErrorEvent('error', { message: 'later' }));
      window.dispatchEvent(new Event('pagehide'));
      await tick();
      expect(sent.length).toBe(posts);
      expect(events().map((e) => e.type)).not.toContain('js_error');
      handle = null;
    });
  }

  it('a module that fails to load is silent and leaves the core working', async () => {
    const load = ((name: TrackerChunk, endpoint: string) =>
      name === 'forms' ? Promise.reject(new Error('blocked')) : name === 'errors' ? (() => { throw new Error('sync'); })() : real(name, endpoint)) as ModuleLoader;
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      document.body.innerHTML = '<form><input name="a"></form>';
      handle = init({ sections: false, forms: true, chatCapture: true }, load);
      document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
      handle.track('custom', { a: 1 });
      handle.chat({ event: 'open' });
      await handle.flush();
      await tick();
      expect(events().map((e) => e.type)).toEqual(['visit', 'custom', 'chat']);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

// ---- (c) the script-tag tracker loads modules as ?asset= chunks -----------------------------

describe('script-tag tracker (tracker.js from CLIENT_ASSETS)', () => {
  let requested: string[];
  let failAssets: Set<string>;

  /** Answer `?asset=` script tags from CLIENT_ASSETS, like the collector does. */
  beforeEach(() => {
    requested = [];
    failAssets = new Set();
    const append = document.head.appendChild.bind(document.head);
    vi.spyOn(document.head, 'appendChild').mockImplementation(((node: Node) => {
      if (!(node instanceof HTMLScriptElement) || !node.src.includes('asset=')) return append(node);
      const url = new URL(node.src);
      const name = url.searchParams.get('asset')!;
      requested.push(name);
      expect(url.pathname).toBe('/api/collect');
      expect(url.searchParams.get('v')).toBeTruthy();
      setTimeout(() => {
        const asset = CLIENT_ASSETS[`${name}.js`];
        if (!asset || failAssets.has(name)) {
          node.onerror?.call(node, new Event('error'));
          return;
        }
        new Function(asset.body)();
        node.onload?.call(node, new Event('load'));
      }, 5);
      return node;
    }) as typeof document.head.appendChild);
  });

  function runTracker(attrs: Record<string, string>): NonNullable<Window['dossier']> {
    const script = document.createElement('script');
    script.src = `${location.origin}/api/collect`;
    for (const [k, v] of Object.entries({ 'data-sections': 'false', ...attrs })) script.setAttribute(k, v);
    Object.defineProperty(document, 'currentScript', { value: script, configurable: true });
    try {
      new Function(CLIENT_ASSETS['tracker.js']!.body)();
    } finally {
      delete (document as unknown as Record<string, unknown>).currentScript;
    }
    return window.dossier!;
  }

  it('requests only the modules that are on', async () => {
    const d = runTracker({ 'data-errors': 'false' });
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
    await d.flush();
    await tick(20);
    expect(requested).toEqual([]);
    expect(document.querySelector('script[src*="asset="]')).toBeNull();
    d.stop();
    delete window.dossier;

    const e = runTracker({});
    await e.flush();
    expect(requested).toEqual([]); // errors is requested on the first error, not at start
    window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
    await e.flush();
    await tick(20);
    expect(requested).toEqual(['errors']);
  });

  it('reports forms, errors and chat through the loaded chunks, including events from before they loaded', async () => {
    document.body.innerHTML = '<form id="signup"><input name="email"></form>';
    const d = runTracker({ 'data-forms': '', 'data-chat-capture': '' });
    document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    window.dispatchEvent(new ErrorEvent('error', { message: 'early', filename: `${location.origin}/a.js?q=1`, lineno: 1, colno: 2 }));
    d.chat({ event: 'message', from: 'visitor', text: 'hello there' });
    expect(window.__dossierModules).toBeUndefined(); // nothing loaded yet
    await d.flush();
    expect(requested).toEqual(['forms', 'chat', 'errors']);
    expect(Object.keys(window.__dossierModules ?? {}).sort()).toEqual(['chat', 'errors', 'forms']);
    document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
    window.dispatchEvent(new ErrorEvent('error', { message: 'late' }));
    await d.flush();
    // Same millisecond: the reserved seq keeps the order things happened in, whichever chunk loaded first.
    expect(ordered().filter((e) => e.type !== 'visit').map((e) => [e.type, e.data])).toEqual([
      ['form_start', { form: 'signup', engaged_ms: expect.any(Number) }],
      ['js_error', { message: 'early', source: '/a.js', line: 1, col: 2 }],
      ['chat', { event: 'message', from: 'visitor' }],
      ['form_submit', { form: 'signup' }],
      ['js_error', { message: 'late' }],
    ]);
    expect(chatPosts()).toEqual([expect.objectContaining({ text: 'hello there', from: 'visitor', page: '/' })]);
  });

  it('a chunk that fails to load is silent', async () => {
    failAssets.add('forms');
    const d = runTracker({ 'data-forms': '' });
    document.body.innerHTML = '<form><input name="a"></form>';
    document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    d.track('still_works');
    await d.flush();
    expect(requested).toEqual(['forms']);
    expect(events().map((e) => e.type)).toEqual(['visit', 'still_works']);
  });

  // ---- (d) privacy with every module on ----
  for (const persist of ['none', 'link'] as const) {
    it(`persist: '${persist}' writes nothing with every module on`, async () => {
      document.body.innerHTML = '<form id="f"><input name="a"></form>';
      const writes = await writesDuring(async () => {
        const d = runTracker({ 'data-persist': persist, 'data-forms': '', 'data-vitals': '', 'data-chat-capture': '' });
        document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
        d.chat({ event: 'message', from: 'visitor', text: 'hello' });
        setVisibility('hidden');
        window.dispatchEvent(new Event('pagehide'));
        await d.flush();
        d.stop();
      });
      expect(writes).toEqual([]);
      expect(localStorage.length + sessionStorage.length).toBe(0);
      expect(document.cookie).toBe('');
      expect(requested).toEqual(['forms', 'vitals', 'chat', 'errors']);
      const types = new Set(events().map((e) => e.type));
      for (const t of ['form_start', 'js_error', 'chat', 'web_vitals']) expect(types).toContain(t);
      expect(chatPosts()[0]!.cookieless).toBe(true);
    });
  }
});

describe('transport mode with every module on', () => {
  it('writes nothing, loads no script tags and never posts chat text', async () => {
    const bodies: string[] = [];
    document.body.innerHTML = '<form id="f"><input name="a"></form>';
    const writes = await writesDuring(async () => {
      handle = initDossier({
        sections: false,
        forms: true,
        vitals: true,
        chatCapture: true,
        transport: async (body) => (bodies.push(body), { ok: true }),
      });
      document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }));
      handle.chat({ event: 'message', from: 'visitor', text: 'secret words' });
      window.dispatchEvent(new Event('pagehide'));
      await handle.flush();
      handle.stop();
      handle = null;
    });
    expect(writes).toEqual([]);
    expect(document.querySelector('script[src*="asset="]')).toBeNull();
    expect(sent).toEqual([]); // nothing to the collector directly, chat capture included
    const types = new Set(bodies.flatMap((b) => (JSON.parse(b) as { events: Ev[] }).events.map((e) => e.type)));
    for (const t of ['form_start', 'js_error', 'chat', 'web_vitals']) expect(types).toContain(t);
    expect(bodies.join('')).not.toContain('secret words');
  });
});
