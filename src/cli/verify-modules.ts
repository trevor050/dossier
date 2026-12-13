import { randomBytes } from 'node:crypto';
import { createRelay, type RelayResult } from '../relay.js';
import { cookielessCandidates, cookielessSiteKey } from '../server/cookieless-ids.js';
import type { Db } from '../server/db.js';
import { METRIC_LIMITS, metricsOn } from '../server/metrics/ingest.js';
import { registryOf } from '../server/metrics/registry.js';
import { pathAllowed } from '../server/paths.js';
import { relaySourceUrl } from '../server/relay-limits.js';
import { siteForServerKey, type Site } from '../server/sites.js';
import type { Check } from './common.js';

/**
 * The parts of `dossier verify` that go through a site's server key: a relay visit (the host
 * backend's path) and a metric point. The key is stored hashed, so verify takes the one the
 * backend uses (`DOSSIER_SERVER_KEY` or `--server-key`), which also proves that key is right.
 */

/** Producer name of verify's metric point: deleted afterwards, never mixed with a real source. */
export const VERIFY_SOURCE = 'dossier-verify';

/** Sends a request to the collector: over HTTP, or into the in-process handler. */
export type CollectorFetch = (url: string, init: RequestInit) => Promise<Response>;

const KEY_FIX = (site: Site) =>
  `Export the key your backend uses (DOSSIER_SERVER_KEY=dsk_... or --server-key); create one with dossier site key ${site.id} --json if the site has none.`;

/** The server key verify will use, checked against the site. Null with a check explaining why when unusable. */
export async function serverKeyCheck(db: Db, site: Site, key: string | undefined): Promise<{ key: string | null; check: Check }> {
  if (!key) return { key: null, check: { id: 'verify.server_key', status: 'skip', message: 'no server key given: relay and metrics ingest not exercised', fix: KEY_FIX(site) } };
  const owner = await siteForServerKey(db, key);
  if (!owner) return { key: null, check: { id: 'verify.server_key', status: 'fail', message: 'the given server key belongs to no site (rotated or mistyped)', fix: KEY_FIX(site) } };
  if (owner.id !== site.id) {
    return { key: null, check: { id: 'verify.server_key', status: 'fail', message: `the given server key belongs to site "${owner.id}", not "${site.id}"`, fix: KEY_FIX(site) } };
  }
  return { key, check: { id: 'verify.server_key', status: 'pass', message: `the key belongs to site "${site.id}"` } };
}

/** A page the site's path policy accepts, so the relay visit is not dropped by design. */
export function relayTestPage(site: Site, nonce: string): string | null {
  const policy = site.settings.paths;
  const own = `/dossier-verify-${nonce}`;
  if (pathAllowed(policy, own)) return own;
  // Wildcard rules first: they give a page of its own (`/blog/**` -> `/blog/dossier-verify-<nonce>`).
  const rules = [...(policy?.allow ?? [])].sort((a, b) => Number(b.includes('*')) - Number(a.includes('*')));
  for (const rule of rules) {
    const page = rule.replace(/\*\*/g, `dossier-verify-${nonce}`).replace(/\*/g, 'dossier-verify');
    if (pathAllowed(policy, page)) return page;
  }
  return null;
}

const RELAY_FIX: Partial<Record<RelayResult['reason'] & string, string>> = {
  http: 'The collector refused the relay request: check the URL (it must be the collector, e.g. https://host/api/collect) and that the site has ingest=relay in the database the deployment uses.',
  timeout: 'The collector did not answer in time: check the URL and that the deployment is up.',
  path: 'The page is outside the site path policy.',
};

/**
 * One relay visit through the SDK, as the host backend would send it. Returns the vid the collector
 * stores (the relay derives it from the salt, which verify makes up), or a failed check.
 */
