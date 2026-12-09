# AGENTS.md

Self-hosted person-level analytics. Package `@trevor050/dossier` (not yet on npm). Canonical consumer: `trevor050/colgate-room-portfolio` (pixi canvas site; uses `enter/leave` for overlays, `sections: false`).

## Layout
- `src/client/headings.ts`: heading sections (pure `splitSections`/`sectionAt`/`headingKey`, tested; `createHeadingTracker` caches offsets, measures only when dirty). Used for `sections: 'headings'` and whenever the explicit selector matches 0 elements (`explicitCount`, updated by the MutationObserver). `Dwell` has optional `label` (validate keeps it only when != key; `mergeDwell` keeps the latest).
- `src/client/` tracker (`initDossier`), `clock.ts` (ActivityClock, DwellCounter: pure, tested), `privacy.ts`. `persist`: localStorage|cookie|none|link (`resolvePersist`); `stores=false` gates every write.
- Client 0.4: `vitals.ts` (PerformanceObserver, read once on first hide/pagehide), `forms.ts`, chat/notFound/errors inline in index. `privacy.ts` owns cookie helpers + module-level `optOutCookie` (replaces the localStorage opt-out flag when set). `link` mode + new tag = `pendingLink`: memory-only, sends `link_pending`, collector answers `200 {"link":bool}` (only for pending requests; else 204), `settleLink` persists the in-memory ids on true. Tests that stub fetch must answer JSON for `link_pending` bodies.
- `?kind=chat` is validated (`parseChat`) then dropped: TODO(inbox) in collect.ts.
- `src/server/cookieless.ts` (daily salt in `dossier_salts`, `cl_` vids, `cs_` sids), `ipstore.ts` (truncate /24 /48, `storedIp`), `notify.ts` (claim in `link_notices`, formats, `inBackground` with Vercel waitUntil via `Symbol.for('@vercel/request-context')`).
- `src/chunks/` esbuild-only entries (tracker IIFE, rrweb recorder, fingerprint). Excluded from tsc build.
- `src/server/` Web `Request→Response` handlers: `collect.ts` (GET = tracker script/`?asset=`, POST events, `?kind=replay|chat|server`), `admin/handler.ts` (HTML + `?api=` JSON + `?asset=`). `node.ts` adapts to node:http (`trustProxy: false|true|'<header>'`, `waitUntil`). `serve.ts` = `startServer` (routing by LAST path segment: collect/admin/health; shutdown; retention interval) used by `dossier serve`/`demo`. `vercel/*.ts` = `export default { fetch }`.

