import type { CollectBody, WireEvent, WireSummary } from '../protocol.js';
import { scrubErrorData } from '../error-scrub.js';
import { VERSION } from '../version.js';
import { ActivityClock, DwellCounter } from './clock.js';
import { watchForms } from './forms.js';
import { createHeadingTracker, type HeadingTracker } from './headings.js';
import { clickLabel } from './labels.js';
import { applyOptParams, isOptedOut, optOut, privacySignal, readCookie, setOptOutCookie, writeCookie } from './privacy.js';
import { watchVitals } from './vitals.js';

export { optIn, optOut, isOptedOut } from './privacy.js';

export type ReplayOptions = {
  /** Fraction of sessions to record, 0..1. */
  sampleRate: number;
  /** Mask every input value (default true). */
  maskAllInputs?: boolean;
  /** Elements whose text is masked (default `[data-dossier-mask]`). */
  maskTextSelector?: string;
  /** Elements that are not recorded at all (default `[data-dossier-block]`). */
  blockSelector?: string;
  /** Record <canvas> frames (heavy; off by default). */
  recordCanvas?: boolean;
};

export type DossierOptions = {
  /** Send cookieless analytics through the host. Disables persistent IDs, replay, fingerprinting and chat capture. */
  transport?: (body: string, meta: { beacon: boolean }) => Promise<{ ok: boolean; json?: unknown } | null>;
  /** Collector URL. Default `/api/collect`. */
  endpoint?: string;
  /** Turn tracking off, e.g. `() => import.meta.env.DEV`. */
  ignore?: boolean | (() => boolean);
  /** Skip visitors whose browser sends Global Privacy Control or Do Not Track. Default true. */
  respectPrivacySignals?: boolean;
  /** Query parameter(s) that carry a named-link tag. Default `['to', 'ref']`. */
  linkParams?: string | string[];
  /** @deprecated Dossier 0.3 name of `linkParams`. Still accepted. */
  linkParam?: string | string[];
  /**
   * More query parameters that opt this browser out, like `?dossier=off`. The bare parameter
   * (`?isteam`) opts out; `=0`, `=false`, `=off` or `=no` opts back in. Removed from the URL.
   */
  optOutParams?: string[];
  /**
   * Keep the opt-out in this first-party cookie (value `1`, one year) instead of localStorage,
   * so the site's own server code can read it too (e.g. a staff cookie). This cookie is the one
   * thing Dossier writes for a browser that opts out, in every persistence mode.
   */
  optOutCookie?: string;
  /** Remove the link tag (and the opt-out parameters) from the address bar after reading it. Default true. */
  stripParams?: boolean;
  /** Core Web Vitals (LCP, INP, CLS, FCP, TTFB), sent once per page load when it is first hidden. Default false. */
  vitals?: boolean;
  /** Uncaught errors and unhandled rejections: message and file:line, at most 5 distinct per page load. Default true. */
  errors?: boolean;
  /** Form funnel events (`form_start`, `form_submit`, `form_invalid`). Never field values. Default false. */
  forms?: boolean;
  /**
   * Send chat message text and pre-chat form fields passed to `chat()` to the collector
   * (`?kind=chat`), for the inbox. Without it `chat()` only counts events. Default false.
   */
  chatCapture?: boolean;
  /**
   * Elements whose on-screen time is measured. Default `[data-section], section[id]`.
   * `'headings'` splits the page at its h1/h2/h3 headings instead, which is also what
   * happens automatically when the selector matches nothing. `false` disables both.
   */
  sections?: 'headings' | (string & {}) | false;
  /** Session replay. Off unless a sample rate is given. */
  replay?: number | ReplayOptions | false;
  /** FingerprintJS (open source) visitor id, used to link visits across cleared storage. Default false. */
  fingerprint?: boolean;
  /** Inactivity after which time stops counting as active. Default 30s. */
  idleAfterMs?: number;
  /**
   * Where the tracker keeps its ids. Default `localStorage`.
   * - `localStorage` / `cookie`: a long-lived visitor id in that store, a session id in sessionStorage.
   * - `none`: nothing is written to cookies or storage. Ids live in memory for one page load and the
   *   collector groups page loads by a daily salted hash. Fingerprinting and replay are turned off.
   * - `link`: like `none` until the visitor arrives through a named link (or already did, in this
   *   browser); from then on like `localStorage`.
   */
  persist?: Persist;
};

export type Persist = 'localStorage' | 'cookie' | 'none' | 'link';

export type ChatEventName = 'click' | 'ready' | 'fail' | 'open' | 'close' | 'start' | 'message' | 'form';

