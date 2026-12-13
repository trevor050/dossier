/**
 * Consumer contract harness. One fixture per real consumer shape (generic names only: this repo is
 * public). Each contract test migrates a fresh database, applies the consumer's configuration,
 * ingests its kind of traffic, loads its dashboard and API, and checks that the modules it uses are
 * present and the ones it does not use are invisible (no tab, 404 routes, no queries on their tables).
 */
import { expect } from 'vitest';
import { allowedView } from '../../dashboard/modules.js';
import { MODULE_NAMES, type ModuleName, type Modules } from '../../src/presets.js';
import { createAdminHandler } from '../../src/server/admin/handler.js';
import { createCollectHandler } from '../../src/server/collect.js';
import { clearSaltCache } from '../../src/server/cookieless.js';
import { createPgliteDb, type Db } from '../../src/server/db.js';
import type { RequestContext } from '../../src/server/http.js';
import { migrate } from '../../src/server/migrations.js';
import { clearTeamMemo } from '../../src/server/network.js';
import { getSettings, pruneExpired } from '../../src/server/retention.js';
import { createSite, issueServerKey, updateSite, type Site } from '../../src/server/sites.js';
import type { ConsumerFixture } from './fixtures.js';

export const ADMIN_TOKEN = 'consumer-admin-token-0123456789';
export const COLLECTOR = 'dossier.example';
export const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/** Every classic dashboard tab id (dashboard/views). */
export const CLASSIC_TABS = ['brief', 'visits', 'people', 'inbox', 'prospects', 'campaigns', 'accounts', 'segments', 'flows', 'attention', 'sources', 'actions', 'quality', 'live'];

/** Tables each module owns. A site with the module off must not make the runtime touch them. */
export const MODULE_TABLES: Partial<Record<ModuleName, RegExp>> = {
  outreach: /\b(sends|send_manifest_rows|prospect_events)\b/i,
  inbox: /\b(messages|message_threads)\b/i,
  alerts: /\balert_(rules|moments|subjects|deliveries)\b/i,
  replay: /\breplay_events\b/i,
  metrics: /\b(metric_points|metric_sources|metric_batches|metric_alert_state|signals|signal_transitions)\b/i,
};

export type Harness = Awaited<ReturnType<typeof startConsumer>>;