export async function relayVisit(opts: {
  site: Site;
  key: string;
  url: string;
  fetch: CollectorFetch;
  body: Record<string, unknown>;
  ip: string;
  userAgent: string;
}): Promise<{ vid: string; checks: Check[] } | { vid: null; checks: Check[] }> {
  const { site, key } = opts;
  const salt = randomBytes(32);
  const hostRule = site.hosts.find((h) => !h.startsWith('*.'));
  const host = hostRule ? `https://${hostRule}` : undefined;
  if (site.id === 'default' && !host) {
    return { vid: null, checks: [{ id: 'verify.accepted', status: 'fail', message: 'the default site relays only with a page host', fix: 'Add the site host (dossier site set default --add-host www.example.com).' }] };
  }
  const relay = createRelay({ url: opts.url, serverKey: key, site: site.id, dailySalt: (day) => (day === new Date().toISOString().slice(0, 10) ? salt : null), timeoutMs: 15_000, fetch: ((u, init) => opts.fetch(String(u), init ?? {})) as typeof fetch });
  const now = new Date();
  const result = await relay.forward(JSON.stringify(opts.body), { ip: opts.ip, userAgent: opts.userAgent, acceptLanguage: 'en-US,en;q=0.9', host, now });
  if (!result.sent) {
    return {
      vid: null,
      checks: [
        {
          id: 'verify.accepted',
          status: 'fail',
          message: `the relay did not send the visit: ${result.reason}${result.detail ? ` (${result.detail})` : ''}`,
          fix: RELAY_FIX[result.reason] ?? 'See docs/relay.md for this reason.',
        },
      ],
    };
  }
  const source = relaySourceUrl(host);
  const ids = cookielessCandidates(salt.toString('base64url'), null, cookielessSiteKey(site.id, source?.host ?? ''), opts.ip, opts.userAgent, now);
  return { vid: ids.vid, checks: [{ id: 'verify.accepted', status: 'pass', message: `relay SDK forwarded the visit (${new URL(opts.url).host})` }] };
}

/**
 * One metric point under the verify source, far in the past (outside every dashboard range), read
 * back, then deleted with its freshness row.
 */
export async function metricPointChecks(opts: { db: Db; site: Site; key: string; url: string; fetch: CollectorFetch; keep?: boolean; waitMs?: number }): Promise<Check[]> {
  const { db, site } = opts;
  if (!metricsOn(site)) return [];
  const registry = registryOf(site);
  const [name, def] = Object.entries(registry).sort(([, a], [, b]) => a.k - b.k)[0]!;
  const dims = Object.fromEntries(Object.entries(def.dims).map(([d, dd]) => [d, dd.values?.[0] ?? 'dossier-verify']));
  const at = new Date(Date.now() - (METRIC_LIMITS.maxAgeDays - 2) * 86_400_000).toISOString();
  const body = { mode: 'set', source: VERIFY_SOURCE, points: [{ metric: name, at, value: 1, dims, ...(def.k > 0 ? { contributors: def.k } : {}) }] };
  const checks: Check[] = [];
  const target = new URL(opts.url);
  target.searchParams.set('kind', 'metrics');
  let res: Response;
  try {
    res = await opts.fetch(target.toString(), { method: 'POST', headers: { 'content-type': 'application/json', 'x-dossier-key': opts.key }, body: JSON.stringify(body) });
  } catch (err) {
    return [{ id: 'verify.metrics.accepted', status: 'fail', message: `could not send the test point: ${err instanceof Error ? err.message : err}` }];
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return [
      {
        id: 'verify.metrics.accepted',
        status: 'fail',
        message: `the collector answered ${res.status} for a point of ${name}${text ? `: ${text.slice(0, 200)}` : ''}`,
        fix:
          res.status === 404
            ? 'The deployed collector does not have this registry: run dossier metrics define against the database the deployment uses (and wait 30 s for its cache).'
            : res.status === 401 || res.status === 403
              ? 'The deployed collector does not accept this key: it reads another database, or the key was rotated.'
              : undefined,
      },
    ];
  }
  checks.push({ id: 'verify.metrics.accepted', status: 'pass', message: `collector stored a point of ${name} (source ${VERIFY_SOURCE})` });
  const deadline = Date.now() + (opts.waitMs ?? 0);
  let found = 0;
  for (;;) {
    const { rows } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM metric_points WHERE site_id = $1 AND metric = $2 AND source = $3`, [site.id, name, VERIFY_SOURCE]);
    found = Number(rows[0]?.n ?? 0);
    if (found || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  checks.push(
    found
      ? { id: 'verify.metrics.stored', status: 'pass', message: `point of ${name} read back` }
      : {
          id: 'verify.metrics.stored',
          status: 'fail',
          message: 'the collector accepted the point but it is not in this database',
          fix: 'The deployment writes to a different database than DATABASE_URL here: compare them.',
        },
  );
  if (opts.keep) checks.push({ id: 'verify.metrics.purged', status: 'skip', message: `--keep: point left in place (source ${VERIFY_SOURCE})` });
  else {
    await db.query(`DELETE FROM metric_points WHERE site_id = $1 AND source = $2`, [site.id, VERIFY_SOURCE]);
    await db.query(`DELETE FROM metric_sources WHERE site_id = $1 AND source = $2`, [site.id, VERIFY_SOURCE]);
    checks.push({ id: 'verify.metrics.purged', status: 'pass', message: 'test point and its freshness row deleted' });
  }
  return checks;
}
