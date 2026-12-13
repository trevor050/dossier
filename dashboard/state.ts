import { useEffect, useState } from 'preact/hooks';

/**
 * Dashboard state lives in the URL hash as query parameters, so every view, filter and
 * drill-down is a deep link:
 *
 *   #t=content&r=7d&pg=/pricing          Content tab, last 7 days, /pricing drilled open
 *   #site=shop&t=person&id=v_abc          a person on the "shop" site
 *
 * Global keys (GLOBAL_KEYS) survive tab switches; every other key belongs to the current
 * view and is dropped when the tab changes. Defaults are left out of the hash.
 *
 * 0.3 hashes (`#/p/<id>`, `#/l/<id>`, `#/s/<sid>`, `#/map`, ...) are still understood and
 * rewritten in place, so links in old notifications keep working.
 */

export type HashState = Record<string, string>;

export const GLOBAL_KEYS = ['site', 't', 'r', 'seg', 'qt', 'h', 'b', 'staff'] as const;
const DEFAULTS: HashState = { r: '30d', b: '0', staff: '0', h: '' };

const LEGACY: Record<string, (id?: string) => HashState> = {
  p: (id) => ({ t: 'person', ...(id ? { id } : {}) }),
  l: (id) => ({ t: 'link', ...(id ? { id } : {}) }),
  s: (id) => ({ t: 'session', ...(id ? { sid: id } : {}) }),
  map: () => ({ t: 'audience' }),
  content: () => ({ t: 'content' }),
  bots: () => ({ t: 'quality' }),
  settings: () => ({ t: 'settings' }),
};

function parse(hash: string): { state: HashState; legacy: boolean } {
  const raw = hash.replace(/^#/, '');
  if (raw.startsWith('/') || raw === '') {
    const [section, id] = raw.replace(/^\/?/, '').split('/').filter(Boolean).map(safeDecode);
    const make = section && Object.hasOwn(LEGACY, section) ? LEGACY[section] : undefined;
    // The classic sign-in bundle is also mounted for signed-out React deep links.
    return { state: make ? make(id) : {}, legacy: !!make };
  }
  const state: HashState = {};
  for (const [k, v] of new URLSearchParams(raw)) if (v !== '') state[k] = v;
  return { state, legacy: false };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function serialize(state: HashState): string {
  const qs = new URLSearchParams();
  // Globals first so hashes read naturally (#site=..&t=..&r=..).
  const keys = [...GLOBAL_KEYS.filter((k) => k in state), ...Object.keys(state).filter((k) => !(GLOBAL_KEYS as readonly string[]).includes(k)).sort()];
  for (const k of keys) {
    const v = state[k];
    if (v == null || v === '' || DEFAULTS[k] === v) continue;
    qs.set(k, v);
  }
  // Keep slashes readable in paths (pg=/contact rather than pg=%2Fcontact).
  return `#${qs.toString().replace(/%2F/gi, '/')}`;
}

let current: HashState = {};
const listeners = new Set<(s: HashState) => void>();

function globalsOf(s: HashState): HashState {
  const out: HashState = {};
  for (const k of GLOBAL_KEYS) if (s[k] != null) out[k] = s[k]!;
  return out;
}

function sync(): void {
  const { state, legacy } = parse(location.hash);
  if (legacy) {
    // An old-style hash: keep the current site and filters, then rewrite the URL.
    const { t: _t, ...globals } = globalsOf(current);
    current = { ...globals, ...state };
    history.replaceState(null, '', `${location.pathname}${location.search}${serialize(current)}`);
  } else {
    current = state;
  }
  for (const fn of listeners) fn(current);
}

if (typeof window !== 'undefined') {
  sync();
  window.addEventListener('hashchange', sync);
}

export function readHash(): HashState {
  return current;
}

/** Re-render on every hash change. */
export function useHash(): HashState {
  const [state, setState] = useState(current);
  useEffect(() => {
    const on = (s: HashState) => setState(s);
    listeners.add(on);
    setState(current);
    return () => void listeners.delete(on);
  }, []);
  return state;
}

/**
 * The state after applying `patch` (null removes a key). Changing `t` drops every
 * view-local key unless `keep` is set; globals always carry over.
 */
export function nextState(patch: Record<string, string | null | undefined>, keep = false): HashState {
  const tabChange = patch.t !== undefined && patch.t !== current.t;
  const base = tabChange && !keep ? globalsOf(current) : { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || v === '') delete base[k];
    else base[k] = v;
  }
  return base;
}

/** An href for `patch` applied to the current state. */
export function link(patch: Record<string, string | null | undefined>, keep = false): string {
  return serialize(nextState(patch, keep));
}

/** Navigate. `replace` updates the URL without a history entry (filters typed into a box). */
export function go(patch: Record<string, string | null | undefined>, opts: { replace?: boolean; keep?: boolean } = {}): void {
  const next = serialize(nextState(patch, opts.keep));
  if (next === serialize(current)) return;
  if (opts.replace) {
    history.replaceState(null, '', `${location.pathname}${location.search}${next}`);
    sync();
  } else {
    location.hash = next;
  }
}

/** Value with the default applied. */
export function hv(state: HashState, key: string): string {
  return state[key] ?? DEFAULTS[key] ?? '';
}

/** 0.3-style href builder kept for the person views: href('p', id), href('l', id), href('s', sid), href() = People. */
export function href(...parts: string[]): string {
  const [section, id] = parts;
  if (!section) return link({ t: 'people' });
  const make = LEGACY[section];
  return link(make ? make(id) : { t: section });
}
