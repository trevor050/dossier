# Recipe: a personal static site

A portfolio or personal site on Vercel, with Dossier on the same project and a free Neon database. You send people named links (`?to=<tag>`), and the dashboard shows who opened which link, what they read and for how long. Visitors who arrive without a link are counted without being identified.

Preset `personal`: `persist: link` (nothing is stored in the browser until a link is opened), heading sections.

## 1. Install and write the config

```sh
npm install https://github.com/trevor050/dossier/releases/download/v0.6.1/trevor050-dossier-0.6.1.tgz
npx dossier init --preset personal --site me --host www.example.com --timezone America/New_York --vercel --json
```

This writes `dossier/site.json`, `api/collect.ts` and `api/admin.ts`. The two route files are the whole server on Vercel.

Check: `npx dossier validate dossier/site.json` prints `ok`.

## 2. Database and environment

```sh
vercel integration add neon
vercel env pull .env
npx dossier token                          # copy the printed value
vercel env add DOSSIER_ADMIN_TOKEN         # paste it; repeat for preview if you use previews
vercel env add DOSSIER_PUBLIC_URL          # https://www.example.com
npx dossier migrate
npx dossier site apply --file dossier/site.json --json
```

Add `DOSSIER_ADMIN_TOKEN` and `DOSSIER_PUBLIC_URL` to `.env` too, so CLI commands see them.

Check: `npx dossier doctor --site me --offline --json` exits 0.

## 3. The tracker

```sh
npx dossier site show me --json
```

Copy `collector.tracker_snippet` into the `<head>` of every page, before any other analytics:

```html
<script defer src="https://www.example.com/api/collect" data-persist="link" data-sections="headings"></script>
```

Astro, Next.js and single-page apps: setup.md has the exact placement for each. A client-rendered 404 page calls `window.dossier.notFound()`; a server-rendered one carries `<meta name="dossier:status" content="404">`.

## 4. Deploy and check

```sh
vercel deploy --prod
npx dossier doctor --site me --json
npx dossier verify --site me --json
```

Check: both exit 0. Verify sends one synthetic visit through the deployed collector, confirms it kept the browser's ids (this preset stores them once a link is opened) and deletes it.

## 5. Send a link

```sh
npx dossier links add "Jordan at Example Co" --site me --path /work
```

It prints the URL to send. When Jordan opens it, the dashboard (`https://www.example.com/api/admin`) shows the visit under that name. To be told when it happens, set `notify_url` in `dossier/site.json` (ntfy, Discord, Slack or any webhook; setup.md#notifications) and apply again.

## Optional

- **Goals.** A contact form: add `"goals": "form_submit:Contacted"` to `settings` and apply. The snippet then carries `data-forms`.
- **Your own visits.** Open the site once with `?dossier=off` in each browser you use.
