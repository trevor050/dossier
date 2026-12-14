import type { DossierConfig } from '../config.js';
import { ACTION_TYPES, collapseActions, countActions, type ActionEvent } from './actions.js';
import type { Db } from '../db.js';
import { getSettings } from '../retention.js';
import { loadSites, moduleOn, type Site } from '../sites.js';
import {
  buildPeople,
  loadLinks,
  loadSessions,
  mergeDwell,
  personEvidence,
  publicSession,
  summarizeLinks,
  summarizePerson,
} from './people.js';

/** Notification URLs can contain secrets (topics, webhook tokens): only the host is shown. */
function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid URL';
  }
}

/** Site settings safe to show: webhook URLs carry secrets in their path or query, so only hosts leave the server. */
export function publicSiteSettings(settings: Site['settings']): Record<string, unknown> {
  const { notify_url, ...rest } = settings;
  return notify_url ? { ...rest, notify_targets: notify_url.split(/[\s,]+/).filter(Boolean).map(safeHost) } : rest;
}

const iso = (v: unknown): string | null => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

type ViewScope = { siteId: string; includeStaff: boolean };

/** Home screen: every named link (opened or not), then everyone who arrived without one. */
export async function overview(db: Db, config: DossierConfig, opts: ViewScope & { days: number; includeBots: boolean }) {
  const links = await loadLinks(db, opts.siteId);
  const labels = new Map(links.map((l) => [l.id, l.label]));
  // Links need full history so "opened 4 months ago" still shows.
  const sessions = await loadSessions(db, {
    siteId: opts.siteId,
    days: Math.max(opts.days, 3650),
    includeBots: opts.includeBots,
    includeStaff: opts.includeStaff,
    goals: config.goals,
  });
  const index = await buildPeople(db, sessions, config.linkThreshold, labels, opts.siteId);
  const since = Date.now() - opts.days * 86_400_000;
  const others = index.people.filter((p) => !p.link_ids.length && Date.parse(p.last_seen) >= since);
  const { rows } = await db.query<{ n: number; staff: number }>(
    `SELECT COUNT(*) FILTER (WHERE COALESCE(is_bot, false))::int AS n,
            COUNT(*) FILTER (WHERE staff AND NOT COALESCE(is_bot, false))::int AS staff
       FROM sessions WHERE site_id = $2 AND started_at > NOW() - ($1::int * INTERVAL '1 day')`,
    [opts.days, opts.siteId],
  );
  // Outreach links (one per send) live on the Prospects view, not in this list.
  const site = (await loadSites(db)).find((s) => s.id === opts.siteId);
  const { rows: outreach } = site && !moduleOn(site, 'outreach') ? { rows: [] as Array<{ link_id: string }> } : await db.query<{ link_id: string }>(
    `SELECT DISTINCT link_id FROM sends WHERE site_id = $1 AND link_id IS NOT NULL`,
    [opts.siteId],
  );
  const outreachIds = new Set(outreach.map((r) => r.link_id));
  return {
    days: opts.days,
    links: summarizeLinks(links.filter((l) => !outreachIds.has(l.id)), index),
    outreach_links: outreachIds.size,
    people: others,
    hidden_bot_sessions: opts.includeBots ? 0 : Number(rows[0]?.n ?? 0),
    hidden_staff_sessions: opts.includeStaff ? 0 : Number(rows[0]?.staff ?? 0),
  };
}

/** The site's links with their visit counts (for the CLI and integrations). */
export async function links(db: Db, siteId: string) {
  const list = await loadLinks(db, siteId);
  const { rows } = await db.query<{ link_id: string; visits: number; last_seen: Date | string | null }>(
    `SELECT link_id, COUNT(*)::int AS visits, MAX(updated_at) AS last_seen FROM sessions
      WHERE site_id = $1 AND link_id IS NOT NULL AND COALESCE(is_bot, false) = false GROUP BY link_id`,
    [siteId],
  );
  const stats = new Map(rows.map((r) => [r.link_id, r]));
  return list.map((l) => ({ ...l, visits: Number(stats.get(l.id)?.visits ?? 0), last_seen: iso(stats.get(l.id)?.last_seen) }));
}

