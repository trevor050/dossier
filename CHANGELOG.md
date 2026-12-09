# Changelog

## 0.4.0 (unreleased)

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
