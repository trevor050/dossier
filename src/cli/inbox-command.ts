import { openDb } from './common.js';
import { deleteMessages, inboxItem, inboxList, type DeleteResult, type DeleteTarget, type InboxDetail, type InboxFilter, type InboxList } from '../server/admin/inbox.js';
import { getConfig } from '../server/config.js';
import { databaseUrl, type Db } from '../server/db.js';
import { assertSchemaReady } from '../server/migrations.js';
import { dashboardBase } from '../server/notify.js';
import { isUnverifiedReply } from '../server/messages.js';
import { getSite, moduleOffMessage } from '../server/sites.js';

export const INBOX_HELP = `Usage: dossier inbox <command> [--site <id>]

  list [--all] [--after <cursor>] [--staff] [--kind form|chat] [--failed] [--topic t] [--q text]
                         Newest first: forms and chat conversations. Team tests are hidden
                         unless --staff. 60 at a time (--all: up to 1000); --after continues.
  show <key>             One form (m:<id> or the bare message id) or chat (t:<thread>): full text,
                         fields, and the visit before it was sent
  rm <key>               Delete one form, or a whole chat conversation
  rm --visitor <vid>     Delete every message joined to a visitor id, with whole conversations
  rm --email <address>   Delete every form and whole conversation from an email address
                         (the email column or any field equal to it; subject requests)

Uses DATABASE_URL when set, otherwise the admin API (DOSSIER_PUBLIC_URL + DOSSIER_ADMIN_TOKEN).
Messages are kept until deleted; event retention never removes them.
`;

/** What the commands need: the database directly, or the admin API. */
export type InboxBackend = {
  list(filter: InboxFilter): Promise<InboxList>;
  show(key: string): Promise<InboxDetail | null>;
  rm(target: DeleteTarget): Promise<DeleteResult>;
  close(): Promise<void>;
};

export function dbInboxBackend(db: Db, siteId: string, closeDb = true): InboxBackend {
  return {
    list: (f) => inboxList(db, siteId, f),
    show: (key) => inboxItem(db, siteId, key),
    rm: (t) => deleteMessages(db, siteId, t),
    close: async () => {
      if (closeDb) await db.close();
    },
  };
}

