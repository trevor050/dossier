/** Presentation options supplied by the admin handler. These do not restrict API access. */
const meta = (name: string) =>
  document.querySelector<HTMLMetaElement>(`meta[name="dossier-dashboard-${name}"]`)?.content;
const preset = meta('preset') === 'analytics' ? 'analytics' : 'full';
const enabled = (name: string) => {
  const value = meta(name);
  return value === 'true' ? true : value === 'false' ? false : preset === 'full';
};
const range = meta('range');
const defaultRange = range === 'today' || range === '7d' || range === '90d' || range === 'all' ? range : '30d';
export const dashboard = {
  name: meta('name'),
  defaultRange,
  preset,
  inbox: enabled('inbox'),
  outreach: enabled('outreach'),
} as const;