export async function startConsumer(fixture: ConsumerFixture) {
  process.env.DOSSIER_ADMIN_TOKEN = ADMIN_TOKEN;
  delete process.env.DOSSIER_AUTH;
  delete process.env.DOSSIER_NOTIFY_URL;
  delete process.env.DOSSIER_DASHBOARD_PRESET;
  delete process.env.DOSSIER_DASHBOARD_OUTREACH;
  delete process.env.DOSSIER_DASHBOARD_INBOX;
  clearSaltCache();
  clearTeamMemo();
  const raw = await createPgliteDb();
  await migrate(raw);
  // Every statement the runtime runs, so a test can prove an off module's tables are never touched.
  const queries: string[] = [];
  const db = new Proxy(raw, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (sql: string, params?: unknown[]) => {
          queries.push(sql);
          return target.query(sql, params as never);
        };
      }
      const v = Reflect.get(target, prop, receiver) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as Db;
  // One consumer per install: the always-present `default` site gets the same preset, so the whole
  // instance (status, alert passes) is that consumer's shape.
  if (fixture.site.settings.preset) await updateSite(db, 'default', { settings: { preset: fixture.site.settings.preset } });
  const site: Site = await createSite(db, fixture.site);
  const serverKey = await issueServerKey(db, site.id);
  const collect = createCollectHandler({ db });
  const admin = createAdminHandler({ db });
  const pending: Promise<unknown>[] = [];
  const ctx = (ip: string): RequestContext => ({ ip, waitUntil: (p: Promise<unknown>) => void pending.push(p) });
  const host = fixture.site.hosts[0]!;

  const h = {
    db,
    raw,
    site,
    serverKey,
    queries,
    collect,
    admin,
    /** Background work (notifications) started by collect requests. */
    settle: async () => {
      while (pending.length) await Promise.allSettled(pending.splice(0));
    },
    /** A browser request from the consumer's own site. */
    browser(body: unknown, opts: { ip?: string; query?: string; origin?: string } = {}) {
      return collect(
        new Request(`https://${COLLECTOR}/api/collect${opts.query ?? ''}`, {
          method: 'POST',
          headers: { host: COLLECTOR, origin: opts.origin ?? `https://${host}`, 'user-agent': UA, 'accept-language': 'en-US' },
          body: JSON.stringify(body),
        }),
        ctx(opts.ip ?? '198.51.100.10'),
      );
    },
    /** A GET from the consumer's site (tracker assets). */
    asset(name: string) {
      return collect(new Request(`https://${COLLECTOR}/api/collect?asset=${name}`, { headers: { host: COLLECTOR, origin: `https://${host}` } }), ctx('198.51.100.10'));
    },
    /** A backend request authenticated by the site's server key. */
    server(kind: string, body: unknown) {
      return collect(
        new Request(`https://${COLLECTOR}/api/collect?kind=${kind}`, {
          method: 'POST',
          headers: { host: COLLECTOR, 'content-type': 'application/json', authorization: `Bearer ${serverKey}` },
          body: JSON.stringify(body),
        }),
        ctx('10.0.0.1'),
      );
    },
    /** Admin API as the operator (admin token). */
    api(route: string, params: Record<string, string> = {}, init: { method?: string; body?: unknown; token?: string } = {}) {
      const qs = new URLSearchParams({ api: route, site: site.id, ...params });
      const post = init.method === 'POST';
      return admin(
        new Request(`https://${COLLECTOR}/api/admin?${qs}`, {
          method: init.method ?? 'GET',
          headers: {
            authorization: `Bearer ${init.token ?? ADMIN_TOKEN}`,
            host: COLLECTOR,
            ...(post ? { 'content-type': 'application/json', origin: `https://${COLLECTOR}` } : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        }),
      );
    },
    async json<T = Record<string, unknown>>(route: string, params: Record<string, string> = {}, init: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
      const res = await h.api(route, params, init);
      const body = (await res.json()) as T;
      expect(res.status, `${route}: ${JSON.stringify(body)}`).toBe(200);
      return body;
    },
    /** The React dashboard's presentation flags for this site (what its shell reads). */
    async reactDashboard() {
      const res = await admin(new Request(`https://${COLLECTOR}/api/admin?site=${site.id}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}`, host: COLLECTOR } }));
      expect(res.status).toBe(200);
      const html = await res.text();
      const meta = (name: string) => new RegExp(`<meta name="dossier-dashboard-${name}" content="([^"]*)">`).exec(html)?.[1];
      return { preset: meta('preset'), outreach: meta('outreach') === 'true', inbox: meta('inbox') === 'true' };
    },
    /** The site as the dashboards see it (`?api=status`). */
    async statusSite() {
      const res = await admin(new Request(`https://${COLLECTOR}/api/admin?api=status`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}`, host: COLLECTOR } }));
      const status = (await res.json()) as { sites: Array<{ id: string; preset: string | null; modules: Modules }> };
      return status.sites.find((s) => s.id === site.id)!;
    },
    close: () => raw.close(),
  };
  return h;
}

/**
 * The part of every contract that is the same for all consumers: module state, dashboard tabs of
 * both UIs, admin routes of off modules answering 404, and no queries on off modules' tables.
 */
export async function checkContract(h: Harness, fixture: ConsumerFixture) {
  const status = await h.statusSite();
  expect(status.preset).toBe(fixture.site.settings.preset ?? null);
  for (const m of MODULE_NAMES) expect(status.modules[m], `module ${m}`).toBe(fixture.modules.includes(m));

  // React dashboard: Site is always there; Today, Outreach and Inbox follow these flags.
  expect(await h.reactDashboard()).toEqual(fixture.dashboard);

  // Classic dashboard tabs (default instance flags: full, outreach and inbox shown when on).
  const tabs = CLASSIC_TABS.filter((id) => allowedView(id, { inbox: true, outreach: true }, status));
  for (const t of fixture.tabs.present) expect(tabs, `tab ${t}`).toContain(t);
  for (const t of fixture.tabs.absent) expect(tabs, `tab ${t}`).not.toContain(t);

  for (const route of fixture.routes.ok) expect((await h.api(route)).status, `GET ${route}`).toBe(200);
  for (const route of fixture.routes.notFound) {
    const res = await h.api(route);
    expect(res.status, `GET ${route}`).toBe(404);
  }

  // A background retention pass (the collector runs one on ~2% of summaries, `serve` hourly):
  // forced here so the callers' no-query checks cover it every run, not only when it happens to fire.
  await pruneExpired(h.db, await getSettings(h.db), 50);
}

/** No statement since `from` touched a table of a module that is off for this consumer. */
export function expectNoOffModuleQueries(h: Harness, fixture: ConsumerFixture, from = 0) {
  const ran = h.queries.slice(from);
  for (const [m, re] of Object.entries(MODULE_TABLES) as Array<[ModuleName, RegExp]>) {
    if (fixture.modules.includes(m)) continue;
    const hits = ran.filter((q) => re.test(q));
    expect(hits, `queries on ${m} tables`).toEqual([]);
  }
}

export function visitBody(sid: string, page: string, extra: Record<string, unknown> = {}) {
  const ts = new Date().toISOString();
  return {
    vid: `v-${sid}`,
    sid,
    page,
    events: [{ type: 'visit', seq: 0, ts, data: { path: page, title: 'Home' } }],
    summary: { pageview_id: `pv-${sid}`, seq: 1, started_at: ts, active_seconds: 24, idle_seconds: 0, sections: [], pages: [page] },
    client: { webdriver: false, screen: '1440x900', tz: 'America/New_York', lang: 'en-US' },
    is_mobile: false,
    orientation: 'landscape',
    ...extra,
  };
}
