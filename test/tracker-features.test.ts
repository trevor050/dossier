// @vitest-environment happy-dom
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDossier, isOptedOut, optIn, type Dossier, type DossierOptions } from '../src/client/index.js';
import { setOptOutCookie } from '../src/client/privacy.js';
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

type Ev = { type: string; data: Record<string, unknown> };
type Sent = { url: string; body: Record<string, unknown> };
let sent: Sent[];
let handle: Dossier | null = null;

const events = (type?: string): Ev[] =>
  sent.flatMap((s) => (s.body.events as Ev[] | undefined) ?? []).filter((e) => !type || e.type === type);
const setUrl = (path: string) => history.replaceState(null, '', path);
const setVisibility = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
};
const setReferrer = (value: string) => Object.defineProperty(document, 'referrer', { value, configurable: true });
const clearCookies = () => {
  for (const c of document.cookie.split(';').map((x) => x.trim()).filter(Boolean)) {
    document.cookie = `${c.split('=')[0]}=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/`;
  }
};
const start = (opts: DossierOptions = {}) => (handle = initDossier({ sections: false, ...opts }));

beforeEach(() => {
  sent = [];
  localStorage.clear();
  sessionStorage.clear();
  clearCookies();
  setUrl('/');
  setReferrer('');
  document.body.innerHTML = '';
  document.head.querySelectorAll('meta').forEach((m) => m.remove());
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  for (const [k, v] of Object.entries({ globalPrivacyControl: false, doNotTrack: null, sendBeacon: undefined })) {
    Object.defineProperty(navigator, k, { value: v, configurable: true });
  }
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
  setOptOutCookie(null);
  optIn();
  clearCookies();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---- web vitals --------------------------------------------------------------

type Entry = Record<string, unknown>;
class FakeObserver {
  static supportedEntryTypes = ['paint', 'largest-contentful-paint', 'layout-shift', 'event', 'first-input'];
  static all: FakeObserver[] = [];
  type = '';
  init: Record<string, unknown> = {};
  connected = true;
  constructor(private readonly cb: (list: { getEntries: () => Entry[] }) => void) {
    FakeObserver.all.push(this);
  }
  observe(init: Record<string, unknown>) {
    this.type = String(init.type);
    this.init = init;
  }
  disconnect() {
    this.connected = false;
  }
  static emit(type: string, entries: Entry[]) {
    for (const o of FakeObserver.all) if (o.type === type && o.connected) o.cb({ getEntries: () => entries });
  }
}

describe('vitals', () => {
  beforeEach(() => {
    FakeObserver.all = [];
    vi.stubGlobal('PerformanceObserver', FakeObserver);
    vi.spyOn(performance, 'getEntriesByType').mockImplementation(((type: string) =>
      type === 'navigation' ? [{ responseStart: 182.4, loadEventStart: 900 }] : []) as unknown as typeof performance.getEntriesByType);
  });

  it('sends LCP, INP, CLS, FCP and TTFB once per page load, when the page is first hidden', async () => {
    setUrl('/pricing');
    start({ vitals: true });
    await vi.dynamicImportSettled(); // the vitals module loads lazily; its observers exist once it has
    FakeObserver.emit('paint', [{ name: 'first-contentful-paint', startTime: 410.6 }]);
    FakeObserver.emit('largest-contentful-paint', [{ startTime: 900 }, { startTime: 1250.2 }]);
    FakeObserver.emit('layout-shift', [
      { startTime: 1000, value: 0.05, hadRecentInput: false },
      { startTime: 1500, value: 0.02, hadRecentInput: false }, // same window: 0.07
      { startTime: 1600, value: 0.5, hadRecentInput: true }, // after input: ignored
      { startTime: 4000, value: 0.03, hadRecentInput: false }, // new window: 0.03
    ]);
    FakeObserver.emit('event', [
      { interactionId: 1, duration: 40 },
      { interactionId: 1, duration: 120 },
      { interactionId: 2, duration: 64 },
      { duration: 500 }, // not an interaction
    ]);
    expect(FakeObserver.all.find((o) => o.type === 'event')!.init).toMatchObject({ durationThreshold: 16, buffered: true });

    setVisibility('hidden');
    setVisibility('visible');
    setVisibility('hidden');
    window.dispatchEvent(new Event('pagehide'));
    await handle!.flush();
    const vitals = events('web_vitals');
    expect(vitals).toHaveLength(1);
    expect(vitals[0]!.data).toEqual({ lcp: 1250, inp: 120, cls: 0.07, fcp: 411, ttfb: 182, path: '/pricing' });
  });

  it('reports CLS as 0 when nothing shifted, and flushes on pagehide even while visible', async () => {
    start({ vitals: true });
    window.dispatchEvent(new Event('pagehide'));
    await handle!.flush();
    expect(events('web_vitals')[0]!.data).toMatchObject({ cls: 0, ttfb: 182 });
    expect(events('web_vitals')[0]!.data.inp).toBeUndefined();
  });

  it('is off unless asked for', async () => {
    start();
    window.dispatchEvent(new Event('pagehide'));
    await handle!.flush();
    expect(events('web_vitals')).toEqual([]);
    expect(FakeObserver.all).toEqual([]);
  });
});

// ---- errors -------------------------------------------------------------------

describe('errors', () => {
  const fire = (message: string, filename = '', lineno = 0) =>
    window.dispatchEvent(new ErrorEvent('error', { message, filename, lineno, colno: 7 }));

  it('scrubs errors before sending and groups reports by their sanitized message', async () => {
    start();
    fire('Failed for alice@example.test from 192.0.2.5', 'https://cdn.example/app.js?token=secret', 3);
    fire('Failed for bob@example.test from 192.0.2.6', 'https://cdn.example/app.js?token=other', 3);
    await handle!.flush();
    expect(events('js_error')).toHaveLength(1);
    expect(events('js_error')[0]!.data).toEqual({ message: 'Failed for [email] from [ip]', source: 'https://cdn.example/app.js', line: 3, col: 7 });
  });

  it('reports message and file:line without the query, deduped and capped at 5 per page', async () => {
    start();
    fire('boom', `${location.origin}/_next/app.js?token=secret`, 12);
    fire('boom', `${location.origin}/_next/app.js?token=secret`, 12); // duplicate
    fire('', 'https://cdn.example/img.png'); // resource error: no message
    for (let i = 0; i < 6; i++) fire(`error ${i}`, 'https://cdn.example/lib.js', i);
    await handle!.flush();
    const errors = events('js_error');
    expect(errors).toHaveLength(5);
    expect(errors[0]!.data).toEqual({ message: 'boom', source: '/_next/app.js', line: 12, col: 7 });
    expect(errors[1]!.data).toMatchObject({ message: 'error 0', source: 'https://cdn.example/lib.js' });
    expect(JSON.stringify(errors)).not.toContain('secret');
  });

  it('reports unhandled rejections with the error name', async () => {
    start();
    const e = new Event('unhandledrejection') as Event & { reason: unknown };
    e.reason = new TypeError('x is undefined');
    window.dispatchEvent(e);
    await handle!.flush();
    expect(events('js_error')[0]!.data).toEqual({ message: 'TypeError: x is undefined', unhandled: true });
  });

  it('can be turned off', async () => {
    start({ errors: false });
    fire('boom', 'https://cdn.example/lib.js', 1);
    await handle!.flush();
    expect(events('js_error')).toEqual([]);
  });
});

// ---- 404s ---------------------------------------------------------------------

describe('notFound', () => {
  it('records the path and the referring host, once per path', async () => {
    setUrl('/old-page');
    setReferrer('https://news.example/thread/1');
    start();
    handle!.notFound();
    handle!.notFound();
    await handle!.flush();
    expect(events('not_found').map((e) => e.data)).toEqual([{ path: '/old-page', referrer: 'news.example' }]);
  });

  it('detects <meta name="dossier:status" content="404">, with an internal referrer', async () => {
    setUrl('/missing');
    setReferrer(`${location.origin}/blog`);
    document.head.insertAdjacentHTML('beforeend', '<meta name="dossier:status" content="404">');
    start();
    await handle!.flush();
    expect(events('not_found').map((e) => e.data)).toEqual([{ path: '/missing', referrer: 'internal' }]);
  });

  it('checks again after a client-side navigation, and the referrer is then internal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    start();
    history.pushState(null, '', '/client/missing');
    document.head.insertAdjacentHTML('beforeend', '<meta name="dossier:status" content="404">');
    vi.advanceTimersByTime(200);
    await handle!.flush();
    expect(events('not_found').map((e) => e.data)).toEqual([{ path: '/client/missing', referrer: 'internal' }]);
  });

  it('on a hard load, picks up a meta a lazy 404 route adds after init', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    setUrl('/lazy/missing');
    start();
    document.head.insertAdjacentHTML('beforeend', '<meta name="dossier:status" content="404">');
    vi.advanceTimersByTime(1100);
    await handle!.flush();
    expect(events('not_found').map((e) => e.data)).toEqual([{ path: '/lazy/missing' }]);
  });

  it('leaves out the referrer for a direct visit', async () => {
    setUrl('/typo');
    start();
    handle!.notFound({ path: '/typo' });
    await handle!.flush();
    expect(events('not_found')[0]!.data).toEqual({ path: '/typo' });
  });
});

