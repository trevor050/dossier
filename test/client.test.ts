// @vitest-environment happy-dom
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDossier, isOptedOut, optIn, resolvePersist, type Dossier } from '../src/client/index.js';

// Node 25+ defines its own global localStorage/sessionStorage, which are unusable without
// --localstorage-file and shadow the ones happy-dom would provide. Use happy-dom's explicitly
// so the browser-side tests behave the same on every supported Node version.
const nodeShadowsStorage = (name: 'localStorage' | 'sessionStorage') => {
  try {
    return typeof (globalThis as Record<string, unknown>)[name] === 'undefined';
  } catch {
    return true;
  }
};
// Defined directly rather than with vi.stubGlobal, because afterEach calls vi.unstubAllGlobals().
for (const name of ['localStorage', 'sessionStorage'] as const) {
  if (nodeShadowsStorage(name)) {
    Object.defineProperty(globalThis, name, { value: new Storage(), configurable: true, writable: true });
  }
}

type Sent = { url: string; body: Record<string, unknown> };
let sent: Sent[];
let handle: Dossier | null = null;

function setUrl(path: string) {
  history.replaceState(null, '', path);
}

function setNavigator(props: Record<string, unknown>) {
  for (const [k, v] of Object.entries(props)) Object.defineProperty(navigator, k, { value: v, configurable: true });
}

beforeEach(() => {
  sent = [];
  localStorage.clear();
  sessionStorage.clear();
  setNavigator({ globalPrivacyControl: false, doNotTrack: null, sendBeacon: undefined });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  handle?.stop();
  handle = null;
  vi.unstubAllGlobals();
});

describe('initDossier', () => {
  it('captures the ?to= link tag, strips it from the address bar and keeps everything else', async () => {
    setUrl('/work?to=colgate-admissions&tab=2#projects');
    handle = initDossier({ sections: false });
    expect(handle.enabled).toBe(true);
    expect(location.pathname + location.search + location.hash).toBe('/work?tab=2#projects');
    await handle.flush();
    expect(sent[0]!.url).toBe('/api/collect');
    expect(sent[0]!.body).toMatchObject({ ref_tag: 'colgate-admissions', page: '/work?tab=2' });
    expect((sent[0]!.body.events as Array<{ type: string }>)[0]!.type).toBe('visit');
  });

  it('remembers the tag for return visits from the same browser', async () => {
    setUrl('/?to=k7m2xq4');
    initDossier({ sections: false }).stop();
    sessionStorage.clear();
    setUrl('/');
    sent = [];
    handle = initDossier({ sections: false });
    await handle.flush();
    expect(sent.at(-1)!.body.ref_tag).toBe('k7m2xq4');
  });

  it('reuses the visitor id from Dossier 0.1 storage', async () => {
    localStorage.setItem('visit_vid', 'legacy-visitor-1');
    setUrl('/');
    handle = initDossier({ sections: false });
    await handle.flush();
    expect(sent[0]!.body.vid).toBe('legacy-visitor-1');
  });

  it('honors Global Privacy Control and Do Not Track by default', () => {
    setNavigator({ globalPrivacyControl: true });
    setUrl('/?to=someone');
    expect(initDossier().enabled).toBe(false);
    expect(localStorage.length).toBe(0); // nothing written for a GPC browser
    expect(location.search).toBe(''); // but the tag is still removed from the URL
    setNavigator({ globalPrivacyControl: false, doNotTrack: '1' });
    expect(initDossier().enabled).toBe(false);
    handle = initDossier({ respectPrivacySignals: false, sections: false });
    expect(handle.enabled).toBe(true);
  });

  it('supports a persistent opt-out via ?dossier=off, and back in via ?dossier=on', () => {
    setUrl('/?dossier=off');
    expect(initDossier().enabled).toBe(false);
    expect(location.search).toBe('');
    expect(isOptedOut()).toBe(true);
    setUrl('/');
    expect(initDossier().enabled).toBe(false);
    setUrl('/?dossier=on');
    handle = initDossier({ sections: false });
    expect(handle.enabled).toBe(true);
    expect(isOptedOut()).toBe(false);
  });

  it('respects ignore()', () => {
    expect(initDossier({ ignore: () => true }).enabled).toBe(false);
    expect(initDossier({ ignore: true }).enabled).toBe(false);
  });

  it('sends custom events and attributes time to entered keys', async () => {
    setUrl('/');
    handle = initDossier({ sections: false });
    handle.track('download_resume', { format: 'pdf' });
    handle.enter('resume-overlay');
    await handle.flush();
    const types = sent.flatMap((s) => (s.body.events as Array<{ type: string }>).map((e) => e.type));
    expect(types).toEqual(expect.arrayContaining(['visit', 'download_resume', 'section_enter']));
    expect(sent.at(-1)!.body.summary).toMatchObject({ interactions: 0 });
    optIn();
  });
});

