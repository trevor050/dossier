import type { InboxMessage } from '../messages.js';
import { clean, md, mdLines, render } from './escape.js';
import { clockIn, dateIn, dayIn, PRIORITY, TITLES, type DetectContext, type Moment, type MomentKind, type SessionFacts } from './detect.js';
import type { ActionType, Detail, Template } from './spec.js';

/**
 * Message composition
 * -------------------
 * Ports of visits-alerts.py's compose (one digest per subject), compose_form and
 * compose_chat. Every message has a full text (cleaned), a Discord text (visitor values
 * markdown-escaped, our own lines cleaned), and a minimal text that names no person,
 * organization, network or place (for public ntfy topics).
 */

export type Message = {
  title: string;
  full: string;
  discord: string;
  minimal: string;
  link: string;
  urgent: boolean;
  kind: MomentKind;
  priority?: number;
  tags?: string[];
  /** Detail per channel type that overrides the action's `auto` (inbox: private channels get full text). */
  detail?: Partial<Record<ActionType, Exclude<Detail, 'auto'>>>;
};

export type ComposeOptions = { dashboard: string; tags: { staff: boolean; demo: boolean } };

const fmtMs = (ms: number) => {
  const s = Math.round((ms || 0) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};

export function dashboardLink(base: string, siteId: string, hash: Record<string, string>): string {
  const q = new URLSearchParams({ site: siteId, ...hash }).toString();
  return `${base}#${q}`;
}

function prefix(tags: ComposeOptions['tags']): string {
  return (tags.staff ? '[staff test] ' : '') + (tags.demo ? '[demo] ' : '');
}

/** Sessions behind a subject (port of subject_sessions). */
function subjectSessions(subject: string, ctx: DetectContext): SessionFacts[] {
  const [kind, val = ''] = [subject.slice(0, subject.indexOf(':')), subject.slice(subject.indexOf(':') + 1)];
  const all = [...ctx.sessions.values()].filter((s) => !s.scanner && !s.visit.staff);
  if (kind === 'p') {
    const p = ctx.model?.book.byPid.get(val);
    const toks = new Set([val, ...(p?.token ? [p.token] : [])]);
    const direct = all.filter((s) => (s.token && toks.has(s.token)) || (!s.token && ctx.subjectOf(s) === subject));
    const nets = new Set(direct.flatMap((s) => [...s.nets]));
    const linked = new Map<string, SessionFacts>();
    for (const n of nets) for (const s of ctx.netSessions.get(n) ?? []) if (!s.token && !s.scanner && !direct.includes(s)) linked.set(s.visit.sid, s);
    return [...direct, ...linked.values()];
  }
  if (kind === 'org') return all.filter((s) => s.visit.org && ctx.subjectOf(s) === subject);
  if (kind === 'net') return ctx.netSessions.get(val)?.filter((s) => !s.scanner) ?? [];
  if (kind === 'sess') return ctx.sessions.has(val) ? [ctx.sessions.get(val)!] : [];
  return [];
}

/** One message for one subject's moments (port of compose). */
export function composeDigest(subject: string, moments: Moment[], ctx: DetectContext, opts: ComposeOptions): Message {
  const tz = ctx.tz;
  const ms = [...moments].sort((a, b) => a.at - b.at);
  const lead = ms.reduce((best, m) => (PRIORITY[m.kind] < PRIORITY[best.kind] || (PRIORITY[m.kind] === PRIORITY[best.kind] && m.at < best.at) ? m : best));
  const kind = subject.slice(0, subject.indexOf(':'));
  const val = subject.slice(subject.indexOf(':') + 1);
  const ss = subjectSessions(subject, ctx).sort((a, b) => a.visit.start - b.visit.start);
  const today = ss.filter((s) => dayIn(s.visit.start, tz) === dayIn(ctx.now, tz));
  const shown = today.length ? today : ss.slice(-1);
  const pages: string[] = [];
  for (const s of shown) for (const p of s.pages) if (!pages.includes(p)) pages.push(p);
  const engaged = shown.reduce((a, s) => a + s.engagedMs, 0);
  const latest = [...shown].reverse().find((s) => s.token) ?? shown[shown.length - 1];
  const book = ctx.model?.book;
  const pr = kind === 'p' ? (book?.byPid.get(val) ?? book?.byToken.get(val)) : undefined;
  let who: string;
  let link: string;
  if (kind === 'p') {
    who = pr ? pr.label() : `Unknown prospect (link ${val}, not in the stored sends)`;
    link = dashboardLink(opts.dashboard, ctx.site.id, { t: 'prospects', id: pr?.pid ?? val });
  } else if (kind === 'org') {
    const org = ss.find((s) => s.visit.org)?.visit.org ?? val;
    who = `Someone at ${org}`;
    link = dashboardLink(opts.dashboard, ctx.site.id, { t: 'accounts', org });
  } else {
    who = 'A visitor';
    link = kind === 'sess' ? dashboardLink(opts.dashboard, ctx.site.id, { t: 'session', sid: val }) : dashboardLink(opts.dashboard, ctx.site.id, { t: 'brief' });
  }
  const pre = prefix(opts.tags);
  const lines = [`${pre}${who}${kind === 'p' ? ':' : ''} ${lead.label} (${clockIn(lead.at, tz)}).`];
  for (const m of ms) if (m !== lead) lines.push(`- ${clockIn(m.at, tz)} ${m.label}`);
  if (pages.length) lines.push(`Viewed: ${pages.slice(0, 8).join(' > ')}${pages.length > 8 ? ' ...' : ''}`);
  if (engaged) lines.push(`Engaged: ${fmtMs(engaged)} across ${shown.length} session${shown.length !== 1 ? 's' : ''} today`);
  if (latest) {
    const src: string[] = [];
    const v = latest.visit;
    if (latest.token) src.push('their email link');
    else if (v.referrer) src.push(`from ${v.referrer}`);
    const utm = v.attribution.campaign ?? null;
    if (utm && !latest.token) src.push(`campaign ${utm}`);
    if (!src.length) src.push('direct');
    if (kind === 'p' && !latest.token && ss.some((s) => s.token)) src.push('same network as their email link');
    else if (kind === 'p' && !latest.token) src.push('no link clicked');
    const geo = latest.geo.includes(',') ? latest.geo : ([...shown].reverse().find((s) => s.geo.includes(','))?.geo ?? latest.geo);
    const org = v.org ?? [...shown].reverse().find((s) => s.visit.org)?.visit.org ?? null;
    lines.push(`From: ${[...src, geo, latest.device, org ? `network ${org}` : ''].filter(Boolean).join(' | ')}`);
  }
  if (pr) {
    const when = pr.sent
      ? `sent ${dateIn(pr.sent.getTime(), tz, true)}`
      : pr.planned
        ? `planned ${dateIn(pr.planned.getTime(), tz, true)}, send not confirmed`
        : 'send not confirmed';
    const meta = [pr.title, pr.segment, pr.arm ? `arm ${pr.arm}` : '', pr.campaign && pr.campaign !== pr.arm ? `campaign ${pr.campaign}` : '', pr.sender ? `from ${pr.sender}` : '', when].filter(Boolean) as string[];
    const h = ctx.history.get(pr.token ?? val);
    if (h && h.days.length > 1) meta.push(`visited on ${h.days.length} days since ${h.days[0]}`);
    if (pr.email) meta.push(pr.email);
    lines.push(`Prospect: ${meta.join(' | ')}`);
    const fwd = ctx.model?.forwarded.get(pr.pid);
    if (fwd?.length) lines.push(`Link may have been forwarded: ${fwd.join('; ')}`);
  } else if (ms.some((m) => m.kind === 'verify' || m.kind === 'ambiguous')) {
    // Nobody matched well enough to name: say who it could be, with the evidence.
    const cands = ss.flatMap((s) => ctx.records.get(`s:${s.visit.sid}`)?.candidates ?? []).filter((c) => c.confidence >= 0.15);
    const seen = new Set<string>();
    for (const c of cands.sort((a, b) => b.confidence - a.confidence)) {
      if (seen.has(c.pid) || seen.size >= 3) continue;
      seen.add(c.pid);
      const p = book?.byPid.get(c.pid);
      const tag = p?.confirmedSend ? 'Possibly' : 'Possibly (send not confirmed)';
      lines.push(`${tag}: ${c.label} (${Math.round(c.confidence * 100)}%: ${c.reasons.join('; ')})${p?.arm ? ` | arm ${p.arm} from ${p.sender}` : ''}`);
    }
  }
  lines.push(link);

  const anon = kind === 'p' ? `Prospect ${pr?.token ?? val}` : kind === 'org' ? 'A target-organization visitor' : 'A visitor';
  const mini = [`${pre}${anon} ${lead.mini}.`];
  if (ms.length > 1) mini.push(`Also: ${ms.filter((m) => m !== lead).map((m) => m.mini).join('; ')}`);
  if (engaged) mini.push(`Engaged ${fmtMs(engaged)}.`);
  mini.push(kind === 'p' ? link : dashboardLink(opts.dashboard, ctx.site.id, { t: 'brief' }));
  const full = lines.join('\n');
  return {
    title: `${pre}${TITLES[lead.kind]}`,
    full: clean(full),
    // Our own composed lines: cleaned, with page paths and names neutralized for markdown.
    discord: `**${md(`${pre}${TITLES[lead.kind]}`)}**\n${mdLines(full)}`,
    minimal: clean(mini.join('\n')),
    link,
    urgent: ms.some((m) => m.urgent),
    kind: lead.kind,
    tags: lead.kind === 'optout' ? ['no_entry'] : ['fire'],
  };
}

const FAILED = new Set(['send_failed', 'not_sent']);
const INBOX_DETAIL: Message['detail'] = { discord: 'full', webhook: 'full' };

function whereFrom(m: Pick<InboxMessage, 'city' | 'region' | 'country' | 'network_org'>, x: (v: unknown) => string): string {
  const geo = [m.city, m.region, m.country].filter(Boolean).map(x).join(', ');
  return [geo, m.network_org ? `network ${x(m.network_org)}` : ''].filter(Boolean).join(' | ');
}

/** One message per form submission (port of compose_form). Visitor fields go through `md` for Discord. */
export function composeForm(m: InboxMessage, ctx: DetectContext, opts: ComposeOptions): Message {
  const link = dashboardLink(opts.dashboard, ctx.site.id, { t: 'inbox', id: m.id });
  const topic = m.topic_label ?? m.topic ?? 'form submission';
  const failed = m.delivery !== null && FAILED.has(m.delivery);
  const pre = prefix(opts.tags);
  const fields = m.fields ?? {};
  const field = (k: string) => {
    const v = fields[k];
    return v === undefined || v === null || v === '' ? null : String(v);
  };
  const renderWith = (x: (v: unknown) => string, bold: (v: string) => string) => {
    const who = x(m.name ?? 'someone') + (m.org ? ` (${x(m.org)})` : '');
    const lines: string[] = [];
    if (failed) lines.push(bold(`⚠️ EMAIL NOT DELIVERED, reply from here (delivery: ${m.delivery}${m.provider ? ` via ${x(m.provider)}` : ''})`));
    lines.push(bold(`${pre}New ${x(topic)} from ${who}`));
    lines.push([m.email ? `Email: ${x(m.email)}` : '', m.phone ? `Phone: ${x(m.phone)}` : ''].filter(Boolean).join(' | ') || 'No email or phone given');
    const role = field('role');
    const orgType = field('orgType') ?? field('org_type');
    if (role || orgType) lines.push([role ? `Role: ${x(role)}` : '', orgType ? `Type: ${x(orgType)}` : ''].filter(Boolean).join(' | '));
    const recipient = field('recipient');
    if (recipient) lines.push(`To: ${x(recipient)}`);
    if (m.subject) lines.push(`Subject: ${x(m.subject)}`);
    const need = field('need');
    if (need) lines.push(`Need: ${x(need)}`);
    lines.push(m.body ? 'Message:' : 'Message: (none)');
    if (m.body) lines.push(x(m.body));
    const campaign = field('campaign');
    const source = field('source');
    const page = [m.page ? `Page: ${x(m.page)}` : '', campaign ? `campaign ${x(campaign)}` : '', source ? `source ${x(source)}` : ''].filter(Boolean);
    if (page.length) lines.push(page.join(' | '));
    const where = whereFrom(m, x);
    if (where) lines.push(`From: ${where}`);
    const prospect = ctx.inboxProspect(m);
    if (prospect) lines.push(x(prospect));
    lines.push(link);
    return lines.join('\n');
  };
  const title = `${failed ? 'EMAIL NOT DELIVERED: ' : ''}${pre}New ${clean(topic)}`;
  return {
    title,
    full: renderWith(clean, (v) => v),
    discord: renderWith(md, (v) => `**${v}**`),
    minimal: `${failed ? 'EMAIL NOT DELIVERED: ' : ''}${pre}New form submission (${clean(topic)})\n${link}`,
    link,
    urgent: true,
    kind: 'form',
    priority: failed ? 5 : 4,
    tags: failed ? ['warning'] : ['incoming_envelope'],
    detail: INBOX_DETAIL,
  };
}

const CHAT_FROM: Record<string, string> = { visitor: 'Visitor', operator: 'Operator', bot: 'Bot', form: 'Pre-chat form' };

/** One message for a conversation's new lines (port of compose_chat). */
export function composeChat(thread: string, items: InboxMessage[], first: boolean, ctx: DetectContext, opts: ComposeOptions): Message {
  const lines0 = [...items].sort((a, b) => a.created_at.localeCompare(b.created_at));
  const link = dashboardLink(opts.dashboard, ctx.site.id, { t: 'inbox', cid: thread });
  const form = lines0.find((e) => e.from === 'form' && e.fields)?.fields ?? null;
  const email = form ? String(form.email ?? '') : '';
  // Page and place from the newest line that has each; visitor lines first, our own replies carry less.
  const ordered = [...lines0.filter((e) => e.from !== 'visitor' && e.from !== 'form'), ...lines0.filter((e) => e.from === 'visitor' || e.from === 'form')];
  const pick = <K extends keyof InboxMessage>(k: K): InboxMessage[K] | null => [...ordered].reverse().find((e) => e[k])?.[k] ?? null;
  const place = { city: pick('city'), region: pick('region'), country: pick('country'), network_org: pick('network_org') };
  const page = pick('page');
  const pre = prefix(opts.tags);
  const renderWith = (x: (v: unknown) => string, bold: (v: string) => string) => {
    const out = [bold(`${pre}${first ? 'New chat' : 'Chat'}`) + (page ? ` on ${x(page)}` : '')];
    const where = whereFrom(place as InboxMessage, x);
    if (where) out.push(`From: ${where}`);
    if (form) out.push(`Pre-chat form: ${Object.entries(form).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${x(k)}: ${x(v)}`).join(', ')}`);
    for (const e of lines0) {
      if (e.from === 'form') continue;
      const who = CHAT_FROM[e.from ?? 'visitor'] ?? 'Visitor';
      // A browser-captured operator or bot line is unverified: anyone could have posted it.
      const role = e.source === 'browser' && (e.from === 'operator' || e.from === 'bot') ? `${who} (via browser, unverified)` : who;
      out.push(`${clockIn(Date.parse(e.created_at), ctx.tz)} ${role}: ${x(e.body ?? '')}`);
    }
    const prospect = lines0.some((e) => e.staff) ? '' : ctx.inboxProspect(lines0.find((e) => e.from === 'visitor' || e.from === 'form') ?? lines0[0]!, email);
    if (prospect) out.push(x(prospect));
    out.push(link);
    return out.join('\n');
  };
  return {
    title: `${pre}${first ? 'New chat' : 'Chat message'}`,
    full: renderWith(clean, (v) => v),
    discord: renderWith(md, (v) => `**${v}**`),
    minimal: `${pre}${first ? 'New chat' : 'New chat message'}\n${link}`,
    link,
    urgent: true,
    kind: 'chatline',
    priority: 4,
    tags: ['speech_balloon'],
    detail: INBOX_DETAIL,
  };
}

/** A rule's own template over a composed message. Placeholder values are escaped per channel. */
export function applyTemplate(msg: Message, t: Template, values: Record<string, string>): Message {
  const discordDetails = msg.discord.slice(msg.discord.indexOf('\n') + 1);
  const plain: Record<string, string> = { title: msg.title, details: msg.full, link: msg.link, ...values };
  const title = clean(t.title ? render(t.title, plain) : msg.title);
  if (!t.body) return { ...msg, title, discord: `**${md(title)}**\n${discordDetails}` };
  // Template text is the admin's; placeholder values are escaped. {{details}} is already Discord-safe.
  const discordBody = t.body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_, k: string) => (k === 'details' ? discordDetails : md(plain[k] ?? '')));
  return { ...msg, title, full: clean(render(t.body, plain)), discord: clean(`**${md(title)}**\n${discordBody}`), minimal: `${title}\n${msg.link}` };
}

/** Subject-level tags (staff test, demo host) for a group of moments. */
export function tagsOf(moments: Moment[], demoHosts: readonly string[]): ComposeOptions['tags'] {
  return {
    staff: moments.some((m) => m.facts.staff),
    demo: moments.some((m) => m.facts.host !== null && demoHosts.includes(m.facts.host)),
  };
}
