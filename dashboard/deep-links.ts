/** The sign-in form is shared. Only classic hashes should hand off to the old router. */
export function classicDestination(current: URL): URL | null {
  const hash = current.hash.slice(1);
  if (!hash || current.searchParams.get('ui') === 'classic') return null;
  if (hash.startsWith('/')) {
    if (!/^\/(?:p|l|s|map|content|bots|settings)(?:\/|$)/.test(hash)) return null;
  } else if (!/(^|&)(?:site|t|r|seg|qt|h|b|staff)=/.test(hash)) return null;
  const next = new URL(current);
  next.searchParams.set('ui', 'classic');
  return next;
}
