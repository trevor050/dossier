/**
 * Self-updating dashboard (standalone app only; an embed never reloads its host's page).
 *
 * The page is served `no-store` and its assets are content-hashed, so a fresh load is always current.
 * Stale UI comes from tabs resumed from memory or the back/forward cache (iOS Safari keeps them for
 * days). Those tabs ask the server for the current build when they come back into view and reload in
 * place when it changed, keeping the route and scroll position.
 *
 * Rules: never reload while someone is typing, has a dialog or menu open, or holds unsaved text;
 * wait until they have been idle for a moment. Reload at most once per new build: if the reload
 * still yields the old build (a cache in between, say), stop instead of looping.
 */

export type Decision = 'current' | 'wait' | 'reload' | 'stuck';

/**
 * What to do about the server's build `latest` while showing `current`. `attempted` is the build a
 * reload was already made for in this tab; `canRecord` is false when that attempt cannot be stored,
 * in which case a reload could loop and is never made.
 */
export function decide(s: { current: string; latest: string | null; attempted: string | null; busy: boolean; canRecord: boolean }): Decision {
  if (!s.latest || s.latest === s.current) return 'current';
  if (s.attempted === s.latest || !s.canRecord) return 'stuck';
  return s.busy ? 'wait' : 'reload';
}

const TEXT_INPUTS = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'datetime-local', 'month', 'time', 'week']);

/** True when a reload would lose something: a focused field, an open dialog or menu, unsaved text, or a marked draft. */
export function isBusy(doc: Document): boolean {
  const a = doc.activeElement as HTMLElement | null;
  if (a) {
    const tag = a.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT' || a.isContentEditable) return true;
    if (tag === 'INPUT' && TEXT_INPUTS.has(((a as HTMLInputElement).type || 'text').toLowerCase())) return true;
  }
  // `data-hold-reload` marks open drafts and other state a reload would throw away.
  if (doc.querySelector('dialog[open], [role="menu"], [data-hold-reload]')) return true;
  for (const t of doc.querySelectorAll('textarea')) if (t.value.trim()) return true;
  return false;
}

export const BUILD_META = 'dossier-build';
const RECORD_KEY = 'dossier.reload';
/** Event-triggered checks (visible, focus) closer together than this share one request. */
export const MIN_GAP_MS = 10_000;
/** While the page stays visible, check this often. */
export const INTERVAL_MS = 5 * 60_000;
/** A reload waits until the last pointer or key input is at least this old. */
export const IDLE_MS = 4_000;
/** While a reload waits, look again this often. */
export const RETRY_MS = 3_000;

type ReloadRecord = { target: string; hash: string; y: number };

export type FreshnessDeps = {
  win: Window;
  doc: Document;
  storage: Storage | null;
  /** The server's current build, or null when unknown (offline, signed out, old server). */
  fetchBuild: () => Promise<string | null>;
  reload: () => void;
  now: () => number;
};

function defaultDeps(): FreshnessDeps {
  let storage: Storage | null = null;
  try {
    storage = window.sessionStorage;
    storage.setItem('dossier.probe', '1');
    storage.removeItem('dossier.probe');
  } catch {
    storage = null;
  }
  return {
    win: window,
    doc: document,
    storage,
    fetchBuild: async () => {
      try {
        const r = await fetch(`${location.pathname}?api=version`, { cache: 'no-store', credentials: 'same-origin' });
        if (!r.ok) return null;
        const j = (await r.json()) as { build?: unknown };
        return typeof j.build === 'string' && j.build ? j.build : null;
      } catch {
        return null;
      }
    },
    reload: () => location.reload(),
    now: () => Date.now(),
  };
}