// ---- forms --------------------------------------------------------------------

describe('forms', () => {
  it('reports start (with engaged time), submit and invalid, by form name, never values', async () => {
    document.body.innerHTML = `
      <form data-dossier-form="contact" aria-label="Contact us"><input name="email" required value="me@example.com"><textarea name="msg"></textarea><button>Send</button></form>
      <form><input name="id"><input name="q"></form>`;
    start({ forms: true });
    const [contact, search] = [...document.forms];
    const email = contact!.querySelector('input')!;
    email.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    contact!.querySelector('textarea')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); // same form: no second start
    contact!.querySelector('button')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    email.dispatchEvent(new Event('invalid'));
    email.dispatchEvent(new Event('invalid')); // within a second: once
    contact!.dispatchEvent(new Event('submit', { bubbles: true }));
    search!.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await handle!.flush();
    const forms = events().filter((e) => e.type.startsWith('form_'));
    expect(forms.map((e) => [e.type, e.data.form])).toEqual([
      ['form_start', 'contact'],
      ['form_invalid', 'contact'],
      ['form_submit', 'contact'],
      ['form_start', 'form'], // unnamed form; a field named "id" does not leak in as its name
    ]);
    expect(typeof forms[0]!.data.engaged_ms).toBe('number');
    expect(forms[1]!.data.field).toBe('email');
    expect(JSON.stringify(sent)).not.toContain('me@example.com');
  });

  it('is off unless asked for', async () => {
    document.body.innerHTML = '<form id="f"><input name="a"></form>';
    start();
    document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await handle!.flush();
    expect(events().filter((e) => e.type.startsWith('form_'))).toEqual([]);
  });
});

