# Dossier

Self-hosted, first-party website analytics with a lightweight outreach CRM.

Dossier answers questions that aggregate analytics tools don't: which organization visited, whether it was a real person, what they read, and what to do next about it. It runs on your own server and Postgres database, and nothing leaves your infrastructure unless you turn on an integration.

Dossier grows by being carved against real sites one at a time and generalized back as opt-in modules, so each site gets what it needs and none of what it doesn't, and so a site owner's coding agent can install and tailor it unaided. The direction and the rules every version keeps are in [docs/design/thesis.md](docs/design/thesis.md).

## What it does

- **Site analytics.** Visits, pages, sources, conversions, sections read, Web Vitals, errors and 404s, with a comparison against the previous period. Visits are grouped into stories per person or organization, not only counted.
- **Visit quality.** Every visit gets a tier (bot, automated, datacenter, email scanner, foreign, no signal, bounced, light, engaged, converted) with the evidence behind it. Views default to likely humans. Network intelligence classifies hosting, VPN and cloud networks from public, refreshable lists.
- **Inbox.** Form submissions and chat transcripts posted by your backend (or captured by the tracker), joined to the visit that produced them, with delivery status.
- **Outreach tracking.** Waves of emails, per-recipient link codes (`?o=<code>`), prospects, and attribution of later visits to the prospect they most likely came from. Ground truth (sent, replied, call booked) is kept separate from inferred numbers (visits, matches).
- **CRM.** Prospect state (stage, next step, who you are waiting on) with an append-only event history, written through the CLI or the admin API. An optional Attio integration can import and sync lists.
- **Today.** A ranked task list: replies to answer, inbox messages, prospects who came back, sends that are due, pages worth fixing. Task state is shared by the team.
- **Alerts.** Per-site rules for new messages, prospect visits and target organizations, delivered to Discord, ntfy or a webhook, with shadow mode for trying rules safely.
- **Deploy tracking.** Record production deploys and see whether a change helped the pages it touched.
- **Several sites per instance**, each with its own hosts, settings, data and server key.

The dashboard is a React app served at the admin path (`/api/admin`). The previous dashboard remains available at `?ui=classic`.

## Install with an agent

Point your coding agent at the skill that ships in the package:

```text
Install Dossier on this site. Follow node_modules/@trevor050/dossier/skills/dossier/SKILL.md
(or https://github.com/trevor050/dossier/blob/main/skills/dossier/SKILL.md before installing).
```

The skill is a decision procedure: it picks a preset (`personal`, `business` or `product`) from your stack, maps your forms, backend events and product numbers to Dossier's config, and ends with `dossier doctor` and `dossier verify` passing. Every command it runs takes `--json` and answers with one JSON object, a stable exit code (0 ok, 1 failed, 2 invalid input, 3 environment not ready) and, on failure, a `fix`. Config files are checked offline against published JSON Schemas in `schemas/` (`dossier validate`), with the same rules the server applies. `llms.txt` indexes the docs; [docs/recipes/](docs/recipes/) has one complete install per preset.

By hand, the same path is:

```bash
npx dossier init --preset business --site my-site --host www.example.com
npx dossier migrate && npx dossier site apply --file dossier/site.json
npx dossier doctor --site my-site && npx dossier verify --site my-site
```

## Quickstart with Docker Compose

```bash
git clone https://github.com/trevor050/dossier && cd dossier
export DOSSIER_ADMIN_TOKEN=$(openssl rand -base64 24)
export POSTGRES_PASSWORD=$(openssl rand -hex 16)
docker compose up -d
```

This starts Postgres 17 and Dossier, applies migrations, and listens on `127.0.0.1:8787`. Open `http://localhost:8787/api/admin` and sign in with the admin token. Put a reverse proxy or a tunnel in front of it to reach it from your sites; behind Cloudflare, add `--trust-proxy cf-connecting-ip` to the command in `docker-compose.yml`.

Register the site the tracker will run on:

```bash
docker compose run --rm dossier site add my-site --name "My Site" --hosts www.example.com
```

To try it with sample data and no database:

```bash
npm install
npm run demo        # http://localhost:8787/api/admin, sample site at http://localhost:8787/
```

Other ways to run it (plain Node with `npx dossier serve`, Vercel functions, Cloudflare Tunnel and Access) are covered in [docs/self-host.md](docs/self-host.md) and [docs/setup.md](docs/setup.md).

## Presets

A preset sets up a site for one common shape in a single setting: which modules it uses, privacy defaults, dashboard and tracker options.

| Preset | For | Modules |
| --- | --- | --- |
| `personal` | A personal site: named links you send to people, heading sections, notifications | none |
| `business` | A business site: cookieless analytics, inbox, outreach and CRM, alerts | `outreach`, `inbox`, `alerts` |
| `product` | A product with a backend: relay collection, embedded dashboard, metrics and boards | `relay`, `embed`, `metrics` |
| `analytics` | Visit analytics only | none |