/** One chat widget event, e.g. `chat({ event: 'message', from: 'visitor', text })`. */
export type ChatEvent = {
  event: ChatEventName;
  /** Who sent a `message`. */
  from?: 'visitor' | 'operator' | 'bot';
  /** Message text. Sent only with `chatCapture: true`. */
  text?: string;
  /** Pre-chat form fields. Sent only with `chatCapture: true`. */
  fields?: Record<string, unknown>;
  /** The widget's conversation id, when it has one. */
  thread?: string;
  /** Why the widget failed to load (`fail`), e.g. `timeout`. */
  reason?: string;
};

const CHAT_EVENTS: readonly string[] = ['click', 'ready', 'fail', 'open', 'close', 'start', 'message', 'form'];
const CHAT_FROM: readonly string[] = ['visitor', 'operator', 'bot'];

export type Dossier = {
  /** Whether this page view is being tracked. */
  readonly enabled: boolean;
  /** Record a custom event, e.g. `track('download_resume', { format: 'pdf' })`. */
  track(type: string, data?: Record<string, unknown>): void;
  /** Start attributing time to `key` (a modal, overlay, canvas scene...). Overrides DOM sections until `leave`. */
  enter(key: string): void;
  /** Stop attributing time to `key` (or the most recent `enter`). */
  leave(key?: string): void;
  /** Record that this page is a 404 (also detected from `<meta name="dossier:status" content="404">`). Once per path. */
  notFound(opts?: { path?: string }): void;
  /** Report a chat widget event. Counts always; text and fields only with `chatCapture: true`. */
  chat(event: ChatEvent): void;
  /** Send queued events now. */
  flush(): Promise<void>;
  /** Stop tracking this browser on this site, permanently. */
  optOut(): void;
  /** Detach listeners and stop. */
  stop(): void;
};

declare global {
  interface Window {
    __dossierRecord?: (opts: Record<string, unknown>) => (() => void) | undefined;
    __dossierFingerprint?: { load: () => Promise<{ get: () => Promise<{ visitorId: string }> }> };
  }
}

const K = {
  vid: 'dossier_vid',
  legacyVid: 'visit_vid',
  sid: 'dossier_sid',
  sidSeen: 'dossier_sid_seen',
  replay: 'dossier_replay',
  tag: 'dossier_to',
  fp: 'dossier_fpid',
  scid: 'dossier_scid',
};
const SESSION_GAP_MS = 30 * 60_000;
const ID_RE = /^[A-Za-z0-9_-]{6,128}$/;

