/**
 * Admin API route lists for hosts that proxy Dossier (`@trevor050/dossier/routes`).
 *
 * Dependency-free on purpose: a host proxy imports this without loading the server (database
 * drivers, migrations, analytics). The admin handler enforces the same set.
 */

/**
 * Admin API routes a site read token (`dsr_`) may call: analytics reads, `sites`, `deploys` and the
 * metrics module reads. Hosts proxying the embed allow exactly these. New routes opt in only after
 * their read behavior is checked.
 */
export const READ_TOKEN_ROUTES: ReadonlySet<string> = new Set([
  'analytics.site', 'analytics.compare', 'analytics.brief', 'analytics.visits', 'analytics.segments',
  'analytics.flows', 'analytics.attention', 'analytics.actions', 'analytics.overview', 'analytics.acquisition',
  'analytics.content', 'analytics.page', 'analytics.behavior', 'analytics.funnels', 'analytics.audience',
  'analytics.quality', 'analytics.live', 'analytics.pulse', 'sites', 'deploys',
  // Metrics module reads (server/metrics/read.ts): aggregates after k-suppression, 404 when the site has no module.
  'metrics.registry', 'metrics.series', 'metrics.breakdown', 'signals.list', 'boards',
]);
