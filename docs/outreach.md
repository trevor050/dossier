# Outreach attribution

When you email people and they visit your site, Dossier can tell you who from the campaign visited, how sure it is, and what the visit showed. It keeps two kinds of numbers strictly apart:

- **Ground truth**: what your send manifests or CRM say happened (sent, bounced, replied, call booked).
- **Inferred**: site visits that Dossier matched to a prospect, each with a confidence and the evidence behind it.

The two are never added together, and a match is evidence, not identification. A tracked link can be forwarded, and a town or a network can belong to someone else.

## 1. Set up the site

Outreach works per site. These settings tune it (`dossier site set <site> key=value`):

| Setting | Example | What it does |
| --- | --- | --- |
| `link_params` | `o` | Query parameter of tracked links. The tracker captures it and removes it from the address bar. Default `to`. |
| `sender_check_page` | `/contacted` | A page recipients open to check that your email is real. Visits to it are "sender checks" in Campaigns and the hot strip. |
| `intent_pages` | `/pricing=15,/contact=10,/services/*=5` | Lead score weights and the "Deepest intent" steps. `/x/*` matches subpages. Default `/pricing=15,/contact=10`. |
| `campaign_pages` | `/offer,/contacted,/pricing` | Pages mostly campaign recipients open. They strengthen the town signal (below). |
| `own_domains` | `example.com,example-mail.com` | Your own domains. A scan of one never points at a prospect, and they never become a prospect's domain. |
| `home_region` | `US:CA\|California` | Country and region codes or names where your prospects are. Adds the region bonus to the town signal and flags a tracked link used from elsewhere as possibly forwarded. Unset: neither applies. |
| `target_words` | `school,district,township,county` | Words that mark a network organization as a target account. Default: public-sector words (schools, districts, towns, counties, libraries, police, government). `-` turns it off. |
| `non_cold_arms` | `RFP-SPEC-REQUEST` | Arms that are not cold outreach (a spec request to a buyer, a warm intro). Their sends are shown, matched and counted, but left out of the reply-rate and visit-rate denominators (and numerators). Each send is classified by its own arm; a blank arm is cold. Default: none (every arm is cold). |
| `arm_segments` | `K12:school,TOWN:town,SMB:business` | Arm prefixes that set a prospect's segment when the import does not (`school`, `town` or `business`). Unset: the segment is inferred from the organization name. |
| `k12_networks` | `EduNet` | Names of shared education networks (a state research and education network). A visit from one on campaign pages shortly after a school send hints at that county's school prospects. Unset: no hint. |
| `conversion_events` | `contact,form_delivered` | Event names (from the tracker or your backend) that count as a contact conversion. Default `contact,form_delivered,contact_submitted`. |

Network organizations (for Accounts and the organization signal) come from IP enrichment: IPinfo when configured, or the local ASN table (`dossier enrich build-asn`). Without either, prospects can still match through links and domain scans.

## 2. Send manifests

A manifest is the CSV a wave of emails goes out from, one row per email. Column names are flexible (case, spaces, dashes and underscores are ignored):

