import { randomBytes } from 'node:crypto';
import { createCollectHandler } from '../server/collect.js';
import { getConfig, type IpStorage } from '../server/config.js';
import type { Db } from '../server/db.js';
import { nodeVid } from '../server/identity.js';
import { stricter, truncateIp } from '../server/ipstore.js';
import { deleteVisitors } from '../server/retention.js';
import { DEFAULT_SITE, getSite, invalidateSites, siteConfig, type Site } from '../server/sites.js';
import { CliError, EXIT, collectUrl, formatChecks, isPgliteUrl, parseArgs, type Check } from './common.js';
import { privacyOf, withSchemaDb } from './site-agent.js';
import { metricPointChecks, relayTestPage, relayVisit, serverKeyCheck, type CollectorFetch } from './verify-modules.js';
import { metricsOn } from '../server/metrics/ingest.js';

const USAGE = `Usage: dossier verify --site <id> [--url <collector url>] [--server-key <dsk_...>] [--keep] [--json]

Sends one synthetic test visit, checks that it was stored exactly as the site's privacy mode
promises (ids, IP storage, no identity links for cookieless visits), then deletes it. Relay sites
get the visit through the relay SDK; sites with the metrics module also get one test metric point
(source "dossier-verify", dated ~3 years back, deleted afterwards).
Needs DATABASE_URL (the checks read the stored rows).

  --site <id>   the site to verify (default: default)
  --url <u>     send the visit over HTTP to this collector (default: DOSSIER_COLLECT_URL or
                DOSSIER_PUBLIC_URL + /api/collect when set). Without any URL the visit goes
                through the collector code in this process (proves config, not deployment).
  --in-process  ignore any configured URL and run the collector in this process
  --server-key  the site's dsk_ key, for relay and metrics (default: DOSSIER_SERVER_KEY)
  --keep        do not delete the test visit afterwards

With an embedded database (DATABASE_URL=pglite:...) verify always runs in-process: PGlite serves
one process, so a running \`dossier serve\` cannot share its data with this command.

Exit code 0 when every check passed, 1 when one failed, 3 when the database is not ready.`;

/** A documentation address (RFC 5737): never a real visitor. */
const TEST_IP_PREFIX = '192.0.2.';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type VerifyOptions = {
  db: Db;
  siteId: string;
  /** Collector URL for an HTTP round trip; null = in-process. */
  url: string | null;
  keep?: boolean;
  /** The site's server key, for relay and metrics ingest (it is stored hashed). */
  serverKey?: string;
  fetch?: typeof fetch;
  /** Polling for rows written after an HTTP response (ms). */
  waitMs?: number;
};

export type VerifyResult = { checks: Check[]; transport: 'http' | 'in-process'; nonce: string; page: string; sid: string | null; vid: string | null };

function originFor(site: Site, collector: string | null): string {
  const host = site.hosts.find((h) => !h.startsWith('*.')) ?? site.hosts[0]?.replace(/^\*\./, 'verify.');
  if (host) return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host) ? `http://${host}` : `https://${host}`;
  const allowed = site.id === DEFAULT_SITE ? getConfig().allowedHosts[0] : undefined;
  if (allowed) return `https://${allowed}`;
  return collector ? new URL(collector).origin : 'http://localhost';
}

/** The body the tracker sends for a short visit: one landing event and a page summary. */
export function syntheticBody(nonce: string, page: string, cookieless: boolean) {
  const now = new Date();
  return {
    vid: `dvf_v_${nonce}`,
    sid: `dvf_s_${nonce}`,
    ...(cookieless ? { cookieless: true } : {}),
    page,
    is_mobile: false,
    orientation: 'landscape',
    events: [{ type: 'visit', ts: now.toISOString(), seq: 0, data: { title: 'Dossier verify', path: page } }],
    summary: {
      pageview_id: `dvf_p_${nonce}`,
      seq: 1,
      started_at: new Date(now.getTime() - 12_000).toISOString(),
      session_seconds: 12,
      active_seconds: 10,
      idle_seconds: 0,
      interactions: 2,
      first_interaction_seconds: 1,
      sections: [],
      overlays: [],
      overlays_unique: 0,
      pages: [page],
      max_scroll_pct: 60,
    },
    client: { webdriver: false, screen: '1440x900', tz: 'UTC', lang: 'en-US' },
  };
}

