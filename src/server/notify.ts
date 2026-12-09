import type { DossierConfig, NotifyFormat } from './config.js';
import type { Db } from './db.js';
import { logError } from './http.js';
import { parseUserAgent } from './ua.js';

/**
 * Notifications for named links: one when a link is opened for the first time, and
 * one when its recipient comes back after `DOSSIER_NOTIFY_RETURN_HOURS` of quiet.
 *
 * Whether to notify is decided in the database (`link_notices`), so with many
 * serverless instances each open is announced at most once. Sending never blocks
 * the collector for long and its failure never fails a request.
 */

export type NoticeKind = 'first' | 'return';

export type Notice = {
  kind: NoticeKind;
  link: { id: string; slug: string; label: string; test?: boolean };
  /** The visit came from a team network (see network.ts). */
  staff?: boolean;
  vid: string;
  sid: string;
  page: string | null;
  referrer: string | null;
  location: { city: string | null; region: string | null; country: string | null } | null;
  device: { browser: string | null; os: string | null; type: string | null };
  at: Date;
  /** The last activity on this link before this visit (return notices). */
  previousAt: Date | null;
  dashboardUrl: string;
};

/** Total time a send may take. */
export const SEND_TIMEOUT_MS = 4000;
/** How long the collector waits for a send when the platform cannot keep work alive after the response. */
export const RESPONSE_WAIT_MS = 1500;

export function detectFormat(url: string, override: NotifyFormat | null = null): NotifyFormat {
  if (override) return override;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return 'json';
  }
  const host = u.hostname.toLowerCase();
  if ((host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) && u.pathname.startsWith('/api/webhooks/')) {
    return 'discord';
  }
  if (host === 'hooks.slack.com') return 'slack';
  if (host === 'ntfy.sh' || host.endsWith('.ntfy.sh')) return 'ntfy';
  return 'json';
}

/** `https://example.com` -> `https://example.com/api/admin`; a URL with a path is used as given. */
export function dashboardBase(publicUrl: string | null, requestUrl: string): string {
  let base = publicUrl;
  if (!base) {
    try {
      base = new URL(requestUrl).origin;
    } catch {
      base = '';
    }
  }
  base = base.replace(/\/+$/, '');
  try {
    if (new URL(base).pathname.replace(/\/+$/, '') === '') return `${base}/api/admin`;
  } catch {
    return `${base}/api/admin`;
  }
  return base;
}