## Sites / 0.4 core model (build new views on these)
- `sites.ts`: `sites` table (id slug, hosts[], settings JSON, server_key_hash). `default` row always exists (migration 5); its hosts = env `DOSSIER_ALLOWED_HOSTS` + collector host + localhost rules (0.3 semantics, `resolveSite` step 2). `loadSites` cached 30 s per Db (`invalidateSites` after writes). `siteConfig(getConfig(), site)` = per-site settings over env; ALWAYS use it for per-request config. New setting keys: add a parser in `SETTING_PARSERS` (unknown keys are dropped on read, rejected on write).
- Every data table has `site_id` (default 'default'). Ids (vid/sid/link id) stay GLOBAL PKs; collector refuses an existing vid/sid of another site (pre-check + `ON CONFLICT ... WHERE x.site_id = EXCLUDED.site_id`). identity_edges PK = (site_id,a,b,kind); `loadEdges(db, siteId)`, `upsertIdentityEdges(db, edges, siteId)`. Links: slug unique per site; `resolveLinkId(db, siteId, tag)`. Salts: `dossier_salts` PK (site_id, day); `_network` scope = instance network salt.
- Query scope: `scope.ts` `sessionScope()/eventScope()` build `site_id + window + bots + staff` WHERE fragments with numbered params (`offset` for preceding params). `loadSessions({siteId, includeStaff, ...})` uses it. Admin routes read `?site=` (404 unknown_site) and `?staff=1`; staff is EXCLUDED by default everywhere except person/session detail.
- Team: `network.ts` `networkHash(db, ip)` = `nh_` + sha256(daily `_network` salt, IPv4 | IPv6 /64), stored on `sessions.net_hash` (all modes). `markTeamNetwork` inserts `team_networks(day, hash, source)` and retro-flags `sessions.staff`/`events.staff` with that hash (hash is day-unique, so no date filter). Marked by: non-bot session on a `team: true` site, admin request authed via Access. `events.staff` is copied from the session on insert.
- Server events: `events` rows with `source='server'`, `sid`/`vid` NULLABLE (unattached), `joined_by` ('sid'|'form'|'page'|null), `net_hash`, `page`. Browser events also get `events.page` (request page) since 0.4. Anything selecting events by sid/vid is unaffected; anything scanning events by site/ts must expect NULL sid. Unattached ones are pruned by `pruneExpired` (human retention).
- `join.ts` `joinSession({siteId, ts, page, netHashes, vid?})`: form rule (`FORM_SUBMIT_EVENTS` within 120 s) then page rule (30 min), started_at <= ts, non-bot; without net/vid only an unambiguous match. Reuse for inbox/messages joins. `networkHashesBetween` gives the hashes for the days a window touches (never recreates deleted salts).
- Server keys: `dsk_` + 32 random bytes, stored as sha256('dossier-server-key\0'+key) in `sites.server_key_hash` (unique). `siteForServerKey` looks up by hash. `storeServerEvents(db, site, parsed)` is the reusable write path (importers).
- Auth (`admin/handler.ts` `authenticate`, async): `DOSSIER_AUTH` modes token|cloudflare-access. Access JWT verified in `cfaccess.ts` (RS256, kid → `JwksCache`, iss = team origin, aud, exp/nbf/iat ±60 s, email allowlist). Tests inject `createAdminHandler({ jwks: new JwksCache(fakeFetcher) })`. Loopback `http://127.0.0.1:port` team domain allowed for local runs only.
- `src/server/migrations.ts` append-only list. Never edit a shipped migration; add one. Runtime never runs DDL; `assertSchemaReady` caches per Db.
- `src/generated/*.ts` and `dashboard/world.gen.ts` are generated by `scripts/build-assets.mjs` (gitignored). typecheck/test run it with `--if-missing`; run `npm run build:assets` after editing client/dashboard code or tests use stale bundles.
- `dashboard/` Preact app, bundled into `ADMIN_ASSETS`. Types imported from server modules (type-only).
- `src/demo/` seed + sample site for `dossier demo`. All names/networks invented (AS0000 Example ...). Keep it that way.

## Commands
- `npm run build` (assets → tsc → postbuild version check). `npm test` (vitest, PGlite integration). `npm run typecheck`.
- `npm run demo` → localhost:8787 (`/api/admin`, sample site at `/`). Demo sets `DOSSIER_GOALS` (seed has goal events and one cookieless visitor).
- `npx dossier notify-test [--return]` with `DOSSIER_NOTIFY_URL`; a local `node:http` listener is enough to check payloads.
- `node scripts/e2e.mjs` (needs a server with sample site; `TOKEN=` for non-demo). `node scripts/screenshots.mjs docs/screenshots` (needs demo running). Both use `playwright-core@1.65.0` = cached chromium-1254; bumping it needs a matching browser download.
- Local PG used for verification: `initdb .local/pg`, `pg_ctl -D .local/pg -o "-p 54329 -k $PWD/.local" start`. Core lane used `.local/pg-core` on 54331.
- Docker: `docker build -t dossier .`; `docker-compose.yml` (Postgres 17, read_only, `serve --migrate`, `DOSSIER_PORT`). Locally Docker = colima (`colima start`); compose is the `docker-compose` binary (no `docker compose` plugin).
- `dossier site add|list|set|key`, `dossier links add|list|rm` live in `src/cli/admin-commands.ts`.

