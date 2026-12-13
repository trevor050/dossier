import { openDb } from './common.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { getConfig } from '../server/config.js';
import { databaseUrl, type Db } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { dashboardBase } from '../server/notify.js';
import { importSends, listSends, type ImportResult, type SendRow } from '../server/outreach/sends.js';
import { getSite, moduleOffMessage } from '../server/sites.js';

const HELP = `Usage: dossier outreach <command> --site <id>

  import <file.csv ...> [--campaign C] [--page /path] [--assume-sent] [--out links.csv]
        Import send manifests or prospect lists. Re-running is safe: rows are matched by
        (file name, email, arm) and only changes are written. Each person gets a tracked
        link; --out writes email, name, org, campaign, token and link per row.
  list [--campaign C]
        Every send with its campaign, sent / planned time, outcome and link code.

Columns (names are flexible, case and spacing ignored): email, name (or first/last), org,
title, campaign, arm, sender, segment, county, town(s), website/domains, cc, send_order,
send_window_et, planned_at, sent_at, bounced, replied, reply_type, call_booked, notes,
token (an existing link code), page. A file name starting YYYY-MM-DD plus send_window_et
gives the planned time. A row without sent_at is planned, not sent: it counts in no
denominator and gets no visits until sent_at is filled in (or --assume-sent).

Uses DATABASE_URL, or DOSSIER_PUBLIC_URL + DOSSIER_ADMIN_TOKEN for the admin API.
See docs/outreach.md.`;

function parse(argv: string[]) {
  const opts: Record<string, string | true> = {};
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const next = argv[i + 1];
      if (name === 'assume-sent' || next === undefined || next.startsWith('--')) opts[name] = true;
      else {
        opts[name] = next;
        i++;
      }
    } else positional.push(a);
  }
  return { opts, positional, str: (n: string) => (typeof opts[n] === 'string' ? (opts[n] as string) : undefined) };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

type Backend = {
  importFile(filename: string, csv: string, o: { campaign?: string; page?: string; assumeSent?: boolean }): Promise<ImportResult>;
  list(campaign?: string): Promise<SendRow[]>;
  siteUrl(): Promise<{ origin: string | null; param: string }>;
  close(): Promise<void>;
};

function dbBackend(db: Db, siteId: string): Backend {
  return {
    importFile: (filename, csv, o) => importSends(db, siteId, { filename, csv, ...o }),
    list: (campaign) => listSends(db, siteId, { campaign }),
    async siteUrl() {
      const site = await getSite(db, siteId);
      const host = site?.hosts.find((h) => !h.startsWith('*.'));
      const publicUrl = getConfig().publicUrl;
      return {
        origin: host ? `https://${host}` : publicUrl ? new URL(publicUrl).origin : null,
        param: site?.settings.link_params?.split(',')[0]?.trim() || 'to',
      };
    },
    close: () => db.close(),
  };
}

function httpBackend(publicUrl: string, token: string, siteId: string): Backend {
  const base = dashboardBase(publicUrl, publicUrl);
  const call = async <T>(method: 'GET' | 'POST', route: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${base}?api=${route}&site=${encodeURIComponent(siteId)}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
    if (!res.ok) throw new Error(`${base}: ${data.message ?? data.error ?? `HTTP ${res.status}`}`);
    return data;
  };
  return {
    importFile: (filename, csv, o) =>
      call<ImportResult>('POST', 'outreach_import', { filename, csv, campaign: o.campaign, page: o.page, assume_sent: o.assumeSent === true }),
    async list(campaign) {
      const { sends } = await call<{ sends: SendRow[] }>('GET', 'sends');
      return campaign ? sends.filter((s) => s.campaign === campaign) : sends;
    },
    async siteUrl() {
      const { sites } = await call<{ sites: Array<{ id: string; hosts: string[]; link_param?: string }> }>('GET', 'sites');
      const site = sites.find((s) => s.id === siteId);
      const host = site?.hosts.find((h) => !h.startsWith('*.'));
      return { origin: host ? `https://${host}` : new URL(publicUrl).origin, param: site?.link_param ?? 'to' };
    },
    close: async () => {},
  };
}

