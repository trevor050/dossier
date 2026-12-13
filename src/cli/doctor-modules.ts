import type { Db } from '../server/db.js';
import { boardProblems } from '../server/metrics/config.js';
import { boardsOf, kindsOf, registryOf, templatesRequired } from '../server/metrics/registry.js';
import { boardsOn, metricsOn, signalsOn } from '../server/metrics/ingest.js';
import { hasPathRules } from '../server/paths.js';
import type { Site } from '../server/sites.js';
import type { Check } from './common.js';

/**
 * Doctor checks of the optional modules: relay ingest and metrics (signals, boards). A site with a
 * module off gets no check from it.
 */

/** Days without a point after which a metric is reported stale. */
const STALE_DAYS = 3;

export async function relayChecks(db: Db, site: Site): Promise<Check[]> {
  if (site.settings.ingest !== 'relay') return [];
  const p = `site.${site.id}.relay`;
  const checks: Check[] = [];
  checks.push(
    hasPathRules(site.settings.paths)
      ? { id: `${p}.paths`, status: 'pass', message: `allow ${site.settings.paths?.allow?.length ?? 'all'} / deny ${site.settings.paths?.deny?.length ?? 0} path rule(s)` }
      : {
          id: `${p}.paths`,
          status: 'warn',
          message: 'no path policy: every page the host forwards is stored, including signed-in app routes if the host forwards them',
          fix: `List the public pages: settings.paths = {"allow": ["/", "/pricing", "/blog/**"], "deny": ["/app/**"]} (a robots.txt prefix /p is "/p*" plus "/p*/**"), then dossier site apply.`,
        },
  );
  const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM site_read_tokens WHERE site_id = $1`, [site.id]);
  checks.push(
    rows[0]?.n
      ? { id: `${p}.read_token`, status: 'pass', message: 'a dsr_ read token exists (the host dashboard reads analytics with it)' }
      : { id: `${p}.read_token`, status: 'info', message: 'no read token: only needed to embed analytics in the host app', fix: `dossier site token ${site.id} --read --label host-dashboard` },
  );
  checks.push(
    site.hosts.length
      ? { id: `${p}.hosts`, status: 'pass', message: `${site.hosts.join(', ')} (internal referrers; the page host when the relay sends none)` }
      : {
          id: `${p}.hosts`,
          status: 'info',
          message: 'no hosts: referrers from the site itself count as external unless the relay sends the page host',
          fix: `dossier site set ${site.id} --add-host www.example.com (or "hosts" in the site config file)`,
        },
  );
  return checks;
}

export async function metricsChecks(db: Db, site: Site): Promise<Check[]> {
  if (!metricsOn(site) && !signalsOn(site) && !boardsOn(site)) return [];
  const p = `site.${site.id}.metrics`;
  const metrics = registryOf(site);
  const kinds = kindsOf(site);
  const checks: Check[] = [];
  const names = Object.keys(metrics);

  if (names.length) {
    const { rows } = await db.query<{ metric: string; last: string }>(
      `SELECT metric, MAX(last_received_at)::text AS last FROM metric_sources WHERE site_id = $1 GROUP BY metric`,
      [site.id],
    );
    const last = new Map(rows.map((r) => [r.metric, Date.parse(r.last)]));
    const never = names.filter((n) => !last.has(n));
    const stale = names.filter((n) => last.has(n) && Date.now() - last.get(n)! > STALE_DAYS * 86_400_000);
    checks.push(
      never.length || stale.length
        ? {
            id: `${p}.freshness`,
            status: 'warn',
            message: [never.length && `never received: ${never.join(', ')}`, stale.length && `nothing for ${STALE_DAYS}+ days: ${stale.join(', ')}`].filter(Boolean).join('; '),
            fix: `Check the producer posts to <collector>?kind=metrics with header X-Dossier-Key (dossier verify --site ${site.id} sends a test point). A metric_stale alert rule catches this in production.`,
            data: { never, stale },
          }
        : { id: `${p}.freshness`, status: 'pass', message: `${names.length} metric(s), all received in the last ${STALE_DAYS} days` },
    );
  } else {
    checks.push({ id: `${p}.registry`, status: 'info', message: 'no metric registry (signals or boards only)' });
  }

  if (templatesRequired(site)) {
    const free = Object.entries(kinds).filter(([, k]) => !k.title).map(([n]) => n);
    if (free.length) {
      checks.push({
        id: `${p}.signal_templates`,
        status: 'warn',
        message: `the site has metrics with k > 0, so signals need title templates; kinds without one only accept resolves: ${free.join(', ')}`,
        fix: 'Give each kind a "title" template with typed "fields" in the metrics file (docs/metrics.md), then dossier metrics define.',
      });
    }
  }

  const problems = boardProblems(boardsOf(site), metrics, kinds);
  if (boardsOf(site).length) {
    checks.push(
      problems.length
        ? { id: `${p}.boards`, status: 'fail', message: `boards no longer match the registry: ${problems.join('; ')}`, fix: 'Fix the boards file and run dossier boards set (or redefine the missing metric).' }
        : { id: `${p}.boards`, status: 'pass', message: `${boardsOf(site).length} board(s) valid against the registry` },
    );
  }
  return checks;
}