const noop: Dossier = {
  enabled: false,
  track() {},
  enter() {},
  leave() {},
  notFound() {},
  chat() {},
  flush: () => Promise.resolve(),
  optOut,
  stop() {},
};

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function randomId(): string {
  return safe(() => crypto.randomUUID(), `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);
}

function withQuery(endpoint: string, params: Record<string, string>): string {
  const url = new URL(endpoint, location.href);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.origin === location.origin ? url.pathname + url.search : url.toString();
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`failed to load ${src}`));
    document.head.appendChild(s);
  });
}

function trimLong(v: string | null | undefined, max: number): string | undefined {
  if (!v) return undefined;
  return v.length > max ? v.slice(0, max) : v;
}

function list(v: string | string[] | undefined): string[] | null {
  if (v == null) return null;
  const out = (Array.isArray(v) ? v : [v]).map((p) => String(p).trim()).filter(Boolean);
  return out.length ? out : null;
}

/** The referring site's host, `internal` for this site, or undefined for a direct visit. */
function referrerHost(): string | undefined {
  const ref = safe(() => (document.referrer ? new URL(document.referrer) : null), null);
  if (!ref) return undefined;
  return ref.host && ref.host !== location.host ? ref.host : 'internal';
}

/** `https://site.example/_next/app.js?v=3` -> `/_next/app.js`; other origins keep theirs. Never a query. */
function scriptLocation(file: string | undefined): string {
  if (!file) return '';
  const u = safe(() => new URL(file, location.href), null);
  if (!u) return file.split(/[?#]/)[0]!.slice(0, 200);
  return (u.origin === location.origin ? u.pathname : u.origin + u.pathname).slice(0, 200);
}

function chatFields(v: unknown): Record<string, string | number | boolean> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
    const key = k.slice(0, 60);
    if (typeof val === 'string') out[key] = val.slice(0, 500);
    else if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
    else if (typeof val === 'boolean') out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Read the named-link tag and apply the opt-out parameters, then remove them from the
 * address bar. The tag is only persisted when tracking is actually enabled.
 */
function readParams(params: string[], optAliases: string[], strip: boolean): { tag: string | null; clean: () => void } {
  const url = new URL(location.href);
  let tag: string | null = null;
  for (const p of params) {
    const v = url.searchParams.get(p);
    if (v && !tag) tag = v.trim().slice(0, 120) || null;
  }
  const optParams = applyOptParams(url, optAliases);
  const clean = () => {
    const present = params.filter((p) => url.searchParams.has(p));
    if (!strip || (!present.length && !optParams.length)) return;
    for (const p of [...present, ...optParams]) url.searchParams.delete(p);
    // null state, not history.state: Next.js only syncs its router (useSearchParams) for a null state.
    safe(() => history.replaceState(null, '', url.pathname + url.search + url.hash), undefined);
  };
  return { tag, clean };
}

/** The store a page load actually uses: `link` becomes `localStorage` for tagged browsers and `none` for everyone else. */
export function resolvePersist(persist: Persist | undefined, tagged: boolean): Exclude<Persist, 'link'> {
  if (persist === 'link') return tagged ? 'localStorage' : 'none';
  return persist === 'cookie' || persist === 'none' ? persist : 'localStorage';
}

/**
 * Start tracking. Returns a handle for custom events and section attribution.
 * Safe to call during SSR (returns a no-op) and never throws.
 */
export function initDossier(options: DossierOptions = {}): Dossier {
  if (typeof window === 'undefined' || typeof document === 'undefined') return noop;
  try {
    return start(options);
  } catch {
    return noop;
  }
}

function start(options: DossierOptions): Dossier {
  setOptOutCookie(options.optOutCookie);
  const linkParams = list(options.linkParams ?? options.linkParam) ?? ['to', 'ref'];
  const params = readParams(linkParams, list(options.optOutParams) ?? [], options.stripParams !== false);
  params.clean();

  const ignore = options.ignore;
  const ignored = () => (typeof ignore === 'function' ? safe(ignore, true) : ignore === true);
  // Disabled browsers get no storage writes at all.
  if (ignored() || isOptedOut() || (options.respectPrivacySignals !== false && privacySignal())) return noop;

  // `link` keeps nothing until a named link arrives (now, or on an earlier visit in this browser).
  const transport = options.transport;
  const storedTag = transport ? null : safe(() => localStorage.getItem(K.tag), null);
  // A new tag in `link` mode stays in memory until the collector confirms it names a registered
  // link, so a made-up `?to=` value never makes a browser persistent.
  let pendingLink = !transport && options.persist === 'link' && Boolean(params.tag) && !storedTag;
  const persist = transport ? 'none' : resolvePersist(options.persist, Boolean(storedTag) || (Boolean(params.tag) && !pendingLink));
  let stores = persist !== 'none';

  if (params.tag && stores) safe(() => localStorage.setItem(K.tag, params.tag!), undefined);
  // A cookieless visit still reports a tag in the URL for this page load; the collector keeps it on the session.
  const tag = params.tag ?? (stores ? storedTag : null);

  const endpoint = options.endpoint ?? '/api/collect';
  const replayEndpoint = withQuery(endpoint, { kind: 'replay' });
  const chatEndpoint = withQuery(endpoint, { kind: 'chat' });
  const idleAfterMs = options.idleAfterMs ?? 30_000;
  const sectionSelector = options.sections === false ? null : (options.sections ?? '[data-section], section[id]');
  // Replay and fingerprinting both need storage to work, and are identifying: never without it.
  const replayOpts: ReplayOptions | null = !stores
    ? null
    : typeof options.replay === 'number'
      ? { sampleRate: options.replay }
      : options.replay && typeof options.replay === 'object'
        ? options.replay
        : null;
  const fingerprint = stores && options.fingerprint === true;

  // ---- identity -----------------------------------------------------------
  const vid = (() => {
    if (!stores) return randomId();
    const existing =
      persist === 'cookie'
        ? readCookie(K.vid)
        : safe(() => localStorage.getItem(K.vid) ?? localStorage.getItem(K.legacyVid), null);
    const id = existing && ID_RE.test(existing) ? existing : randomId();
    if (persist === 'cookie') writeCookie(K.vid, id, 60 * 60 * 24 * 365);
    else safe(() => localStorage.setItem(K.vid, id), undefined);
    return id;
  })();

  const now = () => Date.now();
  let sid = stores ? safe(() => sessionStorage.getItem(K.sid), null) : null;
  const lastSeen = Number((stores ? safe(() => sessionStorage.getItem(K.sidSeen), null) : null) ?? 0);
  if (!sid || !ID_RE.test(sid) || now() - lastSeen > SESSION_GAP_MS) {
    sid = randomId();
    if (stores) {
      safe(() => sessionStorage.setItem(K.sid, sid!), undefined);
      safe(() => sessionStorage.removeItem(K.replay), undefined);
    }
  }
  const touchSession = () => {
    if (stores) safe(() => sessionStorage.setItem(K.sidSeen, String(now())), undefined);
  };
  touchSession();

  let scid: string | null = null;
  const sessionCookie = () => {
    scid = readCookie(K.scid);
    if (!scid || !ID_RE.test(scid)) {
      scid = randomId();
      safe(() => writeCookie(K.scid, scid!), undefined);
    }
  };
  if (stores) sessionCookie();
  let fpid = fingerprint ? safe(() => localStorage.getItem(K.fp), null) : null;

  /** The collector's answer to a pending link tag: keep this browser (registered link) or stay cookieless. */
  function settleLink(registered: boolean) {
    if (!pendingLink) return;
    pendingLink = false;
    if (!registered) return;
    stores = true;
    safe(() => localStorage.setItem(K.tag, tag!), undefined);
    // The collector already stored this page load under the in-memory ids; keep them.
    safe(() => localStorage.setItem(K.vid, vid), undefined);
    safe(() => sessionStorage.setItem(K.sid, sid!), undefined);
    touchSession();
    sessionCookie();
  }

  // ---- state --------------------------------------------------------------
  // Per page view: a page load, or an in-app navigation to another path (see onNavigate).
  let clock = new ActivityClock(now(), idleAfterMs, document.visibilityState !== 'hidden');
  let dwell = new DwellCounter();
  const queue: WireEvent[] = [];
  let pages = new Set<string>([location.pathname + location.search]);
  let viewPath = location.pathname;
  let seq = 0;
  // Summaries are cumulative per page view; the collector keeps the highest summarySeq per pageviewId.
  let pageviewId = randomId();
  let pageviewStartedAt = new Date().toISOString();
  let summarySeq = 0;
  let maxScroll = 0;
  const scrollMarks = new Set<number>();
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let firstFlush: Promise<void> | null = null;
  const cleanups: Array<() => void> = [];

  const on = <T extends EventTarget>(target: T, type: string, fn: EventListener, opts: AddEventListenerOptions = { passive: true }) => {
    target.addEventListener(type, fn, opts);
    cleanups.push(() => target.removeEventListener(type, fn, opts));
  };

  function track(type: string, data: Record<string, unknown> = {}) {
    if (stopped) return;
    queue.push({ type, ts: new Date().toISOString(), seq: seq++, data });
    if (queue.length >= 40) void send();
    else if (!flushTimer) flushTimer = setTimeout(() => void send(), 3000);
  }

  function summary(): WireSummary {
    tick();
    return {
      pageview_id: pageviewId,
      seq: ++summarySeq,
      started_at: pageviewStartedAt,
      ...clock.snapshot(now()),
      sections: dwell.list().map((d) => {
        const label = sectionLabels.get(d.key);
        return label ? { ...d, label } : d;
      }),
      pages: [...pages].slice(0, 50),
      ...(maxScroll > 0 ? { max_scroll_pct: Math.round(maxScroll) } : {}),
    };
  }

  function payload(withSummary: boolean, page = location.pathname + location.search): CollectBody {
    return {
      vid,
      sid: sid!,
      ...(scid ? { scid } : {}),
      ...(fpid ? { fpid } : {}),
      ...(stores ? {} : pendingLink ? { link_pending: true } : { cookieless: true }),
      ...(tag ? { ref_tag: tag } : {}),
      page,
      ...(document.referrer ? { referrer: trimLong(document.referrer, 1000) } : {}),
      is_mobile: safe(() => matchMedia('(max-width: 900px)').matches, false),
      orientation: safe(() => (matchMedia('(orientation: portrait)').matches ? 'portrait' : 'landscape'), 'landscape'),
      events: queue.splice(0, 200),
      ...(withSummary ? { summary: summary() } : {}),
      client: {
        webdriver: safe(() => navigator.webdriver === true, false),
        screen: safe(() => `${screen.width}x${screen.height}`, ''),
        tz: safe(() => Intl.DateTimeFormat().resolvedOptions().timeZone, ''),
        lang: safe(() => navigator.language, ''),
      },
    };
  }

  function post(url: string, body: string, beacon: boolean): Promise<Response | null> {
    if (beacon && body.length < 60_000 && typeof navigator.sendBeacon === 'function') {
      // text/plain keeps the beacon a "simple" request (no CORS preflight).
      const ok = safe(() => navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' })), false);
      if (ok) return Promise.resolve(null);
    }
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body,
      keepalive: body.length < 60_000,
      credentials: 'omit',
    }).catch(() => null);
  }

  async function postAnalytics(body: string, beacon: boolean, asked: boolean) {
    try {
      if (transport) return await transport(body, { beacon });
      const res = await post(endpoint, body, beacon);
      if (!asked || !res?.ok || !(res.headers.get('content-type') ?? '').includes('json')) return null;
      return { ok: res.ok, json: await res.json() as unknown };
    } catch {
      return null;
    }
  }

  function send(opts: { summary?: boolean; beacon?: boolean; page?: string } = {}): Promise<void> {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (stopped || isOptedOut()) return Promise.resolve();
    if (!queue.length && !opts.summary) return Promise.resolve();
    touchSession();
    const asked = pendingLink;
    const done = postAnalytics(JSON.stringify(payload(Boolean(opts.summary), opts.page)), Boolean(opts.beacon), asked).then((res) => {
      if (!asked || !pendingLink || !res?.ok) return;
      const answer = res.json as { link?: unknown } | null;
      if (typeof answer?.link === 'boolean') settleLink(answer.link);
    });
    if (!firstFlush) firstFlush = done;
    return done;
  }

  // ---- sections -----------------------------------------------------------
  // An explicit section (the selector) wins when it covers the middle of the viewport;
  // everywhere else, and on pages without any, the page is split at its headings.
  // The heading tracker is only created when it is needed.
  const headingsOnly = sectionSelector === 'headings';
  const explicitSelector = headingsOnly ? null : sectionSelector;
  let explicitCount = 0;
  let headings: HeadingTracker | null = null;
  const sectionLabels = new Map<string, string>();
  const visible = new Map<Element, IntersectionObserverEntry>();
  const seenSections = new Set<string>();
  const sectionKey = (el: Element) => (el.getAttribute('data-section') || el.id || '').slice(0, 80) || null;
  function headingFocus(): string | null {
    headings ??= createHeadingTracker();
    const h = headings.current();
    if (!h) return null;
    if (h.label !== h.key) sectionLabels.set(h.key, h.label);
    return h.key;
  }
  function domFocus(): string | null {
    if (!sectionSelector) return null;
    if (headingsOnly || explicitCount === 0) return headingFocus();
    // The visible section covering the most of the viewport's middle band.
    let best: { key: string; score: number; covers: boolean } | null = null;
    const mid = innerHeight / 2;
    for (const [el] of visible) {
      const key = sectionKey(el);
      if (!key) continue;
      const r = el.getBoundingClientRect();
      const overlap = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const covers = r.top <= mid && r.bottom >= mid;
      const score = overlap + (covers ? innerHeight : 0);
      if (!best || score > best.score) best = { key, score, covers };
    }
    if (best?.covers) return best.key;
    // Between or outside the explicit sections: the heading the visitor is reading, if any.
    return headingFocus() ?? best?.key ?? null;
  }
  // A selector that matches only a few small elements is usually a mistake (it once matched a
  // footer link list and nothing else); say so once, since the rest of the page falls back to headings.
  let selectorChecked = false;
  const checkSelector = () => {
    if (selectorChecked || !explicitSelector || explicitCount === 0) return;
    selectorChecked = true;
    if (explicitCount > 3) return;
    const els = safe(() => [...document.querySelectorAll(explicitSelector)], [] as Element[]);
    const covered = els.reduce((sum, el) => sum + safe(() => el.getBoundingClientRect().height, 0), 0);
    const page = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
    if (covered < page * 0.25) {
      safe(
        () =>
          console.warn(
            `[dossier] sections: "${explicitSelector}" matches only ${explicitCount} small element(s) on this page. ` +
              'Time elsewhere is attributed to heading sections. Set `sections` to a selector for your page sections, or to "headings".',
          ),
        undefined,
      );
    }
  };
  if (sectionSelector) {
    const io =
      explicitSelector && typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(
            (entries) => {
              for (const e of entries) {
                if (e.isIntersecting) visible.set(e.target, e);
                else visible.delete(e.target);
              }
            },
            { threshold: [0, 0.25, 0.5] },
          )
        : null;
    const observe = () => {
      if (!explicitSelector) return;
      const els = safe(() => document.querySelectorAll(explicitSelector), null);
      explicitCount = els?.length ?? 0;
      if (io) els?.forEach((el) => io.observe(el));
    };
    observe();
    const selectorTimer = setTimeout(checkSelector, 3000);
    cleanups.push(() => clearTimeout(selectorTimer));
    // Headings added or moved later (client rendering, lazy content) are measured again, at most every 250 ms.
    let remeasure: ReturnType<typeof setTimeout> | null = null;
    const changed = () => {
      observe();
      if (headings && !remeasure) {
        remeasure = setTimeout(() => {
          remeasure = null;
          headings?.invalidate();
        }, 250);
      }
    };
    if (document.readyState === 'loading') on(document, 'DOMContentLoaded', changed);
    const mo = new MutationObserver(changed);
    safe(() => mo.observe(document.body, { childList: true, subtree: true, characterData: true }), undefined);
    cleanups.push(() => {
      io?.disconnect();
      mo.disconnect();
      if (remeasure) clearTimeout(remeasure);
      headings?.stop();
    });
  }

  function tick() {
    const t = now();
    const focus = dwell.focus(domFocus());
    dwell.credit(clock.activeMsAt(t), domFocus());
    if (focus && !seenSections.has(focus) && !clock.isIdle(t)) {
      seenSections.add(focus);
      const label = sectionLabels.get(focus);
      track('section_view', label ? { section: focus, label } : { section: focus });
    }
  }
  const ticker = setInterval(tick, 1000);
  cleanups.push(() => clearInterval(ticker));

  // Periodic summaries so long or crashed sessions still report their timing.
  const heartbeat = setInterval(() => {
    if (!clock.isIdle(now())) void send({ summary: true });
  }, 30_000);
  cleanups.push(() => clearInterval(heartbeat));

  // ---- activity & events --------------------------------------------------
  const presence = () => clock.activity(now());
  const interaction = () => clock.activity(now(), true);
  on(window, 'pointerdown', interaction);
  on(window, 'keydown', interaction);
  on(window, 'pointermove', presence);
  on(window, 'wheel', presence);
  on(window, 'touchmove', presence);
  on(window, 'focus', presence);
  on(window, 'scroll', () => {
    presence();
    const doc = document.documentElement;
    const height = Math.max(doc.scrollHeight, document.body?.scrollHeight ?? 0);
    if (height <= innerHeight) return;
    const pct = Math.min(100, ((scrollY + innerHeight) / height) * 100);
    maxScroll = Math.max(maxScroll, pct);
    for (const mark of [25, 50, 75, 100]) {
      if (pct >= mark - 1 && !scrollMarks.has(mark)) {
        scrollMarks.add(mark);
        track('scroll_depth', { pct: mark });
      }
    }
  });

  // ---- web vitals (opt-in) -------------------------------------------------
  const vitals = options.vitals === true ? safe(() => watchVitals(), null) : null;
  const landingPath = trimLong(location.pathname, 300);
  let vitalsSent = false;
  /** Once per page load, when it is first hidden or closed (so LCP and CLS have settled). */
  const flushVitals = () => {
    if (!vitals || vitalsSent) return;
    const values = vitals.read();
    if (!values) return;
    vitalsSent = true;
    vitals.stop();
    track('web_vitals', { ...values, path: landingPath });
  };
  if (vitals) cleanups.push(() => vitals.stop());

  on(document, 'visibilitychange', () => {
    const hidden = document.visibilityState === 'hidden';
    tick();
    clock.setVisible(!hidden, now());
    if (hidden) {
      flushVitals();
      void send({ summary: true, beacon: true });
      void flushReplay(true);
    }
  });
  // pagehide covers hard navigations and closes, including ones that never fire visibilitychange.
  on(window, 'pagehide', () => {
    flushVitals();
    void send({ summary: true, beacon: true });
    void flushReplay(true);
  });

  on(
    document,
    'click',
    (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      const tracked = target.closest('[data-track]');
      const label = clickLabel(target);
      const a = target.closest('a');
      const u = a?.href ? safe(() => new URL(a.href), null) : null;
      const link = u && /^https?:|^mailto:|^tel:/.test(u.protocol)
        ? { host: u.host || u.protocol.replace(':', ''), path: trimLong(u.pathname, 300) }
        : null;
      // One click is one event: a tracked link reports its destination on the click_target.
      if (tracked) {
        track('click_target', {
          target: trimLong(tracked.getAttribute('data-track'), 120),
          group: trimLong(tracked.getAttribute('data-track-group'), 80),
          ...(link ?? {}),
          ...(label ? { label } : {}),
        });
      } else if (link) {
        track('click_link', label ? { ...link, label } : link);
      } else if (label) {
        // An unnamed button or control: its visible label is enough to say what was clicked.
        const control = target.closest('button, [role="button"], [role="tab"], [role="menuitem"], summary');
        if (control) track('click_target', { label });
      }
    },
    { capture: true, passive: true },
  );

  // Hover dwell on [data-track] elements (>= 600ms).
  const hoverStart = new WeakMap<Element, number>();
  on(document, 'pointerover', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-track]') : null;
    if (el && !hoverStart.has(el)) hoverStart.set(el, now());
  });
  on(document, 'pointerout', (e) => {
    const el = e.target instanceof Element ? e.target.closest('[data-track]') : null;
    const related = (e as PointerEvent).relatedTarget;
    if (!el || (related instanceof Node && el.contains(related))) return;
    const startAt = hoverStart.get(el);
    hoverStart.delete(el);
    if (startAt != null && now() - startAt >= 600) {
      track('hover', { target: trimLong(el.getAttribute('data-track'), 120), ms: now() - startAt });
    }
  });

  // ---- script errors (on unless `errors: false`) ---------------------------
  if (options.errors !== false) {
    const seenErrors = new Set<string>();
    const reportError = (message: string, data: Record<string, unknown>) => {
      const clean = scrubErrorData({ ...data, message });
      const key = `${String(clean.message)}|${String(clean.source ?? '')}:${String(clean.line ?? '')}`;
      if (seenErrors.size >= 5 || seenErrors.has(key)) return;
      seenErrors.add(key);
      track('js_error', { ...clean, message: trimLong(clean.message as string, 300) });
    };
    on(window, 'error', (e) => {
      const err = e as ErrorEvent;
      if (!err.message) return; // resource load errors carry no message
      const source = scriptLocation(err.filename);
      reportError(err.message, source ? { source, line: err.lineno ?? null, col: err.colno ?? null } : {});
    });
    on(window, 'unhandledrejection', (e) => {
      const reason = (e as PromiseRejectionEvent).reason;
      const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : safe(() => String(reason), 'unknown');
      reportError(message, { unhandled: true });
    });
  }

  // ---- forms (opt-in) -------------------------------------------------------
  if (options.forms === true) {
    cleanups.push(watchForms(document, (type, data) => track(type, data), () => clock.activeMsAt(now())));
  }

  // ---- 404s ----------------------------------------------------------------------
  const notFoundPaths = new Set<string>();
  let navigated = false;
  function notFound(opts: { path?: string } = {}) {
    const path = trimLong(opts.path ?? location.pathname, 300) ?? '/';
    if (stopped || notFoundPaths.has(path)) return;
    notFoundPaths.add(path);
    const referrer = navigated ? 'internal' : referrerHost();
    track('not_found', referrer ? { path, referrer } : { path });
  }
  const checkStatusMeta = () => {
    const meta = safe(() => document.querySelector('meta[name="dossier:status"]'), null);
    if (meta?.getAttribute('content')?.trim() === '404') notFound();
  };
  const statusTimers = new Set<ReturnType<typeof setTimeout>>();
  cleanups.push(() => statusTimers.forEach(clearTimeout));
  /** Client-rendered 404 pages set their meta tag a moment after the URL changes. */
  const checkStatusSoon = () => {
    for (const ms of [100, 1000]) {
      const t = setTimeout(() => {
        statusTimers.delete(t);
        checkStatusMeta();
      }, ms);
      statusTimers.add(t);
    }
  };

  /**
   * An in-app navigation to another path starts a new page view: the outgoing one is
   * reported first (its engaged time, scroll and sections), then timing starts over, so
   * single-page apps get per-page numbers like full page loads. A change of query or hash
   * only (filters, the stripped link tag) stays in the same page view.
   */
  function startPageView(previous: string) {
    // The URL has already changed: the outgoing report names the page it is about.
    void send({ summary: true, page: previous });
    void flushReplay();
    clock = clock.next(now());
    dwell = dwell.next();
    pageviewId = randomId();
    pageviewStartedAt = new Date().toISOString();
    summarySeq = 0;
    maxScroll = 0;
    scrollMarks.clear();
    seenSections.clear();
    pages = new Set<string>();
    viewPath = location.pathname;
  }

  // SPA navigation.
  const onNavigate = () => {
    const path = location.pathname + location.search;
    if (pages.has(path) && path === [...pages].pop()) return;
    const newView = location.pathname !== viewPath;
    if (newView) startPageView([...pages].pop() ?? viewPath);
    pages.add(path);
    navigated = true;
    track('pageview', newView ? { path, pvid: pageviewId } : { path });
    checkStatusSoon();
  };
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method];
    history[method] = function patched(this: History, ...args: Parameters<History['pushState']>) {
      const result = original.apply(this, args);
      safe(onNavigate, undefined);
      return result;
    };
    cleanups.push(() => {
      history[method] = original;
    });
  }
  on(window, 'popstate', onNavigate);

  // ---- fingerprint (opt-in) -----------------------------------------------
  if (fingerprint && !fpid) {
    void loadScript(withQuery(endpoint, { asset: 'fingerprint', v: VERSION }))
      .then(() => window.__dossierFingerprint?.load())
      .then((agent) => agent?.get())
      .then((res) => {
        const id = res?.visitorId;
        if (!id || !ID_RE.test(id)) return;
        fpid = id;
        safe(() => localStorage.setItem(K.fp, id), undefined);
        track('fingerprint_ready');
      })
      .catch(() => {});
  }

  // ---- replay (opt-in, sampled per session) --------------------------------
  const replayQueue: unknown[] = [];
  let replayChunk = 0;
  let replayStop: (() => void) | undefined;
  let replayTimer: ReturnType<typeof setTimeout> | null = null;
  let replayOn = false;

  function flushReplay(beacon = false): Promise<void> {
    if (replayTimer) {
      clearTimeout(replayTimer);
      replayTimer = null;
    }
    if (!replayOn || !replayQueue.length) return Promise.resolve();
    const body = JSON.stringify({ vid, sid, page: viewPath, chunk_seq: replayChunk++, events: replayQueue.splice(0, 2000) });
    return post(replayEndpoint, body, beacon).then((res) => {
      // 413/429: over the per-session budget or unknown session. Stop recording.
      if (res && (res.status === 413 || res.status === 429)) stopReplay();
    });
  }

  function stopReplay() {
    replayOn = false;
    replayQueue.length = 0;
    safe(() => replayStop?.(), undefined);
    replayStop = undefined;
  }

  if (replayOpts && replayOpts.sampleRate > 0) {
    const decided = safe(() => sessionStorage.getItem(K.replay), null);
    const record = decided ? decided === '1' : Math.random() < replayOpts.sampleRate;
    safe(() => sessionStorage.setItem(K.replay, record ? '1' : '0'), undefined);
    if (record) {
      replayOn = true;
      void loadScript(withQuery(endpoint, { asset: 'recorder', v: VERSION }))
        .then(() => firstFlush ?? Promise.resolve())
        .then(() => {
          if (!replayOn || !window.__dossierRecord) return;
          replayStop = window.__dossierRecord({
            emit: (event: unknown) => {
              if (!replayOn) return;
              replayQueue.push(event);
              if (replayQueue.length >= 150) void flushReplay();
              else if (!replayTimer) replayTimer = setTimeout(() => void flushReplay(), 5000);
            },
            maskAllInputs: replayOpts.maskAllInputs ?? true,
            maskTextSelector: replayOpts.maskTextSelector ?? '[data-dossier-mask]',
            blockSelector: replayOpts.blockSelector ?? '[data-dossier-block]',
            recordCanvas: replayOpts.recordCanvas ?? false,
            sampling: { mousemove: 50, scroll: 150, input: 'last', ...(replayOpts.recordCanvas ? { canvas: 2 } : {}) },
            ...(replayOpts.recordCanvas ? { dataURLOptions: { type: 'image/webp', quality: 0.5 } } : {}),
          });
        })
        .catch(() => stopReplay());
    }
  }

  // ---- chat widgets ---------------------------------------------------------
  let chatClickAt: number | null = null;
  function chat(e: ChatEvent) {
    if (stopped || !e || !CHAT_EVENTS.includes(e.event)) return;
    const from = e.from && CHAT_FROM.includes(e.from) ? e.from : undefined;
    const data: Record<string, unknown> = { event: e.event };
    if (from) data.from = from;
    if (e.event === 'click') {
      chatClickAt = now();
      data.engaged_ms = Math.round(clock.activeMsAt(now()));
    } else if ((e.event === 'ready' || e.event === 'fail') && chatClickAt != null) {
      data.ms = now() - chatClickAt;
    }
    if (e.reason) data.reason = trimLong(String(e.reason), 80);
    track('chat', data);

    // Text and form fields go to the inbox only when the site asked for it, as their own request.
    const text = typeof e.text === 'string' ? e.text.slice(0, 2000) : undefined;
    const fields = chatFields(e.fields);
    if (transport || options.chatCapture !== true || (!text && !fields) || isOptedOut()) return;
    const body = {
      vid,
      sid: sid!,
      ...(stores ? {} : pendingLink ? { link_pending: true } : { cookieless: true }),
      pageview_id: pageviewId,
      page: location.pathname + location.search,
      ts: new Date().toISOString(),
      event: e.event,
      ...(from ? { from } : {}),
      ...(typeof e.thread === 'string' && e.thread ? { thread: e.thread.slice(0, 128) } : {}),
      ...(text ? { text } : {}),
      ...(fields ? { fields } : {}),
    };
    void post(chatEndpoint, JSON.stringify(body), false);
  }

  // ---- go -----------------------------------------------------------------
  track('visit', { title: trimLong(document.title, 200), path: trimLong(location.pathname + location.search, 300) });
  checkStatusMeta();
  if (document.readyState === 'loading') on(document, 'DOMContentLoaded', checkStatusMeta);
  void send();
  on(
    window,
    'load',
    () => {
      const nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
      if (nav) track('perf', { ttfb_ms: Math.round(nav.responseStart), load_ms: Math.round(nav.loadEventStart) });
    },
    { once: true, passive: true },
  );

  return {
    enabled: true,
    track,
    enter(key: string) {
      tick();
      const k = key.slice(0, 80);
      dwell.enter(k);
      clock.activity(now());
      track('section_enter', { section: k });
    },
    leave(key?: string) {
      tick();
      dwell.leave(key?.slice(0, 80));
    },
    notFound,
    chat,
    flush: () => send({ summary: true }),
    optOut() {
      optOut();
      stopped = true;
      stopReplay();
      for (const c of cleanups.splice(0)) safe(c, undefined);
    },
    stop() {
      void send({ summary: true, beacon: true });
      void flushReplay(true);
      stopped = true;
      stopReplay();
      for (const c of cleanups.splice(0)) safe(c, undefined);
    },
  };
}