// ---- chat ---------------------------------------------------------------------

describe('chat', () => {
  it('counts widget events, and never sends text without chatCapture', async () => {
    start();
    handle!.chat({ event: 'click' });
    handle!.chat({ event: 'ready' });
    handle!.chat({ event: 'message', from: 'visitor', text: 'hi, my email is me@example.com' });
    handle!.chat({ event: 'fail', reason: 'timeout' });
    handle!.chat({ event: 'nonsense' as 'click' });
    await handle!.flush();
    const chats = events('chat').map((e) => e.data);
    expect(chats.map((c) => c.event)).toEqual(['click', 'ready', 'message', 'fail']);
    expect(typeof chats[0]!.engaged_ms).toBe('number');
    expect(typeof chats[1]!.ms).toBe('number');
    expect(chats[2]).toEqual({ event: 'message', from: 'visitor' });
    expect(chats[3]).toMatchObject({ reason: 'timeout' });
    expect(sent.some((s) => s.url.includes('kind=chat'))).toBe(false);
    expect(JSON.stringify(sent)).not.toContain('me@example.com');
  });

  it('with chatCapture, sends text and form fields to ?kind=chat', async () => {
    start({ chatCapture: true });
    handle!.chat({ event: 'message', from: 'operator', text: 'How can we help?', thread: 'conv-123456' });
    handle!.chat({ event: 'form', fields: { email: 'me@example.com', consent: true, nested: { no: 1 } } });
    handle!.chat({ event: 'open' }); // nothing to capture
    await handle!.flush();
    const captured = sent.filter((s) => s.url.includes('kind=chat')).map((s) => s.body);
    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({ event: 'message', from: 'operator', text: 'How can we help?', thread: 'conv-123456', page: '/' });
    expect(typeof captured[0]!.pageview_id).toBe('string');
    expect(captured[1]!.fields).toEqual({ email: 'me@example.com', consent: true });
    expect(events('chat')).toHaveLength(3);
  });
});

// ---- link and opt-out parameters ------------------------------------------------

