/** Small helpers shared by the tracker core and its lazy modules (each bundle gets its own copy). */

export function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

export function trimLong(v: string | null | undefined, max: number): string | undefined {
  if (!v) return undefined;
  return v.length > max ? v.slice(0, max) : v;
}

export function withQuery(endpoint: string, params: Record<string, string>): string {
  const url = new URL(endpoint, location.href);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.origin === location.origin ? url.pathname + url.search : url.toString();
}
