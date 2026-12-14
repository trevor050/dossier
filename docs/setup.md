# Setup and configuration

The short version is in the [README](../README.md). This page has a guide per platform, every option, and what to check when something does not show up.

- [Installing](#installing)
- [Database](#database)
- [Vercel: plain HTML](#vercel-plain-html)
- [Vercel: Astro (static)](#vercel-astro-static)
- [Vercel: Vite and other single-page apps](#vercel-vite-and-other-single-page-apps)
- [Vercel: Next.js](#vercel-nextjs)
- [Anywhere else: `dossier serve` and Docker](#anywhere-else-dossier-serve-and-docker)
- [Sites](#sites)
- [Server events](#server-events)
- [Team exclusion](#team-exclusion)
- [Dashboard sign-in](#dashboard-sign-in)
- [Links from the command line](#links-from-the-command-line)
- [Privacy modes](#privacy-modes)
- [Notifications](#notifications)
- [Goals](#goals)
- [Environment variables](#environment-variables)
- [The script tag](#the-script-tag)
- [Client options](#client-options)
- [Sections](#sections)
- [Web vitals, errors and 404s](#web-vitals-errors-and-404s)
- [Forms](#forms)
- [Chat widgets](#chat-widgets)
- [Inbox: form submissions and chats](inbox.md)
- [Staff and opt-out parameters](#staff-and-opt-out-parameters)
- [Limits and abuse handling](#limits-and-abuse-handling)
- [Troubleshooting](#troubleshooting)

## Installing

```bash
npm install @trevor050/dossier
```

Until the package is published to npm, install a release tarball from GitHub instead. Each release has the `npm pack` output attached:

```bash
npm install https://github.com/trevor050/dossier/releases/download/v0.6.0/trevor050-dossier-0.6.0.tgz
```

npm records the URL in `package.json` and the lockfile, so deploys (Vercel included) install the same file. To upgrade, install the next release's URL. Installing straight from the repository (`npm install github:trevor050/dossier#v0.6.0`) also works but builds the package during install, which needs its dev dependencies and takes longer.

## Database

Dossier needs Postgres 14 or newer (CI tests 16). The tables are created by `npx dossier migrate`; run it once after installing and again after every upgrade. It only applies what is new, and the collector refuses to store anything until it has run.

### Neon through the Vercel Marketplace (the zero-friction path)

```bash
vercel integration add neon      # creates a free Neon database and links it to the project
vercel env pull .env             # copies the connection strings into a local .env
npx dossier migrate
```

The integration sets `DATABASE_URL` (pooled) for the runtime and `DATABASE_URL_UNPOOLED` / `POSTGRES_URL_NON_POOLING` (direct) as well. Dossier uses the pooled URL at runtime and `npx dossier migrate` prefers the direct one, so there is nothing to choose. If your provider names them differently, set `DOSSIER_MIGRATE_URL` to the direct connection.

**Migrating production after an upgrade.** `vercel env pull` writes the development environment by default, and `dossier migrate` reads `.env` and `.env.local`. To migrate the production database without overwriting your local files, pull production into a temporary file and export it for one command:

```bash
vercel env pull /tmp/dossier-prod.env --environment=production --yes
( set -a; . /tmp/dossier-prod.env; set +a; npx dossier migrate )
rm /tmp/dossier-prod.env
```

**Order: migrate first, then deploy.** The new version refuses to store anything until the schema matches (the collector answers 503 and the dashboard shows a "run migrate" message), while the old version keeps working on the migrated schema: migrations only add tables, columns, indexes and constraints the old version's writes already satisfy, and keep every key it upserts on. This is tested by replaying every 0.3 collector write against a migrated database.

Migrations build their indexes inside one transaction, which is fine for small sites. On large tables that must keep taking writes, run `npx dossier migrate --concurrently` instead: it adds columns in a short transaction, then builds each index with `CREATE INDEX CONCURRENTLY` and validates constraints without blocking writes. If it is interrupted, run it again: indexes an interrupted concurrent build left invalid are rebuilt in place, and the migration is only recorded once every index is valid.

### Any other Postgres

Set `DATABASE_URL` in the deployment and in a local `.env`, then `npx dossier migrate`.

- On serverless, use your provider's **pooled** connection string for `DATABASE_URL`. Dossier keeps at most 3 connections per function instance (`DOSSIER_DB_POOL_MAX`).
- TLS certificates are verified. If your provider uses a certificate Node doesn't trust and you accept that risk, set `DOSSIER_DB_SSL=no-verify`.
- Upgrading from Dossier 0.1? `npx dossier migrate` adopts the existing tables in place. See [migrating-from-0.1.md](migrating-from-0.1.md).

## Vercel: plain HTML

```bash
npm install @trevor050/dossier     # or github:trevor050/dossier until it's on npm
npx dossier init                   # writes api/collect.ts and api/admin.ts
```

The two files are one-line re-exports, and Vercel turns each file in a root `api/` directory into a function:

```ts
// api/collect.ts
export { default } from '@trevor050/dossier/vercel/collect';
```

```ts
// api/admin.ts
export { default } from '@trevor050/dossier/vercel/admin';
```

Add the tracker to every page, before `</body>`:

```html
<script defer src="/api/collect" data-persist="link"></script>
```

Set `DATABASE_URL` and `DOSSIER_ADMIN_TOKEN` (16+ characters; `npx dossier token` prints one) in the project, run `npx dossier migrate`, deploy, and open `/api/admin`. No rewrites are needed: the dashboard talks to its API through query strings on `/api/admin`, and replay chunks go to `/api/collect?kind=replay`.

Dossier is an ES module. If the function fails at runtime with an ESM or `require()` error, add `"type": "module"` to your `package.json`.

## Vercel: Astro (static)

A static Astro site (no `@astrojs/vercel` adapter, `output: 'static'`) deploys the root `api/` directory as functions next to the pages, so the steps are the same as for plain HTML: `npx dossier init`, environment variables, `npx dossier migrate`. Keep `framework: "astro"` in `vercel.json` if you have one. The adapter is not needed; with it the `api/` functions are still built.

Load the tracker from a bundled script so it ships with your pages. Make one module and import it from your base layout:

```ts
// src/scripts/dossier.ts
import { initDossier } from '@trevor050/dossier/client';

export const dossier = initDossier({
  persist: 'link',               // anonymous for everyone, full tracking for named links
  ignore: import.meta.env.DEV,   // no tracking while you run `astro dev`
});
```

```astro
---
// src/layouts/Base.astro
---
<html lang="en">
  <body>
    <slot />
    <script>
      import '../scripts/dossier';
    </script>
  </body>
</html>
```

Astro bundles and deduplicates `<script>` modules, so the tracker starts once per page. Send custom events from any other script by importing the same handle:

```ts
import { dossier } from '../scripts/dossier';

document.querySelector('a[href^="mailto:"]')?.addEventListener('click', () => dossier.track('contact_intent', { kind: 'email' }));
```

With Astro's client router (`<ClientRouter />`) navigations are `pushState` calls. Since 0.4 each navigation to another path starts a new page view: the tracker reports the outgoing page's engaged time, scroll and sections, then measures the next page from zero, so client-routed pages get the same per-page numbers as full page loads. A change of query string or hash alone stays in the same page view. Without a client router, every page is a fresh load and gets its own summary; either way the collector adds them together for the visit.

Two things to check on Astro projects:

- **Trailing slashes.** With `trailingSlash: false` (in `vercel.json` or the Astro config), Vercel answers `/api/collect/` with a 308 redirect to `/api/collect`. Keep the endpoint exactly `/api/collect`, which is the default.
- **A Content Security Policy** must allow `script-src 'self'` and `connect-src 'self'` (the tracker, its lazy chunks and its posts are all same-origin).

## Vercel: Vite and other single-page apps

Vite, Create React App, SvelteKit with the static adapter and similar static builds work like plain HTML: `npx dossier init` for the `api/` functions, then start the tracker from your entry file:

```ts
// src/main.ts
import { initDossier } from '@trevor050/dossier/client';

export const dossier = initDossier({ persist: 'link', ignore: import.meta.env.DEV });
```

Client-side route changes are recorded automatically (`pushState`, `popstate`).

## Vercel: Next.js

Next.js does not use the root `api/` directory; it has its own route handlers. Create two of them instead of running `dossier init`:

```ts
// app/api/collect/route.ts
import { createCollectHandler } from '@trevor050/dossier/server';

const collect = createCollectHandler();
export const runtime = 'nodejs';
export const GET = (req: Request) => collect(req);
export { GET as HEAD, GET as POST, GET as OPTIONS };
```

```ts
// app/api/admin/route.ts
import { createAdminHandler } from '@trevor050/dossier/server';

const admin = createAdminHandler();
export const runtime = 'nodejs';
export const GET = (req: Request) => admin(req);
export { GET as POST };
```

Start the tracker from a client component rendered once in the root layout (App Router). Start it once per page load and keep it running: client-side navigations are tracked by the tracker itself, and a guard at module level keeps React Strict Mode and layout remounts from starting a second tracker.

```tsx
// app/dossier.tsx
'use client';
import { useEffect } from 'react';
import { initDossier, type Dossier } from '@trevor050/dossier/client';

let dossier: Dossier | undefined;

/** The tracker for this page load, for custom events: `getDossier()?.track('signup')`. */
export const getDossier = () => dossier;

export function DossierTracker() {
  useEffect(() => {
    dossier ??= initDossier({
      persist: 'link',
      ignore: process.env.NODE_ENV !== 'production',
      vitals: true,
      forms: true,
    });
  }, []);
  return null;
}
```

```tsx
// app/layout.tsx
import { DossierTracker } from './dossier';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <DossierTracker />
        {children}
      </body>
    </html>
  );
}
```

Render `<DossierTracker />` before any other analytics component: Dossier removes the link tag from the address bar (with `history.replaceState(null, ...)`, which keeps Next.js's `useSearchParams` in sync), and whatever reads the URL after that never sees the tag. To record 404s, give `app/not-found.tsx` the status meta tag, which the tracker picks up on hard loads and after client-side navigations:

```tsx
// app/not-found.tsx
export const metadata = { other: { 'dossier:status': '404' } };

export default function NotFound() {
  return <h1>Page not found</h1>;
}
```

The handlers need the Node.js runtime (they use `pg` and `node:crypto`), not the Edge runtime.

## Anywhere else: `dossier serve` and Docker

```bash
DATABASE_URL=postgres://... DOSSIER_ADMIN_TOKEN=... npx dossier serve --port 8787
```

This serves the collector, the dashboard and a health check from one Node server, with graceful shutdown, JSON logs and a retention job. The routes work under any path prefix (`/api/collect`, `/a/collect`, `/collect`), so a site can proxy a path of its own domain to Dossier. Behind a proxy, pass `--trust-proxy <header>` (for example `cf-connecting-ip`) so client IPs come from the header your proxy sets. [self-host.md](self-host.md) covers Docker, Docker Compose with Postgres, Cloudflare Tunnel and Access, and same-origin proxying.

For other runtimes, `@trevor050/dossier/server` exports `createCollectHandler()` and `createAdminHandler()`, both `(Request, context?) => Promise<Response>`, plus `toNodeListener()` for Node's `http` module. The optional context takes `{ ip, waitUntil }`; pass your platform's `waitUntil` (Cloudflare's `ctx.waitUntil`, for example) so notifications are sent after the response. On Vercel it is found automatically.

## Sites

One Dossier instance can collect for several sites, each with its own visitors, links, settings and server key. Data never crosses sites: the same person on two sites is two unrelated visitors. Separate organizations should still use separate instances (separate databases).

A single-site install needs none of this. Its data lives in the `default` site, whose allowed hosts are `DOSSIER_ALLOWED_HOSTS` plus the collector's own host, exactly as in 0.3.

```bash
npx dossier site add shop --name "Shop" --hosts shop.example.com,www.shop.example.com
npx dossier site set shop ip_storage=truncated goals=signup:Signed\ up
npx dossier site list
```

Put the same script tag on each site, pointing at the shared collector (or at a path the site proxies to it). The collector picks the site from the page's origin: the site whose `hosts` contain it, else the `default` site's 0.3 rules, else the request is refused. Hosts can be exact (`shop.example.com`) or `*.example.com` for any subdomain. Configured and request hosts are normalized the same way (lowercase, internationalized names in punycode, ports 80 and 443 dropped), and the same host can belong to only one site, however it is written. When patterns of different sites overlap, the most specific wins: an exact host beats any wildcard, and `*.shop.example.com` beats `*.example.com`. Changes apply to running servers within 30 seconds. A tracker (or custom integration) may also name its site with `site` in the request body or `?site=` on the collector URL; that only chooses among sites that accept the page's origin, so it never lets one site post as another.

`dossier site set <id>` takes `--name`, `--hosts a,b` (replaces the list), `--add-host`, `--remove-host`, `--team true|false`, and `key=value` settings (`key=` removes one). Each setting falls back to the environment when unset:

| Setting | Environment fallback | |
| --- | --- | --- |
| `ip_storage` | `DOSSIER_IP_STORAGE` | `full`, `truncated` or `none` |
| `goals` | `DOSSIER_GOALS` | Same syntax |
| `notify_url`, `notify_format`, `notify_return_hours` | `DOSSIER_NOTIFY_*` | Link notifications for this site. Write-only: the dashboard and `site list` show its host, never the URL (topics and tokens are secrets). |
| `bot_threshold`, `link_threshold` | `BOT_SCORE_THRESHOLD`, `DOSSIER_LINK_THRESHOLD` | |
| `team` | | Mark the site as a team site ([team exclusion](#team-exclusion)) |
| `persist` | | Native collector privacy ceiling. `none` forces cookieless collection and disables replay. `link` requires a registered link or a linked session for persistent IDs |
| `respect_privacy_signals` | `true` | Browser collection, replay and chat honor `Sec-GPC: 1` and `DNT: 1` |
| `link_params`, `opt_out_param`, `sections` | | Recorded for reference and snippets. The tracker takes these as script options |

Dashboard and analytics settings (no environment fallback; JSON values are passed as JSON strings, e.g. `labels='{"page:/":"Home"}'`):

| Setting | |
| --- | --- |
| `timezone` | IANA time zone for day boundaries (default UTC). |
| `brand_logo` | Logo in the dashboard header: an https URL or a `data:image` URL. |
| `theme` | Dashboard colors, fonts and shapes; see [Theming](#theming). |
| `brand_accent`, `brand_accent_2` | `#rrggbb` accent colors of the classic dashboard (`?ui=classic`). The current dashboard takes its colors from `theme`. |
| `funnels`, `page_groups`, `labels` | Funnel definitions, content groups (`[{label, match}]`) and display labels (`page:/path`, `event:type`, `source:<code>` ...). |
| `acronyms` | Extra words written in capitals in generated labels (`faq,crm`). |
| `target_segments`, `home_countries`, `network_allow` | Which network segments count as target buyers (e.g. `k12,gov`; default none, so only outreach prospects), the countries the site serves, and ASNs never excluded as hosting. |
| `team_members`, `task_owners`, `team_emails` | Comma list of teammates; JSON map of task kind or group to teammate (default Unassigned); JSON map of sign-in email to teammate. Drafts are signed by the matching teammate. |
| `staff_hosts` | Hosts only the team opens (a staff or demo copy of the site). Alert presets tag or skip their traffic; the beacon-log importer treats networks that open them as team. |
| `chat_capture` | Accept chat lines captured by the tracker (default off). |
| `deploy_mapping` | JSON: deploy titles and files to ignore, and file prefixes that map to pages, for the Changes view. |
| `attio_next_step_attribute`, `attio_waiting_on_attribute`, `outreach_wait_business_days` | Waiting-period inputs from Attio and the follow-up deadline in business days (default 5). |

Outreach settings (`sender_check_page`, `intent_pages`, `campaign_pages`, `own_domains`, `home_region`, `non_cold_arms`, `arm_segments`, `k12_networks`, `target_words`, `conversion_events`) are described in [outreach.md](outreach.md).

The dashboard shows a site switcher when there is more than one site, and every admin API route takes `?site=<id>` (default `default`). Cookieless visitors get per-site ids, and a site with several hosts keeps one id per visitor across them.

## Theming

The dashboard paints every color from a design token, and the site setting `theme` overrides them per mode. `light` applies in light mode, `dark` in dark mode (the system setting or the theme switch in the account menu). Font, radius and shadow tokens set under `light` apply in both modes unless `dark` sets them too. Unset tokens keep Dossier's defaults.

```sh
dossier site set my-site theme='{"light":{"accent":"#b4532a","accent-2":"#8f3f1d","accent-wash":"#f8ebe4","viz-1":"#b4532a"},"dark":{"accent":"#e07a4f","accent-2":"#eda07e","accent-wash":"rgb(224 122 79 / 0.14)","viz-1":"#e07a4f"}}'
```

Values are CSS values (`#rrggbb`, `rgb(...)`, `oklch(...)`, a font stack, a length); names are the tokens below, and color tokens may also be written with their `color-` prefix. Unknown names are refused, so a typo fails at `site set` instead of doing nothing. The theme applies to the page as it loads; open tabs pick it up on their next load.

| Token | Used for |
|---|---|
| `paper`, `paper-2`, `paper-3` | Page background, subtle fills, skeletons |
| `cotton` | Raised surfaces (selected segment, cards, menus, sheets) |
| `ink`, `ink-2` | Primary and secondary text |
| `muted`, `faint` | Labels, metadata, chevrons |
| `rule`, `rule-2` | Dividers and borders |
| `accent`, `accent-2`, `accent-wash` | Conversions, highlighted text, section shading |
| `focus` | Keyboard focus ring |
| `primary`, `primary-ink` | Solid buttons |
| `good`, `warn`, `bad` | Better, attention, worse |
| `bar`, `bar-soft` | Daily bars and their track |
| `viz-quick`, `viz-read`, `viz-onward`, `viz-converted`, `viz-conv` | Page outcome and conversion marks |
| `viz-1` ... `viz-8` | Board series, in order (categorical) |
| `header`, `scrim` | Translucent header and the backdrop behind sheets and dialogs |
| `badge`, `badge-ink` | Count badges on the navigation and their text |
| `font-sans`, `font-mono` | Text and numbers |
| `radius-card`, `radius-input` | Corner radii |
| `shadow-pop`, `shadow-seg`, `shadow-input` | Menus and popovers, the selected segment, inputs and small buttons |

The chart colors (`viz-*`, `bar`) were checked for color-vision deficiencies and contrast against `paper` in both modes. Replace them only with a palette you have validated the same way, and check text tokens for 4.5:1 contrast against your `paper` and `cotton`. An embedded dashboard takes its theme from the host page instead (`theme` in [embed.md](embed.md#theming)).

## Server events

Some events only a backend knows: a contact form that was actually delivered, a payment, a lookup. A site's backend can send them with the site's server key:

```bash
npx dossier site key shop            # prints the key once; --rotate replaces it
```

```bash
curl -X POST 'https://dossier.example.com/api/collect?kind=server' \
  -H "authorization: Bearer $DOSSIER_SERVER_KEY" -H 'content-type: application/json' \
  -d '{"events":[{"name":"form_delivered","page":"/contact","ip":"203.0.113.7","props":{"topic":"quote"}}]}'
```

Each event takes `name` (required, like a custom event name), and optionally `ts` (ISO 8601, within the last 7 days), `sid` and `vid` (the browser's ids, if your backend has them), `page`, `props` (an object, at most 4 KB of JSON), `ip` (the visitor's, used in memory to compute the day's network hash and never stored), and `staff: true`. A `ua` field is accepted and ignored. A request carries at most 100 events and 256 KB. The key is stored hashed and decides the site; `?site=` is optional and must match it.

The response lists, per event, the session it was attached to and how:

```json
{"ok":true,"site":"shop","events":[{"id":123,"sid":"k2...","joined":"form","staff":false}]}
```

An event with a `sid` of the same site is attached to that session (`"joined": "sid"`), unless it is dated more than 30 seconds before the session started (clock differences between your backend and the browser are allowed that much). Otherwise it is joined to at most one session of the same site, never one that started after the event, never a bot:

1. `form`: a session that sent `form_submit` (the tracker's `forms: true`) within 120 seconds before the event, the submit itself on the event's page if one is given (a newsletter signup on `/newsletter` never matches a `/contact` delivery);
2. `page`: else a session that was on the event's page (query string ignored) within 30 minutes before it.

With `ip`, only sessions seen on the same network that day, at or before the event, qualify, and the most recent wins. If the event's day is so old that its network salt is already deleted, the IP can no longer be compared and the event is stored without a session rather than joined on page and time alone. Without `ip` (or `vid`), a rule only matches when exactly one session qualifies, because page and time alone cannot tell two simultaneous visitors apart. An event that matches nothing is stored without a session. The join is exported as `joinSession` from `@trevor050/dossier/server` for other ingest paths.

## Inbox

Form submissions your backend posts with the server key (`?kind=message`) and captured chat conversations are kept in the dashboard's Inbox, joined to the visit that led to them, until you delete them. See [inbox.md](inbox.md) for the API, a Next.js example, chat capture and the `dossier inbox` command.

## Team exclusion

Visits by you and your team skew small sites. Besides the [opt-out parameters](#staff-and-opt-out-parameters), Dossier recognizes team networks per UTC day:

- **Team sites.** `npx dossier site add staff --hosts staff.example.com --team` (or `site set <id> --team true`). Any network that loads a team site is a team network for the rest of that UTC day, on every site of the instance, including its visits earlier that day. Bots do not count. Each request is judged on its own day: a tab left open across midnight gets today's verdict for today's events. A visit (session) counts as team as soon as any of its requests did, and stays that way; events keep their own per-request flag.
- **Cloudflare Access.** A network that opens the dashboard through [Cloudflare Access](#dashboard-sign-in) is a team network for the day.
- **Server events** with `staff: true`, or sent with the IP of a team network, are flagged too.

Flagged visits and events are kept but left out of views and never count toward goals (a teammate's test submission inside a real visitor's session included), with a "team visits hidden" count; the Team checkbox in the dashboard (or `?staff=1` on the API) includes them. A network is the full IPv4 address or IPv6 /64, compared as a salted daily hash ([privacy](privacy.md#multi-site-and-team-exclusion)), so a shared public IP (a café, a carrier's NAT) is flagged for everyone on it that day.

## Dashboard sign-in

`DOSSIER_AUTH` picks how the dashboard authenticates: `token` (the default: `DOSSIER_ADMIN_TOKEN`, as a bearer header or the sign-in form), `cloudflare-access`, or `token,cloudflare-access` for either.

With Cloudflare Access, Dossier verifies the `Cf-Access-Jwt-Assertion` header on every request: an RS256 signature by a key from your team's `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (cached for an hour, refetched when Cloudflare rotates keys), the issuer, the application's audience tag, and the expiry. The header is never trusted without that check, so a request that bypasses Cloudflare cannot fake it.

| Variable | |
| --- | --- |
| `DOSSIER_CF_TEAM_DOMAIN` | `yourteam.cloudflareaccess.com` |
| `DOSSIER_CF_AUD` | The Access application's audience (AUD) tag. Comma-separate several. |
| `DOSSIER_ADMIN_EMAILS` | Optional allowlist on top of your Access policy: addresses and `@domain` entries. Service tokens have no email and are refused when this is set. |

Setup steps are in [self-host.md](self-host.md#cloudflare-access).

## Links from the command line

```bash
npx dossier links add "Recruiter, Northwind" [--slug northwind] [--path /work] [--note "..."] [--test] [--site shop]
npx dossier links list [--site shop]
npx dossier links rm northwind [--purge]
```

`add` prints the URL to send. With `DATABASE_URL` set the commands use the database directly; otherwise they call the admin API at `DOSSIER_PUBLIC_URL` with `DOSSIER_ADMIN_TOKEN`. A `--test` link is badged in the dashboard and its notifications start with `[test link]`, for verifying a setup. `rm` keeps the link's visits (unlinked) unless `--purge` is given, which deletes every visit that came through the link and any visitor left with nothing else.

## Privacy modes

The `persist` option decides what the tracker keeps in the visitor's browser. The full list of what is stored in each mode, and what that means for consent, is in [privacy.md](privacy.md).

| `persist` | Browser storage | How visits are grouped |
| --- | --- | --- |
| `'localStorage'` (default) | Visitor id and link tag in localStorage, session id in sessionStorage, a `dossier_scid` session cookie | Random visitor id, across days; identity graph for visitors without a link |
| `'cookie'` | As above, but the visitor id is a first-party cookie | As above |
| `'none'` | Nothing | The collector derives a visitor id from a daily salt + site + IP + user agent; sessions split after 30 minutes of inactivity |
| `'link'` | Nothing until a link tag (`?to=`) arrives, then as `'localStorage'` | Cookieless until then; a named recipient keeps a stable id from that visit on |

In `'none'` mode, and in `'link'` mode before a tag arrives:

- Replay and fingerprinting are switched off whatever the other options say.
- A link tag in the URL still attributes that visit to the link (on the server, not in the browser), and is still removed from the address bar.
- `?dossier=off` (or one of your [opt-out parameters](#staff-and-opt-out-parameters)) still stores the opt-out flag, because the visitor asked for it. With `optOutCookie` that flag is your first-party cookie instead of a localStorage entry.
- Web vitals, errors, 404s, form events and chat counts are sent like any other event; none of them write to the device.
- The collector stores at most a truncated IP, does no reverse DNS and no third-party IP lookups (Vercel's own geo headers are still read), and never adds the visitor to the identity graph, so a cookieless visitor can never be merged into a named person.
- Two people on one network with the same browser version on the same day are one visitor. The same person is a new visitor the next day (UTC).

In `'link'` mode, a tag the browser has not kept before stays in memory until the collector confirms it: the first request carries `link_pending`, and the collector answers `{"link": true}` when the tag is a link you created (by slug or opaque code) or `{"link": false}` otherwise. Only a confirmed link makes the browser persistent, from that moment on; a made-up tag (`?to=twitter`) is still attributed to that visit on the server, but the visit stays cookieless. If you also use `?ref=` for something else, set `linkParams: 'to'`.

### IP storage

`DOSSIER_IP_STORAGE` applies to every visit:

| Value | Stored | Notes |
| --- | --- | --- |
| `full` (default) | The address as received | Reverse DNS and IP enrichment as configured |
| `truncated` | IPv4 /24 (`203.0.113.0`), IPv6 /48 (`2001:db8:85a3::`) | Enrichment looks up the network address; reverse DNS is skipped because hostnames often contain the full address |
| `none` | Nothing | No enrichment and no IP-based identity edges; Vercel geo headers still give a location |

Cookieless visits always use `truncated` or stricter. The rate limiter uses the full address in memory only.

## Notifications

Dossier can tell you when a named link is opened for the first time, and again when its recipient comes back after a quiet gap (6 hours by default). Set `DOSSIER_NOTIFY_URL` to one or more URLs (comma-separated) and redeploy. `DOSSIER_PUBLIC_URL` makes the message link straight to the person in your dashboard; without it the collector's own origin is used.

Check it works without waiting for a visitor:

```bash
npx dossier notify-test            # an "opened your link" message
npx dossier notify-test --return   # a "came back" message
```

A notification includes the link's label, the page, a rough location (Vercel geo headers or your IP enrichment), the browser and device, how long since the last visit (for returns), and a dashboard link. It is never sent for visits scored as bots, and each one is claimed in the database first, so many serverless instances send it once. Sending happens after the response through the platform's `waitUntil`; where there is none, the collector waits at most 1.5 seconds for it. A failed send is recorded and never affects the site.

### ntfy in two minutes

1. Install the ntfy app ([Android](https://play.google.com/store/apps/details?id=io.heckel.ntfy), [iOS](https://apps.apple.com/app/ntfy/id1625396347)) or open [ntfy.sh/app](https://ntfy.sh/app).
2. Subscribe to a topic name nobody will guess, e.g. `dossier-7f3k2q9x-yourname`. Topics on ntfy.sh are public to anyone who knows the name, so make it long.
3. Set `DOSSIER_NOTIFY_URL=https://ntfy.sh/dossier-7f3k2q9x-yourname` and `DOSSIER_PUBLIC_URL=https://yoursite.com`, then run `npx dossier notify-test`.

Tapping the notification opens the person in your dashboard. For a self-hosted ntfy server or a protected topic, set `DOSSIER_NOTIFY_FORMAT=ntfy` (the format is only detected automatically for `ntfy.sh`) and `DOSSIER_NOTIFY_TOKEN` to an access token.

### Discord and Slack

Create an incoming webhook (Discord: channel settings → Integrations → Webhooks; Slack: an app with Incoming Webhooks) and use its URL as `DOSSIER_NOTIFY_URL`. Both are recognized from the URL. Discord gets an embed with one field per detail; Slack gets a text message.

### Any other webhook

Any other URL receives a JSON `POST` (`DOSSIER_NOTIFY_TOKEN`, if set, is sent as `Authorization: Bearer`):

```json
{
  "type": "link.opened",
  "title": "Acme recruiter opened your link",
  "text": "Acme recruiter opened your link\nPage: /work\nLocation: Boston, MA, US\nDevice: Chrome on macOS (desktop)\nLink: ?to=acme-recruiter\nhttps://yoursite.com/api/admin#/p/...",
  "link": { "id": "k7m2xq4", "slug": "acme-recruiter", "label": "Acme recruiter" },
  "visit": {
    "vid": "…",
    "sid": "…",
    "page": "/work",
    "referrer": null,
    "location": { "city": "Boston", "region": "MA", "country": "US" },
    "device": { "browser": "Chrome", "os": "macOS", "type": "desktop" },
    "at": "2026-12-08T15:04:05.000Z"
  },
  "previous_visit_at": null,
  "dashboard_url": "https://yoursite.com/api/admin#/p/..."
}
```

`type` is `link.returned` for a return, with `previous_visit_at` set. That is enough for Zapier, n8n, Home Assistant or a script of your own.

### How "first" and "returned" are decided

- **First open**: the first human visit through a link. Turning notifications on for a link that was already opened sends one "opened" message on its next visit.
- **Return**: a new visit through the link when the last activity on it was at least `DOSSIER_NOTIFY_RETURN_HOURS` ago (default 6; `0` sends first opens only). A second tab opened alongside the first does not count.
- The recipient's browser is not involved: forwarded copies of the link count as visits to the same link.

## Goals

Any `dossier.track(name, props)` event is stored and shown on the visit's timeline. To surface the ones that matter, list them as goals:

```bash
DOSSIER_GOALS="contact_intent:Reached out,booked:Booked a call,download_resume"
```

Each entry is an event name, optionally followed by `:` and the label to show. Links, people and visits that reached a goal get a badge with that label, goal events are highlighted on the timeline, and the count and time of the last one are in the badge's tooltip. Event names are letters, digits, `_`, `.` and `-`.

## Environment variables

| Variable | Default | What it does |
| --- | --- | --- |
| `DATABASE_URL` | | Postgres connection string. `DOSSIER_DATABASE_URL`, `POSTGRES_URL` and `POSTGRES_PRISMA_URL` are also read. |
| `DOSSIER_MIGRATE_URL` | | Connection string `npx dossier migrate` uses. Falls back to `DATABASE_URL_UNPOOLED`, `POSTGRES_URL_NON_POOLING`, then `DATABASE_URL`. |
| `DOSSIER_ADMIN_TOKEN` | | Dashboard password, at least 16 characters. `ADMIN_TOKEN` also works. Changing it signs everyone out. |
| `DOSSIER_ALLOWED_HOSTS` | | Comma-separated hosts allowed to post events cross-origin, e.g. `www.example.com`. Same-origin always works. (`REPORT_ALLOWED_HOSTS` from 0.1 is still read.) |
| `DOSSIER_ALLOW_LOCALHOST` | on outside production | Accept events from `localhost` pages. Off when `NODE_ENV` or `VERCEL_ENV` is `production`. |
| `DOSSIER_IP_STORAGE` | `full` | `truncated` keeps IPv4 /24 and IPv6 /48; `none` keeps no address. Cookieless visits are always truncated at most. |
| `DOSSIER_NOTIFY_URL` | | Where link notifications go: ntfy, Discord, Slack or any JSON webhook. Comma-separate several. |
| `DOSSIER_NOTIFY_FORMAT` | detected | `ntfy`, `discord`, `slack` or `json`, for URLs that are not recognized (a self-hosted ntfy). |
| `DOSSIER_NOTIFY_TOKEN` | | Bearer token sent to ntfy and JSON endpoints. |
| `DOSSIER_NOTIFY_RETURN_HOURS` | `6` | Quiet hours after which a returning recipient is announced again. `0` for first opens only. |
| `DOSSIER_PUBLIC_URL` | request origin | Your site's URL (`https://yoursite.com`), used for dashboard links in notifications. A URL with a path is used as the dashboard address itself. |
| `DOSSIER_GOALS` | | Custom event names shown as goals, as `name` or `name:Label`, comma-separated. |
| `IPINFO_TOKEN` | | Enables IPinfo lookups. |
| `IPINFO_API` | `lite` | `standard` for paid IPinfo plans (city, coordinates). |
| `DOSSIER_IPWHOIS` | off | `1` enables ipwho.is lookups. |
| `DOSSIER_PTR` | on | `0` disables reverse DNS lookups. |
| `BOT_SCORE_THRESHOLD` | `6` | Score at which a visit counts as a bot. |
| `DOSSIER_LINK_THRESHOLD` | `0.5` | Confidence needed to group two visitor ids into one person. |
| `DOSSIER_REPLAY_MAX_MB` | `5` | Replay storage budget per session. |
| `DOSSIER_MAX_EVENTS_PER_SESSION` | `5000` | Events stored per session. |
| `DOSSIER_DB_POOL_MAX` | `3` | Postgres connections per instance. |
| `DOSSIER_DB_SSL` | | `no-verify` to skip TLS certificate checks. |
| `DOSSIER_AUTH` | `token` | Dashboard sign-in: `token`, `cloudflare-access`, or both comma-separated ([sign-in](#dashboard-sign-in)). |
| `DOSSIER_CF_TEAM_DOMAIN`, `DOSSIER_CF_AUD` | | Cloudflare Access team domain and application audience tag. |
| `DOSSIER_ADMIN_EMAILS` | | Optional allowlist for Access sign-ins (addresses, `@domain`). |
| `PORT`, `HOST` | `8787`, all | `dossier serve` port and interface (`--port`, `--host` win). |
| `DOSSIER_TRUST_PROXY` | off | `dossier serve`: header to take the client IP from (`cf-connecting-ip`, `x-forwarded-for`), or `true` for X-Real-IP / X-Forwarded-For. Same as `--trust-proxy`. Only safe when Dossier is reachable solely through that proxy. |
| `DOSSIER_TRUST_PROXY_HOPS` | `1` | Proxies that append to X-Forwarded-For in front of Dossier. The client is read that many entries from the right; entries a client sent itself are ignored. |
| `DOSSIER_ALLOW_INSECURE_ACCESS_ISSUER` | off | Local testing only: `1` allows a plain-http loopback `DOSSIER_CF_TEAM_DOMAIN` (`http://127.0.0.1:<port>`). Never set it in production. |
| `DOSSIER_RETENTION_INTERVAL_MIN` | `60` | `dossier serve`: minutes between retention runs; `0` turns the job off. |
| `DOSSIER_LOG_FORMAT` | `text` (`json` off a TTY) | `json` for one JSON object per line. `dossier serve` uses JSON when stdout is not a terminal. |
| `DOSSIER_LOG_REQUESTS` | off | `1` logs one line per request (method, path, status, time; never IPs). |

## The script tag

```html
<script defer src="/api/collect"></script>
```

The collector serves its own tracker on `GET`, so the script always matches the server. Options are data attributes:

| Attribute | Example | Meaning |
| --- | --- | --- |
| `data-persist` | `link` | `localStorage` (default), `cookie`, `none` or `link`. See [Privacy modes](#privacy-modes). |
| `data-replay` | `0.25` | Record this fraction of sessions. |
| `data-fingerprint` | `true` | Turn on FingerprintJS (open source) visitor ids. |
| `data-sections` | `.panel` | CSS selector for sections to time, `headings`, or `false`. See [Sections](#sections). |
| `data-link-params` | `to,o` | Query parameters that carry link tags (default `to,ref`). `data-link-param` still works. |
| `data-opt-out-params` | `isteam` | Extra parameters that opt a browser out like `?dossier=off`. See [Staff and opt-out parameters](#staff-and-opt-out-parameters). |
| `data-opt-out-cookie` | `team_optout` | Keep the opt-out in this first-party cookie instead of localStorage. |
| `data-vitals` | `true` | Send Core Web Vitals once per page load. |
| `data-errors` | `false` | Stop reporting script errors (on by default). |
| `data-forms` | `true` | Send form start, submit and invalid events. |
| `data-chat-capture` | `true` | Send chat text passed to `dossier.chat()` to the inbox. |
| `data-respect-privacy-signals` | `false` | Track browsers that send GPC/DNT. Think twice. |

The handle is available as `window.dossier` (`track`, `enter`, `leave`, `notFound`, `chat`, `flush`, `optOut`, `optIn`).

Load Dossier before other analytics scripts. It removes the link tag and the opt-out parameters from the address bar as it starts, so scripts that run after it never see them.

## Client options

With a bundler, `initDossier()` from `@trevor050/dossier/client` takes:

```ts
initDossier({
  endpoint: '/api/collect',            // collector URL
  ignore: () => import.meta.env.DEV,   // or a boolean
  persist: 'localStorage',             // 'localStorage' | 'cookie' | 'none' | 'link'
  respectPrivacySignals: true,         // skip GPC / DNT browsers
  linkParams: ['to', 'ref'],           // link tag parameters (0.3's `linkParam` still works)
  optOutParams: [],                    // extra opt-out parameters, e.g. ['isteam']
  optOutCookie: undefined,             // first-party cookie for the opt-out, e.g. 'team_optout'
  stripParams: true,                   // remove link tags and opt-out parameters from the address bar
  sections: '[data-section], section[id]', // or 'headings', or false
  vitals: false,                       // LCP, INP, CLS, FCP, TTFB once per page load
  errors: true,                        // uncaught errors and unhandled rejections
  forms: false,                        // form_start, form_submit, form_invalid
  chatCapture: false,                  // send chat text from chat() to the inbox
  replay: { sampleRate: 0.25, maskAllInputs: true, maskTextSelector: '[data-dossier-mask]', blockSelector: '[data-dossier-block]', recordCanvas: false },
  fingerprint: false,
  idleAfterMs: 30_000,
});
```

| Option | Default | Meaning |
| --- | --- | --- |
| `linkParams` | `['to', 'ref']` | Query parameters that carry a named-link tag. The first one present wins. |
| `optOutParams` | `[]` | Parameters that opt the browser out like `?dossier=off`: the bare parameter opts out, `=0`, `=false`, `=off` or `=no` opts back in. |
| `optOutCookie` | none | Store the opt-out as `<name>=1` (one year, first-party, `SameSite=Lax`) instead of in localStorage, and treat the browser as opted out whenever that cookie is `1`, whoever set it. |
| `stripParams` | `true` | Remove link tags and opt-out parameters from the address bar after reading them. |
| `vitals` | `false` | [Web vitals](#web-vitals-errors-and-404s), one `web_vitals` event per page load. |
| `errors` | `true` | [Script errors](#web-vitals-errors-and-404s): at most 5 distinct `js_error` events per page load. |
| `forms` | `false` | [Form funnel events](#forms). |
| `chatCapture` | `false` | Send the text and fields given to [`chat()`](#chat-widgets) to the collector for the inbox. Without it, `chat()` only counts. |

It returns `{ enabled, track, enter, leave, notFound, chat, flush, optOut, stop }`. When tracking is disabled (ignored, opted out, GPC/DNT, or server-side rendering) you get a no-op handle with the same shape, so call sites don't need guards.

`optOut()`, `optIn()` and `isOptedOut()` are also exported on their own, e.g. for a "don't track me" toggle on your privacy page.

Start Dossier before other analytics libraries. It reads and removes the link tag as it starts; anything that reads the URL afterwards (PostHog, Google Analytics, your own code) never sees it, so the tag cannot end up in a third party's records.

### What gets sent automatically

| Event | When |
| --- | --- |
| `visit` | Once per page load, with the page title and path |
| `section_view` | First time a section is in view while the visitor is active |
| `section_enter` | `dossier.enter(key)` |
| `scroll_depth` | At 25 / 50 / 75 / 100% |
| `click_target` | Click on a `[data-track]` element (with the destination, if it is a link) |
| `hover` | Pointer over a `[data-track]` element for at least 600 ms |
| `click_link` | Click on any other link (host and path only) |
| `pageview` | Client-side navigation (`pushState`, `popstate`) |
| `js_error` | Uncaught errors and unhandled rejections: message, script path and line (no query string); at most 5 distinct per page load. `errors: false` turns it off |
| `perf` | Time to first byte and load time |
| `not_found` | `notFound()`, or a page with `<meta name="dossier:status" content="404">` |
| `web_vitals` | With `vitals: true`, once per page load when it is first hidden or closed |
| `form_start`, `form_submit`, `form_invalid` | With `forms: true` |
| `chat` | `dossier.chat(...)` |

Plus a summary (active, idle and total seconds, interactions, time per section, pages, max scroll) sent when the tab is hidden, when the page is closed, and every 30 seconds while active. Summaries are cumulative for one page load and numbered; the collector keeps the latest per page load and adds page loads together, so a visit across several pages is counted in full and repeated posts are never double counted.

If your app reports one user action as two events (say `click_target` and `open_overlay` for the same key), the dashboard counts it once.

A session ends after 30 minutes without activity or when the tab is closed (in cookieless modes, after 30 minutes without activity).

## Sections

"What they looked at" is active time per section of the page. Dossier finds sections in one of two ways:

1. **Explicit sections**: elements matching `sections` (default `[data-section], section[id]`). The key is `data-section`, else the element's `id`. The one covering most of the middle of the viewport gets the time. Use this when your markup has meaningful blocks, or for anything you want named precisely.
2. **Headings**: used when `sections: 'headings'`, and automatically whenever the selector matches nothing on the page, which is the case for most sites that do not wrap content in id'd sections. The page is split at the `h1`, `h2` and `h3` headings inside `main` (or `body` when there is no `main`); each heading starts a section that runs until the next heading of the same or a higher level, so an `h3` is a subsection of the `h2` above it. Time goes to the innermost section holding the reading line, 40% of the way down the viewport.

Explicit sections and headings combine: an explicit section gets the time while it covers the middle of the viewport, and the rest of the page (a hero above the first section, the gaps between sections) falls back to headings. If the selector matches only a few small elements, the tracker prints a console warning a few seconds after load, since that usually means the selector caught something unintended, like a footer `<section id>`.

Above the first heading, time goes to an implicit section with the key `top` (label "Top"), so a hero or intro without a heading still counts. Below the content (a footer outside `main`), time goes to the last section.

For headings, the key is the heading's `id` if it has one, otherwise a slug of its text (`"What I'm working on"` becomes `what-i-m-working-on`, at most 60 characters; repeated headings get `-2`, `-3`). The dashboard shows the heading's text as the label. Headings inside an element with `data-dossier-ignore` (or carrying it themselves) are skipped, as are hidden ones. Headings added after load are picked up within a quarter of a second, and offsets are cached and measured again only after a resize, a DOM change, the `load` event, or a scroll that comes more than two seconds after the last measurement, so long pages cost nothing per frame.

`dossier.enter(key)` overrides both while it is open (modals, overlays, canvas scenes). `sections: false` turns section timing off.

Section times are part of the cumulative summary sent on every hide, close and heartbeat, so time spent after the visitor comes back to the tab is counted too.

## Web vitals, errors and 404s

**Web vitals.** With `vitals: true` the tracker measures the page load's Core Web Vitals with the browser's own `PerformanceObserver` (no library) and sends one `web_vitals` event when the page is first hidden or closed (`pagehide` always triggers it, so hard navigations are covered):

| Field | Meaning |
| --- | --- |
| `lcp` | Largest Contentful Paint, ms |
| `inp` | Interaction to Next Paint, ms: the slowest interaction, or the 98th percentile past 50 interactions. Missing when the visitor never interacted |
| `cls` | Cumulative Layout Shift, largest session window. `0` when the browser supports it and nothing shifted |
| `fcp` | First Contentful Paint, ms |
| `ttfb` | Time to First Byte, ms |
| `path` | The page the vitals belong to (the landing page of a client-side app) |

Browsers that do not support an entry type simply leave that field out (Safari has no LCP or INP, for example).

**Errors.** Uncaught errors and unhandled promise rejections are reported as `js_error` with the message (up to 300 characters), the script path without its query string (a full URL for other origins), the line and column. Repeats of the same error and anything past five distinct errors on one page load are dropped. `errors: false` turns this off.

**404s.** Call `dossier.notFound()` from your 404 page, or add `<meta name="dossier:status" content="404">` to it (the tracker checks at start and shortly after every client-side navigation). The `not_found` event carries the path and, when known, `referrer`: the referring site's host for a link from elsewhere, or `internal` for a broken link on your own site. Each path is reported once per page load.

## Forms

With `forms: true` the tracker reports, for every `<form>`:

| Event | When | Data |
| --- | --- | --- |
| `form_start` | First focus on one of its fields | `form`, `engaged_ms` (the visitor's active time on the page before starting) |
| `form_submit` | Every submit attempt | `form` |
| `form_invalid` | The browser blocked a submit for an invalid field (at most once a second) | `form`, `field` (its `name` or `id`) |

The form's name is its `data-dossier-form` attribute, else its `id`, `name` or `aria-label`, else `form`. Field values are never read or sent. A delivered submission is something only your server knows; record it there (the server ingest API) or with `dossier.track('form_sent')` after your handler succeeds.

## Chat widgets

Third-party chat widgets only expose their events in the browser, so the tracker has a helper for them:

```ts
dossier.chat({ event: 'click' });                     // the visitor clicked your chat button
dossier.chat({ event: 'ready' });                     // the widget loaded (reports ms since the click)
dossier.chat({ event: 'fail', reason: 'timeout' });   // it did not load
dossier.chat({ event: 'open' });                      // also 'close', 'start'
dossier.chat({ event: 'message', from: 'visitor', text });
dossier.chat({ event: 'message', from: 'operator', text }); // or from: 'bot'
dossier.chat({ event: 'form', fields });              // a pre-chat form
```

Every call is counted as an event, stored as `chat_<event>` (`chat_click`, `chat_ready`, `chat_fail`, `chat_open`, `chat_close`, `chat_start`, `chat_form`), with a message stored as `chat_message` from the visitor or `chat_reply` from an operator or bot. Each carries `event`, `from`, and timing for `click`, `ready` and `fail`, and together they feed the chat funnel. Message text and form fields are sent only when you set `chatCapture: true`: then each call that has them is also posted to `<collector>?kind=chat` for the inbox. Capturing chat text is personal data; say so in your privacy notice. The collector stores the text in the [inbox](inbox.md) only on sites with `chat_capture` turned on (`dossier site set <site> chat_capture=true`), at most 30 lines a minute per network; otherwise it discards the text.

A Tidio example, loading the widget only after a click:

```ts
const d = getDossier();
d?.chat({ event: 'click' });
document.addEventListener('tidioChat-ready', () => {
  d?.chat({ event: 'ready' });
  const api = window.tidioChatApi;
  api.on('open', () => d?.chat({ event: 'open' }));
  api.on('close', () => d?.chat({ event: 'close' }));
  api.on('conversationStart', () => d?.chat({ event: 'start' }));
  api.on('messageFromVisitor', (m) => d?.chat({ event: 'message', from: 'visitor', text: m.message }));
  api.on('messageFromOperator', (m) => d?.chat({ event: 'message', from: m.fromBot ? 'bot' : 'operator', text: m.message }));
  api.on('preFormFilled', (f) => d?.chat({ event: 'form', fields: f.form_data }));
  api.open();
}, { once: true });
```

Tidio refuses to start when `navigator.webdriver` is true, so automated browser tests need to hide it (`Object.defineProperty(navigator, 'webdriver', { get: () => false })`).

## Staff and opt-out parameters

`?dossier=off` opts a browser out on any site. A site can add its own, easier to remember parameter that does the same:

```ts
initDossier({ optOutParams: ['isteam'], optOutCookie: 'team_optout' });
```

- `https://site.example/?isteam` opts this browser out; `?isteam=0` (or `false`, `off`, `no`) opts it back in. The parameter is removed from the address bar either way.
- With `optOutCookie`, the opt-out is kept in that first-party cookie (`team_optout=1`, one year, `Path=/`, `SameSite=Lax`, `Secure` on HTTPS) instead of localStorage. The site's own server code can read the same cookie, for example to mark form submissions from staff as tests, and can set it itself (on a staff login, say) to opt a browser out. The tracker treats the browser as opted out whenever the cookie's value is `1`.
- This cookie is the only thing Dossier writes for a visitor who opts out, in every mode, including `'none'`.

## Limits and abuse handling

- Request bodies: 64 KB for events, 1 MB for a replay chunk.
- 200 events per request, 5,000 per session; 5 MB of replay per session. When the replay budget is spent the collector answers 429 and the tracker stops recording.
- 120 requests per minute per IP, per function instance. On serverless each instance has its own counter, so this is a brake, not a wall.
- The origin check stops other websites from posting into your database through visitors' browsers. It can't stop someone with `curl`, which is why everything is validated, bounded and bot-scored.

## Troubleshooting

**Dashboard says "No database configured" or "Dossier tables are missing".** Set `DATABASE_URL` in the deployment, run `npx dossier migrate` against the same database, redeploy. The collector answers `503 Dossier is not migrated yet` until you do; after an upgrade it also refuses until the new migration is applied.

**Login says the token is too short.** It needs 16+ characters. `npx dossier token` prints a good one.

**Nothing shows up.** Open your site, then the browser's network tab, and look at `POST /api/collect`:

- **204** means it was accepted. If the visit still is not in the dashboard, check the "Bots" toggle (automation and headless browsers are filtered) and the time range. The collector also answers 204 when it hit an internal error, so the site never breaks over analytics; look for `[dossier] collect:` lines in the function logs (Vercel: the project's Logs tab).
- **403** means the page's origin is not the collector's host. Serve both from the same domain, or add the page's host to `DOSSIER_ALLOWED_HOSTS` (for example `www.example.com` when the collector is on `example.com`).
- **308** means a trailing-slash redirect. Point the tracker at the exact URL your site uses, which for `trailingSlash: false` is `/api/collect` without a slash.
- **404** means the function was not deployed. On Next.js use route handlers instead of the root `api/` directory; elsewhere check that `api/collect.ts` exists at the project root (not in `src/`).
- **503** means the tables are missing or out of date: run `npx dossier migrate`.
- **No request at all**: your browser sends Global Privacy Control (Brave does by default) or Do Not Track, you opted out with `?dossier=off` earlier (undo with `?dossier=on`), or `ignore` is true (for example in dev).

**Everything I do shows up under Bots.** Headless browsers and automation tools are filtered on purpose. Use a normal browser, or click "Not a bot".

**A recipient shows up as two people.** Usually two devices, or two browsers. With `persist: 'link'` each browser that opened the link is tracked from then on; a visit before they used the link (or on another device without it) is anonymous and is not linked to them.

**Notifications do not arrive.** Run `npx dossier notify-test` with the same environment: it prints the detected format and the error. If the test works but real visits do not notify, the visit was probably scored as a bot (check the Bots page), the link had already been opened within `DOSSIER_NOTIFY_RETURN_HOURS`, or the tag did not match a link you created. Failed sends are recorded in the `link_notices` table with the error.

**No locations.** Off Vercel there are no geo headers; enable an enrichment provider or live without the map. With `DOSSIER_IP_STORAGE=none` or cookieless visits only Vercel's geo headers are used.

## Local network organization table

The optional ASN table maps IP addresses to the network's ASN and organization using a local copy of [iptoasn's ip2asn-combined data](https://iptoasn.com/) (public domain under PDDL 1.0). Build it with:

```sh
npx dossier enrich build-asn --strict
# Alternatively, build from a downloaded TSV or TSV.gz:
npx dossier enrich build-asn --input ./ip2asn-combined.tsv.gz --out ./data/dossier-asn.bin --strict
```

The default path is `data/dossier-asn.bin` under the process working directory; set `DOSSIER_ASN_DATA` to use another path. Rebuild periodically to update the data and restart the process to load the new table. The file is loaded once on first lookup. Without `--strict`, a build failure warns and exits successfully; with it, the command fails. Missing or unreadable tables disable lookups. IPv6 ranges are approximated at /64 precision, so finer divisions can be attributed to the wrong network. Network classifications are keyword heuristics, not proof of an organization's identity.

For Docker, run `npx dossier enrich build-asn --strict` in a build stage and copy the resulting `data/dossier-asn.bin` into the runtime image at the path used by `DOSSIER_ASN_DATA`. This downloads a public dataset during the image build, not during visitor lookups.

The lookup module is available for integration; this version does not yet connect it to the collector or store its results.