export async function person(db: Db, config: DossierConfig, siteId: string, id: string, days: number, includeStaff = false) {
  const links = await loadLinks(db, siteId);
  const labels = new Map(links.map((l) => [l.id, l.label]));
  // A person page shows everything about them, team traffic included (it is marked per session).
  // Goals still leave out staff events (a teammate's test submission) unless team traffic is included.
  const sessions = await loadSessions(db, { siteId, days, includeBots: true, includeStaff: true, includeStaffEvents: includeStaff, goals: config.goals });
  const index = await buildPeople(db, sessions, config.linkThreshold, labels, siteId);
  const pid = index.personOfVid.get(id) ?? id;
  const list = index.sessionsByPerson.get(pid);
  if (!list?.length) return null;
  const summary = summarizePerson(pid, list, labels);
  const vids = summary.vids;

  // Counted in code so a click that also opened an overlay (or followed a link) counts once.
  const { rows: actionEvents } = await db.query<ActionEvent & { sid: string }>(
    `SELECT sid, ts, type, data FROM events
      WHERE site_id = $3 AND vid = ANY($1::text[]) AND type = ANY($2::text[])
      ORDER BY ts LIMIT 20000`,
    [vids, [...ACTION_TYPES], siteId],
  );
  const clicks = countActions(actionEvents);
  const { rows: ips } = await db.query<Record<string, unknown>>(
    `SELECT si.ip, MAX(si.last_seen_at) AS last_seen, MAX(s.ptr) AS ptr, MAX(s.ipinfo->>'org') AS org
       FROM session_ips si JOIN sessions s ON s.sid = si.sid
      WHERE s.site_id = $2 AND s.vid = ANY($1::text[])
      GROUP BY si.ip ORDER BY 2 DESC LIMIT 20`,
    [vids, siteId],
  );
  const { rows: visitorRows } = await db.query<Record<string, unknown>>(
    `SELECT vid, display_name, label, first_seen_at, last_seen_at, bot_override FROM visitors WHERE site_id = $2 AND vid = ANY($1::text[])`,
    [vids, siteId],
  );

  const pages = new Map<string, number>();
  for (const s of list) for (const p of new Set([s.page, ...s.pages].filter((x): x is string => !!x))) pages.set(p, (pages.get(p) ?? 0) + 1);

  return {
    person: summary,
    links: links.filter((l) => summary.link_ids.includes(l.id)),
    visitors: visitorRows.map((v) => ({
      vid: String(v.vid),
      display_name: v.display_name ?? null,
      label: v.label ?? null,
      first_seen: iso(v.first_seen_at),
      last_seen: iso(v.last_seen_at),
      bot_override: v.bot_override ?? null,
    })),
    sessions: [...list].reverse().map(publicSession),
    attention: mergeDwell(list.map((s) => s.sections)),
    pages: [...pages.entries()].map(([path, visits]) => ({ path, visits })).sort((a, b) => b.visits - a.visits),
    clicks,
    ips: ips.map((r) => ({ ip: r.ip, last_seen: iso(r.last_seen), ptr: r.ptr ?? null, org: r.org ?? null })),
    evidence: await personEvidence(db, vids, config.linkThreshold, siteId),
  };
}

export async function session(db: Db, config: DossierConfig, siteId: string, sid: string, includeStaff = false) {
  const sessions = await db.query<{ vid: string }>(`SELECT vid FROM sessions WHERE sid = $1 AND site_id = $2`, [sid, siteId]);
  const vid = sessions.rows[0]?.vid;
  if (!vid) return null;
  const all = await loadSessions(db, {
    siteId,
    days: 3650,
    includeBots: true,
    includeStaff: true,
    includeStaffEvents: includeStaff,
    vids: [vid],
    goals: config.goals,
  });
  const s = all.find((x) => x.sid === sid);
  if (!s) return null;
  const { rows: events } = await db.query<Record<string, unknown>>(
    `SELECT ts, type, data, source FROM events WHERE sid = $1 ORDER BY ts, seq NULLS FIRST, id LIMIT 2000`,
    [sid],
  );
  const { rows: replay } = await db.query<{ chunks: number; bytes: number }>(
    `SELECT COUNT(*)::int AS chunks, COALESCE(SUM(bytes), 0)::int AS bytes FROM replay_events WHERE sid = $1`,
    [sid],
  );
  return {
    session: publicSession(s),
    events: collapseActions(
      events.map((e) => ({
        sid,
        ts: iso(e.ts) ?? '',
        type: String(e.type),
        data: (e.data ?? null) as Record<string, unknown> | null,
        ...(e.source === 'server' ? { source: 'server' as const } : {}),
      })),
    ).map(({ sid: _sid, also, ...e }) => (also ? { ...e, also: also.map(({ sid: _s, ...a }) => a) } : e)),
    replay: { chunks: Number(replay[0]?.chunks ?? 0), bytes: Number(replay[0]?.bytes ?? 0) },
    goals: config.goals,
  };
}

export async function replay(db: Db, siteId: string, sid: string, fromId: number) {
  const { rows } = await db.query<{ id: string | number; events: unknown }>(
    `SELECT id, events FROM replay_events WHERE sid = $1 AND site_id = $3 AND id > $2 ORDER BY id LIMIT 40`,
    [sid, Math.max(0, Math.trunc(fromId)), siteId],
  );
  const events = rows.flatMap((r) => (Array.isArray(r.events) ? r.events : []));
  const last = rows[rows.length - 1];
  return { sid, next: last ? Number(last.id) : null, events, done: rows.length < 40 };
}

