const OPT_OUT_KEY = 'dossier_opt_out';
export const OPT_PARAM = 'dossier';
const COOKIE_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const OPT_OUT_COOKIE_AGE = 60 * 60 * 24 * 365;

/** First-party cookie that holds the opt-out instead of localStorage (`optOutCookie` option). */
let optOutCookie: string | null = null;

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readCookie(name: string): string | null {
  try {
    for (const part of document.cookie ? document.cookie.split(';') : []) {
      const p = part.trim();
      if (p.startsWith(`${name}=`)) return decodeURIComponent(p.slice(name.length + 1));
    }
  } catch {
    /* cookies blocked */
  }
  return null;
}

/** Write a first-party cookie. `maxAgeSeconds` 0 deletes it (with a 1970 expiry, which every browser honors). */
export function writeCookie(name: string, value: string, maxAgeSeconds?: number): void {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  const age =
    maxAgeSeconds === 0 ? '; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT' : maxAgeSeconds ? `; Max-Age=${maxAgeSeconds}` : '';
  document.cookie = `${name}=${encodeURIComponent(value)}${age}; Path=/; SameSite=Lax${secure}`;
}

/**
 * Keep the opt-out in a first-party cookie named `name` (shared with the site's own server
 * code, e.g. a staff cookie) instead of localStorage. `null` goes back to localStorage.
 */
export function setOptOutCookie(name: string | null | undefined): void {
  optOutCookie = name && COOKIE_NAME_RE.test(name) ? name : null;
}

/** True when the browser sends Global Privacy Control or Do Not Track. */
export function privacySignal(nav: Navigator = navigator, win: Window = window): boolean {
  const n = nav as Navigator & { globalPrivacyControl?: boolean; msDoNotTrack?: string };
  const w = win as Window & { doNotTrack?: string };
  if (n.globalPrivacyControl === true) return true;
  const dnt = n.doNotTrack ?? w.doNotTrack ?? n.msDoNotTrack;
  return dnt === '1' || dnt === 'yes';
}

export function isOptedOut(): boolean {
  if (optOutCookie && readCookie(optOutCookie) === '1') return true;
  try {
    return storage()?.getItem(OPT_OUT_KEY) === '1';
  } catch {
    return false;
  }
}

/** Stop tracking this browser on this site, permanently (until `optIn()`). */
export function optOut(): void {
  try {
    if (optOutCookie) writeCookie(optOutCookie, '1', OPT_OUT_COOKIE_AGE);
    else storage()?.setItem(OPT_OUT_KEY, '1');
  } catch {
    /* storage blocked: nothing to remember it in */
  }
}

export function optIn(): void {
  try {
    if (optOutCookie && readCookie(optOutCookie) != null) writeCookie(optOutCookie, '', 0);
    const s = storage();
    if (s?.getItem(OPT_OUT_KEY) != null) s.removeItem(OPT_OUT_KEY);
  } catch {
    /* storage blocked */
  }
}

const OFF = ['off', '0', 'false', 'out', 'no'];
const ON = ['on', '1', 'true', 'in', 'yes'];

/**
 * Apply `?dossier=off` / `?dossier=on` from the URL, and the site's alias parameters
 * (`?isaentech` opts out, `?isaentech=0` opts back in). Returns the parameters that were present.
 */
export function applyOptParams(url: URL, aliases: readonly string[] = []): string[] {
  const present: string[] = [];
  const v = url.searchParams.get(OPT_PARAM);
  if (v != null) {
    present.push(OPT_PARAM);
    if (OFF.includes(v.toLowerCase())) optOut();
    else if (ON.includes(v.toLowerCase())) optIn();
  }
  for (const alias of aliases) {
    const a = url.searchParams.get(alias);
    if (a == null || alias === OPT_PARAM) continue;
    present.push(alias);
    // The alias names the opted-out group ("is staff"), so its bare form means opt out.
    if (OFF.includes(a.toLowerCase())) optIn();
    else optOut();
  }
  return present;
}

/** Apply `?dossier=off` / `?dossier=on` from the URL. Returns true when the param was present. */
export function applyOptParam(url: URL): boolean {
  return applyOptParams(url).length > 0;
}
