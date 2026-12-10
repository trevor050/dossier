import { useSyncExternalStore } from 'react';

/**
 * Hash routes, so the app works under any mount path and every view is a shareable link:
 *   #/                    today
 *   #/outreach?w=<wave>   wave board
 *   #/org/<key>           organization
 *   #/person/<key>        person (email)
 *   #/inbox?id=<key>      inbox
 *   #/site/<section>      pages | page?p= | paths | changes | problems | visits | raw?t=
 */
export type Route = { path: string[]; query: URLSearchParams };

function parse(): Route {
  const raw = location.hash.replace(/^#/, '') || '/';
  const [p = '/', q = ''] = raw.split('?');
  return { path: p.split('/').filter(Boolean).map(decodeURIComponent), query: new URLSearchParams(q) };
}

let current = parse();
const subs = new Set<() => void>();
window.addEventListener('hashchange', () => {
  current = parse();
  for (const f of subs) f();
});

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

/** Update query keys on the current route without adding a history entry per keystroke. */
export function patchQuery(patch: Record<string, string | undefined | null>, replace = true) {
  const r = parse();
  for (const [k, v] of Object.entries(patch)) {
    if (v) r.query.set(k, v);
    else r.query.delete(k);
  }
  const s = r.query.toString();
  const next = `#/${r.path.map(encodeURIComponent).join('/')}${s ? `?${s}` : ''}`;
  if (replace) history.replaceState(null, '', next);
  else history.pushState(null, '', next);
  current = parse();
  for (const f of subs) f();
}