| Column | Also accepted as | Notes |
| --- | --- | --- |
| `email` | `contact_email`, `work email` | Required, unless the row has a `token`. |
| `name` | `contact_name`, or `first` + `last` | |
| `org` | `org_name`, `organization`, `company`, `district`, `account` | |
| `title` | `contact_title`, `job title` | |
| `campaign` | `sequence`, `list` | Default: the row's `arm`, else the file name. |
| `arm` | | A/B arm. |
| `sender` | `sender_mailbox`, `from` | The mailbox the email went out from. |
| `segment` | `type`, `vertical`, `sector` | `school`, `town`, `business`, or free text that maps to one. |
| `county` | | May be `County/Town`, which also gives a town. |
| `towns` | `town` | `;`-separated towns where the prospect's visitors are. **Replaces** the towns derived from a public body's name. |
| `website`, `domains` | | Domains of the prospect besides their email domain. Domains in `notes` and every `cc` domain count too. |
| `send_order` | `lead_number` | |
| `send_window_et` | | With a file name that starts `YYYY-MM-DD`, gives the planned time. |
| `planned_at` | `scheduled_send` | Planned time. |
| `sent_at` | | **The actual send time.** |
| `bounced`, `replied`, `door1`, `door2`, `call_booked`, `opted_out`, `excluded` | | `yes`, `y`, `true`, `1` or `x` count as true. |
| `stage` | `status` | A pipeline stage (see section 7). |
| `reply_type`, `notes`, `hook` | | Kept with the send. |
| `token` | `code`, `o` | An existing link code to keep (for example tokens you already sent). Otherwise Dossier makes one. |
| `page` | `landing_page` | Landing path of the person's link. |

Times without an offset (`planned_at`, `sent_at`, `send_window_et`) are read as US Eastern time (America/New_York). Include an offset or `Z` to avoid ambiguity.

**A row without `sent_at` is planned, not sent.** It counts in no denominator and gets no visits until the send time is filled in. The dashboard shows how many sends are still unconfirmed. `--assume-sent` treats planned times as sent; that is a measurement compromise, so say so wherever you quote numbers made with it. Times without an offset are read as US Eastern time (the format of the reference manifests); write ISO times with an offset (`2026-12-09T09:24:00-05:00`) to avoid any doubt.

## 3. Import and get the links

```sh
npx dossier outreach import 2026-12-09-wave1.csv --site acme --out wave1-links.csv
npx dossier outreach list --site acme
```

- Each person gets a tracked link: a Dossier link whose code is their outreach token, for example `https://acme.example/?o=k3m9x2a`. `--out` writes one link per row (email, name, org, campaign, token, link). The file contains personal data: keep it private.
- **Re-running is safe.** A send is keyed by (file name, email, campaign, arm). Changed cells update the send, empty cells keep what is stored, and outcome columns follow the file, so a corrected "bounced" clears. The same person in the same campaign keeps the same link across files.
- One link per contact per campaign and arm; a token already owned by another contact is refused.
- `--campaign` sets one campaign for every row; `--page` sets the landing path for new links.
- Without `DATABASE_URL`, the command uses the admin API (`DOSSIER_PUBLIC_URL` and `DOSSIER_ADMIN_TOKEN`).

Outreach links stay off the People view's link list; their visits show on Prospects. Opening a link still triggers the usual link notifications when they are configured.

Admin API (all take `?site=`): `GET ?api=prospects|campaigns|accounts&range=30d`, `GET ?api=prospect&id=<pid>`, `GET ?api=account&org=<name>&asn=<n>`, `GET ?api=hot`, `GET ?api=sends`, `GET ?api=send_analytics`, `POST ?api=outreach_import {filename, csv}`, `POST ?api=send {id, sent_at?, bounced?, replied?, door1?, door2?, call_booked?, opted_out?, excluded?, stage?}`.

## 4. Backend events

Two kinds of server events (`POST <collector>?kind=server`, see the self-hosting guide) feed outreach:

- **Domain scans.** If your site has a lookup tool (a security scanner, a domain checker), send `{"name": "lookup", "props": {"domain": "mail.district.example", "org": "<scanned organization>", "outcome": "report_ready"}, "ip": "...", "page": "/scan"}`. A scan of a prospect's own domain after the send is strong evidence. Browser-side `track('scan', {domain})` works too.
- **Conversions.** A delivered contact form (`contact`, `form_delivered`, or any name in `conversion_events`). It counts as a conversion on the matched visit.

## 5. How a visit is matched

Every visit (a browser session plus the server events joined to it, or a group of server events from one network on one day) is checked against every prospect. The evidence comes in tiers, strongest first. Signals for one prospect combine as `1 - prod(1 - c)`:

| Tier | Signal | Confidence |
| --- | --- | --- |
| 1. Link | Their tracked link was opened | 0.99 (a forward looks the same) |
| 2. Recognized browser | A later visit from the one browser that opened their link (sites that remember browsers, not cookieless ones; a browser that opened several prospects' links is recognized as nobody) | 0.95 |
| 3. Own domain | A scan of their email, cc, website or noted domain (or a subdomain) | 0.95 |
| 4. Network | The visitor's network organization is their organization | 0.85 |
| 4. Network | The network belongs to a school or town body named for their town | 0.7 |
| 4. Network | The network organization shares most of its name with theirs | 0.6 |
| 5. Town | The visitor's city is their town within 14 days after the send: 0.35, +0.15 in the home region, +0.15 on campaign pages, +0.05 within 72 h, at most 0.7, divided by the square root of the number of prospects in that town | up to 0.7 |

Rules:

- **One visit, one send, one boundary.** Every piece of evidence is tied to one stored send. A link counts for its own send only: confirmed at or before the click, or planned before it (an inferred send, below). A link clicked before its own send is not evidence at all and never counts for another send. A recognized browser counts for the send its link counted for. Domain, network and town evidence counts for the latest send confirmed at or before it. A person in two arms of one campaign gets one link per arm.
- **Nothing before the send counts.** Only events at or after the selected send's boundary (its `sent_at`, or for an inferred send the first click of its link) count. Earlier events (a scan of their domain the day before, a form sent an hour before the second email) are shown on the timeline as "before outreach" and add to no count, conversion or score. A visit that starts before the send is still checked from the send onwards.
- **The strongest tier decides.** The highest tier with a candidate picks the prospect. Ranking and ambiguity use only that tier's evidence; weaker evidence is shown as explanation but never breaks a tie. A scan of prospect A's domain from prospect B's network credits A; two prospects matched equally by network stay ambiguous even if one of them also matches the town.
- A visit counts when the winner reaches **0.6** and no other candidate in its tier is within 0.2 of it. When two or more reach 0.4 within 0.2 of each other, the visit is **ambiguous** and counts for nobody.
- **A tracked link proves delivery.** A link used after its send's planned time credits that send even without `sent_at`, as an *inferred* send: marked "send inferred, not confirmed", counted under "Link used, not sent", and kept out of every denominator and rate until `sent_at` is filled in. A recognized browser is identity evidence too: it inherits that inferred send (still marked inferred, still out of denominators). Domain, network and town evidence needs a confirmed `sent_at`; such visits are listed as "send not confirmed".
- **One token, one contact.** An import that gives an existing token to a different contact is refused, naming the owner; a token that still ends up shared credits nobody.

Ambiguous visits and visits that point at an unconfirmed send are listed under "Visits not counted" with their candidates and evidence.

Bots and team networks never reach the matcher. A tracked link opened from more than one network on one day, from two or more cities, or from outside the home region is flagged "maybe forwarded".

## 6. The dashboard

- **Prospects**: one row per prospect with matched visits in the range. Score, match confidence (hover for the evidence), "email link opened" when the match came through their link, "maybe forwarded", campaign, first visit, last activity, visits, pages, engaged time, deepest intent, inferred conversions, and ground-truth outcomes. Click a row for every send and the full visit timeline. Below: visits not counted.
- **Campaigns**: results by arm, sender mailbox, sender domain, campaign or segment. Ground truth (sent, bounced, replied, reply rate, Door 1, Door 2, calls booked, opted out, planned but not sent) is all time; inferred columns (prospects who visited, visits, conversions, link opens, visit rate, sender checks) cover the range. Groups with fewer than 30 sent are marked "small n": differences between them are noise. A banner says how many sends are unconfirmed. With a `sender_check_page`, recent sender checks are listed with any "no thanks" clicks.
- **Accounts**: organizations behind the visits, without consumer ISPs, mobile carriers and cloud or VPN networks. Target organizations are flagged; linked prospects are listed. Click a row for its visits.
- **Hot right now**: prospects and target organizations active in the last 24 hours ("now" within the hour) and the sender checks of the last 24 hours, above every tab.

Prospects and Campaigns appear once the site has sends. Deep links: `#t=prospects&id=<pid>`, `#t=accounts&org=<name>&asn=<n>`, `#t=campaigns&by=sender`.

**Lead score.** A ranking aid, not a probability. Per visit: each intent page adds its weight (at most twice per rule), other pages +1 each (max 5), a phone or email link click +25, a form started +10, submitted +15, a contact conversion +40, a chat conversation +30, a domain scan +15, engaged time +1 per 30 seconds (max 20). A prospect or account adds its visits together, plus 10 per extra day it came back (max 30). The exact formula for the site is in the Score column's tooltip.

## 7. CRM sync

A CRM of record is a source of sends like a manifest. A connector implements `CrmSync` (`src/server/outreach/crm.ts`):

```ts
interface CrmSync {
  readonly source: string;                 // e.g. 'attio:wave_1_outreach_dec_2026'
  readonly links?: 'mint' | 'existing';    // 'existing': never invent link codes the emails did not carry
  pull(): Promise<CrmSendRecord[]>;        // one record per contact email + campaign + arm
  push?(rows: SendAnalytics[]): Promise<{ updated: number; failed: Array<{ externalId: string | null; error: string }> }>;
}
```

`syncFromCrm` upserts what `pull` returns. A record is matched first on its CRM id (`external_id`, unique per source), so an email change updates the same send; records without an id are keyed by source, email, campaign and arm. If several stored sends ever share one CRM id (possible only in data from an early 0.4 build), migration 8 keeps the most recently updated one, copies onto it the outcomes and notes it lacks, and marks the others as superseded: they stay in the table for provenance but count nowhere. Stages map to ground truth:

| Stage | Sets |
| --- | --- |
| Drafted, Scheduled, Sent, No reply | nothing (sent only with an actual send time) |
| Replied, Proposal, Won, Not interested | replied |
| Door 1 | replied, door1 |
| Door 2 | replied, door2 |
| Call booked | replied, call booked |
| Opt-out | opted out |
| Bounced | bounced |
| Excluded | excluded (never counted as sent) |

Outcomes from a CRM are **sticky**: a contact that moves from Door 2 to Call booked keeps Door 2. A record counts as sent only with its actual send time; a "Sent" stage without one is stored as planned and reported as a warning.

**One send, one row, whichever source came first.** A CRM record is its CRM id: two entries are always two sends, even for the same email, campaign and arm. A CRM record without a row of its own is matched to a manifest row of the same email that no CRM owns yet and that has the same campaign, or a send time (planned, else sent) within 12 hours of the record's; never by lead number or arm alone (CRM lead numbers can predate the final manifest, whose send order is only the time slot). The best candidate wins (same campaign, then the nearest time, then the same arm); two equally good candidates join nothing and are reported. **The match is made once** and stored (`send_manifest_rows`: one manifest row stands for one send, both ways); later imports of that row and later syncs follow the stored link, never a new guess. The CRM takes the matched row over: it moves into the CRM's source with its id, link, towns and domains (a CRM's domains are added to the manifest's), so the first sync of a list adds no second send for anyone the manifest already had. The other way round, a manifest row matched to a send a CRM owns may only set that send's link code (when it has none), towns and domains; everything else (sent time, outcomes, stage, hook, sender, names, campaign, arm), even when empty, stays the CRM's. A manifest row whose code differs from the send's existing code is skipped with a warning. Two manifests, or two CRM lists, are never joined this way.

**CRM notes.** Comments on the CRM record (for Attio, the threads on the list entry: auto-replies, "contact moved on") are stored per send in `crm_notes` and listed on the prospect under the sends table. They are context only: no outcome, score or match ever comes from them, and they are kept apart from `notes`, whose domains feed matching. Each sync replaces them.

`pushToCrm` sends inferred activity back per send, never into the CRM's ground-truth fields: send status (`sent`, `inferred_sent` with `sent_at_inferred`, or `planned`), visits, last visit, engaged seconds, lead score, hot (active in 24 hours), checked our email (opened the sender check page), scanned own domain, link opened (and how many credited visits came through the link), the best match confidence and its evidence tier, and the conversions of credited visits. `GET ?api=send_analytics` returns the same rows.

### Attio

```sh
ATTIO_API_KEY=... dossier crm sync attio --site my-site --list outreach_wave_1[,outreach_wave_2]
ATTIO_API_KEY=... dossier crm push attio --site my-site --list outreach_wave_1 [--out plan.json] [--apply]
```

`sync` reads every entry of each list (parent object: people, 500 per page), the entries' people (email, name, job title) and their companies (name, domains), and each entry's comment threads (a thread listed with more comments than the list endpoint embeds is read in full from the thread endpoint; the latest 50 notes are kept), then upserts them as source `attio:<list slug>` keyed by entry id. Entry attributes read: `wave` (the campaign; `--campaign-attr` names another attribute, `--campaign` fixes one), `stage` (status), `arm`, `sender`, `lead_number` (shown as the send order, never used to join), `hook`, `scheduled_send` (planned time; else `send_date` at 09:00 New York), `sent_at` ("Sent at (actual)": the only thing that makes a send sent). One list can hold every wave: Campaigns rolls up per campaign (wave) and per arm within campaign. Attio carries no link codes, so a send gets the link its manifest gave the person and none otherwise; outreach links carry only `?o=<code>` (no UTMs), and wave, arm, sender and recipient of a visit all come from the send that owns the code. Entries without a person email are skipped and listed.

`push` writes onto each entry, in attributes it owns and creates on first `--apply` (slugs `dossier_*`, titles "Site: ..."): last visit (timestamp), visits since send (number), signal (text: strongest evidence tier and confidence, "send inferred from link" when no sent time is recorded), sender check seen (checkbox), link opens (number), conversions (text). Only credited visits count (section 4). Without `--apply` it only prints the per-entry diff (lead number and company from Attio, never visitor networks or IPs). It never writes any other attribute (stage, hook, sent_at, notes...), refuses a `dossier_*` attribute of another type, and clears a value that no longer applies, including on excluded entries and entries without a live send (merged away or skipped).

The client waits at least 60 ms between requests (Attio allows 100 reads and 25 writes a second), honours `Retry-After` on 429, backs off on 5xx and network errors (6 attempts), and never prints the token or a response body it cannot parse (errors are redacted). Scopes: record and list entry read (sync), list configuration read/write and list entry write (push), comment read (notes; without it notes are left as stored), workspace member read (note authors).

## 8. Performance

Attribution runs over the last 400 days of a site's stored events in one pass and is cached per site for a minute; after that, a request gets the previous result while a new one builds (up to ten minutes old). Imports and send updates through the admin API refresh it immediately; a CLI import against the database shows within about two minutes. On a laptop with a local Postgres, 300,000 events (about 43,000 visits, 400 sends) take about 1.5 seconds to build and under 100 ms to render all four views. `OUTREACH_BENCH=1 npx vitest run test/outreach/bench.test.ts` reproduces it (`OUTREACH_BENCH_PG=postgres://...` for a real database).

## 9. Privacy

- Manifests, link CSVs and the sends table identify people. Keep exports private and out of git.
- Matching reads what Dossier already stores: daily network hashes, network organizations, city and region. It stores no IP address for this.
- Show matches as what they are: "email link opened", "likely", with the confidence. Do not tell a prospect you saw them visit.
- To stop tracking a recipient, delete their link (`dossier links rm <code> --site <site>`); later visits through it count for nobody.
