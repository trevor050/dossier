# Recipe: a business site with forms

A company site with a contact or quote form, self-hosted with Docker and Postgres. Visits are cookieless (nothing stored in the browser, IPs truncated), delivered form submissions land in the inbox joined to the visit that led to them, and conversions are goals. Outreach (tracking which prospects you emailed came to the site) is optional.

Preset `business`: `persist: none`, `ip_storage: truncated`, a server key for the backend.

## 1. Install and write the config

```sh
npm install https://github.com/trevor050/dossier/releases/download/v0.6.1/trevor050-dossier-0.6.1.tgz
npx dossier init --preset business --site acme --host www.example.com,example.com --timezone Europe/London --json
```

Check: `npx dossier validate dossier/site.json` prints `ok`.

## 2. Map the forms

Find each form in the codebase and decide what proves it worked:

| Form | Browser event | Backend proof |
|---|---|---|
| Contact form at `/contact` | `form_submit` (with `data-forms`) | The handler that sends the email posts a message to the inbox |
| Newsletter at `/newsletter` | `form_submit` | The provider's success callback sends a server event `newsletter_confirmed` |

Then list the goals in `dossier/site.json`:

```json
"settings": {
  "persist": "none",
  "ip_storage": "truncated",
  "goals": "contact_delivered:Contacted us,newsletter_confirmed:Subscribed",
  "funnels": [{ "name": "Contact", "steps": [{ "page": "/" }, { "page": "/contact" }, { "event": "contact_delivered" }] }]
}
```

Name a form for the dashboard with `data-dossier-form="contact"` on the `<form>`.

Check: `npx dossier validate dossier/site.json` prints `ok`. Every key and value: `npx dossier schema site-settings`.

## 3. Run Dossier

To try the whole flow on this machine first, skip Docker: `DATABASE_URL=pglite:./.dossier/db`, `DOSSIER_PUBLIC_URL=http://localhost:8787`, run `npx dossier migrate`, `site apply` and `site key`, then `npx dossier serve` and your site, with the site's local address including its port as the host (`--host localhost:3000`; hosts match with their port). PGlite serves one process: stop `serve` before other `dossier` commands, and run `verify --in-process`.

For production:

```sh
git clone https://github.com/trevor050/dossier && cd dossier
export POSTGRES_PASSWORD=$(openssl rand -hex 16)
export DOSSIER_ADMIN_TOKEN=$(openssl rand -base64 24)
docker compose up -d
curl localhost:8787/api/health
```

Expose it at `https://dossier.example.com` through your reverse proxy or a tunnel, and start the server with `--trust-proxy <header>` matching the proxy (self-host.md#client-ips-behind-a-proxy). CLI commands run against the same database: `docker compose run --rm -T dossier <command>`, or `npx dossier` with `DATABASE_URL` set.

Set `DOSSIER_PUBLIC_URL=https://dossier.example.com` for the CLI and the server, then:

```sh
npx dossier site apply --file dossier/site.json --json
npx dossier site key acme --json          # store server_key as DOSSIER_SERVER_KEY in the site's backend
```

Check: `npx dossier doctor --site acme --offline --json` exits 0.

## 4. The tracker and the backend

`npx dossier site show acme --json` prints the snippet; it carries `data-persist="none"` and `data-forms` because goals are set. Add it to the shared layout.

In the contact handler, after trying to send the email (`delivery` is `sent`, `send_failed` or `not_sent`):

```ts
await fetch('https://dossier.example.com/api/collect?kind=message', {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.DOSSIER_SERVER_KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({ id: crypto.randomUUID(), kind: 'form', topic: 'contact', name, email, body: message, page: '/contact', delivery, ip: clientIp }),
});
await fetch('https://dossier.example.com/api/collect?kind=server', {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.DOSSIER_SERVER_KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({ events: [{ name: 'contact_delivered', page: '/contact', ip: clientIp }] }),
});
```

`clientIp` is the visitor's address as your server sees it: `req.socket.remoteAddress` on a bare Node server, or the header your proxy sets (`x-forwarded-for`, `cf-connecting-ip`). The visitor's `ip` is used in memory to find the visit (same network, same page, minutes before) and is never stored. inbox.md has every message field and a full Next.js route; setup.md#server-events has the join rules. Give both calls a short timeout (`signal: AbortSignal.timeout(5000)`) so a slow collector never blocks the form.

## 5. Deploy and check

```sh
npx dossier doctor --site acme --json
npx dossier verify --site acme --json
```

Check: both exit 0. Doctor probes the collector, CORS for both hosts and the pages' Content-Security-Policy (add `https://dossier.example.com` to `script-src` and `connect-src` if it fails). Verify proves a visit is stored with server-derived `cl_`/`cs_` ids, a truncated IP and no identity links, then deletes it.

## Optional

- **Alerts.** A message on new inbox items or goal visits: alerts.md.
- **Outreach.** Prospect lists from a CSV or an Attio CRM, matched to visits: outreach.md.
- **Team traffic.** `staff_hosts` for a staging host, or `?dossier=off` once per staff browser.
