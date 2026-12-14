# Dossier

Self-hosted, first-party web analytics on your own Postgres, with opt-in modules, presets, and privacy modes enforced on the server.

Dossier runs on your own infrastructure and stores nothing with third parties unless you turn on an integration. Start with a single preset for your kind of site: every capability you do not enable stays invisible (no tab, no extra tracker bytes, no hot-path queries, and 404 on its routes). Your coding agent can install, configure and verify it end to end from the shipped skill, JSON Schemas and `--json` CLI.

| Preset | Fits | Privacy defaults | Modules enabled |
| --- | --- | --- | --- |
| `personal` | Personal or portfolio site sending named links (`?to=<tag>`) | `persist=link` (cookieless until a registered link is opened) | none |
| `business` | Company site with forms, chat, leads or outreach | `persist=none`, `ip_storage=truncated` | `outreach`, `inbox`, `alerts` |
| `product` | Product with a backend and signed-in users on the same origin | `ingest=relay`, `persist=none`, `ip_storage=none` | `relay`, `embed`, `metrics` |
| `analytics` | Visit analytics only | Instance defaults | none |

Every site gets core visit analytics: pages, sources, conversions, heading or explicit section dwell, Web Vitals, script errors, 404s, deploy markers, visit quality classification (likely humans by default), previous-period comparisons, and multi-site isolation in one instance.

Dossier grows by carving general mechanisms against real sites and keeping domain knowledge in each site's configuration. See [docs/design/thesis.md](docs/design/thesis.md).

## Presets

A preset applies a bundle of modules, site-setting defaults, dashboard flags and a starter tracker snippet in one setting:

```bash
npx dossier init --preset business --site my-site --host www.example.com --json
npx dossier presets                  # compare all presets
npx dossier presets product --json   # settings, dashboard flags and snippet
```

Every part stays overridable. Stored site settings win over preset defaults, `modules` switches individual modules on or off (`dossier site set my-site 'modules={"replay":true,"alerts":false}'`), and `relay` always follows `ingest=relay|browser`. Sites with neither `preset` nor `modules` keep 0.5.1 behavior when upgrading. See [docs/presets.md](docs/presets.md).

## Privacy modes

The operator picks the privacy mode per site, and the collector enforces it regardless of what a browser or integration sends:

- **Cookieless (`persist=none`).** Nothing is written to cookies, localStorage or sessionStorage (except an explicit opt-out). Visits are grouped by a daily salted hash (`cl_`/`cs_`); an active session can continue across UTC midnight for up to 30 minutes while yesterday's salt exists, and salts older than yesterday are deleted. IPs are stored at most truncated (`/24`, `/48`) or not at all (`ip_storage=none`). No identity graph, reverse DNS or third-party IP lookups.
- **Named links (`persist=link`).** Anonymous visitors are handled identically to `persist=none`. Only visitors who arrive through a link registered on the site (`?to=<tag>`) keep an identifier in the browser so you can see when they return.
- **Tracked (`persist=localStorage` or `cookie`).** Persistent first-party identifiers across days, with optional session replay and fingerprinting.
- **Relay (`ingest=relay`).** The browser posts only to your own backend (`initDossier({ transport })`), which drops signed-in traffic and forwards eligible public-page visits with `@trevor050/dossier/relay` using a host-owned daily salt. Raw IPs and prefixes are never stored by Dossier; browser collection, replay, fingerprinting and chat capture are refused at the collector. Path allow/deny rules are enforced on every ingest kind.
- **Aggregate metrics (`metrics` module).** Backends push bucketed numbers and host-authored signals with no visitor rows. Counts of people can require a minimum contributor threshold (`k`) with complementary suppression within each response (see [docs/metrics.md](docs/metrics.md) for the threat model).

Global Privacy Control (`Sec-GPC`) and Do Not Track (`DNT`) are honored by default for analytics and replay (at the tracker and the collector). `?dossier=off` opts any browser out. Error messages are scrubbed for emails, tokens, IP literals and URL parameters before storage. Retention is configurable per instance, and any person, email address or conversation can be deleted completely.

You are the operator: disclosure and compliance with the rules that apply to you are your responsibility. Exact storage per mode is documented in [docs/privacy.md](docs/privacy.md).

## Modules

Every module is opt-in per site. When a module is off, its dashboard tabs are hidden, its admin and ingest routes answer `404`, hot-path analytics queries never touch its tables, and optional tracker features (`forms`, `vitals`, `errors`, `chat`) load as lazy chunks only when enabled.