function ago(from: Date, to: Date): string {
  const hours = Math.round((to.getTime() - from.getTime()) / 3_600_000);
  if (hours < 48) return hours <= 1 ? 'an hour' : `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

export function describeNotice(n: Notice): { title: string; lines: Array<[string, string]>; text: string } {
  const base = n.kind === 'first' ? `${n.link.label} opened your link` : `${n.link.label} is back`;
  // Test links and team traffic still notify (that is how a setup is verified), but say so up front.
  const title = n.link.test ? `[test link] ${base}` : n.staff ? `[team] ${base}` : base;
  const place = n.location ? [n.location.city, n.location.region, n.location.country].filter(Boolean).join(', ') : '';
  const device = [n.device.browser, n.device.os && `on ${n.device.os}`].filter(Boolean).join(' ');
  const lines: Array<[string, string]> = [];
  if (n.kind === 'return' && n.previousAt) lines.push(['Last seen', `${ago(n.previousAt, n.at)} ago`]);
  if (n.page) lines.push(['Page', n.page]);
  if (place) lines.push(['Location', place]);
  if (device || n.device.type) lines.push(['Device', [device, n.device.type && `(${n.device.type})`].filter(Boolean).join(' ')]);
  if (n.referrer) lines.push(['Referrer', n.referrer]);
  lines.push(['Link', `?to=${n.link.slug}`]);
  const text = [title, ...lines.map(([k, v]) => `${k}: ${v}`), n.dashboardUrl].join('\n');
  return { title, lines, text };
}

/** RFC 2047 encoded-word for header values that are not plain ASCII (ntfy accepts these). */
function headerValue(v: string): string {
  const oneLine = v.replace(/[\r\n]+/g, ' ');
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(oneLine) ? oneLine : `=?UTF-8?B?${Buffer.from(oneLine, 'utf8').toString('base64')}?=`;
}

export function buildRequest(url: string, format: NotifyFormat, n: Notice, token: string | null = null): { url: string; init: RequestInit } {
  const { title, lines, text } = describeNotice(n);
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  switch (format) {
    case 'ntfy':
      return {
        url,
        init: {
          method: 'POST',
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            title: headerValue(title),
            tags: n.kind === 'first' ? 'eyes' : 'repeat',
            click: n.dashboardUrl,
            ...auth,
          },
          body: lines.map(([k, v]) => `${k}: ${v}`).join('\n'),
        },
      };
    case 'discord':
      return {
        url,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'Dossier',
            allowed_mentions: { parse: [] },
            embeds: [
              {
                title: title.slice(0, 256),
                url: n.dashboardUrl,
                color: n.kind === 'first' ? 0xc2410c : 0x2563eb,
                timestamp: n.at.toISOString(),
                fields: lines.map(([name, value]) => ({ name, value: value.slice(0, 1024) || '-', inline: name !== 'Referrer' })),
              },
            ],
          }),
        },
      };
    case 'slack':
      return {
        url,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `*${title}*\n${lines.map(([k, v]) => `${k}: ${v}`).join('\n')}\n<${n.dashboardUrl}|Open in Dossier>` }),
        },
      };
    default:
      return {
        url,
        init: {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'Dossier', ...auth },
          body: JSON.stringify({
            type: n.kind === 'first' ? 'link.opened' : 'link.returned',
            title,
            text,
            link: n.link,
            visit: {
              vid: n.vid,
              sid: n.sid,
              page: n.page,
              referrer: n.referrer,
              location: n.location,
              device: n.device,
              at: n.at.toISOString(),
            },
            previous_visit_at: n.previousAt?.toISOString() ?? null,
            dashboard_url: n.dashboardUrl,
          }),
        },
      };
  }
}

/** Post a notice to every configured URL. Resolves to the first error, or null when all succeeded. */
export async function sendNotice(
  config: Pick<DossierConfig, 'notifyUrls' | 'notifyFormat' | 'notifyToken'>,
  n: Notice,
  timeoutMs = SEND_TIMEOUT_MS,
): Promise<string | null> {
  const results = await Promise.all(
    config.notifyUrls.map(async (target) => {
      const { url, init } = buildRequest(target, detectFormat(target, config.notifyFormat), n, config.notifyToken);
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) return `${new URL(url).host}: HTTP ${res.status}`;
        return null;
      } catch (err) {
        return `${safeHost(url)}: ${err instanceof Error ? err.name === 'TimeoutError' ? 'timed out' : err.message : 'failed'}`;
      }
    }),
  );
  return results.find((r) => r != null) ?? null;
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'notify';
  }
}

/**
 * Decide, once per (link, session), whether this visit is news. Returns the notice
 * kind and the previous activity, or null when nothing should be sent. The insert is
 * the lock: only the request that creates the row sends, and a unique index allows
 * one `first` per link, so sessions racing to open a link announce it once.
 *
 * A return is measured against sessions that began before this one, so of two tabs
 * opened together only the earlier can count as the return.
 */
export async function claimNotice(
  db: Db,
  linkId: string,
  sid: string,
  returnHours: number,
): Promise<{ kind: NoticeKind; previousAt: Date | null } | null> {
  const { rows } = await db.query<{ announced: boolean; last_seen: Date | string | null }>(
    `SELECT EXISTS (SELECT 1 FROM link_notices WHERE link_id = $1 AND kind = 'first') AS announced,
            (SELECT MAX(o.updated_at) FROM sessions o
              WHERE o.link_id = $1 AND o.sid <> $2 AND COALESCE(o.is_bot, false) = false
                AND o.created_at < (SELECT created_at FROM sessions WHERE sid = $2)) AS last_seen`,
    [linkId, sid],
  );
  const previousAt = rows[0]?.last_seen ? new Date(rows[0].last_seen) : null;
  let kind: NoticeKind;
  if (!rows[0]?.announced) kind = 'first';
  else if (returnHours > 0 && previousAt && Date.now() - previousAt.getTime() >= returnHours * 3_600_000) kind = 'return';
  else return null;
  const { rows: claimed } = await db.query<{ kind: NoticeKind }>(
    `INSERT INTO link_notices (link_id, sid, kind, site_id) VALUES ($1, $2, $3, (SELECT site_id FROM links WHERE id = $1))
     ON CONFLICT DO NOTHING RETURNING kind`,
    [linkId, sid, kind],
  );
  return claimed.length ? { kind, previousAt: kind === 'return' ? previousAt : null } : null;
}

export type OpenedVisit = {
  linkId: string;
  vid: string;
  sid: string;
  page: string | null;
  referrer: string | null;
  geo: { city?: string | null; region?: string | null; country?: string | null } | null;
  userAgent: string;
  requestUrl: string;
  staff?: boolean;
  /** Site of the visit; non-default sites get `?site=` on the dashboard link. */
  siteId?: string;
};

/** Claim, build and send a notice for a link visit. Never throws. */
export async function notifyLinkVisit(db: Db, config: DossierConfig, visit: OpenedVisit): Promise<void> {
  try {
    const claim = await claimNotice(db, visit.linkId, visit.sid, config.notifyReturnHours);
    if (!claim) return;
    const { rows } = await db.query<{ id: string; slug: string; label: string; test: boolean }>(
      `SELECT id, slug, label, test FROM links WHERE id = $1`,
      [visit.linkId],
    );
    const link = rows[0];
    if (!link) return;
    const device = parseUserAgent(visit.userAgent);
    const notice: Notice = {
      kind: claim.kind,
      link: link.test ? link : { id: link.id, slug: link.slug, label: link.label },
      staff: visit.staff === true,
      vid: visit.vid,
      sid: visit.sid,
      page: visit.page,
      referrer: visit.referrer,
      location: visit.geo ? { city: visit.geo.city ?? null, region: visit.geo.region ?? null, country: visit.geo.country ?? null } : null,
      device,
      at: new Date(),
      previousAt: claim.previousAt,
      dashboardUrl: `${dashboardBase(config.publicUrl, visit.requestUrl)}${
        visit.siteId && visit.siteId !== 'default' ? `?site=${encodeURIComponent(visit.siteId)}` : ''
      }#/p/${encodeURIComponent(visit.vid)}`,
    };
    const error = await sendNotice(config, notice);
    await db.query(`UPDATE link_notices SET sent_at = CASE WHEN $3::text IS NULL THEN NOW() END, error = $3 WHERE link_id = $1 AND sid = $2`, [
      visit.linkId,
      visit.sid,
      error,
    ]);
    if (error) logError('notify', new Error(error));
  } catch (err) {
    logError('notify', err);
  }
}

type WaitUntil = (promise: Promise<unknown>) => void;

/** Vercel exposes `waitUntil` through a request-scoped context on this global symbol (what `@vercel/functions` reads). */
export function platformWaitUntil(): WaitUntil | null {
  const store = (globalThis as Record<symbol, unknown>)[Symbol.for('@vercel/request-context')] as
    | { get?: () => { waitUntil?: WaitUntil } | undefined }
    | undefined;
  const ctx = store?.get?.();
  return typeof ctx?.waitUntil === 'function' ? ctx.waitUntil.bind(ctx) : null;
}

/**
 * Run background work without holding the response hostage: hand it to the platform's
 * `waitUntil` when there is one, otherwise wait at most `RESPONSE_WAIT_MS` for it.
 */
export async function inBackground(job: Promise<void>, waitUntil: WaitUntil | null | undefined): Promise<void> {
  const keep = waitUntil ?? platformWaitUntil();
  if (keep) {
    keep(job);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([job, new Promise<void>((resolve) => (timer = setTimeout(resolve, RESPONSE_WAIT_MS)))]);
  clearTimeout(timer);
}