describe('link and opt-out parameters', () => {
  it('reads configurable link params and strips them with a null history state (Next.js compatible)', async () => {
    history.replaceState({ router: 'state' }, '', '/?o=abc123&keep=1');
    const replace = vi.spyOn(history, 'replaceState');
    start({ linkParams: ['to', 'o'] });
    expect(replace).toHaveBeenCalledWith(null, '', '/?keep=1');
    await handle!.flush();
    expect(sent[0]!.body.ref_tag).toBe('abc123');
  });

  it('still accepts the 0.3 linkParam option', async () => {
    setUrl('/?code=xyz789');
    start({ linkParam: 'code' });
    await handle!.flush();
    expect(sent[0]!.body.ref_tag).toBe('xyz789');
    expect(location.search).toBe('');
  });

  it('treats an alias param like ?dossier=off, and =0 like ?dossier=on', () => {
    setUrl('/?isteam&x=1');
    expect(start({ optOutParams: ['isteam'] }).enabled).toBe(false);
    handle = null;
    expect(location.search).toBe('?x=1');
    expect(isOptedOut()).toBe(true);
    setUrl('/?isteam=0');
    expect(start({ optOutParams: ['isteam'] }).enabled).toBe(true);
    expect(isOptedOut()).toBe(false);
    expect(location.search).toBe('');
  });

  it('keeps the opt-out in a first-party cookie the site server can read, and honors it', async () => {
    setUrl('/?isteam');
    const writes = await writesDuring(() => {
      expect(start({ persist: 'none', optOutParams: ['isteam'], optOutCookie: 'team_staff' }).enabled).toBe(false);
      handle = null;
    });
    expect(writes).toEqual(['cookie:team_staff']); // the one write, and not to localStorage
    expect(document.cookie).toContain('team_staff=1');
    expect(localStorage.length).toBe(0);

    // Set by the site itself (e.g. its staff login): the tracker stays off.
    setUrl('/');
    expect(start({ optOutCookie: 'team_staff' }).enabled).toBe(false);
    handle = null;

    setUrl('/?isteam=off');
    expect(start({ persist: 'none', optOutParams: ['isteam'], optOutCookie: 'team_staff' }).enabled).toBe(true);
    expect(document.cookie).not.toContain('team_staff=1');
  });
});

// ---- privacy modes ----------------------------------------------------------------

describe('anonymous modes write nothing with every new feature on', () => {
  for (const persist of ['none', 'link'] as const) {
    it(`persist: '${persist}'`, async () => {
      FakeObserver.all = [];
      vi.stubGlobal('PerformanceObserver', FakeObserver);
      document.head.insertAdjacentHTML('beforeend', '<meta name="dossier:status" content="404">');
      document.body.innerHTML = '<form id="f"><input name="a"></form>';
      setUrl('/missing');
      const writes = await writesDuring(async () => {
        start({ persist, vitals: true, forms: true, chatCapture: true, optOutParams: ['isteam'], optOutCookie: 'team_staff' });
        document.querySelector('input')!.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
        document.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true }));
        window.dispatchEvent(new ErrorEvent('error', { message: 'boom', filename: '/a.js', lineno: 1 }));
        handle!.chat({ event: 'message', from: 'visitor', text: 'hello' });
        handle!.notFound();
        setVisibility('hidden');
        window.dispatchEvent(new Event('pagehide'));
        await handle!.flush();
        handle!.stop();
        handle = null;
      });
      expect(writes).toEqual([]);
      expect(localStorage.length + sessionStorage.length).toBe(0);
      expect(document.cookie).toBe('');
      const types = new Set(events().map((e) => e.type));
      for (const t of ['web_vitals', 'form_start', 'form_submit', 'js_error', 'chat', 'not_found']) expect(types).toContain(t);
      expect(sent.find((s) => s.url.includes('kind=chat'))!.body.cookieless).toBe(true);
      setVisibility('visible');
    });
  }
});

// ---- section attention --------------------------------------------------------------

describe('section attention across tab switches', () => {
  it('keeps counting after the tab comes back, every time', () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    start();
    handle!.enter('pricing');
    const summaries = () => sent.filter((s) => s.body.summary).map((s) => s.body.summary as { sections: Array<{ key: string; seconds: number }> });
    for (let round = 1; round <= 3; round++) {
      window.dispatchEvent(new Event('pointermove'));
      vi.advanceTimersByTime(5000);
      setVisibility('hidden');
      vi.advanceTimersByTime(60_000);
      setVisibility('visible');
      expect(summaries().at(-1)!.sections).toEqual([{ key: 'pricing', seconds: 5 * round }]);
    }
  });
});
