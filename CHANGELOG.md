# Changelog

## 0.6.2 (unreleased)

### Dashboard

- **One app shell for every preset.** The analytics workspace (`personal`, `product`, `analytics` presets) now uses the same header, account menu and phone bottom bar as the full dashboard. Presets and modules only decide which destinations appear. When Site is the only area, its main sections (Overview, Pages, Visits, Problems) fill the phone bar and the rest (Audience, Engagement, Paths, Changes and any boards) open from **More**. With more than one area, the bar lists the areas as before and Site's sections stay as one scrollable row of tabs. The two-row section grid on narrow screens is gone, in the standalone dashboard and in the embed.
- **Open tabs update themselves.** A dashboard tab resumed from the background or the back/forward cache checks the server's UI build when it becomes visible, on focus, and every 5 minutes while visible. When a newer build is live, it reloads in place and keeps the route and scroll position. It waits while you are typing, have a dialog or menu open, or have unsaved text, and it never reloads twice for the same build. Embeds never reload their host page.
- **Sign out in the account menu** for token and Cloudflare Access sign-ins, in every preset (previously only the analytics workspace had a Sign out button).
- **Section tabs never clip.** Site's section and board tabs stay one row and scroll sideways when they outgrow it (many boards, narrow screens). A faded edge shows more tabs exist; on mouse devices arrow buttons page through them, and the open tab is scrolled into view without moving the page. At wide sizes the tab row no longer shrinks to share a line with the range control: the controls wrap below instead. This fixes the embed clipping its last tabs at 1440 px.
- **Boards are grouped apart from the analytics sections.** The section row ends with one **Boards** tab after a divider (named after the board when a site has only one). An open board lists the site's boards in a row of its own, which scrolls when they outgrow it. The phone's More sheet lists boards under their own heading.
- **Fully themeable.** Every color the dashboard paints comes from a design token, including the board series palette, now the root tokens `viz-1` to `viz-8` (same validated colors as before). The new site setting `theme` (`{ "light": {...}, "dark": {...} }`) overrides any token in the standalone dashboard; embeds keep taking `theme.tokens` from the host. Token names are checked on write. Full token list in docs/setup.md#theming and docs/embed.md#theming. `brand_accent` and `brand_accent_2` still color only the classic dashboard.

### Fixes