export async function map(db: Db, config: DossierConfig, opts: ViewScope & { days: number; includeBots: boolean }) {
  const links = await loadLinks(db, opts.siteId);
  const labels = new Map(links.map((l) => [l.id, l.label]));
  const sessions = await loadSessions(db, opts);
  const index = await buildPeople(db, sessions, config.linkThreshold, labels, opts.siteId);
  return {
    points: index.people
      .filter((p) => p.location?.lat != null && p.location?.lon != null)
      .map((p) => ({
        id: p.id,
        name: p.name,
        named: p.name_source === 'link' || p.name_source === 'label',
        visits: p.visits,
        last_seen: p.last_seen,
        is_bot: p.is_bot,
        lat: p.location!.lat!,
        lon: p.location!.lon!,
        place: [p.location!.city, p.location!.region, p.location!.country].filter(Boolean).join(', '),
      })),
    unplaced: index.people.filter((p) => p.location?.lat == null).length,
  };
}

export async function bots(db: Db, siteId: string, days: number) {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT sid, vid, started_at, ip, ptr, user_agent, bot_score, bot_reasons, geo, ipinfo
       FROM sessions WHERE site_id = $2 AND COALESCE(is_bot, false) AND started_at > NOW() - ($1::int * INTERVAL '1 day')
      ORDER BY started_at DESC LIMIT 300`,
    [days, siteId],
  );
  const reasons = new Map<string, number>();
  for (const r of rows) {
    for (const reason of String(r.bot_reasons ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
  }
  return {
    days,
    sessions: rows.map((r) => {
      const geo = (r.geo ?? {}) as Record<string, unknown>;
      const ipinfo = (r.ipinfo ?? {}) as Record<string, unknown>;
      return {
        sid: r.sid,
        vid: r.vid,
        started_at: iso(r.started_at),
        ip: r.ip ?? null,
        ptr: r.ptr ?? null,
        user_agent: r.user_agent ?? null,
        score: Number(r.bot_score ?? 0),
        reasons: r.bot_reasons ?? null,
        country: geo.country ?? ipinfo.country ?? null,
        org: ipinfo.org ?? null,
      };
    }),
    reasons: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  };
}

/** What gets attention across all human visitors. */
export async function content(db: Db, opts: ViewScope & { days: number }) {
  const days = opts.days;
  const sessions = await loadSessions(db, { siteId: opts.siteId, days, includeBots: false, includeStaff: opts.includeStaff });
  const sections = new Map<string, { seconds: number; vids: Set<string>; label?: string }>();
  const pages = new Map<string, Set<string>>();
  const referrers = new Map<string, number>();
  for (const s of sessions) {
    for (const d of s.sections) {
      const e = sections.get(d.key) ?? { seconds: 0, vids: new Set<string>() };
      e.seconds += d.seconds;
      e.vids.add(s.vid);
      if (d.label) e.label = d.label;
      sections.set(d.key, e);
    }
    for (const p of new Set([s.page, ...s.pages].filter((x): x is string => !!x))) {
      const set = pages.get(p) ?? new Set<string>();
      set.add(s.vid);
      pages.set(p, set);
    }
    const ref = s.referrer_host ?? (s.ref_tag ? null : 'direct');
    if (ref) referrers.set(ref, (referrers.get(ref) ?? 0) + 1);
  }
  return {
    days,
    sessions: sessions.length,
    sections: [...sections.entries()]
      .map(([key, v]) => ({ key, ...(v.label ? { label: v.label } : {}), seconds: v.seconds, visitors: v.vids.size }))
      .sort((a, b) => b.seconds - a.seconds),
    pages: [...pages.entries()].map(([path, v]) => ({ path, visitors: v.size })).sort((a, b) => b.visitors - a.visitors),
    referrers: [...referrers.entries()].map(([host, visits]) => ({ host, visits })).sort((a, b) => b.visits - a.visits),
  };
}

export async function settings(db: Db, config: DossierConfig, site: Site) {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT (SELECT COUNT(*)::int FROM visitors WHERE site_id = $1) AS visitors, (SELECT COUNT(*)::int FROM sessions WHERE site_id = $1) AS sessions,
            (SELECT COUNT(*)::int FROM events WHERE site_id = $1) AS events,
            ${moduleOn(site, 'replay') ? '(SELECT COALESCE(SUM(bytes), 0)::bigint FROM replay_events WHERE site_id = $1)' : '0::bigint'} AS replay_bytes`,
    [site.id],
  );
  return {
    site: { id: site.id, name: site.name, hosts: site.hosts, settings: publicSiteSettings(site.settings), server_key: site.hasServerKey },
    /** Retention settings and cleanup apply to every site of the instance. */
    retention_scope: 'instance' as const,
    settings: await getSettings(db),
    storage: {
      visitors: Number(rows[0]?.visitors ?? 0),
      sessions: Number(rows[0]?.sessions ?? 0),
      events: Number(rows[0]?.events ?? 0),
      replay_bytes: Number(rows[0]?.replay_bytes ?? 0),
    },
    enrichment: {
      ipinfo: config.ipinfoToken ? config.ipinfoApi : null,
      ipwhois: config.ipwhois,
      ptr: config.ptr,
    },
    bot_threshold: config.botThreshold,
    link_threshold: config.linkThreshold,
    ip_storage: config.ipStorage,
    goals: config.goals,
    notifications: config.notifyUrls.length
      ? { targets: config.notifyUrls.map((u) => safeHost(u)), return_hours: config.notifyReturnHours }
      : null,
  };
}