describe('persistence modes', () => {
  /** Record every write to cookies, localStorage and sessionStorage during `fn`. */
  async function writesDuring(fn: () => Promise<void> | void): Promise<string[]> {
    const writes: string[] = [];
    // happy-dom storages are proxies (assigning a method stores an item), so patch the prototypes.
    // `window.localStorage` (read by privacy.ts) and the global can be different objects under Node 25+.
    const sessions = new Set<object>([sessionStorage, window.sessionStorage]);
    const protos = [...new Set([localStorage, sessionStorage, window.localStorage, window.sessionStorage].map((x) => Object.getPrototypeOf(x) as typeof localStorage))];
    const originals = protos.map((p) => ({ p, set: p.setItem, remove: p.removeItem }));
    for (const { p, set, remove } of originals) {
      const name = (store: object) => (sessions.has(store) ? 'sessionStorage' : 'localStorage');
      p.setItem = function (this: typeof localStorage, k: string, v: string) {
        writes.push(`${name(this)}:${k}`);
        return set.call(this, k, v);
      };
      p.removeItem = function (this: typeof localStorage, k: string) {
        writes.push(`${name(this)}-:${k}`);
        return remove.call(this, k);
      };
    }
    let owner: object | null = document;
    while (owner && !Object.getOwnPropertyDescriptor(owner, 'cookie')) owner = Object.getPrototypeOf(owner) as object | null;
    const cookie = Object.getOwnPropertyDescriptor(owner!, 'cookie')!;
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => cookie.get!.call(document),
      set: (v: string) => {
        writes.push(`cookie:${v.split('=')[0]}`);
        cookie.set!.call(document, v);
      },
    });
    try {
      await fn();
    } finally {
      for (const { p, set, remove } of originals) Object.assign(p, { setItem: set, removeItem: remove });
      delete (document as unknown as Record<string, unknown>).cookie;
    }
    return writes;
  }

  const clearCookies = () => {
    for (const c of document.cookie.split('; ').filter(Boolean)) document.cookie = `${c.split('=')[0]}=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/`;
  };
  beforeEach(clearCookies);
  afterEach(clearCookies);

  it('resolves link mode by whether this browser has a link tag', () => {
    expect(resolvePersist('link', false)).toBe('none');
    expect(resolvePersist('link', true)).toBe('localStorage');
    expect(resolvePersist(undefined, false)).toBe('localStorage');
    expect(resolvePersist('cookie', false)).toBe('cookie');
    expect(resolvePersist('none', true)).toBe('none');
  });

  it("persist: 'none' writes nothing, sends cookieless visits and turns off replay and fingerprinting", async () => {
    setUrl('/work?to=someone');
    const writes = await writesDuring(async () => {
      handle = initDossier({ persist: 'none', replay: 1, fingerprint: true, sections: false });
      handle.track('contact_intent', { kind: 'email' });
      handle.enter('projects');
      await handle.flush();
      window.dispatchEvent(new Event('pagehide'));
      handle.stop();
      handle = null;
    });
    expect(writes).toEqual([]);
    expect(Object.keys(localStorage)).toEqual([]);
    expect(Object.keys(sessionStorage)).toEqual([]);
    expect(document.cookie).toBe('');
    expect(document.querySelector('script[src*="asset="]')).toBeNull(); // no recorder, no fingerprint library
    const body = sent[0]!.body;
    expect(body).toMatchObject({ cookieless: true, ref_tag: 'someone' });
    expect(body.scid).toBeUndefined();
    expect(body.fpid).toBeUndefined();
    expect(location.search).toBe('');

    // A second page load has no memory of the first.
    sent = [];
    setUrl('/');
    handle = initDossier({ persist: 'none', sections: false });
    await handle.flush();
    expect(sent[0]!.body.vid).not.toBe(body.vid);
    expect(sent[0]!.body.ref_tag).toBeUndefined();
  });

  it("persist: 'link' writes nothing for a visitor without a link tag", async () => {
    setUrl('/');
    const writes = await writesDuring(async () => {
      handle = initDossier({ persist: 'link', replay: 1, fingerprint: true, sections: false });
      await handle.flush();
      handle.stop();
      handle = null;
    });
    expect(writes).toEqual([]);
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
    expect(sent[0]!.body.cookieless).toBe(true);
  });

  it("persist: 'link' keeps the visitor of a named link, on this and later visits", async () => {
    setUrl('/?to=recruiter');
    handle = initDossier({ persist: 'link', sections: false });
    await handle.flush();
    const first = sent[0]!.body;
    expect(first.cookieless).toBeUndefined();
    expect(first).toMatchObject({ ref_tag: 'recruiter' });
    expect(typeof first.scid).toBe('string');
    expect(localStorage.getItem('dossier_to')).toBe('recruiter');
    handle.stop();

    // Back later without the tag: still the same visitor, still attributed.
    sessionStorage.clear();
    sent = [];
    setUrl('/');
    handle = initDossier({ persist: 'link', sections: false });
    await handle.flush();
    expect(sent[0]!.body).toMatchObject({ vid: first.vid, ref_tag: 'recruiter' });
    expect(sent[0]!.body.cookieless).toBeUndefined();
  });

  it('still lets a cookieless visitor opt out, which is the one write it asked for', async () => {
    setUrl('/?dossier=off');
    const writes = await writesDuring(() => {
      expect(initDossier({ persist: 'none' }).enabled).toBe(false);
    });
    expect(isOptedOut()).toBe(true);
    expect(writes.filter((w) => !w.endsWith(':dossier_opt_out'))).toEqual([]);
    expect(document.cookie).toBe('');
    optIn();
  });
});