type SessionRow = { sid: string; vid: string; site_id: string; ip: string | null; cookieless: boolean | null; is_bot: boolean | null };

async function findSession(db: Db, site: Site, sid: string, page: string): Promise<SessionRow | null> {
  const { rows } = await db.query<SessionRow>(
    `SELECT sid, vid, site_id, ip, cookieless, is_bot FROM sessions
      WHERE sid = $1 OR page = $2 OR sid IN (SELECT sid FROM session_pages WHERE page = $2) OR sid IN (SELECT sid FROM events WHERE page = $2 AND sid IS NOT NULL)
      ORDER BY (site_id = $3) DESC LIMIT 1`,
    [sid, page, site.id],
  );
  return rows[0] ?? null;
}

/** Every stored value of this visit, as text, to search for the raw IP. */
async function storedText(db: Db, sid: string, vid: string): Promise<string> {
  const parts = await Promise.all([
    db.query(`SELECT * FROM sessions WHERE sid = $1`, [sid]),
    db.query(`SELECT * FROM visitors WHERE vid = $1`, [vid]),
    db.query(`SELECT * FROM events WHERE sid = $1`, [sid]),
    db.query(`SELECT * FROM session_pages WHERE sid = $1`, [sid]),
    db.query(`SELECT * FROM session_ips WHERE sid = $1`, [sid]).catch(() => ({ rows: [] })),
    db.query(`SELECT * FROM identity_edges WHERE a = $1 OR b = $1`, [nodeVid(vid)]),
  ]);
  return JSON.stringify(parts.map((p) => p.rows));
}

/** Run `fn` with third-party lookups (reverse DNS, IPinfo, whois) off: a synthetic visit never triggers them. */
async function quietLookups<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { DOSSIER_PTR: process.env.DOSSIER_PTR, IPINFO_TOKEN: process.env.IPINFO_TOKEN, DOSSIER_IPWHOIS: process.env.DOSSIER_IPWHOIS };
  process.env.DOSSIER_PTR = '0';
  process.env.DOSSIER_IPWHOIS = '0';
  delete process.env.IPINFO_TOKEN;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const IN_PROCESS_URL = 'http://localhost/api/collect';