- **Embed: board styles.** Boards opened inside `mountDossier` were unstyled (a stat's value and caption ran together, series had no colors) because the board stylesheet was added to the host page instead of the embed's shadow root. It now ships in the embed's own stylesheet and nothing is added to the host document.

### CLI

- `dossier site add` for a relay site (`ingest=relay`) prints the relay setup (server key, `createRelay`, `initDossier({ transport })`, read token, `docs/relay.md`) instead of a `<script>` tracker tag the collector would refuse.

### API

- **`@trevor050/dossier/routes`**: `READ_TOKEN_ROUTES` from a dependency-free subpath, so a host proxy can allow the read-token routes without loading the server. The docs previously imported it from the package root, which does not resolve; `@trevor050/dossier/server` still exports it too.
- `GET <admin>?api=version` returns `{ "version", "build" }` without authentication: the release (also public on `/health`) and an opaque id of the bundled dashboard UI. The React dashboard page carries the same id in `<meta name="dossier-build">`.

## 0.6.1 (2026-12-14)

### Fixes

- **Embed: board tabs open their own board.** Inside `mountDossier`, every board tab rendered the first board, because the embedded Site view did not receive the board id from the route. The standalone dashboard was not affected.

## 0.6.0 (2026-12-13)

### Highlights

- **Presets and opt-in modules**: configure a site in one setting (`personal`, `business`, `product`, `analytics`) and toggle individual modules (`outreach`, `inbox`, `alerts`, `replay`, `relay`, `embed`, `metrics`) with `modules`. Modules that are off are invisible: no dashboard tabs, no extra tracker bytes, no hot-path queries, and `404` on their routes. Consumer contract tests (`test/consumers/`) verify every preset in CI. See `docs/presets.md`.
- **Lazy tracker chunks**: optional tracker features (`errors`, `forms`, `vitals`, `chat`) now load on demand as separate chunks (`?asset=<name>.js` for script tags, dynamic `import()` for bundlers), buffering early events with their original timestamps and order. First load is 8.8 KB gzipped (`personal`/`analytics`) to 10.2 KB (`business`), down from 10.3 KB inline in 0.5.1, enforced by `npm run size`.
- **Relay sites, embed kit and metrics**: new opt-in modules for relaying anonymous public-page analytics through a host backend, embedding the analytics UI inside another app with site-scoped read tokens, and charting host-pushed aggregate metrics and signals on custom boards.
- **Agent-first install kit**: shipped integration skill (`skills/dossier/SKILL.md`), `llms.txt`, published JSON Schemas (`schemas/`), preset recipes (`docs/recipes/`), and non-interactive `--json` CLI commands (`init`, `validate`, `site apply`, `doctor`, `verify`, `retention`).

### New modules

- **Relay (`@trevor050/dossier/relay`, `ingest=relay`)**: added tracker `transport` hook (`initDossier({ transport })`) and a dependency-free relay SDK (`createRelay`) for forwarding cookieless public-page visits through a host backend with host-owned daily salts. Relay sites keep raw IPs and prefixes out of storage, disable browser collection, link persistence, replay, fingerprinting and chat capture, support custom `headers`/`fetch` hooks (including Cloud Run IAM with `X-Dossier-Key`), return machine-readable validation errors, and enforce site path allow/deny rules across every ingest kind. See `docs/relay.md`.
- **Embed (`@trevor050/dossier/embed`) and read tokens (`dsr_`)**: `mountDossier(element, { site, views, fetcher, theme, navigate?, route?, dashboard? })` mounts the `site` or `analytics` view inside another app in a shadow root with two-way style isolation, host-proxied data fetching, theme token overrides and bundled React (~126 KB gzipped). `dossier site token <site> --read` issues hashed, site-scoped `dsr_` tokens restricted to read-only analytics and metrics routes (`READ_TOKEN_ROUTES`). See `docs/embed.md`.
- **Metrics, signals and boards (`metrics` module)**: backends push fixed-point decimal aggregates (`?kind=metrics`, hour or day buckets pinned to a time zone, per-source `set` and idempotent `add` with `Idempotency-Key`) and dated markers or open/resolved conditions (`?kind=signals`, append-only transition log) against versioned JSON configs (`dossier metrics define`, `dossier signals define`, `dossier boards set`). Boards render as dashboard tabs with stat, line, bar, stacked, table, breakdown, signals and built-in analytics panels; missing buckets stay gaps, not zeros. Supports minimum contributor `k`-suppression (with complementary suppression and template-enforced signal titles on `k` sites) and per-rule alert triggers (`metric`, `metric_stale`, `signal`) with episode tracking. `dossier demo` includes a metrics site (`?site=quillmark`). See `docs/metrics.md` and `examples/metrics/`.

### Privacy

- **Server-side privacy ceiling**: the collector now enforces each native site's `persist` mode regardless of what a client sends. `persist=none` forces cookieless IDs and drops replay; `persist=link` permits persistent native visits only through a registered link or an already linked session.
- **GPC and DNT at the collector**: `Sec-GPC` and `DNT` headers now drop native analytics and replay at the collector by default (`respect_privacy_signals !== false`). Opted-in chat capture still accepts messages for the inbox.
- **Active-session UTC midnight continuity**: cookieless sessions (native and relay) can continue across UTC midnight under yesterday's visitor ID only while yesterday's salt is available and the session was active less than 30 minutes ago. Once that session expires, the next visit gets today's visitor ID; network hashes always rotate at midnight. Relay salt providers now receive requests for yesterday's UTC day.
- **Error scrubbing**: common email addresses, JWTs, long tokens, IP literals and URL query/fragment values are scrubbed from `js_error` messages in both the tracker and ingest (browser, relay and server).

### Upgrading

- **Run `dossier migrate` before deploying** (adds migrations 20 to 23: `site_read_tokens`, `metric_points`, `metric_sources`, `metric_batches`, `signals`, `signal_transitions`, `metric_alert_state`).
- **Pre-release 0.6 metrics databases**: databases created from pre-release 0.6 branches that applied earlier versions of the metrics migrations are unsupported and must be recreated before running 0.6.0.
- **Existing 0.5.x sites**: sites with neither `preset` nor `modules` keep 0.5.1 behavior (all modules available; `metrics` activates automatically if the site defines metrics, signal kinds or boards).
- **Native privacy behavior changes**: `dossier migrate` and `dossier doctor` (`site.<id>.upgrade.privacy`) report which of the 0.6 privacy enforcements apply to each native site:
  - `persist=none` now forces native analytics to be cookieless and disables replay.
  - `persist=link` now permits persistent native visits only through a registered link.
  - GPC and DNT now drop native analytics and replay at the collector by default (opted-in chat still accepts messages). Set `respect_privacy_signals=false` per site only if you need the previous behavior.

### Agent kit

- **Published JSON Schemas** in `schemas/` (`dossier schema <name>`): `site-config`, `site-settings`, `metrics`, `signal-kinds`, `boards`, `metric-points`, `signals`, generated from the same definitions the server validates writes with.
- **Agent-grade CLI**: `init --preset`, `validate`, `site apply --file [--dry-run]`, `site show`, `site key`, `site token --read`, `doctor [--offline] [--page-url]`, `verify [--in-process]`, `retention`, `presets` and `migrate --json`. Agent commands return one JSON object on stdout, stable exit codes (`0` ok, `1` failed, `2` invalid input, `3` environment not ready), and a `fix` on failure.
- **Embedded local database**: `DATABASE_URL=pglite:<dir>` works across every CLI command for local trials and tests (one process at a time; `verify` runs in-process on PGlite).
- **Docs in the package**: `skills/dossier/SKILL.md`, `llms.txt`, `docs/*.md`, `docs/recipes/` (one walkthrough per preset) and `examples/` ship in the npm package. `docs/design/friction-0.6.md` logs the 0.6 integration friction and resolutions.

### Fixes

- Fixed the UI build on Windows by spawning npm through `npm_execpath`.
- Metrics and signals ingest now accept the server key in `X-Dossier-Key` alongside `Authorization: Bearer`, matching relay, server events and messages.
- The tracker now detects a `<meta name="dossier:status" content="404">` tag added by a lazily rendered route after init.
- Embed: exported `supportedViews` for feature detection, exported `READ_TOKEN_ROUTES` from the package for host proxies, and rendered a labeled `<section>` instead of a second `<main>` landmark.
- `serve`, `demo`, `migrate`, `prune`, `token` and `notify-test` now print usage on `--help` instead of running.
- `doctor` preserves ports on site hosts and accepts `--page-url` (`DOSSIER_PAGE_URL`) to probe exact page URLs for CORS and CSP.
- `dossier metrics|signals|boards` now accept `--flag=value` and reject unknown flags before touching the database; metric documents accept `$schema` (not stored); board ids and labels colliding with built-in tabs are refused.

## 0.5.1

- Added an optional analytics dashboard with hourly and daily charts, audience filters, section attention, named actions and linked visit histories. Inbox and Outreach can be switched independently.
- Flag fast, inactive visits to multiple encoded fragment paths on the same page. The reason is visible in filtered visits. Stored visits are unchanged.
- Sign-in opens the selected dashboard immediately. Explicit `?ui=classic` links still open the previous dashboard.

No database migration is required from 0.5.0.

## 0.5.0

Run `npx dossier migrate` after upgrading (adds migrations 10 to 19; `dossier serve --migrate` does it on start). 0.4.0 was never released separately; its changes, listed below, are part of this release.

### Dashboard

- **New default dashboard** (React, served at the admin path): Today, Outreach, Site and Inbox, plus organization and person pages and search. The 0.4 dashboard remains at `?ui=classic`. Light and dark themes; the top bar shows the site's `brand_logo`.
- **Today**: a ranked task list (replies, inbox messages, own-domain scans, prospects who came back, organizations with several visitors, sends due, site fixes). Task state (done, snoozed, dismissed, owner) is shared by the team and audited (migrations 12 and 13). Owners come from the `task_owners` and `team_members` site settings; the signed-in teammate is identified from the Cloudflare Access identity.
- **Site**: an overview compared with the previous period, page scorecards with an outcome per page view, section attention, paths before converting and before leaving, problems ranked by visitors affected, visit stories, and a target-buyer lens.
- **Changes**: production deploys (`dossier deploys add|import`) with before/after comparisons for the pages a change touched.

### Outreach and CRM

- **Native CRM** (migration 19): prospect stage, next step and who you are waiting on are written with `dossier crm upsert|set|note` or `POST ?api=prospect.upsert|prospect.set|prospect.note`. Every change is recorded in `prospect_events`, which rejects updates and deletes. Native edits take precedence over older CRM values.
- **Waves**: outreach across all waves at once, with per-wave counts, arm kinds (cold, partner, buyer) and non-cold arms kept out of cold rates.
- **Waiting periods** (migration 14): when a prospect owes a response and when a follow-up becomes due, in business days (`outreach_wait_business_days`).
- **Attio** remains an optional integration: `crm import-attio-snapshot`, `crm diff-attio`, `crm sync|push attio`. `DOSSIER_ATTIO=off` disables it per process.

### Visit quality and network intelligence

- Quality tiers gain `automated` (webdriver, impossible device sizes, several automation signals together) and `email-scanner`, and server-confirmed conversions. Escapes for plausible human interaction.
- `dossier networks refresh` builds hosting, VPN and cloud network lists from public sources with validation and last-good fallbacks (migrations 17 and 18; sources and licenses in `docs/network-sources.md`).

### Platform

- Cross-process report freshness: per-site data versions invalidate cached reports when CRM, inbox, deploy, team or setting data changes (migrations 15 and 16).
- `/api/health` reports the package version.
- Customer-specific defaults were removed: outreach, importer and alert behavior that used to be hardcoded is now driven by site settings with neutral defaults (see "Upgrading" below).

### Upgrading

Defaults that changed. If you relied on the old behavior, set the setting explicitly (`dossier site set <site> key=value`):

- `target_segments` now defaults to none (previously `k12,gov`). Only visits credited to an outreach prospect count as target buyers until you configure segments.
- `non_cold_arms` now defaults to none (previously `RFP-SPEC-REQUEST`).
- The outreach matcher has no built-in campaign pages, own domains, home region, arm prefixes or K-12 network names. Set `campaign_pages`, `own_domains`, `home_region`, and the new `arm_segments` (`PREFIX:school|town|business,...`) and `k12_networks`.
- Team names, task owners and reply signatures come only from `team_members`, `task_owners` and `team_emails`. Inbox reply drafts are signed by the `task_owners.inbox` teammate; follow-ups are signed by the teammate matching the sender address.

New settings:

- `staff_hosts`: hosts only the team opens.
- `acronyms`: extra words capitalized in generated labels.
- `arm_segments`, `k12_networks`: see above.

Renames, with the old names still accepted:

- `dossier import aentech` is now `dossier import beacon-log`. Team hosts come from `--team-host` or `staff_hosts`.
- The alert preset `aentech` is now `visit-log`. Installed rules are unaffected.

Scripts that compared Dossier with one deployment's previous tools were removed from the repository.

## 0.4.0 (not released separately; included in 0.5.0)

Run `npx dossier migrate` after upgrading (adds migrations 5 to 9). A 0.3 install keeps working with no configuration change: its data becomes the `default` site, `DOSSIER_ALLOWED_HOSTS` stays that site's host list, and token sign-in stays the default.

### Sites

- **Multi-site.** One instance collects for several sites (`dossier site add|list|set|key`). Every data table gains `site_id` (existing rows: `default`), with indexes that lead with it. The collector picks the site from the page's `Origin` (or `Referer`) against each site's hosts (exact or `*.domain`), and falls back to the 0.3 rules for the `default` site. Visitor and session ids, identity edges, link slugs and cookieless salts are per site, so people never merge across sites, and an id that belongs to one site is never reused by another.
- **Per-site settings** (`ip_storage`, `goals`, notification URL and format, thresholds, `team`, plus reference values for the tracker) override the environment for that site.
- **Dashboard**: a site switcher when there is more than one site; every admin API route takes `?site=`. Notification links carry the site.

### Server events

- `POST <collector>?kind=server` with a per-site bearer server key (stored hashed; `dossier site key <site> [--rotate]`) accepts `{events: [{name, ts?, sid?, vid?, page?, props?, ip?, staff?}]}` from a site's backend. An event without a known `sid` joins at most one session of the same site: one that submitted a form within 120 s before it, else one on the same page within 30 minutes, on the same network when an IP is given, never one that started after the event, and only an unambiguous match without a network. Otherwise it is stored without a session. The IP is only hashed, never stored. `joinSession` is exported for reuse.

### Alerts

- **Rules per site** (migration 9, `docs/alerts.md`): triggers for new inbox forms and chats (with the verified flag), a prospect's link opened or used again, likely and ambiguous prospect visits, own-domain scans, sender checks, opt-outs, high-intent behavior by prospects and target organizations, contact conversions, custom server events by type and fields, and first or returning visits from target organizations. Conditions on host, team traffic, quality tier, segment, verified, match confidence and page.
- **Channels**: Discord, ntfy and generic webhooks (Discord/Slack shapes detected). URLs and tokens come from `DOSSIER_ALERT_*` environment variables named by each action, never the database. Visitor text is cleaned everywhere; Discord gets markdown and mention escaping and `allowed_mentions: {parse: []}`; public ntfy.sh topics get a minimal text without names or places.
- **Dedupe, throttle, aggregation**: each moment once per rule (claimed atomically), one digest per subject per throttle window, a settle time for visits, quiet aggregation, and a backfill window so a new rule never replays history.
- **Delivery log** of every message per channel, including **shadow** rules (composed and logged, never sent) and test sends. Failed channels are retried alone with backoff; a delivered one is never repeated. `DOSSIER_ALERTS=shadow` forces every rule into shadow; `off` disables evaluation.
- `dossier serve` evaluates rules every 30 s and right after new inbox messages; elsewhere run `dossier alerts run` on a schedule. `dossier alerts list|preset|set|run|test|log|detect`, admin API `?api=alerts|alert_deliveries|alert_rule|alert_test|alert_preset`, and Settings → Alerts in the dashboard (toggle, shadow or live, test, delivery log).
- A preset rule set for forms, chats, and a prospects/hot-leads digest.

### Inbox

- **Every form submission and chat, in one place.** New `messages` table (migration 7). A site's backend posts form submissions and chat lines to `POST <collector>?kind=message` with its server key: subject, contact fields, body, other fields, topic, page, and whether the notification email went out (`delivery: sent | send_failed | not_sent`). Validated and size-limited; an `id` makes retries idempotent. The visitor's IP, when sent, is used in memory only.
- **Chat capture.** Sites with the new `chat_capture` setting store the text and pre-chat form fields the tracker's `chatCapture` sends (`?kind=chat`), at most 30 lines a minute per network. A conversation is the widget's thread id, else the visitor's session; cookieless sessions are derived by the collector, never taken from the browser. Browser-captured lines are unverified: stored with `source: browser`, team lines shown as "via browser", and a browser can only start or continue its own conversations (`409` otherwise).
- **Joined to the visit.** Each message is attached to at most one session (its `sid`, the thread's earlier lines, then the server-event form and page rules), and inherits team marking, place and network organization from it.
- **Dashboard Inbox tab**: newest first, all time; red badges and a warning for requests that were never emailed; team tests hidden by default and counted; filters for delivery, kind and topic; search across contact fields, text, fields and every chat line; the full message or chat transcript with the pre-chat form, page, place, network, the visit before sending (arrival and source, landing page, pages, engaged time, device), other messages from the same person, and delete. Deep links `#t=inbox&id=<message>` and `#t=inbox&cid=<thread>`. The tab shows how many arrived in the last 24 hours.
- **Kept until deleted**: retention never prunes messages. Delete per message or conversation (dashboard, `dossier inbox rm`), per email address (`rm --email`) or per visitor (`rm --visitor`, and "Delete all data" on a person); deleting by email or visitor removes whole conversations.
- `dossier inbox list|show|rm` from the command line (database or admin API).
- `onInboxMessage(listener)` from `@trevor050/dossier/server` announces every stored message in-process, for alert rules.

### Team exclusion

- A site marked `team` (a staff or demo host) and a dashboard sign-in through Cloudflare Access mark the client's network as a team network for that UTC day, compared as a salted daily hash (full IPv4, IPv6 /64). Its visits and events on every site, including earlier that day, are flagged and left out of views by default (dashboard "Team" toggle, `?staff=1`). Server events can also carry `staff: true`.

### Self-hosting and auth

- **`dossier serve` is production grade**: graceful shutdown (finishes in-flight requests and notifications; a second signal exits), `/api/health` on any prefix, JSON logs off a TTY, `--trust-proxy <header>` / `DOSSIER_TRUST_PROXY` (e.g. `cf-connecting-ip`), a retention job every `DOSSIER_RETENTION_INTERVAL_MIN` minutes, `--migrate` and `--host`. Routes work under any path prefix, so a site can proxy `/a/*` to Dossier and keep `script-src 'self'`.
- **Docker**: a non-root image that runs with a read-only root filesystem, and a `docker-compose.yml` with Postgres 17. See `docs/self-host.md`.
- **Cloudflare Access**: `DOSSIER_AUTH=cloudflare-access` (or `token,cloudflare-access`) verifies `Cf-Access-Jwt-Assertion` (RS256 against the team's JWKS, issuer, audience, expiry; keys cached and refreshed on rotation), with an optional `DOSSIER_ADMIN_EMAILS` allowlist.

### Outreach attribution

- **Campaigns and sends** (migration 8): `campaigns` (name, arm, sender, segment) and `sends` (person, campaign, arm, sender mailbox, planned and actual send time, bounced, replied, Door 1, Door 2, call booked, opted out, excluded, stage, notes, towns, domains), per site. Each person's tracked link is a Dossier link whose code is the outreach token.
- `dossier outreach import <csv...> --site <id> [--campaign] [--page] [--assume-sent] [--out links.csv]` and `dossier outreach list`. Imports are idempotent (keyed by file, email, campaign and arm) and read flexible column names, `towns`, domains, stages and outcome columns. A row without a send time is planned, never counted.
- The prospect matcher (`src/outreach`) now runs on stored data: an adapter turns sessions, browser events and server events (including scanner lookups) into its events, with bots and team networks left out. Attribution on stored events matches the matcher run directly on the same events (tested). Campaign pages, own domains and the home region are site settings (`campaign_pages`, `own_domains`, `home_region`) instead of built-in values.
- Attribution rules on top of the matcher: nothing before a send credits (shown as "before outreach" context); a tracked link used after the planned time is an inferred send, kept out of denominators until `sent_at` is filled in; strict tier precedence (link > recognized browser > own-domain scan > network > town); each visit credits exactly one stored send; one token per contact.
- A browser that keeps its ids and once arrived through exactly one prospect's link counts for that prospect on later visits (0.95, with that evidence). Cookieless visitors never do.
- Dashboard: **Prospects** (lead score with its formula, match confidence with evidence, "email link opened", "maybe forwarded", visit timeline, visits not counted: ambiguous or send not confirmed), **Campaigns** (by arm, sender, sender domain, campaign or segment; ground truth and inferred column groups; small-n markers; unconfirmed-send banner; sender checks and "no thanks" clicks), **Accounts** (network organizations without consumer ISPs, mobile and hosting; target flag from `target_words`; linked prospects) and a **Hot right now** strip. New settings: `sender_check_page`, `intent_pages`, `target_words`, `conversion_events`.
- Attribution is computed per site in one pass and cached (rebuilt in the background after a minute): about 1.5 s for 300,000 events on Postgres, views under 100 ms.
- CRM sync interface (`CrmSync`): upsert sends by email, campaign and arm with stages mapped to sticky outcome columns, and push per-send analytics back (`GET ?api=send_analytics`). No connector ships yet.
- Admin API: `prospects`, `prospect`, `campaigns`, `accounts`, `account`, `hot`, `sends`, `send_analytics`, `POST outreach_import`, `POST send`. See `docs/outreach.md`.

### Links

- `dossier links add|list|rm` (`--site`), using the database or the admin API (`DOSSIER_PUBLIC_URL` + `DOSSIER_ADMIN_TOKEN`). Links can be marked `test` (badged; notifications say `[test link]`), and `rm --purge` (or "Delete with visits") also deletes the visits that came through a link.
- Notifications for visits from team networks start with `[team]`.

### Upgrade safety and hardening

- Migration 5 keeps every key a 0.3 collector upserts on (identity edges stay keyed on `(a, b, kind)`, with non-default sites' signal nodes namespaced instead; the `default` site keeps `dossier_salts`, other sites use `dossier_site_salts`), so "migrate, then deploy" is safe; a test replays every 0.3 collector write against a migrated database. The instance-wide session date indexes that retention uses are kept.
- `dossier migrate --concurrently` (also `serve --migrate --concurrently`) builds indexes with `CREATE INDEX CONCURRENTLY` and validates foreign keys outside the migration's transaction. Indexes an interrupted run left invalid are rebuilt, and the migration is only recorded once all are valid.
- A database that applied a pre-release migration 5 (0.4 development builds only) is refused with a message to recreate it.
- Composite foreign keys (`sessions (site_id, vid)`, `events (site_id, sid)`) make cross-site sessions and events impossible even when two sites race to create the same id.
- Hosts are normalized identically on both sides (punycode, default ports, trailing dot); the most specific pattern wins (exact over wildcard, longer wildcard over shorter), and the same host can belong to one site only.
- `X-Forwarded-For` is read from the right (`DOSSIER_TRUST_PROXY_HOPS`, default 1); the Compose file publishes on 127.0.0.1 only.
- Cloudflare Access keys: failed refreshes back off (up to 5 minutes), cached keys work for at most 6 hours past their TTL, then sign-in fails closed. A plain-http loopback issuer needs `DOSSIER_ALLOW_INSECURE_ACCESS_ISSUER=1` (local testing only).
- Server events: an explicit `sid` is not attached when the event predates the session by more than 30 s; a form join needs the submit on the event's page; an IP whose day's salt is gone leaves the event unattached instead of joining on page alone; network evidence only counts if it was seen at or before the event.
- Team status is decided per request (each event stores its own network hash), and staff events never count toward goals unless team traffic is included.
- Site settings never echo `notify_url` (hosts only); retention is labeled instance-wide. Health reports a database outage as `database_unreachable`, and shutdown stays within its timeout even if the pool hangs.

### Docs

- Installing from a GitHub release tarball without npm, migrating a Vercel + Neon production database with `vercel env pull`, sites, server events, team exclusion, dashboard sign-in, and a self-hosting guide. `privacy.md` explains what multi-site and team exclusion store.

### Tracker

- **Web vitals.** `vitals: true` (`data-vitals`) measures LCP, INP, CLS, FCP and TTFB with `PerformanceObserver` (no library) and sends one `web_vitals` event per page load, when the page is first hidden or closed. CLS is reported as `0` when the browser supports it and nothing shifted.
- **Errors.** `js_error` now carries the script path (without its query string), line and column. Repeats are dropped and at most five distinct errors are sent per page load. Still on by default; `errors: false` (`data-errors="false"`) turns it off.
- **404s.** `dossier.notFound()`, or `<meta name="dossier:status" content="404">` on the page (checked at start and after client-side navigations), sends `not_found` with the path and the referring host or `internal`.
- **Forms.** `forms: true` (`data-forms`) sends `form_start` (with active time before it), `form_submit` and `form_invalid` (with the field's name), named by `data-dossier-form`, `id`, `name` or `aria-label`. Field values are never read.
- **Chat widgets.** `dossier.chat({ event, from, text, fields })` counts widget events; the collector stores them as `chat_click`, `chat_ready`, `chat_open`, `chat_start`, `chat_message`, `chat_reply`, `chat_fail` (and `chat_close`, `chat_form`), which the chat funnel reads. With `chatCapture: true` (`data-chat-capture`) text and fields are also posted to `?kind=chat` for the [inbox](docs/inbox.md).
- **Link and opt-out parameters.** `linkParams` (the 0.3 `linkParam` still works) sets the link tag parameters. `optOutParams: ['isteam']` adds parameters that opt out like `?dossier=off` (`=0` opts back in), and `optOutCookie: 'team_optout'` keeps the opt-out in a first-party cookie the site's server can read and set, instead of localStorage. Parameters are stripped with `history.replaceState(null, ...)`, which keeps Next.js's router in sync.
- **Link mode no longer persists unknown tags.** In `persist: 'link'`, a tag the browser has not kept before stays in memory until the collector confirms it names a registered link (the request carries `link_pending`, the collector answers `{"link": true|false}`). A made-up `?to=` value is attributed to that visit but keeps it cookieless.
- **Sections.** Time above the first heading goes to an implicit `top` section ("Top"), and time below the content to the last section. Explicit `sections` selectors now combine with the heading fallback: an explicit section gets the time while it covers the middle of the viewport, headings get the rest. A console warning flags a selector that matches only a few small elements.
- The tracker is 23 KB (9.3 KB gzipped), up from 16 KB; vitals, forms and chat code only runs when enabled.

### Collector

- `POST ?kind=chat` accepts chat lines (validated, then dropped until the inbox lands).
- Requests with `link_pending` get `200 {"link": true|false}` (checked against the request's site's links); unregistered tags are stored as cookieless visits.

### Docs

- Next.js App Router setup (a module-level guard instead of `stop()` on unmount, the 404 meta tag), "start Dossier before other analytics", and pages for vitals, errors, 404s, forms, chat widgets and staff opt-out parameters. `privacy.md` lists what each new feature sends per mode.

### Enrichment

- Added an optional local IP-to-ASN organization table builder and lookup module. Collector integration is pending.

## 0.3.1

No migration.

- **Heading-based sections.** When the `sections` selector matches nothing on the page (most sites that do not wrap content in id'd `<section>`s), the page is split at the `h1`/`h2`/`h3` headings inside `main` (or `body`), and time goes to the section holding the reading line, 40% down the viewport. Each heading's section runs until the next heading of the same or higher level. `sections: 'headings'` (`data-sections="headings"`) forces this mode. Keys are the heading's `id` or a slug of its text; `data-dossier-ignore` excludes a heading or a whole region. Headings added after load are picked up (debounced), and offsets are cached and measured only after a resize, a DOM change or a scroll more than two seconds after the last measurement. Pages whose selector matches something behave exactly as before.
- **Section labels.** Sections can carry a `label` (the heading's text) next to their key, in summaries and in `section_view` events. The dashboard shows the label wherever it has one.
- The tracker is 16 KB (6.5 KB gzipped), up from 13 KB.

## 0.3.0

Run `npx dossier migrate` after upgrading (adds migration 4). Nothing changes for existing setups until you opt in: the default mode, IP storage and every existing option behave as before.

- **Cookieless modes.** `persist: 'none'` (`data-persist="none"`) writes nothing to cookies, localStorage or sessionStorage; ids live in memory for one page load and the collector groups page loads into visitors with a hash of a daily random salt, the site, the IP and the user agent. Sessions split after 30 minutes of inactivity, and nobody can be followed across days. `persist: 'link'` behaves like `'none'` until a link tag arrives (now or on an earlier visit in that browser), then like `'localStorage'`: anonymous for everyone, full tracking for the people you send named links to. Replay and fingerprinting never run without storage. Daily salts are stored in the new `dossier_salts` table and deleted after a day.
- **Cookieless visitors stay separate.** They write no identity edges, get no reverse DNS or third-party IP lookups, and store at most a truncated IP. The dashboard labels them "cookieless".
- **IP storage policy.** `DOSSIER_IP_STORAGE=full|truncated|none` (default `full`) controls how much of each IP is stored in visitors, sessions, session IPs and identity nodes. `truncated` keeps the IPv4 /24 or IPv6 /48 and skips reverse DNS.
- **Notifications.** `DOSSIER_NOTIFY_URL` gets a message the first time each named link is opened and when its recipient returns after `DOSSIER_NOTIFY_RETURN_HOURS` (default 6) of quiet. ntfy, Discord and Slack URLs are recognized; anything else receives JSON. Messages include the page, rough location, device and a dashboard link (`DOSSIER_PUBLIC_URL`). Each notice is claimed in the new `link_notices` table so it is sent once across instances; bots never notify; sending uses the platform's `waitUntil` (found automatically on Vercel, or passed as `context.waitUntil`) and otherwise delays the response by at most 1.5 s. `npx dossier notify-test [--return]` sends a sample.
- **Goals.** `DOSSIER_GOALS="contact_intent:Reached out,booked"` marks custom events as goals. Links, people and visits that reached one show a badge; goal events are highlighted on the timeline.
- **Settings** lists the IP storage policy, notification targets (host only) and goals.
- `npx dossier migrate` prefers a direct connection (`DOSSIER_MIGRATE_URL`, `DATABASE_URL_UNPOOLED` or `POSTGRES_URL_NON_POOLING`, as set by Neon and Vercel Postgres) over the pooled runtime URL.
- `RequestContext` accepts `waitUntil` for runtimes that provide one.
- Docs: guides for plain HTML, Astro, Vite, Next.js and `dossier serve`, a per-mode privacy table with consent guidance, notification setup, and a troubleshooting checklist.

## 0.2.1

Run `npx dossier migrate` after upgrading (adds migration 3).

- Fixed: visits that span several page loads lost data. Each page's summary overwrote the earlier pages' section times and page list, and active time was stored as the largest page's value instead of the total. Summaries are now stored per page load (`session_pages`, latest `seq` wins) and summed when read, so retries, a second pagehide or a late heartbeat can never double count. Existing summaries are carried over by the migration; data already lost by 0.2.0 on multi-page visits cannot be recovered.
- Fixed: a click that also opened an overlay (`click_target` + `open_overlay`) or followed a tracked link (`click_target` + `click_link`) counted twice in a person's clicks and showed twice in the visit timeline. They are now one action; sites that send only one of the event types count as before.
- Tracker: summaries carry `pageview_id`, `seq` and `started_at`; a click on a tracked link sends one `click_target` with the destination instead of two events; the `visit` event includes the path, so the timeline shows which page each page load started on.

## 0.2.0

A rewrite. See [docs/migrating-from-0.1.md](docs/migrating-from-0.1.md) for the upgrade steps.

- Named links: create one per recipient, see whether and how they opened it.
- New dashboard (people, person, visit timeline with replay, map, content, bots, settings), usable on phones.
- Two Vercel Functions instead of a dozen; Web-standard handlers that also run on plain Node (`dossier serve`).
- `dossier` CLI: `init`, `migrate`, `demo`, `serve`, `prune`, `token`.
- Demo mode on an embedded Postgres, no setup needed.
- Explicit, versioned migrations instead of creating tables at runtime.
- Tracker: real active-time measurement, section dwell, `enter()`/`leave()`, drop-in `<script>` tag, no runtime dependencies.
- Privacy: GPC/DNT honored by default, `?dossier=off` opt-out, fingerprinting off by default, replay retention, visitor deletion.
- Security: HttpOnly session cookie instead of a token in localStorage, constant-time comparison, CSP, payload limits, rate limits, per-session caps, no CDN scripts.
- Identity: path confidence multiplies instead of accumulating; IP-only matches no longer group people.
- Removed: the Discord reporter, per-route admin handlers, `client/config` and `client/telemetry` entry points.

## 0.1.0

- Initial open-source release.