```bash
dossier site set my-site preset=personal
dossier site set my-site 'modules={"replay":true}'   # override one module
dossier presets personal --json                        # settings, dashboard flags and install snippet
```

A module that is off is invisible: no tab, no tracker bytes, no queries, and its routes answer 404. Sites without a preset behave exactly as in 0.5.1. See [docs/presets.md](docs/presets.md).

## Analytics dashboard

Set `DOSSIER_DASHBOARD_PRESET=analytics` to open a traffic report with Inbox and Outreach off. The original `full` preset remains the default. Override either module with `DOSSIER_DASHBOARD_INBOX` or `DOSSIER_DASHBOARD_OUTREACH` (`true` or `false`). These switches change navigation and presentation only. They do not change collection or API permissions.

For an embedded dashboard, pass the defaults to the admin handler. Explicit options take precedence over environment flags. Site settings override default labels and time zone.

```ts
import { createAdminHandler } from '@trevor050/dossier/server';

export const admin = createAdminHandler({
  dashboard: {
    preset: 'analytics',
    name: 'Example journal',
    defaultRange: '30d',
    timezone: 'Europe/London',
    actions: ['article_opened', 'subscribed'],
    labels: { 'event:article_opened': 'Article opened' },
    subjects: { article_opened: { atlas: 'An atlas of tides' } },
  },
});
```

Send `track('article_opened', { subject: 'atlas' })` from the tracker. Use stable public codes. The report splits an action on a page by subject only when all its codes have configured titles. Omit `actions` to discover custom events automatically. An empty array hides them from the report. Choose `today`, `7d`, `30d`, `90d` or `all` for the initial range.

Use **All traffic** to narrow Overview, Audience and Engagement by source, campaign, location, network or device. Select a chart point, row or hour to inspect the visits behind it. Hours use the site time zone. The previous period ends at the same local time and appears only when tracking covers it. People counts are estimates based on distinct visitor IDs. Network names indicate where traffic came from and do not establish an employer. The filtered visits list explains exclusions.

## Add the tracker

Serve the collector from your own domain (proxy a path to Dossier) and add:

```html
<script defer src="/api/collect" data-persist="none"></script>
```

Or from a bundled app:

```ts
import { initDossier } from '@trevor050/dossier/client';

export const dossier = initDossier({ persist: 'none' });
dossier.track('contact_submitted', { form: 'contact' });
```

