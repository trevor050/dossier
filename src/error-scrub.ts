/** Replace literal or percent-encoded personal addresses without treating versions or
 * fragments of identifiers as addresses. This module also runs in the browser. */
export function scrubAddresses(text: string, kind: 'all' | 'network' = 'all'): string {
  const decoded = text.replace(/(?:%[\da-f]{2})+/gi, (part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  const scrubbed = (kind === 'all' ? decoded.replace(/(^|[^\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?![\w-])/gi, '$1[email]') : decoded)
    .replace(/(^|[^\w:.])(\[[\da-f:.]+\]|[\da-f]*(?::[\da-f.]*){2,})(?![\w:.])/gi, (match, before: string, address: string) => {
      const ip = address.replace(/^\[|\]$/g, '');
      try { new URL(`http://[${ip}]/`); return `${before}[ip]`; } catch { return match; }
    })
    .replace(/(^|[^\w.])((?:\d{1,3}\.){3}\d{1,3})(?![\w.])/g, (match, before: string, ip: string) =>
      ip.split('.').every((n) => Number(n) <= 255) ? `${before}[ip]` : match);
  // Avoid changing harmless encoded paths solely as a side effect of inspection.
  return scrubbed === decoded ? text : scrubbed;
}

/** Small, browser-safe sanitization shared by tracker and ingest. */
export function scrubErrorText(text: string): string {
  // Decode escaped address characters before matching, including addresses embedded in URLs.
  text = text.replace(/(?:%[\da-f]{2})+/gi, (part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  return scrubAddresses(text)
    .replace(/((?:[a-z][\w+.-]*:\/\/|(?:^|[\s("'=])\/)[^\s"'<>)?#]*)[?#][^\s"'<>)]*/gi, '$1?…')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[token]')
    .replace(/\b[\da-f]{20,}\b/gi, '[token]')
    .replace(/[A-Za-z0-9_+\/-]{20,}={0,2}/g, (token) => {
      const distinct = new Set(token).size;
      return distinct >= 10 && (/^[\da-f]+$/i.test(token) || /[0-9_+\/-]/.test(token) && /[A-Za-z]/.test(token) || /[a-z]/.test(token) && /[A-Z]/.test(token)) ? '[token]' : token;
    });
}

export function scrubErrorData(data: Record<string, unknown>): Record<string, unknown> {
  const result = { ...data };
  if (typeof result.message === 'string') result.message = scrubErrorText(result.message);
  else delete result.message;
  if (typeof result.source === 'string') result.source = scrubErrorText(result.source).split(/[?#]/)[0]!;
  else delete result.source;
  return result;
}