function httpInboxBackend(publicUrl: string, token: string, siteId: string): InboxBackend {
  const base = dashboardBase(publicUrl, publicUrl);
  const call = async <T>(method: 'GET' | 'POST', route: string, params: Record<string, string> = {}, body?: unknown): Promise<T | null> => {
    const qs = new URLSearchParams({ api: route, site: siteId, ...params });
    const res = await fetch(`${base}?${qs}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
    if (res.status === 404 && data.error === 'not_found') return null;
    if (!res.ok) throw new Error(`${base}: ${data.message ?? data.error ?? `HTTP ${res.status}`}`);
    return data;
  };
  return {
    async list(f) {
      const params: Record<string, string> = {};
      if (f.includeStaff) params.staff = '1';
      if (f.all) params.all = '1';
      if (f.cursor) params.cursor = f.cursor;
      if (f.kind) params.kind = f.kind;
      if (f.delivery) params.delivery = f.delivery;
      if (f.topic) params.topic = f.topic;
      if (f.q) params.q = f.q;
      return (await call<InboxList>('GET', 'inbox', params))!;
    },
    show: (key) => call<InboxDetail>('GET', 'inbox_item', { key }),
    async rm(t) {
      const r = await call<DeleteResult>('POST', 'inbox_delete', {}, t);
      return { messages: r?.messages ?? 0, forms: r?.forms ?? 0, chats: r?.chats ?? 0 };
    },
    close: async () => {},
  };
}

const when = (iso: string) => iso.replace('T', ' ').slice(0, 16) + ' UTC';
const DELIVERY: Record<string, string> = { sent: 'emailed', send_failed: 'EMAIL FAILED', not_sent: 'NOT EMAILED' };

/** Run one inbox command against a backend, printing with `print`. Returns the process exit code. */
export async function runInbox(backend: InboxBackend, argv: string[], print: (line: string) => void): Promise<number> {
  const [cmd, ...rest] = argv;
  const opts = new Map<string, string | true>();
  const positional: string[] = [];
  const booleans = new Set(['all', 'staff', 'failed']);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const name = a.slice(2);
    const next = rest[i + 1];
    if (booleans.has(name) || next === undefined || next.startsWith('--')) opts.set(name, true);
    else {
      opts.set(name, next);
      i++;
    }
  }
  const str = (name: string) => {
    const v = opts.get(name);
    return typeof v === 'string' ? v : null;
  };

  switch (cmd) {
    case 'list': {
      const kind = str('kind');
      if (kind && kind !== 'form' && kind !== 'chat') {
        print('--kind must be form or chat');
        return 1;
      }
      const data = await backend.list({
        all: opts.has('all'),
        cursor: str('after'),
        includeStaff: opts.has('staff'),
        kind: (kind as 'form' | 'chat' | null) ?? null,
        delivery: opts.has('failed') ? 'failed' : null,
        topic: str('topic'),
        q: str('q'),
      });
      const s = data.stats;
      print(`${s.total} in the inbox · ${s.new_24h} new in 24 h · ${s.not_emailed} not emailed${s.staff && !opts.has('staff') ? ` · ${s.staff} team tests hidden (--staff)` : ''}`);
      if (!data.items.length) {
        print(s.total ? 'Nothing matches.' : 'No messages yet.');
        return 0;
      }
      for (const i of data.items) {
        const flags = [
          i.kind === 'chat' ? `chat, ${i.messages} line${i.messages === 1 ? '' : 's'}` : i.delivery ? DELIVERY[i.delivery] : 'delivery unknown',
          i.staff ? 'team test' : '',
          i.new ? 'new' : '',
        ].filter(Boolean);
        const who = [i.name, i.org && `(${i.org})`, i.email && `<${i.email}>`].filter(Boolean).join(' ') || '(no name)';
        const what = i.subject ?? i.topic_label ?? i.topic ?? (i.kind === 'chat' ? 'Chat' : '');
        print(`${when(i.at)}  ${i.key}`);
        print(`  ${who}  [${flags.join(', ')}]`);
        if (what || i.preview) print(`  ${[what, i.preview].filter(Boolean).join(' · ')}`);
      }
      if (data.next) print(`… more: --after ${data.next}${opts.has('all') ? '' : ' (or --all for up to 1000)'}`);
      return 0;
    }
    case 'show': {
      const key = positional[0];
      if (!key) {
        print('Usage: dossier inbox show <key>');
        return 1;
      }
      const d = await backend.show(key);
      if (!d) {
        print(`No message "${key}".`);
        return 1;
      }
      const i = d.item;
      print(`${i.key}  ${i.kind === 'chat' ? 'chat' : (i.delivery ? DELIVERY[i.delivery] : 'delivery unknown')}${i.staff ? '  [team test]' : ''}`);
      for (const [label, v] of [
        ['From', [i.name, i.org && `(${i.org})`].filter(Boolean).join(' ')],
        ['Email', i.email],
        ['Phone', i.phone],
        ['Topic', i.topic_label ?? i.topic],
        ['Subject', i.subject],
        ['Sent from', [i.host, i.page].filter(Boolean).join('')],
        ['Place', i.place],
        ['Network', i.network_org],
      ] as Array<[string, string | null]>) {
        if (v) print(`${label.padEnd(10)} ${v}`);
      }
      const fieldKeys = Object.keys(d.fields);
      if (fieldKeys.length) {
        print(i.kind === 'chat' ? '\nPre-chat form' : '\nFields');
        for (const k of fieldKeys) print(`  ${k}: ${String(d.fields[k])}`);
      }
      if (i.kind === 'chat') {
        print('\nTranscript');
        for (const m of d.messages) if (m.body) print(`  ${when(m.created_at)} ${m.from ?? '?'}${isUnverifiedReply(m) ? ' (via browser, unverified)' : ''}: ${m.body}`);
      } else {
        print(`\n${d.messages[0]?.body ?? '(no message)'}`);
      }
      print('');
      if (d.visit) {
        const v = d.visit;
        print('Visit before sending');
        print(`  Arrived   ${when(v.started_at)} from ${v.source}`);
        if (v.landing) print(`  Landed on ${v.landing}`);
        if (v.pages.length) print(`  Pages     ${v.pages.join(' -> ')} (${v.views} views)`);
        print(`  Engaged   ${v.engaged_seconds == null ? 'not measured' : `${v.engaged_seconds}s`}`);
        if (v.device) print(`  Device    ${v.device}`);
        print(`  Session   ${v.sid} (visitor ${v.vid})`);
      } else print(d.visit_missing === 'expired' ? 'The visit behind it was deleted by retention.' : 'No matching visit.');
      return 0;
    }
    case 'rm': {
      const target: DeleteTarget = str('visitor') ? { visitor: str('visitor') } : str('email') ? { email: str('email') } : { key: positional[0] ?? null };
      if (!target.key && !target.visitor && !target.email) {
        print('Usage: dossier inbox rm <key> | --visitor <vid> | --email <address>');
        return 1;
      }
      const r = await backend.rm(target);
      const parts = [r.forms && `${r.forms} form${r.forms === 1 ? '' : 's'}`, r.chats && `${r.chats} conversation${r.chats === 1 ? '' : 's'}`].filter(Boolean);
      print(r.messages ? `Deleted ${parts.join(' and ')} (${r.messages} message${r.messages === 1 ? '' : 's'}).` : 'Nothing to delete.');
      return r.messages ? 0 : 1;
    }
    default:
      print(cmd && cmd !== 'help' && cmd !== '--help' ? `Unknown inbox command "${cmd}".\n\n${INBOX_HELP}` : INBOX_HELP);
      return cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0;
  }
}

export async function inboxCommand(argv: string[]): Promise<void> {
  const siteFlag = argv.indexOf('--site');
  const siteId = siteFlag >= 0 && argv[siteFlag + 1] ? argv[siteFlag + 1]! : 'default';
  const rest = siteFlag >= 0 ? [...argv.slice(0, siteFlag), ...argv.slice(siteFlag + 2)] : argv;
  if (!rest[0] || rest[0] === 'help' || rest[0] === '--help') {
    console.log(INBOX_HELP);
    return;
  }
  const config = getConfig();
  const url = databaseUrl();
  let backend: InboxBackend;
  if (url) {
    const db = await openDb(url);
    await assertSchemaReady(db);
    const site = await getSite(db, siteId);
    const problem = !site ? `no site "${siteId}"` : moduleOffMessage(site, 'inbox');
    if (problem) {
      await db.close();
      console.error(problem);
      process.exit(1);
    }
    backend = dbInboxBackend(db, siteId);
  } else if (config.publicUrl && config.adminToken) {
    backend = httpInboxBackend(config.publicUrl, config.adminToken, siteId);
  } else {
    console.error('Set DATABASE_URL, or DOSSIER_PUBLIC_URL and DOSSIER_ADMIN_TOKEN to use the admin API.');
    process.exit(1);
  }
  let code = 0;
  try {
    code = await runInbox(backend, rest, (line) => console.log(line));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    code = 1;
  } finally {
    await backend.close();
  }
  if (code) process.exit(code);
}
