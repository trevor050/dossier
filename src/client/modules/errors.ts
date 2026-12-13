/**
 * Script errors: uncaught errors (message and file:line) and unhandled rejections, scrubbed of
 * addresses and tokens, deduped, at most 5 distinct per page load.
 *
 * Lazy tracker module (on unless `errors: false`), requested on the first error: page loads without
 * errors never fetch it. The core listens from the start and buffers the first few events with
 * their time until this module loads.
 */
import { scrubErrorData } from '../../error-scrub.js';
import { safe, trimLong } from '../util.js';
import type { Track } from './types.js';

/** `https://site.example/_next/app.js?v=3` -> `/_next/app.js`; other origins keep theirs. Never a query. */
function scriptLocation(file: string | undefined): string {
  if (!file) return '';
  const u = safe(() => new URL(file, location.href), null);
  if (!u) return file.split(/[?#]/)[0]!.slice(0, 200);
  return (u.origin === location.origin ? u.pathname : u.origin + u.pathname).slice(0, 200);
}

/** The handler for window `error` and `unhandledrejection` events. */
export function errors(track: Track): (e: Event, at: number) => void {
  const seen = new Set<string>();
  const report = (message: string, data: Record<string, unknown>, at: number) => {
    const clean = scrubErrorData({ ...data, message });
    const key = `${String(clean.message)}|${String(clean.source ?? '')}:${String(clean.line ?? '')}`;
    if (seen.size >= 5 || seen.has(key)) return;
    seen.add(key);
    track('js_error', { ...clean, message: trimLong(clean.message as string, 300) }, at);
  };
  return (e, at) => {
    if (e.type === 'unhandledrejection') {
      const reason = (e as PromiseRejectionEvent).reason;
      const message = reason instanceof Error ? `${reason.name}: ${reason.message}` : safe(() => String(reason), 'unknown');
      report(message, { unhandled: true }, at);
      return;
    }
    const err = e as ErrorEvent;
    if (!err.message) return; // resource load errors carry no message
    const source = scriptLocation(err.filename);
    report(err.message, source ? { source, line: err.lineno ?? null, col: err.colno ?? null } : {}, at);
  };
}
