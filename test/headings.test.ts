// @vitest-environment happy-dom
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDossier, type Dossier } from '../src/client/index.js';
import { createHeadingTracker, headingKey, locateSection, sectionAt, slugifyHeading, splitSections, type HeadingMark } from '../src/client/headings.js';

const mark = (top: number, level: number, key: string): HeadingMark => ({ top, level, key, label: key });

describe('splitSections', () => {
  const page = [mark(0, 1, 'title'), mark(100, 2, 'work'), mark(300, 3, 'honorly'), mark(500, 3, 'ulmcode'), mark(800, 2, 'about'), mark(1000, 3, 'photo')];
  const sections = splitSections(page, 1400);
  const end = (key: string) => sections.find((s) => s.key === key)!.end;

  it('ends each section at the next heading of the same or higher level', () => {
    expect(end('title')).toBe(1400); // nothing at level 1 follows
    expect(end('work')).toBe(800); // the next h2
    expect(end('honorly')).toBe(500); // the next h3
    expect(end('ulmcode')).toBe(800); // an h2 ends an h3 too
    expect(end('photo')).toBe(1400); // the last one runs to the bottom of the content
  });

  it('accepts headings in any order', () => {
    expect(splitSections([...page].reverse(), 1400)).toEqual(sections);
  });

  it('gives time to the innermost section holding the reading line', () => {
    const at = (line: number) => sectionAt(sections, line)?.key ?? null;
    expect(at(-10)).toBeNull(); // above the first heading
    expect(at(50)).toBe('title');
    expect(at(150)).toBe('work'); // inside work, before its first h3
    expect(at(300)).toBe('honorly'); // a heading's own line belongs to it
    expect(at(799)).toBe('ulmcode');
    expect(at(800)).toBe('about');
    expect(at(1399)).toBe('photo');
    expect(at(1400)).toBeNull(); // past the end of the content (footer)
  });

  it('handles a page with only deeper headings, or none', () => {
    const flat = splitSections([mark(200, 3, 'a'), mark(400, 3, 'b')], 600);
    expect(sectionAt(flat, 300)?.key).toBe('a');
    expect(sectionAt(flat, 500)?.key).toBe('b');
    expect(sectionAt(splitSections([], 600), 300)).toBeNull();
  });

  it('counts the area above the first heading as "Top" and below the content as the last section', () => {
    const at = (line: number) => locateSection(sections, line)?.key ?? null;
    expect(locateSection(sections, -10)).toEqual({ key: 'top', label: 'Top' });
    expect(at(150)).toBe('work');
    expect(at(2000)).toBe('photo'); // past the end of the content: the innermost section at the bottom
    expect(locateSection(splitSections([], 600), 300)).toBeNull();
  });
});

describe('heading keys', () => {
  it('uses the id, else a slug of the text, and never repeats', () => {
    const taken = new Set<string>();
    expect(headingKey('research', 'Research', taken, 0)).toBe('research');
    expect(headingKey(null, '  What I’m   working on  ', taken, 1)).toBe('what-i-m-working-on');
    expect(headingKey('', 'Café Société', taken, 2)).toBe('cafe-societe');
    expect(headingKey(null, 'Research', taken, 3)).toBe('research-2');
    expect(headingKey(null, 'Research!', taken, 4)).toBe('research-3');
    expect(headingKey(null, '🚀', taken, 5)).toBe('section-6');
    expect(headingKey(null, '研究', taken, 6)).toBe('研究');
  });

  it('keeps slugs to 60 characters without a trailing dash', () => {
    const slug = slugifyHeading('A very long heading that goes on and on about many things at once, really');
    expect(slug.length).toBeLessThanOrEqual(60);
    expect(slug.endsWith('-')).toBe(false);
  });
});

// ---- in the browser --------------------------------------------------------

for (const name of ['localStorage', 'sessionStorage'] as const) {
  let missing = true;
  try {
    missing = typeof (globalThis as Record<string, unknown>)[name] === 'undefined';
  } catch {
    /* Node 25+ throws without --localstorage-file */
  }
  if (missing) Object.defineProperty(globalThis, name, { value: new Storage(), configurable: true, writable: true });
}

