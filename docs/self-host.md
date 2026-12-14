# Self-hosting

Dossier runs anywhere Node 20.19+ and Postgres 14+ run. `dossier serve` is the whole server: the collector, the dashboard and a health check, with graceful shutdown, JSON logs and a retention job. This page covers running it with Docker, behind a reverse proxy or Cloudflare Tunnel, protecting the dashboard with Cloudflare Access, and proxying it through your own site's domain.

- [Docker Compose with Postgres](#docker-compose-with-postgres)
- [Docker on its own](#docker-on-its-own)
- [Without Docker](#without-docker)
- [Client IPs behind a proxy](#client-ips-behind-a-proxy)
- [Same-origin proxying](#same-origin-proxying)
- [Cloudflare Access](#cloudflare-access)
- [Isolated instances for relay sites](#isolated-instances-for-relay-sites)
- [Operations](#operations)

## Docker Compose with Postgres

The repository's [`docker-compose.yml`](../docker-compose.yml) runs Postgres 17 with a named volume and Dossier with a read-only root filesystem, no capabilities and a 512 MB memory limit:

```bash
git clone https://github.com/trevor050/dossier && cd dossier
export POSTGRES_PASSWORD=$(openssl rand -hex 16)
export DOSSIER_ADMIN_TOKEN=$(openssl rand -base64 24)
docker compose up -d
curl localhost:8787/api/health        # {"ok":true,...,"status":"ok","schema":5}
```

The container starts with `serve --migrate`, so it applies pending migrations on every start before listening. Open `http://localhost:8787/api/admin` and sign in with the token. Keep the two secrets somewhere safe: the volume is encrypted with nothing but the database password, and the token is your dashboard login.

The port is published on `127.0.0.1` only, so the server is reachable from this machine (a tunnel, a local reverse proxy) and not from the network; change the mapping in the file if something else must connect. Set `DOSSIER_PORT` to publish on another port, and uncomment the Cloudflare Access variables in the file to use [Access](#cloudflare-access) instead of the token.

## Docker on its own

```bash
docker build -t dossier .
docker run -d --name dossier --read-only --tmpfs /tmp --cap-drop ALL \
  -p 127.0.0.1:8787:8787 \
  -e DATABASE_URL=postgres://user:pass@db.internal:5432/dossier \
  -e DOSSIER_ADMIN_TOKEN=... \
  dossier serve --migrate --trust-proxy cf-connecting-ip
```

The image runs as the unprivileged `node` user and writes nothing to disk, so `--read-only` works (only `/tmp` needs to be writable). Its `HEALTHCHECK` calls `/api/health`. Arguments after the image name are `dossier` commands, so `docker run ... dossier site list` or `... dossier site key shop` manage sites against the same database.

## Without Docker

```bash
npm install https://github.com/trevor050/dossier/releases/download/v0.6.1/trevor050-dossier-0.6.1.tgz   # see setup.md#installing
npx dossier migrate
npx dossier serve --port 8787 --trust-proxy x-forwarded-for
```

Under systemd, `Restart=on-failure` and `KillSignal=SIGTERM` (the default) are all it needs; logs are JSON lines when stdout is not a terminal.

## Client IPs behind a proxy

Without `--trust-proxy`, Dossier uses the TCP peer address, which is only right when nothing sits in front of it. Behind a proxy, name the header that proxy sets:

| In front of Dossier | Flag |
| --- | --- |
| Cloudflare (proxied DNS or Cloudflare Tunnel) | `--trust-proxy cf-connecting-ip` |
| nginx, Caddy, Traefik, a load balancer | `--trust-proxy x-forwarded-for` or `x-real-ip` |
| 0.3 behavior | `--trust-proxy` alone: X-Real-IP, then X-Forwarded-For |

`DOSSIER_TRUST_PROXY` sets the same thing from the environment. A request that arrives without the header falls back to the peer address.

**A trusted header is only safe when the proxy is the only way in.** If Dossier is also reachable directly, anyone can send `CF-Connecting-IP` or `X-Forwarded-For` and choose their IP (and with it their location, rate limit and team status). Publish the port on the loopback interface only (`-p 127.0.0.1:8787:8787`, as the Compose file does, or `--host 127.0.0.1` without Docker) and let the proxy or tunnel connect locally; if the proxy runs on another machine, firewall the port to the proxy's address. For Cloudflare proxied DNS without a tunnel, also restrict the port to [Cloudflare's IP ranges](https://www.cloudflare.com/ips/).

`X-Forwarded-For` is read from the right: each proxy appends the address it received the request from, so the last entry was written by your proxy and anything to its left came from the client. With several proxies in a chain, set `DOSSIER_TRUST_PROXY_HOPS` to their number.

`--trust-proxy` also makes Dossier honor `X-Forwarded-Proto`, which keeps the dashboard's session cookie `Secure` behind a TLS-terminating proxy.

## Same-origin proxying

Sites with a strict Content Security Policy (`script-src 'self'; connect-src 'self'`) can serve Dossier from their own domain. Every route works under any prefix, because `dossier serve` routes by the last path segment (`…/collect`, `…/admin`, `…/health`) and the tracker finds the collector from its own script URL. With Next.js:

```js
// next.config.js
module.exports = {
  async rewrites() {
    return [{ source: '/a/:path*', destination: 'http://dossier:8787/:path*' }];
  },
};
```

```html
<script defer src="/a/collect" data-persist="none"></script>
```

The tracker loads from `/a/collect`, posts events and loads its lazy chunks from the same path, and the browser sends your site's own `Origin`, which Dossier matches against the [site's hosts](setup.md#sites). Proxies forward the visitor's headers, so with Cloudflare in front keep `--trust-proxy cf-connecting-ip`; otherwise use the header your proxy adds (Next.js adds `x-forwarded-for`). The session's IP in the dashboard shows whether you picked the right one.

The dashboard can be proxied the same way (`/a/admin`); its session cookie is scoped to that path.

## Cloudflare Access

Access puts the dashboard behind your identity provider. Dossier verifies Access's signed token itself, so a request that reaches Dossier without passing Access is refused.

1. In Cloudflare Zero Trust, **Access → Applications → Add an application → Self-hosted**. Use the dashboard's hostname, and a path of `api/admin` if the same hostname also serves the collector (the collector must stay public, or sites cannot send events).
2. Add a policy (for example, emails ending in `@yourcompany.com`).
3. Copy the application's **Audience (AUD) tag** from its overview, and your team domain (`yourteam.cloudflareaccess.com`) from **Settings → Custom pages** or the login URL.
4. Configure Dossier:

```bash
DOSSIER_AUTH=cloudflare-access          # or token,cloudflare-access to keep the token as a fallback
DOSSIER_CF_TEAM_DOMAIN=yourteam.cloudflareaccess.com
DOSSIER_CF_AUD=<audience tag>
DOSSIER_ADMIN_EMAILS=@yourcompany.com   # optional second check
```

Dossier fetches the team's signing keys from `https://yourteam.cloudflareaccess.com/cdn-cgi/access/certs`, caches them for an hour and refetches early when a token names a key it has not seen (at most every 30 seconds). When Cloudflare cannot be reached, it retries with backoff (up to every 5 minutes) and keeps using the last keys for at most 6 hours past their hour; after that, sign-ins fail until a fetch succeeds. Each request's token must be RS256-signed by one of those keys, issued by your team, carry the audience tag and be within its validity window (60 seconds of clock tolerance). "Sign out" goes to `/cdn-cgi/access/logout`.

To test Access locally against a stand-in key server on `http://127.0.0.1:<port>`, set `DOSSIER_ALLOW_INSECURE_ACCESS_ISSUER=1`; without it the team domain is always treated as https.

Signing in through Access also marks your network as a [team network](setup.md#team-exclusion) for the day, so your own browsing of the tracked sites is left out of their numbers.

With `DOSSIER_AUTH=cloudflare-access` alone, the admin token is ignored and the sign-in form is disabled. Keep `token,cloudflare-access` if you want CLI access through the admin API (`dossier links` with `DOSSIER_PUBLIC_URL`), or use the CLI with `DATABASE_URL` instead.

## Isolated instances for relay sites

Put the collector on an address reachable only by the host’s telemetry backend. Give the backend the relay site’s server key and use an HTTPS URL on the private network. The browser uses the host’s existing telemetry endpoint. See [Relay sites](relay.md) for the configuration and wire format.

For a Cloud Run deployment that requires IAM, grant the telemetry backend’s service account `roles/run.invoker` on the Dossier service. Send a Google ID token for the service URL in `Authorization: Bearer <Google ID token>` and the site’s `dsk_` key in `X-Dossier-Key`. This works for relay events, server events, and backend messages. [Relay SDK setup for Cloud Run](relay.md#invoke-a-cloud-run-service-that-requires-iam) · [Cloud Run service-to-service authentication](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)

Keep the admin API private for embedding hosts and issue each site a read token. If humans use the standalone dashboard, protect that entry point with Cloudflare Access. The host backend must have a path to Dossier that accepts its read token without a browser Access login. For admin reads through Cloud Run IAM, send the Google bearer in `X-Serverless-Authorization` and the `dsr_` bearer in `Authorization`. [Cloud Run ID token headers](https://docs.cloud.google.com/run/docs/authenticating/service-to-service)

## Operations

- **Health.** `GET /api/health` (any prefix) answers 200 with `{"ok":true,"status":"ok","schema":5}` when the database answers and the schema is current, and 503 with `database_unreachable`, `migrations_pending` or `shutting_down` otherwise.
- **Shutdown.** On SIGTERM or SIGINT the server stops accepting connections, reports 503 on health, finishes in-flight requests and pending notifications and closes the database pool, all within 10 seconds, then exits 0. A second signal exits immediately.
- **Logs.** JSON lines (`time`, `level`, `msg`, fields) when stdout is not a terminal or `DOSSIER_LOG_FORMAT=json`. Errors are rate limited per kind. `DOSSIER_LOG_REQUESTS=1` adds one line per request with method, path, status and duration; IPs, query strings and bodies are never logged.
- **Retention.** The server prunes expired data a minute after start and then every `DOSSIER_RETENTION_INTERVAL_MIN` minutes (default 60), in bounded batches, using the retention settings. `npx dossier prune` does the same once. The settings cover the whole instance (every site), and are set in the dashboard or with `dossier retention --human-days N --bot-days N --replay-days N [--json]` (no options prints them):

  | Key | Range (days) | Default | Deletes |
  |---|---|---|---|
  | `retention_human_days` | 1-3650 | 365 | Human visits, their events and unattached server events |
  | `retention_bot_days` | 1-365 | 30 | Visits classified as bots |
  | `retention_replay_days` | 1-365 | 30 | Session replay chunks |

  Inbox messages, metric points and signals are never pruned by retention (delete them with `dossier inbox rm`, `dossier metrics delete` and `dossier signals delete`).
- **Upgrades.** Pull the new image (or install the new version) and restart; `serve --migrate` applies new migrations first. Without `--migrate`, run `dossier migrate` before starting the new version; the old version keeps working on the migrated schema meanwhile. On large databases use `dossier migrate --concurrently` (or `serve --migrate --concurrently`) so index builds do not block writes.
- **Backups.** Everything is in Postgres. `pg_dump` the database; restoring it restores Dossier.
- **Resources.** The server is one Node process; 512 MB is plenty for small sites. Postgres connections are limited by `DOSSIER_DB_POOL_MAX` (default 3).