Useful attributes and options: `data-persist` (`none`, `link` or `localStorage`), `data-link-params` (for example `o` for outreach codes), `data-vitals`, `data-errors`, `data-forms`, `data-opt-out-params`. The full list is in [docs/setup.md](docs/setup.md#client-options).

Backends post server-side events and inbox messages with the site's server key (`dossier site key my-site`):

```bash
curl -X POST "https://dossier.example.com/api/collect?kind=server" \
  -H "Authorization: Bearer $DOSSIER_SERVER_KEY" -H 'Content-Type: application/json' \
  --data '{"events":[{"name":"contact_submitted","page":"/contact"}]}'
```

See [docs/inbox.md](docs/inbox.md) for `?kind=message` (forms and chats).

## Metrics and boards

Optional per site: backends can push aggregate numbers (signups, API latency, spend), dated signals (deploys) and conditions that open and resolve (incidents, cost guards) with the same server key, and the dashboard shows them on boards next to the analytics. Sites that do not define metrics see no change.

```bash
npx dossier metrics define --site my-site --file metrics.json
npx dossier boards set --site my-site --file boards.json
curl -X POST "https://dossier.example.com/api/collect?kind=metrics" \
  -H "Authorization: Bearer $DOSSIER_SERVER_KEY" -H 'Content-Type: application/json' \
  --data '{"mode":"set","points":[{"metric":"errors","at":"2026-12-13T15:00:00Z","value":42,"dims":{"route":"sync"}}]}'
```

Configuration files are versioned and validated strictly. Values are exact decimals; each producer `source` owns its share of a cell; `add` batches carry an `Idempotency-Key`; buckets without data stay gaps instead of zeros. Figures can be protected by a minimum number of contributors, and alert rules can fire on thresholds, on producers that went silent and on signals. See [docs/metrics.md](docs/metrics.md) and [examples/metrics](examples/metrics).

## Configuration

Environment variables configure the instance; per-site settings (`dossier site set <site> key=value`) override them for one site.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres connection string (required). |
| `DOSSIER_ADMIN_TOKEN` | Dashboard and admin API token, 16+ characters. `npx dossier token` makes one. |
| `DOSSIER_AUTH` | `token` (default) or `cloudflare-access`, with `DOSSIER_CF_TEAM_DOMAIN`, `DOSSIER_CF_AUD` and optionally `DOSSIER_ADMIN_EMAILS`. |
| `DOSSIER_ALLOWED_HOSTS` | Hosts of the `default` site. Other sites keep their hosts in the sites table. |
| `DOSSIER_DEFAULT_SITE` | Site the dashboard opens on. |
| `DOSSIER_TRUST_PROXY` | Header that carries the client IP behind your proxy (for example `cf-connecting-ip`). |
| `DOSSIER_IP_STORAGE` | `full`, `truncated` or `none`. |
| `DOSSIER_GOALS` | Events that count as conversions, `event:Label,...`. |
| `DOSSIER_PUBLIC_URL` | Public dashboard URL, used in notifications. |
| `DOSSIER_NOTIFY_URL` | ntfy, Discord, Slack or webhook URL for link notifications. |
| `DOSSIER_ALERTS` | `on`, `shadow` or `off` for alert rules. Channel URLs and tokens come from `DOSSIER_ALERT_*` variables. |
| `DOSSIER_ASN_DATA` | Path to the local ASN table built by `dossier enrich build-asn`. |
| `IPINFO_TOKEN` | Optional IPinfo enrichment. |
| `ATTIO_API_KEY`, `DOSSIER_ATTIO` | Optional Attio integration; `DOSSIER_ATTIO=off` disables it in a process. |

Common site settings:

| Setting | Purpose |
| --- | --- |
| `timezone` | Day boundaries and "today" for the site. |
| `goals`, `funnels`, `page_groups`, `labels` | What counts as a conversion, funnel steps, page grouping and display labels. |
| `brand_logo`, `brand_accent` | Logo and accent color in the dashboard. |
| `team_members`, `task_owners`, `team_emails` | The team, which teammate owns each task kind, and email-to-teammate mapping. |
| `target_segments`, `target_words`, `home_countries` | Which visiting organizations count as target buyers. |
| `link_params`, `campaign_pages`, `own_domains`, `home_region`, `non_cold_arms` | Outreach attribution. See [docs/outreach.md](docs/outreach.md). |
| `staff_hosts` | Hosts only your team opens; networks that open them are treated as team traffic. |
| `chat_capture` | Accept chat lines captured by the tracker. |

Every variable and setting is documented in [docs/setup.md](docs/setup.md).

## CRM from the command line and API

Prospect state is written with JSON on stdin (or `--file`) and recorded in an append-only history:

```bash
echo '{"email":"pat@example.com","wave":"Wave 1","name":"Pat Example","org":"Example Org","stage":"Sent","sent_at":"2026-12-11T15:00:00Z"}' \
  | npx dossier crm upsert --site my-site --actor me
echo '{"email":"pat@example.com","wave":"Wave 1","stage":"Replied","next_step":"Send proposal","waiting_on":"Us"}' \
  | npx dossier crm set --site my-site --actor me
echo '{"email":"pat@example.com","wave":"Wave 1","text":"Proposal sent."}' \
  | npx dossier crm note --site my-site --actor me
```

The same bodies can be posted to the admin API (`POST /api/admin?site=my-site&api=prospect.upsert|prospect.set|prospect.note`) with the admin token or a Cloudflare Access session. Outreach manifests are imported with `dossier outreach import`. Attio lists can be imported, synced and diffed with `dossier crm import-attio-snapshot`, `crm sync attio` and `crm diff-attio`. See [docs/outreach.md](docs/outreach.md).

Other commands: `site`, `links`, `inbox`, `outreach`, `deploys`, `networks`, `alerts`, `metrics`, `signals`, `boards`, `import`, `migrate`, `prune`. Run `npx dossier --help`.

## Privacy

Dossier is first-party: the tracker is served from your domain, data goes to your database, and third parties are contacted only for integrations you enable (IP enrichment, notifications, Attio).

- **Cookieless by choice.** With `persist: 'none'` nothing is written to the visitor's device; visits are grouped by a salted daily hash whose salt is deleted after a day. `persist: 'link'` stores an id only for visitors who arrived through a link you sent. Full tracking (`localStorage`) is available for sites that want it.
- **IP addresses** can be stored in full, truncated (`/24`, `/48`) or not at all. Cookieless visits are always stored truncated at most.
- **Global Privacy Control and Do Not Track** are honored by default. `?dossier=off` opts a browser out.
- **Retention** is configurable per site, and a person or organization can be deleted with everything derived from it.
- Outreach attribution is inference, labeled with its confidence and evidence. It is not identification.

You are the operator: disclosure and compliance with the rules that apply to you are your responsibility. What each mode stores is listed in [docs/privacy.md](docs/privacy.md).

## Development

```bash
npm install
npm run build        # tracker, dashboards, TypeScript
npm test             # vitest; integration tests run against PGlite
npm run typecheck
npm run demo
```

The React dashboard lives in `ui/` (its own package; `npm run dev:fixtures` there serves synthetic data). Set `DOSSIER_TEST_PG` to also run the Postgres-specific tests against a real database. Migrations are append-only.

## License

MIT