/** happy-dom has no layout: give elements a box from a data attribute (document coordinates). */
function fakeLayout() {
  const original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    const top = Number(this.getAttribute('data-top') ?? NaN);
    const height = Number(this.getAttribute('data-height') ?? 30);
    if (!Number.isFinite(top)) return original.call(this);
    const y = top - window.scrollY;
    return { top: y, bottom: y + height, left: 0, right: 800, width: 800, height, x: 0, y, toJSON() {} } as DOMRect;
  };
  return () => {
    Element.prototype.getBoundingClientRect = original;
  };
}

function scrollTo(y: number) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true });
}

const PAGE = `
  <header><h2 data-top="0">Site name</h2></header>
  <main data-top="0" data-height="3000">
    <h1 data-top="100" id="hero">Trevor Rosato</h1>
    <h2 data-top="1000">What I am working on</h2>
    <h3 data-top="1400">HonorlyAI</h3>
    <h2 data-top="2000" data-dossier-ignore>Ignored heading</h2>
    <div data-dossier-ignore><h2 data-top="2100">Also ignored</h2></div>
    <h2 data-top="2400">About</h2>
  </main>
  <footer data-top="3000"><h2 data-top="3100">Footer</h2></footer>`;

describe('heading tracker', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = fakeLayout();
    Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
    scrollTo(0);
    document.body.innerHTML = PAGE;
  });
  afterEach(() => restore());

  it('reads headings inside main, skips ignored ones, and follows the reading line (40% down)', () => {
    const t = createHeadingTracker(window);
    expect(t.count()).toBe(4); // hero, working on, honorly, about
    expect(t.current()).toEqual({ key: 'hero', label: 'Trevor Rosato' }); // line at 400
    scrollTo(700); // line at 1100
    expect(t.current()).toEqual({ key: 'what-i-am-working-on', label: 'What I am working on' });
    scrollTo(1100); // line at 1500
    expect(t.current()).toEqual({ key: 'honorlyai', label: 'HonorlyAI' });
    scrollTo(1700); // line at 2100: ignored headings do not start sections
    expect(t.current()?.key).toBe('honorlyai');
    scrollTo(2700); // line at 3100: below main, in the footer, still counts for the last section
    expect(t.current()).toEqual({ key: 'about', label: 'About' });
    t.stop();
  });

  it('gives time above the first heading to an implicit "Top" section', () => {
    document.body.innerHTML = '<main data-top="0" data-height="3000"><div data-top="0" data-height="900">Hero</div><h2 data-top="900">Work</h2></main>';
    const t = createHeadingTracker(window);
    expect(t.current()).toEqual({ key: 'top', label: 'Top' }); // line at 400
    scrollTo(600); // line at 1000
    expect(t.current()).toEqual({ key: 'work', label: 'Work' });
    t.stop();
  });

  it('measures again only when told the page changed', () => {
    const t = createHeadingTracker(window);
    expect(t.count()).toBe(4);
    document.querySelector('main')!.insertAdjacentHTML('beforeend', '<h2 data-top="2800">Contact</h2>');
    expect(t.count()).toBe(4); // cached
    t.invalidate();
    expect(t.count()).toBe(5);
    scrollTo(2500); // line at 2900
    expect(t.current()).toEqual({ key: 'contact', label: 'Contact' });
    t.stop();
  });
});