/** Start watching for a newer build. Returns a stop function. No build stamp on the page (dev server): does nothing. */
export function startFreshness(deps: FreshnessDeps = defaultDeps()): () => void {
  const { win, doc, storage, now } = deps;
  const current = doc.querySelector<HTMLMetaElement>(`meta[name="${BUILD_META}"]`)?.content;
  if (!current) return () => {};

  const readRecord = (): ReloadRecord | null => {
    try {
      const raw = storage?.getItem(RECORD_KEY);
      return raw ? (JSON.parse(raw) as ReloadRecord) : null;
    } catch {
      return null;
    }
  };

  // Arrived through our own reload: put the reader back where they were (once). If the update worked,
  // forget the attempt; if the old build came back, keep it so the same build is never retried.
  const record = readRecord();
  let stopRestore = () => {};
  if (record) {
    if (record.y > 0 && record.hash === win.location.hash) stopRestore = restoreScroll(win, doc, record.y, now);
    try {
      if (record.target === current) storage?.removeItem(RECORD_KEY);
      else if (record.y > 0) storage?.setItem(RECORD_KEY, JSON.stringify({ ...record, y: 0 }));
    } catch {
      /* storage went away: the next decision treats it as unrecordable */
    }
  }

  let lastInput = 0;
  let lastCheck = -Infinity;
  let pending: string | null = null;
  let stuck = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const attempt = () => {
    retry = undefined;
    if (!pending || stuck) return;
    const busy = isBusy(doc) || now() - lastInput < IDLE_MS;
    const decision = decide({ current, latest: pending, attempted: readRecord()?.target ?? null, busy, canRecord: storage !== null });
    if (decision === 'stuck') {
      stuck = true;
      return;
    }
    if (decision === 'current') {
      pending = null;
      return;
    }
    if (decision === 'wait') {
      retry = setTimeout(attempt, RETRY_MS);
      return;
    }
    try {
      storage!.setItem(RECORD_KEY, JSON.stringify({ target: pending, hash: win.location.hash, y: Math.round(win.scrollY) } satisfies ReloadRecord));
    } catch {
      stuck = true;
      return;
    }
    deps.reload();
  };

  const check = async (force = false) => {
    if (stuck || doc.visibilityState === 'hidden') return;
    if (!force && now() - lastCheck < MIN_GAP_MS) return;
    lastCheck = now();
    const latest = await deps.fetchBuild();
    if (!latest || latest === current) return;
    pending = latest;
    if (retry === undefined) attempt();
  };

  const onInput = () => {
    lastInput = now();
  };
  const onVisible = () => {
    if (doc.visibilityState === 'visible') void check();
  };
  const onPageShow = (e: PageTransitionEvent) => {
    // Restored from the back/forward cache: this page may be days old.
    if (e.persisted) void check(true);
  };
  const onFocus = () => void check();
  const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
  for (const t of inputs) win.addEventListener(t, onInput, { capture: true, passive: true });
  doc.addEventListener('visibilitychange', onVisible);
  win.addEventListener('pageshow', onPageShow);
  win.addEventListener('focus', onFocus);
  const timer = setInterval(() => void check(), INTERVAL_MS);

  return () => {
    stopRestore();
    for (const t of inputs) win.removeEventListener(t, onInput, { capture: true });
    doc.removeEventListener('visibilitychange', onVisible);
    win.removeEventListener('pageshow', onPageShow);
    win.removeEventListener('focus', onFocus);
    clearInterval(timer);
    if (retry !== undefined) clearTimeout(retry);
  };
}

/** Scroll back to `y` once the reloaded view has grown tall enough (data loads async); give up after 4 s or on user input. */
function restoreScroll(win: Window, doc: Document, y: number, now: () => number): () => void {
  const until = now() + 4000;
  let done = false;
  const stop = () => {
    done = true;
    for (const t of ['pointerdown', 'keydown', 'wheel', 'touchstart']) win.removeEventListener(t, stop, { capture: true });
  };
  for (const t of ['pointerdown', 'keydown', 'wheel', 'touchstart']) win.addEventListener(t, stop, { capture: true, passive: true });
  const step = () => {
    if (done) return;
    const room = doc.documentElement.scrollHeight - win.innerHeight;
    if (room >= y || now() > until) {
      win.scrollTo(0, Math.min(y, Math.max(0, room)));
      stop();
      return;
    }
    win.requestAnimationFrame(step);
  };
  // After the first render, so the shell's scroll-to-top on mount does not undo it.
  win.setTimeout(() => win.requestAnimationFrame(step), 0);
  return stop;
}
