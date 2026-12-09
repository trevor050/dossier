# Dossier

**Did the person you sent it to actually look?**

Dossier is self-hosted analytics for when you're waiting on a handful of specific people. You sent your portfolio to an admissions office, a recruiter and your grandma. Dossier tells you which of them opened it, when, for how long, what they spent their time on, and whether they came back two days later. It can ping your phone the moment they do.

It's for personal sites, portfolios, pitch pages and small project sites, where "12 visitors this week" is useless and the only question is *"did Colgate look?"* It runs on your own Vercel project (or any Node server) and your own Postgres, and fits comfortably in free tiers.

![The People view: every link you sent, whether it was opened, time spent and what they looked at](docs/screenshots/people.png)

## Pick how much it tracks

You choose one of three modes with one option. The difference is what gets stored on the visitor's device and how visits are grouped.

| Mode | Config | Everyone else | People you sent a named link to |
| --- | --- | --- | --- |
| **Anonymous for everyone** | `persist: 'none'` | Nothing stored in the browser. Page loads are grouped per day by a salted hash that cannot be reversed or linked across days. | The visit that carries the link is attributed to it; later visits are not. |
| **Anonymous, except named links** | `persist: 'link'` | Same as above. | Full person-level tracking from the moment they open the link, on every later visit from that browser. |
| **Full tracking** (default) | `persist: 'localStorage'` | A random id in localStorage groups visits into people across days, plus a session cookie. | Same, with the link's name attached. |

```ts
initDossier({ persist: 'link' }); // or 'none', or leave it out for full tracking
```

With the script tag it is `data-persist="link"`. The first two modes write nothing to cookies or storage for anonymous visitors (the only exception is `?dossier=off`, which stores the opt-out the visitor asked for), never send their IP to a third party, and store at most a truncated IP. Exactly what each mode keeps is listed in [docs/privacy.md](docs/privacy.md), so you can decide whether you need a consent banner.

## How it works

1. **You make a link per person.** In the dashboard, "New link" → `Admissions office` gives you `yoursite.com/?to=admissions-office` (or `?to=k7m2xq4` if you'd rather the URL not say who it's for). The tag is removed from their address bar as soon as the page loads.
2. **They open it.** A small first-party script (16 KB, 6.5 KB gzipped) records the visit: which sections were on screen while they were actually active, clicks, scroll depth, custom events you send, and optionally a session replay.
3. **You get told**, if you want: a push notification (ntfy), a Discord or Slack message, or a webhook the first time each link is opened and whenever its recipient comes back after a quiet spell.
4. **You check the dashboard**, probably from your phone, probably more often than is healthy. Each link shows opened or not, first and last visit, active time, top sections, the goals they reached ("Reached out", "Got the resume"), and a 14-day strip of the days they came back.

Visits without a link still show up under "Everyone else". In full tracking mode they are grouped into people by browser storage, an optional fingerprint, and IP + browser matches. That's a decent guess, and the dashboard says so. The named link is the part you can trust.

| A person | A visit, with replay |
| --- | --- |
| ![Person page](docs/screenshots/person.png) | ![Session timeline and replay](docs/screenshots/session.png) |

It also has a map (an inline SVG, no tile servers), a content view for "which sections get attention across everyone", a bot review page, and retention settings. It's built to be read on a phone:

<p>
  <img src="docs/screenshots/phone-people.png" width="260" alt="People view on a phone">
  <img src="docs/screenshots/phone-person.png" width="260" alt="Link page on a phone">
</p>

## Try it without setting anything up

```bash
git clone https://github.com/trevor050/dossier && cd dossier
npm install
npm run demo
```