describe('initDossier sections fallback', () => {
  let restore: () => void;
  let sent: Array<Record<string, unknown>>;
  let handle: Dossier | null = null;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    restore = fakeLayout();
    Object.defineProperty(window, 'innerHeight', { value: 1000, configurable: true });
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    // happy-dom's sendBeacon makes a real request; route everything through the stubbed fetch instead.
    Object.defineProperty(navigator, 'sendBeacon', { value: undefined, configurable: true });
    scrollTo(0);
    localStorage.clear();
    sessionStorage.clear();
    sent = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }),
    );
  });
  afterEach(() => {
    handle?.stop();
    handle = null;
    restore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Stay present (a sign of life every 10 s) for `seconds`. */
  const present = (seconds: number) => {
    for (let t = 0; t < seconds; t += 10) {
      window.dispatchEvent(new Event('pointermove'));
      vi.advanceTimersByTime(Math.min(10, seconds - t) * 1000);
    }
  };
  const lastSummary = () => [...sent].reverse().find((b) => b.summary)!.summary as { sections: Array<{ key: string; seconds: number; label?: string }> };

  it('times headings with their text as the label when the selector matches nothing', async () => {
    document.body.innerHTML = PAGE;
    handle = initDossier({ persist: 'none' }); // default selector: no [data-section] or section[id] here
    present(10);
    scrollTo(700);
    present(20);
    await handle.flush();
    expect(lastSummary().sections).toEqual([
      { key: 'what-i-am-working-on', seconds: 20, label: 'What I am working on' },
      { key: 'hero', seconds: 10, label: 'Trevor Rosato' },
    ]);
    const views = sent.flatMap((b) => (b.events as Array<{ type: string; data: Record<string, unknown> }>) ?? []).filter((e) => e.type === 'section_view');
    expect(views[0]!.data).toEqual({ section: 'hero', label: 'Trevor Rosato' });
  });

  /** happy-dom never calls IntersectionObserver back: report every observed element as on screen. */
  const everythingVisible = () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly cb: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {}
        observe(el: Element) {
          this.cb([{ target: el, isIntersecting: true }]);
        }
        unobserve() {}
        disconnect() {}
      },
    );
  };

  it("keeps explicit sections where they cover the screen, and uses headings with sections: 'headings'", async () => {
    everythingVisible();
    document.body.innerHTML = `<main data-top="0" data-height="2000"><section id="intro" data-top="0" data-height="2000"><h2 data-top="10">Hello</h2></section></main>`;
    handle = initDossier({ persist: 'none' });
    expect(handle.enabled).toBe(true);
    present(5);
    await handle.flush();
    expect(lastSummary().sections).toEqual([{ key: 'intro', seconds: 5 }]);
    handle.stop();

    sent = [];
    handle = initDossier({ persist: 'none', sections: 'headings' });
    present(5);
    await handle.flush();
    expect(lastSummary().sections).toEqual([{ key: 'hello', seconds: 5, label: 'Hello' }]);
  });

  it('combines explicit sections with headings, and warns about a selector that only matches a few small elements', async () => {
    everythingVisible();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    document.body.innerHTML = PAGE.replace('<h2 data-top="2400">About</h2>', '<h2 data-top="2400">About</h2><section id="links" data-top="2900" data-height="40">Links</section>');
    handle = initDossier({ persist: 'none' }); // default selector matches only section#links
    present(10); // line at 400: the hero heading, since #links is not on the reading line
    await handle.flush();
    expect(lastSummary().sections).toEqual([{ key: 'hero', seconds: 10, label: 'Trevor Rosato' }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('section[id]');
    warn.mockRestore();
  });

  it('picks up headings rendered after load', async () => {
    document.body.innerHTML = '<main data-top="0" data-height="2000"><p>Loading…</p></main>';
    handle = initDossier({ persist: 'none' });
    present(5);
    document.querySelector('main')!.innerHTML = '<h1 data-top="0" id="later">Arrived late</h1>';
    await Promise.resolve(); // MutationObserver callback
    vi.advanceTimersByTime(300); // debounce
    present(10);
    await handle.flush();
    expect(lastSummary().sections).toEqual([{ key: 'later', seconds: expect.any(Number), label: 'Arrived late' }]);
  });

  it('does nothing with sections: false', async () => {
    document.body.innerHTML = PAGE;
    handle = initDossier({ persist: 'none', sections: false });
    present(10);
    await handle.flush();
    expect(lastSummary().sections).toEqual([]);
  });
});
