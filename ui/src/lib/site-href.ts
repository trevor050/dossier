import { audience } from './pulse';

const RANGES = ['today', '7d', '30d', '90d', 'all'];

/** The range chosen in the URL, if valid. */
export function chosenRange(query: URLSearchParams): string | null {
  const r = query.get('r');
  return r && RANGES.includes(r) ? r : null;
}

/** The query every Site link keeps: the chosen range and lens, plus `extra`. Empty or `?...`. */
export function keepQuery(query: URLSearchParams, lens = 'all', extra: Record<string, string> = {}): string {
  const q = new URLSearchParams(extra);
  const r = chosenRange(query);
  if (r) q.set('r', r);
  if (lens !== 'all') q.set('lens', lens);
  const s = q.toString();
  return s ? `?${s}` : '';
}

/**
 * Link to a Site section from the current route. The chosen range and lens follow every tab; in the
 * analytics workspace an audience filter set on a summary tab follows to the other summaries and Visits.
 * Shared by the in-page tabs and the phone bar so both keep the same state.
 */
export function sectionHref(opts: { id: string; current: string; query: URLSearchParams; analytics: boolean; lens?: string }): string {
  const { id, current, query, analytics, lens = 'all' } = opts;
  const keep = (extra: Record<string, string> = {}) => keepQuery(query, lens, extra);
  const summary = current === 'audience' || current === 'signals' || current === 'overview';
  let tail = keep();
  if (analytics && summary) {
    const scope = audience(query);
    if (id === 'visits') tail = keep(scope);
    else if (['overview', 'audience', 'signals'].includes(id) && Object.keys(scope).length) tail = keep({ by: query.get('by')!, match: query.get('match')! });
  }
  return `#/site/${id}${tail}`;
}
