# Setup and configuration

The short version is in the [README](../README.md#set-it-up-for-real-about-ten-minutes). This page has a guide per platform, every option, and what to check when something does not show up.

- [Database](#database)
- [Vercel: plain HTML](#vercel-plain-html)
- [Vercel: Astro (static)](#vercel-astro-static)
- [Vercel: Vite and other single-page apps](#vercel-vite-and-other-single-page-apps)
- [Vercel: Next.js](#vercel-nextjs)
- [Anywhere else: `dossier serve`](#anywhere-else-dossier-serve)
- [Privacy modes](#privacy-modes)
- [Notifications](#notifications)
- [Goals](#goals)
- [Environment variables](#environment-variables)
- [The script tag](#the-script-tag)
- [Client options](#client-options)
- [Sections](#sections)
- [Limits and abuse handling](#limits-and-abuse-handling)
- [Troubleshooting](#troubleshooting)

## Database

Dossier needs Postgres 14 or newer (CI tests 16). The tables are created by `npx dossier migrate`; run it once after installing and again after every upgrade. It only applies what is new, and the collector refuses to store anything until it has run.

### Neon through the Vercel Marketplace (the zero-friction path)

```bash
vercel integration add neon      # creates a free Neon database and links it to the project
vercel env pull .env             # copies the connection strings into a local .env
npx dossier migrate
```

The integration sets `DATABASE_URL` (pooled) for the runtime and `DATABASE_URL_UNPOOLED` / `POSTGRES_URL_NON_POOLING` (direct) as well. Dossier uses the pooled URL at runtime and `npx dossier migrate` prefers the direct one, so there is nothing to choose. If your provider names them differently, set `DOSSIER_MIGRATE_URL` to the direct connection.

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

With Astro's client router (`<ClientRouter />`) navigations are `pushState` calls; Dossier records them as `pageview` events within the same page load. Without it, every page is a fresh load and gets its own summary; the collector adds them together.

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

Start the tracker from a client component rendered once in the root layout:

```tsx
'use client';
import { useEffect } from 'react';
import { initDossier } from '@trevor050/dossier/client';

export function Dossier() {
  useEffect(() => {
    const d = initDossier({ persist: 'link', ignore: process.env.NODE_ENV !== 'production' });
    return () => d.stop();
  }, []);
  return null;
}
```

The handlers need the Node.js runtime (they use `pg` and `node:crypto`), not the Edge runtime.

## Anywhere else: `dossier serve`

```bash
DATABASE_URL=postgres://... DOSSIER_ADMIN_TOKEN=... npx dossier serve --port 8787
```

This serves `/api/collect` and `/api/admin` from a plain Node server. Put it behind your own reverse proxy on the same domain as your site, and add `--trust-proxy` so client IPs come from `X-Forwarded-For` (without it, the socket address is used, which is right only when nothing sits in front).

For other runtimes, `@trevor050/dossier/server` exports `createCollectHandler()` and `createAdminHandler()`, both `(Request, context?) => Promise<Response>`, plus `toNodeListener()` for Node's `http` module. The optional context takes `{ ip, waitUntil }`; pass your platform's `waitUntil` (Cloudflare's `ctx.waitUntil`, for example) so notifications are sent after the response. On Vercel it is found automatically.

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
- `?dossier=off` still stores the opt-out flag, because the visitor asked for it.
- The collector stores at most a truncated IP, does no reverse DNS and no third-party IP lookups (Vercel's own geo headers are still read), and never adds the visitor to the identity graph, so a cookieless visitor can never be merged into a named person.
- Two people on one network with the same browser version on the same day are one visitor. The same person is a new visitor the next day (UTC).

In `'link'` mode, any value of the link parameter switches the browser to persistent storage, including tags that do not match a link you created (`?to=twitter`). If you also use `?ref=` for something else, set `linkParam: 'to'`.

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
| `data-link-param` | `to,ref` | Query parameters that carry link tags. |
| `data-respect-privacy-signals` | `false` | Track browsers that send GPC/DNT. Think twice. |

The handle is available as `window.dossier` (`track`, `enter`, `leave`, `flush`, `optOut`, `optIn`).

## Client options

With a bundler, `initDossier()` from `@trevor050/dossier/client` takes:

```ts
initDossier({
  endpoint: '/api/collect',            // collector URL
  ignore: () => import.meta.env.DEV,   // or a boolean
  persist: 'localStorage',             // 'localStorage' | 'cookie' | 'none' | 'link'
  respectPrivacySignals: true,         // skip GPC / DNT browsers
  linkParam: ['to', 'ref'],            // link tag parameters
  stripParams: true,                   // remove ?to= and ?dossier= from the address bar
  sections: '[data-section], section[id]', // or 'headings', or false
  replay: { sampleRate: 0.25, maskAllInputs: true, maskTextSelector: '[data-dossier-mask]', blockSelector: '[data-dossier-block]', recordCanvas: false },
  fingerprint: false,
  idleAfterMs: 30_000,
});
```

It returns `{ enabled, track, enter, leave, flush, optOut, stop }`. When tracking is disabled (ignored, opted out, GPC/DNT, or server-side rendering) you get a no-op handle with the same shape, so call sites don't need guards.

`optOut()`, `optIn()` and `isOptedOut()` are also exported on their own, e.g. for a "don't track me" toggle on your privacy page.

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
| `js_error` | Uncaught errors and unhandled rejections (message only) |
| `perf` | Time to first byte and load time |

Plus a summary (active, idle and total seconds, interactions, time per section, pages, max scroll) sent when the tab is hidden, when the page is closed, and every 30 seconds while active. Summaries are cumulative for one page load and numbered; the collector keeps the latest per page load and adds page loads together, so a visit across several pages is counted in full and repeated posts are never double counted.

If your app reports one user action as two events (say `click_target` and `open_overlay` for the same key), the dashboard counts it once.

A session ends after 30 minutes without activity or when the tab is closed (in cookieless modes, after 30 minutes without activity).

## Sections

"What they looked at" is active time per section of the page. Dossier finds sections in one of two ways:

1. **Explicit sections**: elements matching `sections` (default `[data-section], section[id]`). The key is `data-section`, else the element's `id`. The one covering most of the middle of the viewport gets the time. Use this when your markup has meaningful blocks, or for anything you want named precisely.
2. **Headings**: used when `sections: 'headings'`, and automatically whenever the selector matches nothing on the page, which is the case for most sites that do not wrap content in id'd sections. The page is split at the `h1`, `h2` and `h3` headings inside `main` (or `body` when there is no `main`); each heading starts a section that runs until the next heading of the same or a higher level, so an `h3` is a subsection of the `h2` above it. Time goes to the innermost section holding the reading line, 40% of the way down the viewport.

For headings, the key is the heading's `id` if it has one, otherwise a slug of its text (`"What I'm working on"` becomes `what-i-m-working-on`, at most 60 characters; repeated headings get `-2`, `-3`). The dashboard shows the heading's text as the label. Headings inside an element with `data-dossier-ignore` (or carrying it themselves) are skipped, as are hidden ones. Headings added after load are picked up within a quarter of a second, and offsets are cached and measured again only after a resize, a DOM change, the `load` event, or a scroll that comes more than two seconds after the last measurement, so long pages cost nothing per frame.

`dossier.enter(key)` overrides both while it is open (modals, overlays, canvas scenes). `sections: false` turns section timing off.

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