## Hazards
- Node 20 locally → vitest pinned to 4.x (5.x needs Node 22). esbuild target must stay `safari15`+ (safari13/14 targets fail on destructuring).
- PGlite needs explicit casts on ambiguous params (`$3::int`); a type error in collect is swallowed as 204, so check logs / tests when something silently doesn't store.
- Headless Chromium beacons carry `HeadlessChrome` UA even with context UA override; that correctly flags sessions as bots. e2e flushes + `optOut()` before navigating away.
- `is_bot` is sticky (OR) per session unless `visitors.bot_override` is set.
- Admin cookie Path = request pathname (`/api/admin`). Mount path agnostic; dashboard uses `location.pathname` as API base.
- Tracker must not write storage before privacy checks (tested). In `persist: 'none'` / untagged `'link'` it must write nothing at all except the `?dossier=off` opt-out (tested with a prototype spy in client.test.ts: happy-dom storages are proxies, assigning `localStorage.setItem = fn` stores an item instead of patching).
- client.test.ts: never leave a handle running (always assign to `handle` so afterEach stops it): leaked trackers react to later tests' pagehide/visibility events. happy-dom `Max-Age=0` cookies can survive the same millisecond; expire with a 1970 date.
- Cookieless ingest: collector overwrites input vid/sid/scid/fpid BEFORE the `existing` lookup; it must never call `upsertIdentityEdges` or PTR/IPinfo for them, and stores `stricter(ipStorage, 'truncated')`. Everything that writes an IP must use `keptIp`, never raw `ip` (raw only for rate limit, hashing, lookups).
- New cookieless sid = hash(vid, 30-min bucket) so racing requests agree; cannot collide with an older inactive session of the same vid in real time (tests use `cookielessSid(db, vid, now)` directly).
- Notifications: decided only on a session's first link-carrying request (`!existing?.link_id`). `first` = no 'first' row for the link (partial unique index dedups races); `return` measured against sessions CREATED before this one, so a second tab never counts. Tests stub global fetch; keep `DOSSIER_NOTIFY_URL` unset elsewhere or tests hit the network.
- Ids must match `[A-Za-z0-9_-]{6,128}`: test sids shorter than 6 chars get a silent 400.
- Test files that TRUNCATE must include `team_networks` / `dossier_salts` and call `clearSaltCache()` + `clearTeamMemo()` (in-memory memo skips re-marking a network for the day).
- Migration 5 changed PKs (identity_edges, dossier_salts) and dropped `links_slug_key`: any raw SQL `ON CONFLICT (a, b, kind)` / `(day)` must now include `site_id` (demo seed did).
- The multipage migration test lists applied migration names; adding a migration means updating it.
- Session timing source of truth = `session_pages` (one row per page load, highest `seq` wins, rolled up on read by `rollup.ts`). `sessions.active_seconds/sections/pages` are only a cache refreshed on write. Never add to running totals. No pageview id ⇒ `_legacy` key (last write wins, ordered by session_seconds).
- Clicks: count via `admin/actions.ts` (`collapseActions`), never `COUNT(*)` over events; one action can be click_target+open_overlay or click_target+click_link.
- Playwright `page.on('request')` misses some unload beacons (pagehide during navigation); verify unload-sent events (web_vitals) through the admin API, not captured requests.
- `writesDuring` (no-write spy) lives in `test/browser-helpers.ts`; use it for every privacy-mode guarantee.
- E2E waits for real collector summaries before leaving each section. `E2E_OBSERVER_DELAY_MS=5000` stresses delayed browser visibility callbacks; fixed sleeps missed Projects in that case.
- Linux E2E clears DISPLAY/WAYLAND_DISPLAY only for the launched headless browsers. With inherited WSLg values, a blank page reproduced 0 RAF/IntersectionObserver callbacks; clearing them restored ~60fps. GPU flags alone did not fix it.
