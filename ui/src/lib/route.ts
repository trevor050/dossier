import { useSyncExternalStore } from 'react';

/**
 * Hash routes, so the app works under any mount path and every view is a shareable link:
 *   #/                    today
 *   #/outreach?w=<wave>   wave board
 *   #/org/<key>           organization
 *   #/person/<key>        person (email)
 *   #/inbox?id=<key>      inbox
 *   #/site/<section>      pages | page?p= | paths | changes | problems | visits | raw?t=
 *
 * The standalone app keeps the route in `location.hash`. The embed keeps it in memory and reports
 * each change to the host (`setMemoryRoute`), so it never reads or writes the host's location.
 */
export type Route = { path: string[]; query: URLSearchParams };
export type NavigateListener = (hash: string, options: { replace: boolean }) => void;

function parseHash(hash: string): Route {
  const raw = hash.replace(/^#/, '') || '/';
  const [p = '/', q = ''] = raw.split('?');
  return { path: p.split('/').filter(Boolean).map(decodeURIComponent), query: new URLSearchParams(q) };
}

let memoryHash = '#/';
let onNavigate: NavigateListener | null = null;
const read = () => (__DOSSIER_EMBED__ ? memoryHash : location.hash);

let current = parseHash(read());
const subs = new Set<() => void>();
function notify() {
  current = parseHash(read());
  for (const f of subs) f();
}
if (!__DOSSIER_EMBED__) window.addEventListener('hashchange', notify);

export function useRoute(): Route {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => current,
  );
}

export function href(path: string, query: Record<string, string | undefined | null> = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) if (v) q.set(k, v);
  const s = q.toString();
  return `#${path}${s ? `?${s}` : ''}`;
}

/** Embed only: set the in-memory route. `listener` hears every later in-app navigation. */
export function setMemoryRoute(hash: string, listener?: NavigateListener | null) {
  if (listener !== undefined) onNavigate = listener;
  memoryHash = hash.startsWith('#') ? hash : `#${hash}`;
  notify();
}

/** Embed only: an in-app link was followed. */
export function navigate(hash: string, replace = false) {
  setMemoryRoute(hash);
  onNavigate?.(memoryHash, { replace });
}

/** Follow an in-app link from code (a form submit, for example). */
export function go(hash: string) {
  if (__DOSSIER_EMBED__) navigate(hash);
  else location.hash = hash;
}

/** Update query keys on the current route without adding a history entry per keystroke. */
export function patchQuery(patch: Record<string, string | undefined | null>, replace = true) {
  const r = parseHash(read());
  for (const [k, v] of Object.entries(patch)) {
    if (v) r.query.set(k, v);
    else r.query.delete(k);
  }
  const s = r.query.toString();
  const next = `#/${r.path.map(encodeURIComponent).join('/')}${s ? `?${s}` : ''}`;
  if (__DOSSIER_EMBED__) return navigate(next, replace);
  if (replace) history.replaceState(null, '', next);
  else history.pushState(null, '', next);
  notify();
}