describe('canvas apps that report sections with enter()/leave() (sections: false)', () => {
  const setVisibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };
  const lastSummary = () => {
    const withSummary = sent.filter((s) => s.body.summary);
    return withSummary[withSummary.length - 1]!.body.summary as {
      pageview_id: string;
      seq: number;
      active_seconds: number;
      sections: Array<{ key: string; seconds: number }>;
    };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    setVisibility('visible');
    setUrl('/');
  });
  afterEach(() => {
    setVisibility('visible');
    vi.useRealTimers();
  });

  /** Advance time with a sign of life every 10s, so the visitor never counts as idle. */
  const present = (seconds: number) => {
    for (let t = 0; t < seconds; t += 10) {
      window.dispatchEvent(new Event('pointermove'));
      vi.advanceTimersByTime(Math.min(10, seconds - t) * 1000);
    }
  };

  it('does not count time while the tab is hidden, and resumes the open section when shown', () => {
    handle = initDossier({ sections: false });
    handle.enter('projects');
    present(20);
    setVisibility('hidden'); // summary sent here
    vi.advanceTimersByTime(300_000); // five minutes in another tab
    setVisibility('visible');
    present(10);
    handle.leave('projects');
    handle.enter('resume');
    present(5);
    setVisibility('hidden');
    const s = lastSummary();
    expect(s.sections).toEqual([
      { key: 'projects', seconds: 30 },
      { key: 'resume', seconds: 5 },
    ]);
    expect(s.active_seconds).toBe(35);
  });

  it('credits the open section up to the moment the page closes, without leave()', () => {
    handle = initDossier({ sections: false });
    handle.enter('resume');
    present(12);
    window.dispatchEvent(new Event('pagehide'));
    expect(lastSummary().sections).toEqual([{ key: 'resume', seconds: 12 }]);
  });

  it('identifies the page load and numbers its summaries so the server keeps only the latest', () => {
    handle = initDossier({ sections: false });
    present(3);
    setVisibility('hidden');
    const first = lastSummary();
    setVisibility('visible');
    present(3);
    window.dispatchEvent(new Event('pagehide'));
    const second = lastSummary();
    expect(second.pageview_id).toBe(first.pageview_id);
    expect(second.seq).toBeGreaterThan(first.seq);
    expect(second.active_seconds).toBeGreaterThan(first.active_seconds);
  });

  it('reports a click on a tracked link as one event', async () => {
    handle = initDossier({ sections: false });
    document.body.innerHTML = '<a href="https://github.com/trevor050" data-track="github">GitHub</a>';
    document.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await handle.flush();
    const clicks = sent.flatMap((s) => s.body.events as Array<{ type: string; data: Record<string, unknown> }>).filter((e) => e.type.startsWith('click'));
    expect(clicks).toEqual([expect.objectContaining({ type: 'click_target', data: expect.objectContaining({ target: 'github', host: 'github.com' }) })]);
  });
});