| Module | What it does | Turn it on | When it is off |
| --- | --- | --- | --- |
| `relay` | Collects public-page visits through your backend (`@trevor050/dossier/relay`) with host-owned salts and path allow/deny rules. | `preset=product` or `ingest=relay` | Standard browser collection. |
| `embed` | Issues site-scoped `dsr_` read tokens so `@trevor050/dossier/embed` can mount Dossier's analytics inside another app in a shadow root. | `preset=product` or `modules={"embed":true}` | Read-token requests answer 404. |
| `metrics` | Ingests backend aggregate metrics (`?kind=metrics`) and signals (`?kind=signals`), renders custom boards next to analytics, and adds metric/signal alert triggers. | `preset=product` or `modules={"metrics":true}` | Ingest, read routes and CLI define/set refuse or 404; no Boards tab; board code is never downloaded; no metric queries. |
| `inbox` | Stores delivered form submissions (`?kind=message`) and optional browser chat lines (`?kind=chat`), joined to the visit that produced them, with delivery status. | `preset=business` or `modules={"inbox":true}` | No Inbox tab; inbox routes and both ingest kinds answer 404. |
| `outreach` | Tracks outreach waves, per-recipient links, prospect attribution (ground truth separate from inferred matches), native append-only CRM, Today tasks and optional Attio sync. | `preset=business` or `modules={"outreach":true}` | Outreach tabs hidden (Today too when `inbox` is off); routes 404; site analytics skips outreach tables. |
| `alerts` | Evaluates per-site rules for inbox, prospect, target-organization, metric and signal moments, with dedupe, throttle, shadow mode and Discord/ntfy/webhook delivery. | `preset=business` or `modules={"alerts":true}` | Rules are never evaluated; alert routes answer 404. |
| `replay` | Captures masked session replays (`?kind=replay`) with an on-demand recorder chunk (tracked visitors only). | `modules={"replay":true}` | Replay ingest, recorder asset and replay routes answer 404; session queries skip replay lookups. |

Tracker size is budgeted in CI (`npm run size`): a first page load fetches about 8.8 KB gzipped for `personal`/`analytics`, 9.8 KB for `product`, and 10.2 KB for `business`.

## Install with an agent

Hand the shipped skill to your coding agent:

```text
Install Dossier on this site. Follow node_modules/@trevor050/dossier/skills/dossier/SKILL.md
(or https://github.com/trevor050/dossier/blob/main/skills/dossier/SKILL.md before installing).
```

The skill is a step-by-step decision procedure: inspect the stack, pick a preset and hosting, map forms, server events and product metrics into config, validate offline against the JSON Schemas in `schemas/`, apply, deploy, and prove the install with `dossier doctor` and `dossier verify`.

The agent-facing CLI commands (`init`, `migrate`, `validate`, `schema`, `site`, `doctor`, `verify`, `retention`) are non-interactive, idempotent, accept `--json`, and return stable exit codes (`0` ok, `1` failed, `2` invalid input, `3` environment not ready) with a `fix` field on failure. `llms.txt` indexes the docs, and [docs/recipes/](docs/recipes/) has a complete walkthrough for each preset.

By hand, the same path is:

```bash
npm install https://github.com/trevor050/dossier/releases/download/v0.6.1/trevor050-dossier-0.6.1.tgz
npx dossier init --preset business --site my-site --host www.example.com
npx dossier validate dossier/*.json
npx dossier migrate && npx dossier site apply --file dossier/site.json
npx dossier doctor --site my-site && npx dossier verify --site my-site
```

## Self-hosting

Dossier runs anywhere Node 20.19+ and Postgres 14+ run. The React dashboard is served at `/api/admin` (the previous dashboard remains at `?ui=classic`).

### Local trial (no Postgres)

Try the dashboard on synthetic data (including a metrics site at `?site=quillmark`):

```bash
npm install
npm run demo        # http://localhost:8787/api/admin, sample site at http://localhost:8787/
```

Or run every CLI command and `dossier serve` against an embedded local database with `DATABASE_URL=pglite:./.dossier/db` (one process at a time).

### Docker Compose

```bash
git clone https://github.com/trevor050/dossier && cd dossier
export DOSSIER_ADMIN_TOKEN=$(openssl rand -base64 24)
export POSTGRES_PASSWORD=$(openssl rand -hex 16)
docker compose up -d
```

Starts Postgres 17 and Dossier (`serve --migrate`) on `127.0.0.1:8787`. Put a reverse proxy or Cloudflare Tunnel in front of it; behind Cloudflare, add `--trust-proxy cf-connecting-ip`. Register a site with `docker compose run --rm dossier site add my-site --name "My Site" --hosts www.example.com`.

### Other deployments

- **Plain Node**: `npx dossier migrate && npx dossier serve --port 8787 --trust-proxy x-forwarded-for`.
- **Vercel + Neon**: `npx dossier init --preset personal --site my-site --host www.example.com --vercel` adds `api/collect.ts` and `api/admin.ts`.
- **Isolated relay instance (Cloud Run + Cloud SQL)**: deploy the `Dockerfile` with `--no-allow-unauthenticated` so only your host backend invokes Dossier (Google ID token in `Authorization`, site key in `X-Dossier-Key`).