export async function runVerify(opts: VerifyOptions): Promise<VerifyResult> {
  const { db } = opts;
  invalidateSites(db);
  const site = await getSite(db, opts.siteId);
  const nonce = randomBytes(8).toString('hex');
  let page = `/dossier-verify-${nonce}`;
  const result: VerifyResult = { checks: [], transport: opts.url ? 'http' : 'in-process', nonce, page, sid: null, vid: null };
  const checks = result.checks;
  if (!site) {
    checks.push({ id: 'verify.site', status: 'fail', message: `no site "${opts.siteId}"`, fix: 'Create it: dossier site apply --file dossier/site.json' });
    return result;
  }
  const privacy = privacyOf(site);
  const relay = privacy.ingest === 'relay';
  const ip = `${TEST_IP_PREFIX}${1 + (parseInt(nonce.slice(0, 2), 16) % 250)}`;
  const userAgent = `${BROWSER_UA} dossier-verify/${nonce}`;
  const url = opts.url ?? IN_PROCESS_URL;
  const handler = opts.url ? null : createCollectHandler({ db });
  const send: CollectorFetch = handler
    ? (u, init) => quietLookups(() => handler(new Request(u, init), { ip }))
    : (u, init) => (opts.fetch ?? fetch)(u, { ...init, signal: AbortSignal.timeout(15_000) });

  let key: string | null = null;
  if (relay || metricsOn(site)) {
    const k = await serverKeyCheck(db, site, opts.serverKey);
    key = k.key;
    checks.push(k.check);
  }

  const cookieless = relay || privacy.persist === 'none' || privacy.persist === 'link';
  const config = siteConfig(getConfig(), site);
  const expected: IpStorage = relay ? 'none' : cookieless ? stricter(config.ipStorage, 'truncated') : config.ipStorage;

  // One synthetic visit: through the relay SDK for relay sites, as a browser would post it otherwise.
  let locate: (() => Promise<SessionRow | null>) | null = null;
  let body = syntheticBody(nonce, page, cookieless);
  if (relay) {
    const relayPage = relayTestPage(site, nonce);
    if (!key) checks.push({ id: 'verify.ingest', status: 'skip', message: 'relay site: the test visit goes through the relay, which needs the server key', fix: 'Pass the key (see verify.server_key).' });
    else if (!relayPage) checks.push({ id: 'verify.ingest', status: 'skip', message: 'the path policy allows no literal page to send a test visit to', fix: 'Add an allow rule without wildcards (such as "/") or check the relay by hand (docs/relay.md).' });
    else {
      page = result.page = relayPage;
      body = syntheticBody(nonce, page, true);
      const sent = await relayVisit({ site, key, url, fetch: send, body, ip, userAgent });
      checks.push(...sent.checks);
      if (sent.vid) {
        const vid = sent.vid;
        locate = async () => (await db.query<SessionRow>(`SELECT sid, vid, site_id, ip, cookieless, is_bot FROM sessions WHERE vid = $1 ORDER BY started_at DESC LIMIT 1`, [vid])).rows[0] ?? null;
      }
    }
  } else if (site.id !== DEFAULT_SITE && !site.hosts.length) {
    checks.push({
      id: 'verify.hosts',
      status: 'fail',
      message: `site "${site.id}" lists no hosts, so no browser visit can reach it`,
      fix: `Add the hosts that serve the pages ("hosts" in the site config file, or dossier site set ${site.id} --add-host example.com).`,
    });
  } else {
    const origin = originFor(site, opts.url);
    const headers = { 'content-type': 'text/plain', origin, referer: `${origin}${page}`, 'user-agent': userAgent, 'accept-language': 'en-US,en;q=0.9' };
    let status: number | null = null;
    try {
      status = (await send(url, { method: 'POST', headers, body: JSON.stringify(body) })).status;
    } catch (err) {
      checks.push({
        id: 'verify.accepted',
        status: 'fail',
        message: `could not send the test visit: ${err instanceof Error ? err.message : err}`,
        fix: opts.url ? `Check that ${opts.url} is reachable from here, or run without --url to test the configuration in process.` : undefined,
      });
    }
    if (status !== null && status >= 300) {
      checks.push({
        id: 'verify.accepted',
        status: 'fail',
        message: `the collector answered ${status} for a visit from ${origin}`,
        fix:
          status === 403
            ? `The collector does not accept ${origin} for site "${site.id}": add the host to the site ("hosts" in the config file), apply it to the database the collector uses, and wait 30 s for its cache.`
            : status === 503
              ? 'The collector database is not migrated: dossier migrate against the database the deployment uses.'
              : status === 429
                ? 'Rate limited: wait a minute and retry.'
                : undefined,
      });
    } else if (status !== null) {
      checks.push({ id: 'verify.accepted', status: 'pass', message: `collector answered ${status} (${result.transport}, origin ${origin})` });
      const sid = body.sid;
      locate = () => findSession(db, site, sid, page);
    }
  }

  if (locate) await visitChecks({ db, site, opts, result, locate, body, page, ip, cookieless, expected, privacyPersist: privacy.persist });
  if (key) checks.push(...(await metricPointChecks({ db, site, key, url, fetch: send, keep: opts.keep, waitMs: opts.url ? (opts.waitMs ?? 10_000) : 0 })));
  else if (metricsOn(site)) checks.push({ id: 'verify.metrics', status: 'skip', message: 'metrics module on, but no server key to send a test point with' });
  return result;
}

