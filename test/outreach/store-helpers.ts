import type { Db } from '../../src/server/db.js';
import type { OutreachEvent } from '../../src/outreach/index.js';

/**
 * Store matcher-format events as Dossier rows (visitors, sessions, browser and server events),
 * the inverse of the adapter, so tests can compare attribution on stored data with the
 * matcher run directly on the same events.
 */
export async function storeEvents(
  db: Db,
  siteId: string,
  events: readonly OutreachEvent[],
  opts: { staffKeys?: ReadonlySet<string>; links?: ReadonlySet<string> } = {},
): Promise<void> {
  const tokenOf = (q: string | null | undefined) => /(?:^|[?&])o=([0-9a-z]{4,32})(?:&|$)/.exec((q ?? '').toLowerCase())?.[1];
  const staffOf = (e: OutreachEvent) => e.staff === true || Boolean(e.n && opts.staffKeys?.has(`${String(e.ts).slice(0, 10)}:${e.n}`));
  const sessions = new Map<string, OutreachEvent[]>();
  for (const e of events) if (e.s) sessions.set(e.s, [...(sessions.get(e.s) ?? []), e]);

  for (const [s, evs] of sessions) {
    const first = [...evs].sort((a, b) => String(a.ts).localeCompare(String(b.ts)))[0]!;
    const visible = evs.find((e) => e.k !== 'lookup' && e.org) ?? first;
    const token = evs.map((e) => (e.k === 'view' ? tokenOf(e.q) : undefined)).find((t) => t && opts.links?.has(t)) ?? null;
    const vid = `v_${s}`.padEnd(8, '0');
    await db.query(`INSERT INTO visitors (vid, site_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [vid, siteId]);
    await db.query(
      `INSERT INTO sessions (sid, vid, started_at, site_id, net_hash, staff, is_bot, link_id, ref_tag, ipinfo, geo, page, active_seconds)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9::jsonb, $10::jsonb, $11, $12)`,
      [
        s, vid, first.ts, siteId, first.n ?? null, evs.some(staffOf), evs.some((e) => e.bot === true), token,
        visible.org ? JSON.stringify({ org: visible.org, asn: visible.asn ?? null }) : null,
        JSON.stringify({ city: first.city ?? null, region: first.rg ?? null, country: first.c ?? null }),
        first.p ?? null, 30,
      ],
    );
  }

  for (const e of events) {
    const staff = staffOf(e);
    const vid = e.s ? `v_${e.s}`.padEnd(8, '0') : null;
    const insert = (type: string, data: Record<string, unknown> | null, source = 'browser') =>
      db.query(
        `INSERT INTO events (sid, vid, ts, type, data, site_id, staff, page, net_hash, source)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10)`,
        [e.s ?? null, vid, e.ts, type, data ? JSON.stringify(data) : null, siteId, staff, e.p ?? null, e.s ? null : (e.n ?? null), source],
      );
    switch (e.k) {
      case 'view':
        await insert('pageview', { path: e.p ?? '/' });
        break;
      case 'nf':
        await insert('not_found', { path: e.p ?? '/' });
        break;
      case 'form':
        await insert(e.e === 'submit' ? 'form_submit' : 'form_start', {});
        break;
      case 'chat':
        await insert('chat', e.e === 'vmsg' ? { event: 'message', from: 'visitor' } : e.e === 'omsg' ? { event: 'message', from: 'bot' } : { event: e.e });
        break;
      case 'scan':
        await insert('scan', { event: e.e ?? 'domain_searched', domain: e.d ?? null });
        break;
      case 'contact':
        await insert('contact', { form: e.e ?? null }, 'server');
        break;
      case 'lookup':
        await insert('lookup', { domain: e.d ?? null, org: e.org ?? null, norg: e.norg ?? null, outcome: e.o ?? null }, 'server');
        break;
      default:
        break; // leave, click, vitals: not used by the matcher
    }
  }
}