See [docs/self-host.md](docs/self-host.md) and [docs/setup.md](docs/setup.md).

## Add the tracker and backend calls

Serve the collector from your own domain (or proxy a path to Dossier) and add the snippet printed by `npx dossier site show <site> --json`:

```html
<script defer src="/api/collect" data-persist="none"></script>
```

Or from a bundled app:

```ts
import { initDossier } from '@trevor050/dossier/client';

export const dossier = initDossier({ persist: 'none' });
dossier.track('contact_submitted', { form: 'contact' });
```

Backends authenticate with the site's server key (`npx dossier site key my-site`) in `Authorization: Bearer <key>` or `X-Dossier-Key`:

- `?kind=server`: server-side events (`contact_submitted`, payments, bookings), joined to the visitor's session when possible.
- `?kind=message`: delivered form submissions and chat lines for the [inbox](docs/inbox.md).
- `?kind=relay`: cookieless public-page visits forwarded through `@trevor050/dossier/relay` ([docs/relay.md](docs/relay.md)).
- `?kind=metrics` and `?kind=signals`: aggregate metrics and timeline signals for [boards](docs/metrics.md).

## Configuration

Environment variables configure the instance; per-site settings (`dossier site set <site> key=value` or `dossier site apply --file dossier/site.json`) override them per site.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string (or `pglite:<dir>` locally). |
| `DOSSIER_ADMIN_TOKEN` | Dashboard and admin API token, 16+ characters (`npx dossier token`). |
| `DOSSIER_AUTH` | `token` (default) or `cloudflare-access`, with `DOSSIER_CF_TEAM_DOMAIN`, `DOSSIER_CF_AUD` and optional `DOSSIER_ADMIN_EMAILS`. |
| `DOSSIER_ALLOWED_HOSTS` | Hosts of the `default` site. Other sites keep their hosts in the database. |
| `DOSSIER_DEFAULT_SITE` | Site the dashboard opens on. |
| `DOSSIER_TRUST_PROXY` | Header carrying the client IP behind your proxy (for example `cf-connecting-ip`). |
| `DOSSIER_IP_STORAGE` | `full`, `truncated` or `none`. |
| `DOSSIER_PUBLIC_URL` | Public dashboard URL, used in notifications and `doctor`. |
| `DOSSIER_NOTIFY_URL` | ntfy, Discord, Slack or webhook URL for named-link notifications. |
| `DOSSIER_ALERTS` | `on`, `shadow` or `off` for alert rules (`DOSSIER_ALERT_*` holds channel URLs/tokens). |
| `DOSSIER_ASN_DATA` | Path to the local ASN table built by `dossier enrich build-asn`. |
| `IPINFO_TOKEN`, `ATTIO_API_KEY` | Optional third-party integrations (`DOSSIER_ATTIO=off` disables Attio per process). |

Common site settings: `preset`, `modules`, `ingest`, `persist`, `ip_storage`, `respect_privacy_signals`, `paths`, `timezone`, `goals`, `funnels`, `page_groups`, `labels`, `brand_logo`, `brand_accent`, `staff_hosts`, `chat_capture`. Full reference in [docs/setup.md](docs/setup.md) and `npx dossier schema site-settings`.

## Docs

- **Start here**: [Agent skill](skills/dossier/SKILL.md) · [llms.txt](llms.txt) · [Presets and modules](docs/presets.md) · [Privacy](docs/privacy.md)
- **Recipes**: [Personal site](docs/recipes/personal-site.md) · [Business site](docs/recipes/business-site.md) · [Product with a backend](docs/recipes/product.md)
- **Modules**: [Relay sites](docs/relay.md) · [Embedding](docs/embed.md) · [Metrics, signals and boards](docs/metrics.md) · [Inbox](docs/inbox.md) · [Alerts](docs/alerts.md) · [Outreach and CRM](docs/outreach.md)
- **Operations and reference**: [Setup and tracker options](docs/setup.md) · [Self-hosting](docs/self-host.md) · [Identity graph](docs/identity.md) · [Network sources](docs/network-sources.md) · [JSON Schemas](schemas/)
- **Design**: [Thesis](docs/design/thesis.md) · [Carving process](docs/design/carving.md)

## Development

```bash
npm install
npm run build        # tracker, dashboards, embed, TypeScript, JSON Schemas
npm test             # vitest (PGlite integration + consumer contract tests)
npm run typecheck
npm run size         # per-preset tracker size budgets
npm run demo
```

The React dashboard and embed kit live in `ui/` (separate package; `npm run dev:fixtures` serves synthetic data). Set `DOSSIER_TEST_PG` to also run the Postgres-specific tests against a real database. Migrations are append-only.

## License

MIT
