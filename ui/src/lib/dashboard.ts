/** Presentation options. These do not restrict API access. */
export type DashboardPreset = 'full' | 'analytics';
export type DashboardRange = 'today' | '7d' | '30d' | '90d' | 'all';
export type DashboardConfig = { name: string | undefined; defaultRange: DashboardRange; preset: DashboardPreset; inbox: boolean; outreach: boolean };

const RANGES: readonly string[] = ['today', '7d', '30d', '90d', 'all'];

/**
 * Normalize raw option values. `flag` decides an unset inbox/outreach flag: the standalone app follows the
 * preset (on for `full`); the embed passes `false`, so outreach UI appears only when the host asks for it.
 */
export function dashboardConfig(
  raw: { preset?: unknown; inbox?: unknown; outreach?: unknown; name?: unknown; defaultRange?: unknown },
  flag?: boolean,
): DashboardConfig {
  const preset: DashboardPreset = raw.preset === 'analytics' ? 'analytics' : 'full';
  const enabled = (value: unknown) =>
    value === true || value === 'true' ? true : value === false || value === 'false' ? false : (flag ?? preset === 'full');
  return {
    name: typeof raw.name === 'string' && raw.name ? raw.name : undefined,
    defaultRange: typeof raw.defaultRange === 'string' && RANGES.includes(raw.defaultRange) && raw.defaultRange !== '30d' ? (raw.defaultRange as DashboardRange) : '30d',
    preset,
    inbox: enabled(raw.inbox),
    outreach: enabled(raw.outreach),
  };
}

/** The standalone app reads `<meta name="dossier-dashboard-*">` tags set by the admin handler. */
const meta = (name: string) => document.querySelector<HTMLMetaElement>(`meta[name="dossier-dashboard-${name}"]`)?.content;

/**
 * Current options, read at render time. The embed never reads the host document: it starts from neutral
 * defaults and `configureDashboard` applies the host's mount options.
 */
export const dashboard: DashboardConfig = __DOSSIER_EMBED__
  ? dashboardConfig({}, false)
  : dashboardConfig({ preset: meta('preset'), inbox: meta('inbox'), outreach: meta('outreach'), name: meta('name'), defaultRange: meta('range') });

/** Embed only: replace the options (the caller re-renders). */
export function configureDashboard(next: DashboardConfig) {
  Object.assign(dashboard, next);
}