const csvCell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export async function outreachCommand(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === 'help') {
    console.log(HELP);
    return;
  }
  const { opts, positional, str } = parse(rest);
  const siteId = str('site');
  if (!siteId) fail('--site <id> is required (dossier site list shows them).');
  const config = getConfig();
  let backend: Backend;
  const url = databaseUrl();
  if (url) {
    const db = await openDb(url);
    await assertSchemaReady(db);
    const site = await getSite(db, siteId);
    const problem = !site ? `no site "${siteId}"` : moduleOffMessage(site, 'outreach');
    if (problem) {
      await db.close();
      fail(problem);
    }
    backend = dbBackend(db, siteId);
  } else if (config.publicUrl && config.adminToken) {
    backend = httpBackend(config.publicUrl, config.adminToken, siteId);
  } else {
    fail('Set DATABASE_URL, or DOSSIER_PUBLIC_URL and DOSSIER_ADMIN_TOKEN to use the admin API.');
  }

  try {
    switch (cmd) {
      case 'import': {
        if (!positional.length) fail('Usage: dossier outreach import <file.csv ...> --site <id>');
        const { origin, param } = await backend.siteUrl();
        const out: string[] = ['email,name,org,campaign,token,link'];
        for (const file of positional) {
          const r = await backend.importFile(basename(file), readFileSync(file, 'utf8'), {
            campaign: str('campaign'),
            page: str('page'),
            assumeSent: opts['assume-sent'] === true,
          });
          console.log(
            `${basename(file)}: ${r.rows} rows, ${r.created} new, ${r.updated} updated, ${r.unchanged} unchanged, ${r.skipped.length} skipped` +
              (r.campaigns.length ? ` (campaigns: ${r.campaigns.join(', ')})` : ''),
          );
          for (const s of r.skipped) console.log(`  line ${s.row}: ${s.reason}`);
          for (const w of r.warnings ?? []) console.log(`  line ${w.row}: ${w.reason}`);
          for (const l of r.links) {
            const link = `${origin ?? ''}${l.path}${l.path.includes('?') ? '&' : '?'}${param}=${l.token}`;
            out.push([l.email, l.name, l.org, l.campaign, l.token, link].map(csvCell).join(','));
          }
        }
        if (opts['assume-sent']) console.log('Note: --assume-sent counts planned rows as sent. Say so wherever you quote these numbers.');
        const target = str('out');
        if (target) {
          writeFileSync(target, `${out.join('\n')}\n`, { mode: 0o600 });
          console.log(`Wrote ${out.length - 1} links to ${target}`);
        }
        return;
      }
      case 'list': {
        const sends = await backend.list(str('campaign'));
        if (!sends.length) {
          console.log(`No sends on site "${siteId}".`);
          return;
        }
        for (const s of sends) {
          const when = s.sent_at ? `sent ${s.sent_at.slice(0, 16).replace('T', ' ')}Z` : s.planned_at ? `planned ${s.planned_at.slice(0, 16).replace('T', ' ')}Z` : 'no time';
          const outcome = [s.bounced && 'bounced', s.replied && `replied${s.reply_type ? ` (${s.reply_type})` : ''}`, s.call_booked && 'call booked']
            .filter(Boolean)
            .join(', ');
          console.log(
            `${(s.campaign ?? '').padEnd(20)} ${(s.email || '(no email)').padEnd(34)} ${when.padEnd(26)} ${(s.link_id ?? '').padEnd(10)} ${[s.name, s.org].filter(Boolean).join(', ')}${outcome ? `  [${outcome}]` : ''}`,
          );
        }
        const sent = sends.filter((s) => s.sent_at).length;
        console.log(`\n${sends.length} sends: ${sent} sent, ${sends.length - sent} planned (not confirmed).`);
        return;
      }
      default:
        fail(`Unknown outreach command "${cmd}".\n\n${HELP}`);
    }
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  } finally {
    await backend.close();
  }
}
