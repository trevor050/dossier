/**
 * Heading-based sections, for pages that do not mark their sections up.
 *
 * The page is split at its h1/h2/h3 headings. Each heading starts a section that
 * runs until the next heading of the same or a higher level (an h3 ends at the
 * next h3, h2 or h1), so sections nest the way the outline does. Time goes to the
 * innermost section holding the reading line, a horizontal line a fixed share of
 * the way down the viewport. Above the first heading is an implicit "Top" section,
 * and below the content counts for the last section, so no reading time is lost.
 *
 * The splitting and lookup are pure functions over measured offsets; the DOM part
 * measures headings only when something changed and caches the result, so the
 * per-second tick reads nothing but `scrollY`.
 */

/** A measured heading: its top in document coordinates and its outline level (1 for h1). */
export type HeadingMark = { top: number; level: number; key: string; label: string };

/** A heading's section: from its top to the next heading of the same or higher level. */
export type HeadingSection = HeadingMark & { end: number };

/** Where the reading line sits, as a share of the viewport height from the top. */
export const READING_LINE = 0.4;

const HEADINGS = 'h1, h2, h3';
const MAX_KEY = 60;
const MAX_LABEL = 80;

/** Split headings (any order) into sections that end at the next heading of the same or higher level, or at `bottom`. */
export function splitSections(marks: HeadingMark[], bottom: number): HeadingSection[] {
  const sorted = [...marks].sort((a, b) => a.top - b.top);
  return sorted.map((m, i) => {
    let end = bottom;
    for (let j = i + 1; j < sorted.length; j++) {
      if (sorted[j]!.level <= m.level) {
        end = sorted[j]!.top;
        break;
      }
    }
    return { ...m, end: Math.max(m.top, end) };
  });
}

/** The innermost section that holds `line`, or null above the first heading and below the content. */
export function sectionAt(sections: HeadingSection[], line: number): HeadingSection | null {
  let best: HeadingSection | null = null;
  for (const s of sections) {
    if (line < s.top || line >= s.end) continue;
    if (!best || s.top > best.top || (s.top === best.top && s.level > best.level)) best = s;
  }
  return best;
}

/** The implicit section above the first heading (a hero, an intro without a heading). */
export const TOP_SECTION = { key: 'top', label: 'Top' } as const;

/**
 * Like `sectionAt`, but nothing on a page with headings goes uncounted: above the first
 * heading is the implicit "Top" section, and below the content (a footer outside `main`)
 * counts for the innermost section at the bottom. Null only for a page without headings.
 */
export function locateSection(sections: HeadingSection[], line: number): { key: string; label: string } | null {
  if (!sections.length) return null;
  let first = Infinity;
  let bottom = -Infinity;
  for (const s of sections) {
    first = Math.min(first, s.top);
    bottom = Math.max(bottom, s.end);
  }
  if (line < first) return { ...TOP_SECTION };
  const s =
    sectionAt(sections, Math.min(line, bottom - 0.5)) ??
    sections.reduce((a, b) => (b.top > a.top || (b.top === a.top && b.level > a.level) ? b : a));
  return s ? { key: s.key, label: s.label } : null;
}

/** Collapse whitespace and trim to the length the collector stores. */
export function headingLabel(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
}

/** "What I'm working on" -> "what-i-m-working-on". Keeps letters and digits of any script. */
export function slugifyHeading(text: string): string {
  return headingLabel(text)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_KEY)
    .replace(/-+$/, '');
}

/** Section key: the heading's id when it has one, else a slug of its text; repeated keys get -2, -3... */
export function headingKey(id: string | null | undefined, text: string, taken: Set<string>, index: number): string {
  const base = (id?.trim().slice(0, MAX_KEY) || slugifyHeading(text) || `section-${index + 1}`).slice(0, MAX_KEY);
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base.slice(0, MAX_KEY - String(n).length - 1)}-${n}`;
  taken.add(key);
  return key;
}

export type HeadingTracker = {
  /**
   * The section under the reading line, from cached offsets ("Top" above the first heading,
   * the last section below the content). Re-measures first when something changed.
   */
  current(): { key: string; label: string } | null;
  /** Mark the cached offsets stale (layout or content changed). */
  invalidate(): void;
  /** Number of headings found at the last measurement. */
  count(): number;
  stop(): void;
};

/**
 * Measure headings in `main` (or `body`) and keep their offsets. Measurement is a
 * layout read of the headings and the container; it happens at most once per frame,
 * after a resize, a DOM change (debounced by the caller) or a scroll that comes
 * more than two seconds after the last measurement (lazy images move things).
 */
export function createHeadingTracker(win: Window = window, readingLine = READING_LINE): HeadingTracker {
  const doc = win.document;
  let sections: HeadingSection[] = [];
  let found = 0;
  let dirty = true;
  let measuredAt = 0;
  let frame = 0;

  function measure() {
    dirty = false;
    measuredAt = Date.now();
    const scope = doc.querySelector('main') ?? doc.body;
    if (!scope) {
      sections = [];
      found = 0;
      return;
    }
    const y = win.scrollY;
    const taken = new Set<string>();
    const marks: HeadingMark[] = [];
    const headings = scope.querySelectorAll<HTMLElement>(HEADINGS);
    headings.forEach((h, i) => {
      if (h.closest('[data-dossier-ignore]')) return;
      const label = headingLabel(h.textContent ?? '');
      if (!label) return;
      const r = h.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return; // hidden
      marks.push({ top: r.top + y, level: Number(h.tagName.slice(1)) || 3, key: headingKey(h.id, label, taken, i), label });
    });
    const box = scope.getBoundingClientRect();
    found = marks.length;
    sections = splitSections(marks, Math.max(box.bottom + y, ...marks.map((m) => m.top + 1)));
  }

  const schedule = (force: boolean) => {
    if (force) dirty = true;
    else if (Date.now() - measuredAt < 2000) return;
    if (frame) return;
    const raf = typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : (fn: () => void) => win.setTimeout(fn, 16);
    frame = raf(() => {
      frame = 0;
      measure();
    }) as unknown as number;
  };
  const onResize = () => schedule(true);
  const onScroll = () => schedule(false);
  const onLoad = () => schedule(true);
  win.addEventListener('resize', onResize, { passive: true });
  win.addEventListener('scroll', onScroll, { passive: true });
  win.addEventListener('load', onLoad, { once: true, passive: true });

  return {
    current() {
      if (dirty) measure();
      return locateSection(sections, win.scrollY + win.innerHeight * readingLine);
    },
    invalidate() {
      dirty = true;
    },
    count() {
      if (dirty) measure();
      return found;
    },
    stop() {
      win.removeEventListener('resize', onResize);
      win.removeEventListener('scroll', onScroll);
      win.removeEventListener('load', onLoad);
    },
  };
}