That runs the real dashboard on an in-memory Postgres ([PGlite](https://pglite.dev)) full of invented people, at `http://localhost:8787/api/admin`. It also serves a sample site at `http://localhost:8787/`; click around it (try `/?to=whoever`) and you'll show up in the dashboard a few seconds later, replay included.

## Set it up for real (about ten minutes)

You need a Postgres database. On Vercel the quickest is Neon from the Marketplace (`vercel integration add neon`), which sets `DATABASE_URL` for you. [Neon](https://neon.tech) and [Supabase](https://supabase.com) both have free tiers that are plenty for this; anything that speaks Postgres works.

**1. Install and scaffold** (in the project you deploy to Vercel):

```bash
npm install @trevor050/dossier
npx dossier init
```

> Not on npm yet. Until it is: `npm install github:trevor050/dossier`

`init` adds two files, `api/collect.ts` and `api/admin.ts`, each a one-line re-export. Two Vercel Functions total, so it fits the Hobby plan. They work next to a static site (plain HTML, Astro, Vite) with no adapter.

**2. Set two environment variables** in Vercel, and in a local `.env` for the next step:

```bash
DATABASE_URL=postgres://...
DOSSIER_ADMIN_TOKEN=...   # at least 16 characters; `npx dossier token` makes one
```

**3. Create the tables:**

```bash
npx dossier migrate
```

**4. Add the tracker** to your site:

```html
<script defer src="/api/collect" data-persist="link"></script>
```

Or from a bundled app (Astro, Vite, Next.js):

```ts
import { initDossier } from '@trevor050/dossier/client';

export const dossier = initDossier({ persist: 'link', ignore: import.meta.env.DEV });
```

**5. Deploy, open `/api/admin`, sign in, make your links.**

Step-by-step guides for plain HTML, Astro, Vite, Next.js and a plain Node server (`npx dossier serve`), plus every option and environment variable, are in [docs/setup.md](docs/setup.md). To run it on your own box (Docker, Docker Compose with Postgres, Cloudflare Tunnel and Access), see [docs/self-host.md](docs/self-host.md). One instance can serve several sites, each with its own data, settings and server key for backend events ([sites](docs/setup.md#sites)).

## Get notified

Set `DOSSIER_NOTIFY_URL` and redeploy. The fastest way to a phone notification is [ntfy](https://ntfy.sh): install the app, subscribe to a topic name nobody would guess, and use its URL.

```bash
DOSSIER_NOTIFY_URL=https://ntfy.sh/dossier-7f3k2q9x-yourname
DOSSIER_PUBLIC_URL=https://yoursite.com     # so the notification links to the dashboard
npx dossier notify-test                     # sends a sample to check it works
```

You get one notification the first time each named link is opened, and another when its recipient comes back after 6 quiet hours (`DOSSIER_NOTIFY_RETURN_HOURS`). Discord and Slack webhook URLs are recognized automatically; any other URL gets a JSON payload. Bots never notify, and each open is announced once even with many serverless instances. Details in [docs/setup.md](docs/setup.md#notifications).

## Telling it what to measure

Time is attributed to whatever is on screen while the visitor is present (tab visible, some sign of life in the last 30 seconds). With no markup at all, the page is split at its `h1`/`h2`/`h3` headings and each heading's text is what you see in the dashboard. To name sections yourself:

```html
<section id="projects">…</section>          <!-- any section with an id -->
<div data-section="resume">…</div>          <!-- or name it explicitly -->
<button data-track="download-resume">…</button>  <!-- clicks and hovers -->
```

For things that aren't scrollable DOM, like modals or a canvas scene, tell it directly:

```ts
dossier.enter('resume-overlay'); // time now counts toward "resume-overlay"
dossier.leave('resume-overlay');
dossier.track('contact_intent', { kind: 'email' });
```

Custom events appear on each visit's timeline. Name the ones that matter as goals, and every link and person that reached one gets a badge:

```bash
DOSSIER_GOALS="contact_intent:Reached out,download_resume:Got the resume"
```

Session replay is off unless you ask for it: `data-replay="0.25"` on the script tag, or `initDossier({ replay: 0.25 })` to record a quarter of sessions. Replay and fingerprinting only run for visitors whose browser Dossier is allowed to store ids in. All client options are in [docs/setup.md](docs/setup.md#client-options).

## Privacy, honestly

Dossier is **first-party and self-hosted**: the script is served from your domain, data goes to your database, and nothing is sent to a third party unless you turn on IP enrichment or notifications. There's no ad network, no cross-site tracking, no data sharing.

A named link shows that its URL was opened, not who opened it, because links can be forwarded or guessed.

In full tracking mode it is **not anonymous** and doesn't pretend to be. Its whole job is to tell you that a specific person opened a specific link. It stores IP addresses and user agents, can record session replays, and groups visits into people. The cookieless modes store far less (see the table above), but they still record what an anonymous visitor did on your site, keyed by a pseudonymous daily id. If you use Dossier, the people you send links to should be able to find out that you do. You are the operator, so disclosure and compliance with whatever applies to you (GDPR, the ePrivacy rules on device storage, CCPA, your school's policies, etc.) are your responsibility. This README is not legal advice.

What it gives you to be decent about it:

- **Cookieless modes.** `persist: 'none'` or `persist: 'link'` keep anonymous visitors' browsers untouched. Their visitor id is a hash with a salt that is replaced every day and deleted after a day, so the same person is someone new tomorrow and nobody can recompute who they were.
- **IP storage policy.** `DOSSIER_IP_STORAGE=truncated` keeps only the network (`203.0.113.0`, an IPv6 /48) and `none` keeps no address at all. Cookieless visits are always truncated at most and never get reverse DNS or third-party lookups.
- **Global Privacy Control and Do Not Track are honored by default.** Browsers sending either are not tracked at all. (Brave sends GPC by default, so expect to miss some Brave users. That's the point.)
- **Opt-out link.** Anyone can visit `yoursite.com/?dossier=off` to stop being tracked in that browser, permanently. `?dossier=on` undoes it. Handy for excluding yourself too.
- **Replay masks every input by default**, plus anything marked `data-dossier-mask`; `data-dossier-block` elements aren't recorded at all.
- **Fingerprinting is off by default.** Turn it on with `fingerprint: true` if you want visits linked across cleared storage.
- **Retention**: human visits 365 days, bot visits 30, replays 30 by default; change them in Settings. Expired data is deleted automatically.
- **Delete a person**: one button removes them and everything derived from them, including IP lookups and identity links.

The full list of what's collected in each mode, where it's stored and who else sees it is in [docs/privacy.md](docs/privacy.md).

## IP enrichment (optional)

Off-Vercel, or for network names ("Example University", "Comcast"), Dossier can look up visitor IPs. Every provider is opt-in, cached for 30 days, and skipped for obvious bots and for cookieless visits:

| Provider | Turn on with | Free tier (checked Nov 2026) | You get |
| --- | --- | --- | --- |
| Vercel geo headers | nothing, automatic on Vercel | included | city, region, country, coordinates |
| [IPinfo Lite](https://ipinfo.io/lite) | `IPINFO_TOKEN` | free, unlimited requests | country and network (ASN) only |
| IPinfo paid plans | `IPINFO_TOKEN` + `IPINFO_API=standard` | paid | city, coordinates, organization |
| [ipwho.is](https://ipwhois.io/documentation) | `DOSSIER_IPWHOIS=1` | 1,000 requests/day per client IP | city, coordinates, ISP |
| Reverse DNS | on by default, `DOSSIER_PTR=0` to disable | your DNS resolver | hostnames like `*.campus.example.edu` |

With all of it off, everything still works; you just see less about where people were.

## Architecture

```
your site ──<script src=/api/collect>──▶ GET  /api/collect   tracker script, lazy replay/fingerprint chunks
          ──events, summaries────────▶ POST /api/collect   validate → bot score → enrich → Postgres → notify
          ──replay chunks────────────▶ POST /api/collect?kind=replay
your backend ──bearer server key─────▶ POST /api/collect?kind=server   joined to a session when one matches
you ──────────────────────────────────▶      /api/admin     dashboard (Preact, bundled in) + JSON API
```

- **`src/client`** is the tracker: an activity clock (active vs idle vs hidden), section dwell, link capture, privacy switches and persistence modes. No runtime dependencies; rrweb and FingerprintJS are fetched from the collector only when enabled.
- **`src/server`** has two Web-standard `Request → Response` handlers. Vercel runs them via `export default { fetch }`; `src/server/node.ts` adapts them for plain Node.
- **Identity** (`src/server/identity.ts`): every request in full tracking mode adds weighted, time-decaying edges between the visitor id, session cookie, optional fingerprint and IP + user agent (never IP alone). A chain of evidence is only as strong as its links (product), and independent shared signals add up (noisy-or). Visitors above 0.5 confidence are grouped. Cookieless visitors (`src/server/cookieless.ts`) get a daily salted hash instead and never join the graph. See [docs/identity.md](docs/identity.md).
- **Bots** (`src/server/bot.ts`): additive score from the user agent, `navigator.webdriver`, missing Accept-Language, datacenter networks, request velocity and zero-interaction sessions. Bots are kept out of People, the map, the identity graph and notifications, and you can override either way.
- **Notifications** (`src/server/notify.ts`): claimed in a table so each open is sent once across instances, then posted in the background with the platform's `waitUntil`.
- **Sites** (`src/server/sites.ts`): every row carries a `site_id`; the collector picks the site from the page's origin, and identity, salts and links never cross sites. Team networks (`src/server/network.ts`) are a salted daily hash of the client network, shared across sites only to leave your own traffic out.
- **Postgres** with versioned migrations (`npx dossier migrate`). Demo mode and the tests use PGlite, so the same SQL runs everywhere.

## Development

```bash
npm install
npm run build        # bundles the tracker and dashboard, then compiles TypeScript
npm test             # unit + integration tests against PGlite
npm run typecheck
npm run demo         # dashboard on fake data at localhost:8787
```

`node scripts/e2e.mjs` drives a real Chromium through the sample site and checks the result through the admin API (needs `npm run demo` or `dossier serve --sample` running). `E2E_OBSERVER_DELAY_MS=5000 node scripts/e2e.mjs` also checks delayed visibility callbacks. `node scripts/screenshots.mjs` regenerates the images above from the demo.

## License

MIT
