// @vitest-environment happy-dom
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDossier, isOptedOut, optIn, resolvePersist, type Dossier } from '../src/client/index.js';
import { writesDuring } from './browser-helpers.js';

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
const REGISTERED = new Set(['recruiter']);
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
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      sent.push({ url, body });
      // The collector answers a pending link tag with whether it names a registered link.
      if (body.link_pending) {
        return new Response(JSON.stringify({ link: REGISTERED.has(String(body.ref_tag)) }), { headers: { 'content-type': 'application/json' } });
      }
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

  it('sends transport payloads and beacon intent without network or storage writes in none mode', async () => {
    const transport = vi.fn(async (_body: string, _meta: { beacon: boolean }) => ({ ok: true }));
    const beacon = vi.fn(() => true);
    setNavigator({ sendBeacon: beacon });
    setUrl('/pilot');
    const writes = await writesDuring(async () => {
      handle = initDossier({ transport, persist: 'none', replay: 1, fingerprint: true, chatCapture: true, sections: false });
      handle.chat({ event: 'message', text: 'private chat text' });
      await handle.flush();
      window.dispatchEvent(new Event('pagehide'));
      handle.stop();
      handle = null;
    });
    expect(writes).toEqual([]);
    expect(sent).toEqual([]);
    expect(beacon).not.toHaveBeenCalled();
    expect(document.querySelector('script[src*="asset="]')).toBeNull();
    expect(transport.mock.calls[0]?.[1]).toEqual({ beacon: false });
    expect(transport.mock.calls.some(([, meta]) => meta.beacon)).toBe(true);
    expect(JSON.parse(transport.mock.calls[0]![0])).toMatchObject({ page: '/pilot', cookieless: true });
    expect(transport.mock.calls.some(([body]) => body.includes('private chat text'))).toBe(false);
  });

  it('uses a transport link answer and keeps replay, fingerprint and chat capture off even with storage enabled', async () => {
    const transport = vi.fn(async (_body: string) => ({ ok: true, json: { link: true } }));
    setUrl('/?to=recruiter');
    handle = initDossier({ transport, persist: 'link', replay: 1, fingerprint: true, chatCapture: true, sections: false });
    await handle.flush();
    expect(JSON.parse(transport.mock.calls[0]![0])).toMatchObject({ link_pending: true });
    expect(localStorage.getItem('dossier_to')).toBe('recruiter');
    handle.stop();
    setUrl('/');
    handle = initDossier({ transport, replay: 1, fingerprint: true, chatCapture: true, sections: false });
    handle.chat({ event: 'message', text: 'private chat text' });
    await handle.flush();
    expect(sent).toEqual([]);
    expect(document.querySelector('script[src*="asset="]')).toBeNull();
    expect(transport.mock.calls.some(([body]) => body.includes('private chat text'))).toBe(false);
  });

  it("persist: 'link' keeps the visitor of a named link, on this and later visits", async () => {
    setUrl('/?to=recruiter');
    let first: Record<string, unknown> = {};
    // Nothing is written until the collector confirms the tag is a registered link.
    const before = await writesDuring(() => {
      handle = initDossier({ persist: 'link', sections: false });
      first = sent[0]!.body;
    });
    expect(before).toEqual([]);
    expect(first).toMatchObject({ ref_tag: 'recruiter', link_pending: true });
    expect(first.cookieless).toBeUndefined();
    expect(first.scid).toBeUndefined();
    await handle!.flush();
    expect(localStorage.getItem('dossier_to')).toBe('recruiter');
    expect(localStorage.getItem('dossier_vid')).toBe(first.vid);
    expect(sessionStorage.getItem('dossier_sid')).toBe(first.sid);
    handle!.track('after_answer');
    await handle!.flush();
    const confirmed = sent.at(-1)!.body;
    expect(confirmed).toMatchObject({ vid: first.vid, sid: first.sid, ref_tag: 'recruiter' });
    expect(confirmed.link_pending).toBeUndefined();
    expect(typeof confirmed.scid).toBe('string');
    handle!.stop();

    // Back later without the tag: still the same visitor, still attributed.
    sessionStorage.clear();
    sent = [];
    setUrl('/');
    handle = initDossier({ persist: 'link', sections: false });
    await handle.flush();
    expect(sent[0]!.body).toMatchObject({ vid: first.vid, ref_tag: 'recruiter' });
    expect(sent[0]!.body.cookieless).toBeUndefined();
  });

  it("persist: 'link' stays cookieless when the tag is not a registered link", async () => {
    setUrl('/?to=made-up-tag');
    const writes = await writesDuring(async () => {
      handle = initDossier({ persist: 'link', sections: false });
      await handle.flush(); // the collector answers { link: false }
      handle.track('after_answer');
      await handle.flush();
      handle.stop();
      handle = null;
    });
    expect(writes).toEqual([]);
    expect(sent[0]!.body).toMatchObject({ link_pending: true, ref_tag: 'made-up-tag' });
    const later = sent.at(-1)!.body;
    expect(later).toMatchObject({ cookieless: true, ref_tag: 'made-up-tag' });
    expect(later.link_pending).toBeUndefined();
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(document.cookie).toBe('');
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

  it('starts a new page view on in-app navigation to another path, reporting the outgoing one first', () => {
    handle = initDossier({ sections: false });
    present(20);
    history.pushState({}, '', '/pricing');
    const outgoing = lastSummary() as ReturnType<typeof lastSummary> & { pages: string[] };
    const outgoingBody = sent.filter((x) => x.body.summary).at(-1)!.body;
    expect(outgoing.active_seconds).toBe(20);
    expect(outgoing.pages).toEqual(['/']);
    expect(outgoingBody.page).toBe('/');
    present(7);
    // Query-only changes (filters, the stripped link tag) stay in the same page view.
    history.replaceState({}, '', '/pricing?plan=pro');
    present(3);
    window.dispatchEvent(new Event('pagehide'));
    const next = lastSummary() as ReturnType<typeof lastSummary> & { pages: string[] };
    expect(next.pageview_id).not.toBe(outgoing.pageview_id);
    expect(next.active_seconds).toBe(10);
    expect(next.pages).toEqual(['/pricing', '/pricing?plan=pro']);
    const views = sent.flatMap((x) => x.body.events as Array<{ type: string; data: Record<string, unknown> }>).filter((e) => e.type === 'pageview');
    expect(views.map((e) => e.data)).toEqual([{ path: '/pricing', pvid: next.pageview_id }, { path: '/pricing?plan=pro' }]);
  });

  it('does not wake an idle visitor when a script navigates (review P2 #10)', () => {
    handle = initDossier({ sections: false });
    present(10); // active, then nothing for a minute
    vi.advanceTimersByTime(60_000);
    history.pushState({}, '', '/automatic');
    vi.advanceTimersByTime(20_000);
    window.dispatchEvent(new Event('pagehide'));
    expect(lastSummary().active_seconds).toBe(0);
    // Real activity resumes the clock on the new page.
    window.dispatchEvent(new Event('pointermove'));
    vi.advanceTimersByTime(5_000);
    window.dispatchEvent(new Event('pagehide'));
    expect(lastSummary().active_seconds).toBe(5);
  });

  it('keeps sections opened with enter() across an in-app navigation', () => {
    handle = initDossier({ sections: false });
    handle.enter('gallery');
    present(5);
    history.pushState({}, '', '/gallery/2');
    present(4);
    window.dispatchEvent(new Event('pagehide'));
    expect(lastSummary().sections).toEqual([{ key: 'gallery', seconds: 4 }]);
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

describe('click labels', () => {
  it('names clicks by aria-label or visible text, never form fields or private areas', async () => {
    const { clickLabel } = await import('../src/client/labels.js');
    document.body.innerHTML = `
      <a id="a" href="/packages">  See
         packages </a>
      <button id="b" aria-label="Open chat"><svg></svg></button>
      <a id="c" href="/x"><span id="c2">${'Long '.repeat(30)}</span></a>
      <form><input id="d" type="submit" value="Send my secret"><button id="e">Send</button><textarea id="f">typed</textarea></form>
      <div data-dossier-private><button id="g">Jane Doe</button></div>
      <p id="h">Plain text</p>
      <label><input id="i" type="checkbox"> I agree</label>
      <button id="j"><input id="j2" value="typed"></button>`;
    const label = (id: string) => clickLabel(document.getElementById(id)!);
    expect(label('a')).toBe('See packages');
    document.body.insertAdjacentHTML('beforeend', '<a id="blk" href="/about"><div>Our team</div><div>The people who answer</div></a><a id="inl" href="/"><span>Acme</span><span>Labs</span></a><button id="aria" aria-label="  Close menu ">x</button>');
    expect(label('blk')).toBe('Our team The people who answer');
    expect(label('inl')).toBe('AcmeLabs');
    expect(label('aria')).toBe('Close menu');
    expect(label('b')).toBe('Open chat');
    expect(label('c2')!.length).toBeLessThanOrEqual(60);
    expect(label('c2')!.endsWith('…')).toBe(true);
    expect(label('d')).toBeUndefined();
    expect(label('e')).toBe('Send');
    expect(label('f')).toBeUndefined();
    expect(label('g')).toBeUndefined();
    expect(label('h')).toBeUndefined();
    expect(label('i')).toBeUndefined();
    expect(label('j')).toBeUndefined();
  });

  it('never reads editable text: editable descendants, plaintext-only, inherited editing (review P1 #1)', async () => {
    const { clickLabel } = await import('../src/client/labels.js');
    document.body.innerHTML = `
      <div role="button" id="a"><span contenteditable="true">private typed text</span><span id="a-icon">Save</span></div>
      <div role="button" contenteditable="plaintext-only" id="b">second private typed text</div>
      <div contenteditable="true"><button id="c">typed inside an editor</button></div>
      <div role="button" aria-label="Save draft" id="d"><span contenteditable="">typed</span></div>
      <div role="button" id="e"><span contenteditable="inherit">typed</span></div>
      <div role="button" id="f"><span contenteditable="false">Fine</span></div>`;
    const label = (id: string) => clickLabel(document.getElementById(id)!);
    expect(label('a-icon')).toBeUndefined();
    expect(label('a')).toBeUndefined();
    expect(label('b')).toBeUndefined();
    expect(label('c')).toBeUndefined();
    expect(label('d')).toBeUndefined();
    expect(label('e')).toBeUndefined();
    expect(label('f')).toBe('Fine');
  });

  it('sends the label with link and button clicks', async () => {
    handle = initDossier({ sections: false });
    document.body.innerHTML = '<a href="https://partner.example/grants">Grant guide</a><button>Book an assessment</button>';
    document.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    document.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await handle.flush();
    const clicks = sent.flatMap((s) => s.body.events as Array<{ type: string; data: Record<string, unknown> }>).filter((e) => e.type.startsWith('click'));
    expect(clicks).toEqual([
      { type: 'click_link', ts: expect.any(String), seq: expect.any(Number), data: { host: 'partner.example', path: '/grants', label: 'Grant guide' } },
      { type: 'click_target', ts: expect.any(String), seq: expect.any(Number), data: { label: 'Book an assessment' } },
    ]);
  });
});