/** Checks on the stored test visit: site, ids, IP storage, identity links; then it is deleted. */
async function visitChecks(v: {
  db: Db;
  site: Site;
  opts: VerifyOptions;
  result: VerifyResult;
  locate: () => Promise<SessionRow | null>;
  body: ReturnType<typeof syntheticBody>;
  page: string;
  ip: string;
  cookieless: boolean;
  expected: IpStorage;
  privacyPersist: string;
}): Promise<void> {
  const { db, site, opts, result, body, page, ip, cookieless, expected } = v;
  const checks = result.checks;
  let row: SessionRow | null = null;
  const deadline = Date.now() + (opts.url ? (opts.waitMs ?? 10_000) : 0);
  for (;;) {
    row = await v.locate();
    if (row || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!row) {
    checks.push({
      id: 'verify.stored',
      status: 'fail',
      message: 'the collector accepted the visit but nothing was stored',
      fix: opts.url
        ? 'The deployment writes to a different database than DATABASE_URL here, or failed silently: compare DATABASE_URL with the deployment and read its logs ("collect" errors).'
        : 'Read the log lines above ("collect" errors); a type error in collect is answered with 204.',
    });
    return;
  }
  result.sid = row.sid;
  result.vid = row.vid;
  checks.push({ id: 'verify.stored', status: 'pass', message: `session ${row.sid}` });
  checks.push(
    row.site_id === site.id
      ? { id: 'verify.site', status: 'pass', message: `stored under site "${site.id}"` }
      : { id: 'verify.site', status: 'fail', message: `stored under site "${row.site_id}", not "${site.id}"`, fix: `The test host belongs to site "${row.site_id}": move it (dossier site set ${row.site_id} --remove-host ...).` },
  );

  if (cookieless) {
    const ok = row.vid.startsWith('cl_') && row.sid.startsWith('cs_') && row.cookieless === true;
    checks.push(
      ok
        ? { id: 'verify.ids', status: 'pass', message: 'cookieless: server-derived ids (cl_/cs_), the browser keeps nothing' }
        : { id: 'verify.ids', status: 'fail', message: `cookieless site stored client ids (vid ${row.vid}, sid ${row.sid})`, fix: 'This is a Dossier bug for cookieless ingest: report it with this output.' },
    );
    const { rows: edges } = await db.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM identity_edges WHERE a = $1 OR b = $1`, [nodeVid(row.vid)]);
    checks.push(
      Number(edges[0]?.n ?? 0) === 0
        ? { id: 'verify.identity', status: 'pass', message: 'no identity links for a cookieless visitor' }
        : { id: 'verify.identity', status: 'fail', message: `${edges[0]?.n} identity link(s) stored for a cookieless visitor`, fix: 'This is a Dossier bug: report it with this output.' },
    );
  } else {
    checks.push(
      row.vid === body.vid
        ? { id: 'verify.ids', status: 'pass', message: `persist=${v.privacyPersist}: the browser's own ids are kept` }
        : { id: 'verify.ids', status: 'fail', message: `expected vid ${body.vid}, stored ${row.vid}` },
    );
  }

  const { rows: visitors } = await db.query<{ first_ip: string | null; last_ip: string | null }>(`SELECT first_ip, last_ip FROM visitors WHERE vid = $1`, [row.vid]);
  const stored = [row.ip, visitors[0]?.first_ip ?? null, visitors[0]?.last_ip ?? null];
  const known = opts.url ? null : ip;
  const ipOk =
    expected === 'none'
      ? stored.every((v) => v === null)
      : expected === 'truncated'
        ? stored.every((v) => v === null || (known ? v === truncateIp(known) : /\.0$|::$/.test(v)))
        : row.ip !== null && (!known || row.ip === known);
  checks.push(
    ipOk
      ? { id: 'verify.ip', status: 'pass', message: `ip_storage=${expected}: stored ${row.ip ?? 'no IP'}` }
      : {
          id: 'verify.ip',
          status: 'fail',
          message: `ip_storage=${expected} promised, but stored ${stored.filter(Boolean).join(', ') || 'no IP'}`,
          fix: expected === 'full' ? 'The collector saw no client IP: behind a proxy, start it with --trust-proxy (or DOSSIER_TRUST_PROXY).' : 'This is a Dossier bug: report it with this output.',
        },
  );
  if (known && expected !== 'full') {
    const text = await storedText(db, row.sid, row.vid);
    checks.push(
      text.includes(known)
        ? { id: 'verify.raw_ip', status: 'fail', message: 'the full test IP appears in stored rows', fix: 'This is a Dossier bug: report it with this output.' }
        : { id: 'verify.raw_ip', status: 'pass', message: 'the full IP appears nowhere in the stored visit' },
    );
  }
  checks.push({
    id: 'verify.bot',
    status: 'info',
    message: row.is_bot ? 'classified as a bot (hidden from likely-human views)' : 'classified as a human visit',
  });

  if (opts.keep) {
    checks.push({ id: 'verify.purged', status: 'skip', message: `--keep: test visit left in place (session ${row.sid}, page ${page})` });
  } else {
    await deleteVisitors(db, [row.vid]);
    const { rows: left } = await db.query<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM sessions WHERE sid = $1) + (SELECT COUNT(*) FROM events WHERE sid = $1) + (SELECT COUNT(*) FROM visitors WHERE vid = $2) AS n`,
      [row.sid, row.vid],
    );
    checks.push(
      Number(left[0]?.n ?? 0) === 0
        ? { id: 'verify.purged', status: 'pass', message: 'test visit deleted' }
        : { id: 'verify.purged', status: 'fail', message: `${left[0]?.n} row(s) of the test visit remain`, fix: `Delete them: they carry page ${page}.` },
    );
  }
}

export async function verifyCommand(argv: string[]): Promise<number> {
  const args = parseArgs(argv, { booleans: ['keep', 'in-process'], strings: ['site', 'url', 'server-key'] }, USAGE);
  if (args.bool('help')) {
    console.log(USAGE);
    return EXIT.ok;
  }
  const serverKey = args.str('server-key') ?? process.env.DOSSIER_SERVER_KEY;
  // PGlite serves one process: an HTTP round trip would store the visit in the server's copy and
  // read back from this one, failing every time. Run the collector here instead, and say so.
  const embedded = isPgliteUrl(process.env.DATABASE_URL);
  if (embedded && args.str('url')) {
    throw new CliError(
      'an HTTP verify cannot read back through an embedded PGlite database (one process at a time)',
      'pglite_http',
      EXIT.environment,
      'Drop --url to verify in-process against the PGlite directory (stop `dossier serve` first), or point DATABASE_URL at the Postgres database the deployed collector writes to.',
    );
  }
  const url = args.bool('in-process') || embedded ? null : collectUrl(args.str('url'));
  if (url) {
    try {
      new URL(url);
    } catch {
      throw new CliError(`not a URL: ${url}`, 'usage', EXIT.usage, 'Pass --url https://<host>/api/collect');
    }
  }
  const result = await withSchemaDb((db) => runVerify({ db, siteId: args.str('site') ?? DEFAULT_SITE, url, keep: args.bool('keep'), serverKey }));
  if (embedded && !args.bool('in-process') && collectUrl(undefined)) {
    result.checks.unshift({
      id: 'verify.transport',
      status: 'info',
      message: 'embedded PGlite database: verified in-process, not over HTTP (PGlite serves one process)',
      fix: 'To verify a deployed collector over HTTP, point DATABASE_URL at the Postgres database it writes to.',
    });
  }
  const failed = result.checks.filter((c) => c.status === 'fail');
  if (args.json) console.log(JSON.stringify({ ok: !failed.length, transport: result.transport, page: result.page, checks: result.checks }, null, 2));
  else {
    console.log(`Test visit ${result.page} (${result.transport})\n`);
    console.log(formatChecks(result.checks));
    console.log(failed.length ? `\n${failed.length} check(s) failed.` : '\nVerified.');
  }
  return failed.length ? EXIT.failed : EXIT.ok;
}
