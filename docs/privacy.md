# What Dossier collects

Dossier supports several privacy modes per site, from aggregate-only backend metrics and relayed cookieless visits with no IP storage, to native cookieless analytics, named links, and full browser tracking. The operator picks the mode per site (see [presets.md](presets.md)), and the collector enforces it regardless of what a client sends. Even pseudonymous visit data is personal data in many legal systems, so this page states what each mode stores to help you disclose it accurately and decide what you need (a privacy notice, a consent banner, neither). It is not legal advice; you, as the operator running Dossier, are responsible for telling visitors and for complying with the laws that apply to you (GDPR and the ePrivacy rules in the EU/UK, CCPA in California, and so on).

## At a glance, per mode

The `persist` option ([setup](setup.md#privacy-modes)) decides how much is kept. "Anonymous visitor" means anyone in `'none'` mode, and anyone in `'link'` mode who has not arrived through a link tag in that browser.

| | Anonymous visitor (`'none'`, untagged `'link'`) | Tracked visitor (`'localStorage'`, `'cookie'`, tagged `'link'`) | Relay visitor (`'none'` with host transport) |
| --- | --- | --- | --- |
| Cookies | None (except the `optOutCookie`, if you configured one and the visitor opts out) | `dossier_scid` (first-party session cookie); with `'cookie'` also `dossier_vid` (one year); the `optOutCookie` if the visitor opts out | None, apart from an explicit opt-out |
| localStorage / sessionStorage | Nothing (except the opt-out flag, only if the visitor uses `?dossier=off` or an opt-out parameter, and no `optOutCookie` is configured) | Visitor id, link tag, fingerprint id (if enabled) in localStorage; session id, last activity and the replay decision in sessionStorage | Nothing, apart from an explicit opt-out |
| Visitor id | `cl_` + a hash of a daily random salt, the site, the IP and the user agent. Reuses yesterday's ID only for a session still active from that day | A random id that lasts until the visitor clears site data | `cl_` derived on the host with a host-owned daily salt. The collector applies the same active-session rule |
| IP address stored | IPv4 /24 or IPv6 /48 at most (nothing with `DOSSIER_IP_STORAGE=none`) | As set by `DOSSIER_IP_STORAGE`: full by default | None. An optional /24 or /48 is used in memory and discarded |
| Reverse DNS, IPinfo, ipwho.is | Never | Only if enabled, and only with full IP storage (IPinfo / ipwho.is also with truncated storage, on the network address) | Never |
| Grouping into people | A visit can continue into the following UTC day. No identity graph | Across days, through the identity graph ([identity.md](identity.md)) | A visit can continue into the following UTC day. No identity graph |
| Session replay, fingerprinting | Always off | Only if you enable them | Off |
| Events, time per section, scroll depth, pages, referrer, device, approximate location | Stored | Stored | Stored. Network organization and optional country come from relay enrichment |
| Web vitals, script errors, 404s, form events, chat counts (when enabled) | Stored as events; nothing written to the device | Stored as events | Stored as analytics events when enabled |
| Chat text and pre-chat form fields (only with `chatCapture: true`) | Sent to the collector | Sent to the collector | Browser capture disabled. Personal server messages require `relay_messages=true` |

In `'link'` mode a link tag the browser has not kept before makes it a tracked visitor only after the collector confirms the tag is a link you created. Until then, and for good if the tag is unknown, nothing is written to the device and the visit is handled as anonymous (the tag itself is still recorded with that visit).

The collector enforces the site's native `persist` setting even when a browser submits persistent IDs. With `none` it uses cookieless IDs and discards replay. With `link` it requires a registered link or an already linked session for persistent IDs.

### The opt-in features

| Feature | What is sent | What is never sent |
| --- | --- | --- |
| Clicks (always on) | For links, buttons and `[data-track]` elements: the destination host and path, the `data-track` name, and the element's label (its `aria-label`, else its visible text, at most 60 characters) | Anything typed into a form, values of inputs, and any text inside an element marked `data-dossier-private` |
| `vitals` | Five timing numbers (LCP, INP, CLS, FCP, TTFB) and the page path, once per page load | Anything about page content or the interactions themselves |
| `errors` (on by default) | The scrubbed error message (up to 300 characters), the script path without its query or fragment, line and column. At most five per page load | Stack traces, complete URL queries and fragments |
| `notFound()` / the 404 meta tag | The missing path, and the referring site's host or `internal` | The full referring URL |
| `forms` | The form's name, the field name that failed validation, and active time before the first field was focused | Any field value |
| `chat()` | The widget event (click, ready, open, message...), who sent a message, timing | Message text and form fields, unless `chatCapture` is on |
| `chatCapture` | Message text (up to 2,000 characters) and pre-chat form fields (up to 20, values up to 500 characters), with the page and session they came from | |

The tracker and collector mask recognizable email addresses, JWTs, long tokens, IP literals and URL query or fragment values in errors. Keep sensitive values out of error messages even with scrubbing enabled. Chat text and pre-chat forms can contain names, email addresses and anything the visitor typed. With `chatCapture` on, mention the chat in your privacy notice the same way you would for a contact form.

### The daily salt

For anonymous visitors the collector computes `SHA-256(salt, site, IP, user agent)` and keeps 24 characters of it as the visitor id. The default site uses the page's host, and other sites use their site ID. Each site has its own salt. A salt is 32 random bytes, created on the first visit of each UTC day and stored in `dossier_salts` or `dossier_site_salts`. While yesterday's salt is available, the collector can continue a session under yesterday's ID only when the session was active less than 30 minutes ago. Once that session expires, the next visit uses today's ID. The collector deletes salts older than yesterday. After deletion, the stored ID remains a pseudonymous identifier for the analytics retention period.

## Stored in your database

| Data | Where it comes from | Why |
| --- | --- | --- |
| Visitor id | Created in the browser and kept in localStorage or a cookie; or, for anonymous visitors, derived by the collector as above | Recognize the same browser on later visits (tracked) or group one day's page loads (anonymous) |
| Session id | sessionStorage; or derived by the collector (30 minutes of inactivity ends a session) | Group one visit's events |
| Session cookie id (`dossier_scid`) | First-party session cookie, cleared when the browser closes (tracked visitors only) | Link visits within a browser session if localStorage is cleared |
| Link tag (`?to=...`) | The URL you sent; then kept in localStorage for tracked visitors | Attribute visits to the person you sent the link to |
| IP address (full, truncated or none) | The request | Bot detection, approximate location, grouping visits |
| User agent, Accept-Language | Request headers | Browser/OS display, bot detection |
| Screen size, time zone, language, `navigator.webdriver` | The tracker | Device display, bot detection |
| Page path, referrer | The tracker | Where they came from, what they opened |
| Events (see [setup.md](setup.md#what-gets-sent-automatically)) and your custom events | The tracker | The timeline and goals |
| Time per section, scroll depth, active/idle time | The tracker | "What they looked at" |
| Session replay (only if enabled and sampled, never for anonymous visitors) | rrweb, in the browser | Watching the visit back |
| Fingerprint id (only if `fingerprint: true`, never for anonymous visitors) | FingerprintJS open source, in the browser | Linking visits across cleared storage |
| Approximate location, network name | Vercel geo headers and/or the enrichment providers you enabled | Map, "where" line |
| Reverse DNS hostname | Your DNS resolver (full IP storage only) | Network name, bot detection |
| Notification log | The collector, when notifications are on | Making sure each link visit is announced once |
| Web vitals, script errors, 404s, form and chat events (as enabled) | The tracker | Site quality and funnels |
| Chat text and pre-chat form fields (only with `chatCapture: true` and the site's `chat_capture` setting) | Your chat widget, through `dossier.chat()` | The inbox: keeping every conversation with you |
| Inbox messages (only if a site's backend posts them) | Your backend, with the site's server key | Keeping every form submission, with whether its email went out |
| Site id | Which of your sites the visit belongs to, from the page's origin | Keeping each site's data separate |
| Daily network hash | The collector: `SHA-256(network salt of the day, network)`, where the network is the full IPv4 address or the IPv6 /64 | Recognizing team traffic and attaching server events to visits, for one UTC day ([below](#multi-site-and-team-exclusion)) |
| Server events (only if a site's backend sends them) | Your backend, with the site's server key | Events a browser cannot report (a delivered form, a payment) |

Dossier does not read form contents (beyond what a replay would show, and replay masks all inputs by default; `forms: true` reports only form and field names), does not use third-party cookies, and does not follow people across other websites.

## Shared with third parties

Nothing, by default, except:

- **Your host and database provider** (Vercel, Neon, Supabase...), which process everything above as part of running your site.
- **IPinfo**, only if you set `IPINFO_TOKEN`: receives IP addresses of tracked visitors (the network address with truncated storage).
- **ipwho.is**, only if you set `DOSSIER_IPWHOIS=1`: the same.
- **Your DNS resolver**, for reverse lookups (on by default with full IP storage, `DOSSIER_PTR=0` to disable): sees the IP addresses being looked up.
- **Your notification service** (ntfy, Discord, Slack or your webhook), only if you set `DOSSIER_NOTIFY_URL`: receives the link's label, the page, the approximate location, the browser and device of named-link visits, and a link to your dashboard. Notifications are only sent for named links, never for anonymous visitors without one.

The tracker script, replay recorder and fingerprint library are all served from your own domain.

## Do I need a consent banner?

This depends on where you and your visitors are, so take it as orientation, not advice.

- **Storing on the device.** EU and UK rules (the ePrivacy Directive, PECR) require consent before storing or reading information on a visitor's device unless it is strictly necessary for a service they asked for. Analytics ids in localStorage or cookies are generally not strictly necessary. In `'none'` mode, and for anonymous visitors in `'link'` mode, Dossier stores nothing on the device, which is the usual basis for running analytics without a banner. In `'localStorage'` and `'cookie'` modes it does store ids, and in `'link'` mode it does for the people you sent a link to.
- **Processing personal data.** Under GDPR, the derived ids, truncated IPs and event history are still personal data, even if pseudonymous. You need a lawful basis (operators of cookieless analytics usually rely on legitimate interests) and a privacy notice that says what you collect.
- **Named links.** You chose to track the person you sent the link to. Tell them, for example in the message that carries the link or on your privacy page, and remember they can forward it.

## Controls

- **Modes**: `persist: 'none'` or `'link'` keeps anonymous visitors' devices untouched; see the table above.
- **IP storage**: `DOSSIER_IP_STORAGE=truncated` or `none`.
- **GPC and Do Not Track** are honored by default for analytics and replay. The tracker option is `respectPrivacySignals` and the site setting is `respect_privacy_signals`. The collector still accepts chat messages submitted to sites with chat capture enabled.
- **Opt-out**: `?dossier=off` on any page stops tracking that browser permanently; `?dossier=on` reverses it. A site can add its own parameters for the same thing (`optOutParams`, e.g. `?isteam` for staff). `optOut()` / `optIn()` from the client package let you build a toggle. This is the one value written to the device in every mode, because the visitor asked for it: a localStorage flag, or, with `optOutCookie`, a first-party cookie (`<name>=1`, one year) that the site's own server can also read and set, for example to keep staff out of analytics.
- **Replay masking**: every input value is masked; `data-dossier-mask` masks text, `data-dossier-block` excludes an element entirely. Replay is off unless you set a sample rate, and never runs for anonymous visitors.
- **Fingerprinting**: off unless you set `fingerprint: true`, and never for anonymous visitors.
- **Retention**: configurable in Settings (defaults: 365 days for human visits, 30 for bots, 30 for replays), for every site of the instance at once. Expired rows are deleted during normal traffic, from Settings → "Run cleanup now", or with `npx dossier prune`. Cached IP lookups expire after 30 days, daily salts after one day.
- **Deletion**: "Delete all data" on a person removes their visitor records, sessions, events, replays, IP history, identity links, inbox messages joined to them, notification log and cached lookups for IPs nobody else used. `dossier inbox rm --email` deletes everything an email address sent.
- **Bots** are kept for 30 days by default so you can review the filter, and are never added to the identity graph or announced in notifications.

## Inbox

The [inbox](inbox.md) stores what people send you: form submissions your backend posts and, on sites that turn on `chat_capture`, chat lines from the tracker. Per message it keeps:

- what the sender wrote: subject, name, email, organization, phone, the message, other form fields, and for chats who wrote each line;
- the topic, the page it was sent from and the site's host, and whether your notification email went out (and through which provider);
- the session and visitor it was joined to (if any), the day's network hash, the network organization name (from the local table or the joined visit), and city, region and country (sent by your backend, from the platform's location headers, or copied from the joined visit);
- whether it was a team test, and when it arrived.

An IP address sent with a message is used in memory to compute the network hash and look up the network organization, and is never stored. Messages are kept until you delete them: they are not covered by the retention windows, because they are correspondence, not analytics. Delete one message or conversation from the dashboard or `dossier inbox rm`, everything from an email address with `dossier inbox rm --email`, and "Delete all data" on a person also deletes the messages joined to them. Mention the contact form and chat in your privacy notice as you would without Dossier.

## Multi-site and team exclusion

One Dossier instance can hold several [sites](setup.md#sites). Every stored row carries its site's id, and nothing crosses sites: visitor and session ids, the identity graph, link tags and cookieless salts are all per site, so two sites of one instance never learn that they saw the same person.

**Daily network hash.** Every session and every event stores `nh_` + 22 characters of `SHA-256(salt, network)`, where the network is the full IPv4 address or the /64 of an IPv6 address and the salt is a separate instance-wide random value per UTC day (the `_network` rows of `dossier_site_salts`, deleted after a day like the others). It is stored for anonymous visitors too: it is a salted hash, not the address, and it becomes impossible to link to an address, or to the next day's hash, once the salt is gone. It is instance-wide on purpose, because its two uses span sites:

- **Team exclusion.** A network that loads a site marked `team` (a staff or demo host), or signs in to the dashboard through Cloudflare Access, is recorded in `team_networks` (day, hash, and which of the two it was) and its traffic on every site is flagged as team for the rest of that UTC day, including visits earlier that day. Views leave team traffic out unless you include it. Rows in `team_networks` are deleted after seven days; they cannot be tied to an address once the day's salt is gone. A dashboard user's email from Cloudflare Access is checked against `DOSSIER_ADMIN_EMAILS` and never stored.
- **Server events.** A site's backend may send the visitor's IP with an event (a contact form it delivered, for example). The IP is used in memory to compute the day's network hash, which can attach the event to that visitor's session; the IP itself is not stored, and neither is a user agent sent with it. Only the event name, time, page, the properties your backend chose to send and the network hash are kept.

The network hash is never used to merge visitors into people; that still happens only through the identity graph, within one site.

## Named links and identity

Named links are the honest part: you know who you sent `?to=admissions-office` to, and the recipient's visit is attributed to that link. If they forward it, the forwarded visits show up under the same link as additional people.

In full tracking mode, visits without a link are grouped by inference: shared browser storage, session cookies, an optional fingerprint, and IP + browser matches that fade within hours. This can be wrong in both directions (a shared office network, a cleared browser). The dashboard shows what evidence linked any two visits. Anonymous visitors in the cookieless modes are never grouped by inference.

## Suggested disclosure

Something like this, adjusted to the mode and options you actually use.

For `'none'`, or `'link'` with anonymous visitors in mind:

> This site uses self-hosted analytics that stores nothing on your device. It records which pages and sections are viewed and for how long, your approximate location, and your browser and device, under a pseudonymous identifier that changes daily. A session still active at midnight UTC can keep its identifier until it ends. Your IP address is shortened before it is stored. Data is kept for up to [365] days and is not shared with third parties. If you arrived through a personal link I sent you, your visits are associated with that link and remembered in your browser so I can see when you come back. Your browser's Global Privacy Control or Do Not Track setting is respected. To opt out, visit [yoursite.com/?dossier=off].

For full tracking:

> This site uses a self-hosted analytics tool. It records which pages and sections you view, how long you stay, your approximate location, and your browser and device, and keeps an identifier in your browser to recognize return visits. If you arrived through a personal link, your visits are associated with that link. [Some sessions are recorded for replay, with form inputs masked.] Data is kept for up to [365] days and is not shared with third parties [except IPinfo, which receives IP addresses for location lookups]. Your browser's Global Privacy Control or Do Not Track setting is respected. To opt out, visit [yoursite.com/?dossier=off].

## Metrics, signals and read tokens

The optional [metrics module](metrics.md) stores only aggregate numbers per hour or day bucket (`metric_points`), producer freshness timestamps (`metric_sources`), 7-day idempotency keys for `add` batches (`metric_batches`), and host-authored timeline markers or open/resolved conditions (`signals`, `signal_transitions`). It stores no visitor IDs, session IDs, IP addresses or page rows, regardless of the site's visit privacy mode. Metrics describing people can set a minimum contributor threshold (`k`) with complementary suppression applied across the whole response, and on sites with `k` metrics signal titles must match registered templates rather than free text. Metric points and signals are kept until deleted with `dossier metrics delete` or `dossier signals delete`.

The optional [embed module](embed.md) issues hashed, site-scoped read tokens (`dsr_`) stored in `site_read_tokens`. A read token can only read analytics and metrics routes for its own site ([relay.md](relay.md#path-policy-and-dashboard-access)) and never exposes raw IPs or writes data.

## Local network organization lookup

The optional local ASN table uses iptoasn's public-domain ip2asn-combined dataset (PDDL 1.0). Lookups run locally and send no visitor IP to the dataset provider. The collector runs the lookup in memory once per session in every privacy mode (for [relay sites](relay.md), on `enrich.prefix` unless the relay supplies `asn`/`org`) and stores only the resulting ASN (`net_asn`) and organization name (`net_org`), never the input IP. Existing IP storage rules above apply independently. See [setup](setup.md#local-network-organization-table).
