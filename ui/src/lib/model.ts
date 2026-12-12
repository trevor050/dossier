/**
 * The prototype's client-side model: an entity graph (orgs, people, their sends, signals and
 * messages), the wave board rows, and the ranked to-do list. Everything here is pure and is the
 * reference for the server contract in docs/design/v0.5-ui.md.
 */
import { ATTIO_URL } from './api';
import { addBusinessDays, day, firstName, pageLabel, pct, plural, secs, slug, weekday, waveLabel } from './format';
import { pageKey as sitePageKey } from './site';
import type { CampaignsData, ContentData, InboxItem, OverviewData, ProspectRow, QualityData, Send, SendAnalytics } from './types';

const DAY = 86_400_000;
export let TEAM = ['Unassigned'];
export let SITE_NAME='';
export function configureTeam(team:string[],name:string){TEAM=team;SITE_NAME=name;}
export type Teammate = string;

// ---- stages ----------------------------------------------------------------------------

export const STAGES = ['Sent', 'Visited', 'Engaged', 'Replied', 'Door', 'Call', 'Won'] as const;
export type Stage = (typeof STAGES)[number];
export type Status = 'planned' | 'active' | 'out';

export type Person = {
  key: string;
  name: string | null;
  title: string | null;
  email: string | null;
  orgKey: string | null;
  org: string | null;
  sends: Send[];
  signal: SendAnalytics | null;
  prospect: ProspectRow | null;
  stage: number; // index into STAGES, -1 = not sent yet
  /** What is actually true per stage (a reply without a site visit leaves Visited false). */
  facts: boolean[];
  status: Status;
  outReason: string | null;
  lastActivity: number | null;
  heat: number;
};

export type Org = {
  key: string;
  name: string;
  county: string | null;
  people: Person[];
  stage: number;
  heat: number;
  lastActivity: number | null;
  hooks: string[];
  notes: string[];
};

const t = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const latest = (...xs: Array<number | null | undefined>) => {
  const v = xs.filter((x): x is number => x != null && Number.isFinite(x));
  return v.length ? Math.max(...v) : null;
};

function stageOf(sends: Send[], sig: SendAnalytics | null, pr: ProspectRow | null): { stage: number; facts: boolean[]; status: Status; outReason: string | null } {
  const any = (f: (s: Send) => boolean) => sends.some(f);
  const out = any((s) => s.excluded) ? 'Do not contact' : any((s) => s.opted_out) ? 'Opted out' : any((s) => s.bounced) ? 'Bounced' : null;
  const sent = any((s) => !!s.sent_at) || sig?.send_status === 'inferred';
  const visits = (sig?.visits ?? 0) + (pr?.visits ?? 0);
  const won = any((s) => /won|signed|closed won|customer/i.test(s.stage ?? ''));
  const call = won || any((s) => s.call_booked || /call/i.test(s.stage ?? ''));
  const door = call || any((s) => s.door1 || s.door2);
  const replied = door || any((s) => s.replied || /repl/i.test(s.stage ?? ''));
  const facts = [
    sent || replied,
    visits > 0 || !!sig?.link_opened,
    (sig?.engaged_seconds ?? 0) >= 30 || (sig?.lead_score ?? 0) >= 20 || !!sig?.scanned_own_domain || (pr?.score ?? 0) >= 20,
    replied,
    door,
    call,
    won,
  ];
  const stage = facts.lastIndexOf(true);
  const status: Status = out && stage < 3 ? 'out' : stage < 0 ? 'planned' : 'active';
  return { stage, facts, status, outReason: out };
}

export type Graph = { orgs: Map<string, Org>; people: Map<string, Person>; byEmail: Map<string, Person>; bySendId: Map<number, Person> };

export function buildGraph(sends: Send[], signals: SendAnalytics[], prospects: ProspectRow[]): Graph {
  const sigBySend = new Map(signals.map((s) => [s.send_id, s]));
  const prByEmail = new Map(prospects.filter((p) => p.email).map((p) => [p.email!.toLowerCase(), p]));
  const groups = new Map<string, Send[]>();
  for (const s of sends) {
    const k = (s.email ?? `send-${s.id}`).toLowerCase();
    const g = groups.get(k);
    if (g) g.push(s);
    else groups.set(k, [s]);
  }
  const people = new Map<string, Person>();
  const byEmail = new Map<string, Person>();
  const bySendId = new Map<number, Person>();
  const orgs = new Map<string, Org>();
  for (const [key, list] of groups) {
    list.sort((a, b) => (t(b.sent_at ?? b.planned_at) || 0) - (t(a.sent_at ?? a.planned_at) || 0));
    const head = list[0]!;
    const sig = list.map((s) => sigBySend.get(s.id)).find(Boolean) ?? null;
    const pr = (head.email && prByEmail.get(head.email.toLowerCase())) || null;
    const { stage, facts, status, outReason } = stageOf(list, sig, pr);
    const lastActivity = latest(t(sig?.last_visit), t(pr?.last), ...list.map((s) => t(s.sent_at)));
    const orgName = head.org?.trim() || null;
    const p: Person = {
      key,
      name: head.name,
      title: head.title,
      email: head.email,
      org: orgName,
      orgKey: orgName ? slug(orgName) : null,
      sends: list,
      signal: sig,
      prospect: pr,
      stage,
      facts,
      status,
      outReason,
      lastActivity,
      heat: 0,
    };
    p.heat = heatOf(p);
    people.set(key, p);
    if (head.email) byEmail.set(head.email.toLowerCase(), p);
    for (const s of list) bySendId.set(s.id, p);
    if (p.orgKey) {
      let o = orgs.get(p.orgKey);
      if (!o) {
        o = { key: p.orgKey, name: orgName!, county: head.county, people: [], stage: -1, heat: 0, lastActivity: null, hooks: [], notes: [] };
        orgs.set(p.orgKey, o);
      }
      o.people.push(p);
    }
  }
  for (const o of orgs.values()) {
    o.people.sort((a, b) => b.heat - a.heat);
    o.stage = Math.max(...o.people.map((p) => p.stage));
    o.heat = o.people.reduce((a, p) => a + p.heat, 0);
    o.lastActivity = latest(...o.people.map((p) => p.lastActivity));
    for (const p of o.people)
      for (const s of p.sends) {
        if (s.hook && !o.hooks.includes(s.hook)) o.hooks.push(s.hook);
        if (s.notes && !o.notes.includes(s.notes)) o.notes.push(s.notes);
      }
  }
  return { orgs, people, byEmail, bySendId };
}

/** Sort key for "hottest first": stage first, then site signals, then recency. */
function heatOf(p: Person): number {
  if (p.status === 'out') return -1000;
  const recency = p.lastActivity ? Math.max(0, 30 - (Date.now() - p.lastActivity) / DAY) : 0;
  const score = Math.max(p.signal?.lead_score ?? 0, p.prospect?.score ?? 0);
  // Anyone whose agreed next step waits on us is pinned above everything else.
  const waiting = p.sends.some((s) => waitingParty(s.waiting_on) === 'us') ? 1000 : 0;
  return waiting + (p.stage + 1) * 100 + Math.min(score, 99) + recency;
}

export function orgOfEmail(g: Graph, email: string | null | undefined): Org | null {
  if (!email) return null;
  const p = g.byEmail.get(email.toLowerCase());
  if (p?.orgKey) return g.orgs.get(p.orgKey) ?? null;
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return null;
  for (const o of g.orgs.values()) if (o.people.some((x) => x.email?.toLowerCase().endsWith(`@${domain}`))) return o;
  return null;
}

/** A wave is the CRM campaign; source manifests are provenance, never a fallback wave. */
export function waveKey(s: Send): string {
  return s.campaign?.trim() || 'Unassigned';
}

/** Arms that are not cold outreach (buyer requests, partners): shown, never in cold rates. */
export type ArmKind = 'cold' | 'partner' | 'buyer';
/** Pitch kinds (proposed site setting `outreach.arm_kinds`): partners and buyer requests never count in cold rates. */
export const ARM_KINDS: Record<string, ArmKind> = { 'PARTNER-CHANNEL': 'partner', 'RFP-SPEC-REQUEST': 'buyer' };
let configuredNonCold:Set<string>|null=null;
export const configureArms=(arms:string[])=>{configuredNonCold=new Set(arms.map((a)=>a.toLowerCase()));};
export const armKind = (arm: string | null | undefined): ArmKind => configuredNonCold ? configuredNonCold.has((arm??'').toLowerCase()) ? (/partner/i.test(arm??'')?'partner':'buyer') : 'cold' : ARM_KINDS[arm ?? ''] ?? 'cold';
export const isCold = (arm: string | null | undefined) => armKind(arm) === 'cold';

/** Waves newest first, by the wave's first send or planned date. */
export function waves(sends: Send[]): Array<{ id: string; label: string; count: number; latest: number; first: number }> {
  const m = new Map<string, { id: string; label: string; count: number; latest: number; first: number }>();
  for (const s of sends) {
    const id = waveKey(s);
    const w = m.get(id) ?? { id, label: waveLabel(id), count: 0, latest: 0, first: Infinity };
    const at = t(s.sent_at ?? s.planned_at) || 0;
    w.count++;
    w.latest = Math.max(w.latest, at);
    if (at) w.first = Math.min(w.first, at);
    m.set(id, w);
  }
  const num = (id: string) => Number(id.match(/wave\s*(\d+)/i)?.[1] ?? NaN);
  return [...m.values()].sort((a, b) => {
    const na = num(a.id);
    const nb = num(b.id);
    if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return nb - na;
    const fa = Number.isFinite(a.first) ? a.first : 0;
    const fb = Number.isFinite(b.first) ? b.first : 0;
    return fb - fa || b.latest - a.latest || b.id.localeCompare(a.id, undefined, { numeric: true });
  });
}

export function waitingText(w: Waiting): string {
  const who = w.on === 'us' ? 'Waiting on us' : w.on === 'prospect' ? 'Waiting on them' : 'Next';
  const since = w.since && w.on !== 'nobody' ? ` since ${day(w.since)}` : '';
  return `${who}${since}${w.step ? `: ${w.step}` : ''}`;
}

/** The org's most pressing next step: waiting on us beats waiting on them. */
export function orgWaiting(people: Person[]): Waiting | null {
  const ws = people.map(waitingOf).filter((w): w is Waiting => !!w);
  return ws.find((w) => w.on === 'us') ?? ws.find((w) => w.on === 'prospect') ?? ws[0] ?? null;
}

/** "Wave 2 (Dec 10)" -> "Wave 2". */
export const shortWave = (label: string) => label.replace(/\s*\(.*\)\s*$/, '');

export type Waiting = { on: 'us' | 'prospect' | 'nobody'; step: string | null; since: string | null };

/** The person's open next step: latest send that has one. `since` falls back to the reply, then the send. */
/** CRM values arrive as free text ("Us", "Prospect", "Nobody"). */
export function waitingParty(v: string | null | undefined): Waiting['on'] {
  const t = (v ?? '').trim().toLowerCase();
  const own = SITE_NAME.trim().toLowerCase();
  if (t === 'us' || t === 'we' || t.startsWith('us ') || (own && t.includes(own))) return 'us';
  if (t.startsWith('prospect') || t === 'them' || t === 'they' || t.startsWith('client') || t.startsWith('customer')) return 'prospect';
  return 'nobody';
}

export function waitingOf(p: Person): Waiting | null {
  const s = p.sends.find((x) => x.next_step || waitingParty(x.waiting_on) !== 'nobody');
  if (!s) return null;
  // The waiting period starts when the next step was set, never at the reply or send.
  const since = s.waiting_since ?? s.waiting_period_at ?? s.next_step_updated_at ?? null;
  return { on: waitingParty(s.waiting_on), step: s.next_step ?? null, since };
}

export function crmUrl(p: Person | null): string | null {
  const direct = p?.sends.find((s) => s.crm_url)?.crm_url;
  if (direct) return direct;
  return ATTIO_URL;
}

// ---- tasks -----------------------------------------------------------------------------

export type TaskKind =
  | 'reply'
  | 'inbox'
  | 'scan'
  | 'came_back'
  | 'org_cluster'
  | 'send_due'
  | 'sender_check'
  | 'site_fix'
  | 'opportunity';

/** Act now = a person is waiting or a send is due. Worth knowing = observations. */
export const ACT_NOW = 70;

export type Task = {
  id: string;
  kind: TaskKind;
  group: 'outreach' | 'inbox' | 'site';
  value: number;
  at: number;
  due: number | null;
  who: string;
  whoHref: string | null;
  context: string | null;
  headline: string;
  evidence: Array<{ at: number | null; text: string }>;
  next: string;
  owner: Teammate;
  draft: { to: string | null; subject: string; body: string } | null;
  crm: string | null;
  links: Array<{ label: string; href: string }>;
};

export const KIND_LABEL: Record<TaskKind, string> = {
  reply: 'Reply',
  inbox: 'Inbox',
  scan: 'Scanned their domain',
  came_back: 'Visited after the email',
  org_cluster: 'Several visitors',
  send_due: 'Send',
  sender_check: 'Checked our email',
  site_fix: 'Site',
  opportunity: 'Opportunity',
};

const decay = (at: number, ref: number) => {
  const d = (ref - at) / DAY;
  return d < 1 ? 1 : d < 3 ? 0.85 : d < 7 ? 0.7 : 0.5;
};

const orgHref = (k: string | null) => (k ? `#/org/${encodeURIComponent(k)}` : null);
const personHref = (k: string) => `#/person/${encodeURIComponent(k)}`;

function nextTwoDays(ref: number): string {
  const a = addBusinessDays(ref, 1);
  const b = addBusinessDays(ref, 2);
  return `${weekday(a)} or ${weekday(b)}`;
}

/** Teammate whose name the sender address starts with (alex@ -> Alex), else none. */
const senderName = (s: Send | undefined) => {
  const local = (s?.sender ?? '').split('@')[0]?.toLowerCase() ?? '';
  return (local && TEAM.find((m) => m !== 'Unassigned' && local.startsWith(m.toLowerCase()))) || '';
};
const signOff = (name: string) => (name && name !== 'Unassigned' ? `Best,\n${name}` : 'Best,');

/** Follow-up copy never mentions what we saw them do on the site. */
function topicFromPages(pages: string[]): { subject: string; line: string } {
  // Picks an angle from what they read without saying so: no "your scan", no "I saw".
  const has = (re: RegExp) => pages.some((p) => re.test(p));
  if (has(/scan/)) return { subject: 'A quick check of your public setup', line: 'We can run a short external check of your domain and email setup at no cost and send a plain-English readout.' };
  if (has(/packages|pricing|procurement/)) return { subject: 'How others usually buy from us', line: 'If useful, I can send our package breakdown and how other customers have handled procurement.' };
  if (has(/assessment/)) return { subject: 'A short security assessment', line: 'We can run a short assessment at no cost and walk you through it in 15 minutes.' };
  return { subject: 'Following up', line: 'Happy to answer anything, or run the free check so you have something concrete to look at.' };
}

export type TaskInput = {
  graph: Graph;
  sends: Send[];
  signals: SendAnalytics[];
  prospects: ProspectRow[];
  inbox: InboxItem[];
  campaigns: CampaignsData | null;
  content: ContentData | null;
  overview: OverviewData | null;
  quality: QualityData | null;
  siteHosts: string[];
  /** Task kind or group -> teammate, like the server's `task_owners` site setting. */
  owners?: Record<string, string>;
  ref?: number;
};

export type Upcoming = { id: string; at: number; text: string; href: string | null };

export function deriveTasks(x: TaskInput): { tasks: Task[]; upcoming: Upcoming[] } {
  const ref = x.ref ?? Date.now();
  const out: Task[] = [];
  const upcoming: Upcoming[] = [];
  const { graph } = x;
  const ownerOf = (kind: TaskKind, group: Task['group']): Teammate => x.owners?.[kind] ?? x.owners?.[group] ?? 'Unassigned';

  // 1. Replies that still need us (Door 1 / Door 2 / plain reply, no call booked).
  const handled = new Set<string>();
  for (const p of graph.people.values()) {
    const s = p.sends.find((s) => s.replied || s.door1 || s.door2);
    if (!s || p.stage >= 5 || p.status === 'out') continue;
    const at = t(s.replied_at ?? s.sent_at) || ref;
    const w = waitingOf(p);
    handled.add(p.key);
    const door2 = s.door2;
    const door1 = s.door1;
    const first = firstName(p.name);
    out.push({
      id: `reply:${p.key}`,
      kind: 'reply',
      group: 'outreach',
      // Ball in their court: still listed, but below the line until they answer.
      value: w?.on === 'prospect' ? 64 : door2 ? 100 : door1 ? 97 : 94,
      at,
      due: null,
      who: p.org ?? p.name ?? p.email ?? 'Unknown',
      whoHref: orgHref(p.orgKey) ?? personHref(p.key),
      context: [p.name, p.title].filter(Boolean).join(', ') || null,
      headline: door2 ? 'wants the free check' : door1 ? 'chose Door 1' : 'replied',
      evidence: [
        { at: t(s.sent_at) || null, text: `Sent ${s.arm ?? s.campaign ?? ''}`.trim() },
        { at: t(s.replied_at) || null, text: s.stage ?? (door2 ? 'Door 2' : 'Replied') },
        ...(w ? [{ at: null, text: waitingText(w) }] : []),
        ...(p.signal?.visits ? [{ at: t(p.signal.last_visit), text: `${plural(p.signal.visits, 'site visit')}, ${secs(p.signal.engaged_seconds)} engaged` }] : []),
      ],
      next: w?.on === 'us' && w.step ? w.step : w?.on === 'prospect' ? 'Nothing until they answer; nudge if it stalls' : door2 ? 'Book the free check' : 'Answer and book a call',
      owner: 'Unassigned',
      draft: w?.on === 'prospect' ? {
        to: p.email,
        subject: w.step ? `Checking in: ${w.step.toLowerCase()}` : 'Checking in',
        body: `Hi ${first || 'there'},\n\nJust checking in${w.step ? ` on the ${w.step.toLowerCase().replace(/ sent$/, '')}` : ''}. Happy to help if anything is unclear or if it is easier to talk it through.\n\n${signOff(senderName(s))}`,
      } : {
        to: p.email,
        subject: door2 ? `Free security check for ${p.org ?? 'your team'}` : 'Thanks for getting back to us',
        body: door2
          ? `Hi ${first || 'there'},\n\nThanks for getting back to us. Happy to run the free check for ${p.org ?? 'you'}. There is nothing to install on your side.\n\nWould ${nextTwoDays(ref)} work for a 15-minute call to walk through what we find?\n\n${signOff(senderName(s))}`
          : `Hi ${first || 'there'},\n\nThanks for the reply. Would ${nextTwoDays(ref)} work for a quick 15-minute call?\n\n${signOff(senderName(s))}`,
      },
      crm: crmUrl(p),
      links: [],
    });
  }

  // 1b. Anyone else whose agreed next step waits on us.
  for (const p of graph.people.values()) {
    const w = waitingOf(p);
    if (!w || w.on !== 'us' || p.status === 'out' || handled.has(p.key)) continue;
    handled.add(p.key);
    out.push({
      id: `waiting:${p.key}:${w.step ?? ''}`,
      kind: 'reply',
      group: 'outreach',
      value: 92,
      at: t(w.since) || ref,
      due: null,
      who: p.org ?? p.name ?? p.email ?? 'Unknown',
      whoHref: orgHref(p.orgKey) ?? personHref(p.key),
      context: [p.name, p.title].filter(Boolean).join(', ') || null,
      headline: 'is waiting on us',
      evidence: [{ at: t(w.since) || null, text: waitingText(w) }],
      next: w.step ?? 'Take the next step',
      owner: 'Unassigned',
      draft: null,
      crm: crmUrl(p),
      links: [],
    });
  }

  // 2. Inbox: real messages from the last 14 days that are not team tests.
  const hostOk = (h: string | null) => !h || (!/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(h) && (x.siteHosts.length === 0 || x.siteHosts.some((s) => h === s || h.endsWith(`.${s}`))));
  for (const m of x.inbox) {
    const at = t(m.at);
    if (m.staff || !hostOk(m.host) || ref - at > 14 * DAY) continue;
    const org = orgOfEmail(graph, m.email);
    const who = m.name || m.org || m.email || m.network_org || 'Website visitor';
    out.push({
      id: `inbox:${m.key}`,
      kind: 'inbox',
      group: 'inbox',
      value: m.delivery === 'send_failed' || m.delivery === 'not_sent' ? 93 : 90,
      at,
      due: null,
      who,
      whoHref: org ? orgHref(org.key) : `#/inbox?id=${encodeURIComponent(m.key)}`,
      context: [m.org && m.org !== who ? m.org : null, m.topic_label ?? (m.kind === 'chat' ? 'Chat' : 'Form')].filter(Boolean).join(', ') || null,
      headline: m.kind === 'chat' ? 'started a chat' : `sent the ${m.topic_label?.toLowerCase() ?? 'contact'} form`,
      evidence: [
        { at, text: `“${m.preview.slice(0, 140)}${m.preview.length > 140 ? '…' : ''}”` },
        ...(m.page ? [{ at: null, text: `From ${pageLabel(m.page)}` }] : []),
        ...(m.delivery && m.delivery !== 'sent' ? [{ at: null, text: 'Not emailed to the team' }] : []),
      ],
      next: m.email ? `Reply to ${firstName(m.name) || m.email}` : m.phone ? 'Call them back' : 'Read the conversation',
      owner: 'Unassigned',
      draft: m.email
        ? {
            to: m.email,
            subject: m.subject ? `Re: ${m.subject}` : `Re: your message${SITE_NAME ? ` to ${SITE_NAME}` : ''}`,
            body: `Hi ${firstName(m.name) || 'there'},\n\nThanks for reaching out. ${m.topic_label ? `Happy to help with ${m.topic_label.toLowerCase()}. ` : ''}Would ${nextTwoDays(ref)} work for a quick call?\n\n${signOff(ownerOf('inbox', 'inbox'))}`,
          }
        : null,
      crm: null,
      links: [{ label: 'Open message', href: `#/inbox?id=${encodeURIComponent(m.key)}` }],
    });
  }

  // 3. Own-domain scans and 4. prospects who came back after the send.
  const clustered = new Set([...graph.orgs.values()].filter((o) => o.stage < 3 && o.people.filter((p) => p.facts[1] && p.stage < 3 && p.status !== 'out').length >= 2).map((o) => o.key));
  for (const p of graph.people.values()) {
    if (p.status === 'out' || p.stage >= 3 || handled.has(p.key)) continue;
    const sig = p.signal;
    const pr = p.prospect;
    const s = p.sends[0];
    const last = latest(t(sig?.last_visit), t(pr?.last));
    if (!last) continue;
    if (sig?.scanned_own_domain) {
      out.push({
        id: `scan:${p.key}`,
        kind: 'scan',
        group: 'outreach',
        value: 92 * decay(last, ref),
        at: last,
        due: null,
        who: p.org ?? p.name ?? 'Unknown',
        whoHref: orgHref(p.orgKey) ?? personHref(p.key),
        context: [p.name, p.title].filter(Boolean).join(', ') || null,
        headline: 'scanned their own domain with our scanner',
        evidence: [
          { at: t(s?.sent_at) || null, text: `Sent ${s?.arm ?? ''}`.trim() },
          { at: last, text: `${plural(sig.visits, 'visit')}, ${secs(sig.engaged_seconds)} engaged` },
        ],
        next: 'Call today and offer to walk through the results',
        owner: 'Unassigned',
        draft: {
          to: p.email,
          subject: topicFromPages(['/scan']).subject,
          body: `Hi ${firstName(p.name) || 'there'},\n\n${topicFromPages(['/scan']).line}\n\nWould ${nextTwoDays(ref)} work?\n\n${signOff(senderName(s))}`,
        },
        crm: crmUrl(p),
        links: [],
      });
      continue;
    }
    const pages = pr?.last_text ? [pr.last_text] : [];
    const visits = Math.max(sig?.visits ?? 0, pr?.visits ?? 0);
    const engaged = Math.max(sig?.engaged_seconds ?? 0, pr?.engaged ?? 0);
    const score = Math.max(sig?.lead_score ?? 0, pr?.score ?? 0);
    if (!visits || (p.orgKey && clustered.has(p.orgKey))) continue;
    const confidence = pr?.confidence ?? sig?.match_confidence ?? 1;
    if (confidence < 0.5) continue;
    const cold = isCold(s?.arm);
    const topic = topicFromPages(pages);
    out.push({
      id: `back:${p.key}:${Math.floor(last / DAY)}`,
      kind: 'came_back',
      group: 'outreach',
      value: Math.min(89, 55 + score / 3) * decay(last, ref) * Math.min(1, confidence + 0.15),
      at: last,
      due: null,
      who: p.org ?? p.name ?? 'Unknown',
      whoHref: orgHref(p.orgKey) ?? personHref(p.key),
      context: [p.name, p.title].filter(Boolean).join(', ') || null,
      headline: visits > 1 ? `came back ${visits} times after the email` : 'visited after the email',
      evidence: [
        { at: t(s?.sent_at) || null, text: `Sent ${s?.arm ?? ''}`.trim() },
        { at: last, text: `${plural(visits, 'visit')}, ${secs(engaged)} engaged${pr?.last_text ? `, last: ${pr.last_text}` : ''}` },
        ...(sig?.checked_our_email || pr?.sender_check ? [{ at: null, text: 'Checked that our email is real' }] : []),
        ...(pr && pr.confidence < 1 ? [{ at: null, text: `Match ${pct(pr.confidence)}: ${pr.reasons.slice(0, 2).join(', ')}` }] : []),
      ],
      next: cold ? 'Follow up while it is fresh' : armKind(s?.arm) === 'partner' ? 'Check in with the partner' : 'Check in on their request',
      owner: 'Unassigned',
      draft: {
        to: p.email,
        subject: topic.subject,
        body: `Hi ${firstName(p.name) || 'there'},\n\nFollowing up on my note from ${day(s?.sent_at)}. ${topic.line}\n\nWould ${nextTwoDays(ref)} work for 15 minutes?\n\n${signOff(senderName(s))}`,
      },
      crm: crmUrl(p),
      links: [],
    });
  }

  // 5. Several people from one target org visited, nobody replied.
  for (const o of graph.orgs.values()) {
    const visited = o.people.filter((p) => p.facts[1] && p.stage < 3 && p.status !== 'out');
    if (visited.length < 2 || o.stage >= 3) continue;
    const last = o.lastActivity ?? ref;
    out.push({
      id: `org:${o.key}:${visited.length}`,
      kind: 'org_cluster',
      group: 'outreach',
      value: 86 * decay(last, ref),
      at: last,
      due: null,
      who: o.name,
      whoHref: orgHref(o.key),
      context: o.county ? `${o.county} County` : null,
      headline: `had ${visited.length} people visit, no reply yet`,
      evidence: visited.slice(0, 4).map((p) => ({ at: p.lastActivity, text: `${p.name ?? p.email ?? 'Someone'}: ${plural(p.signal?.visits ?? p.prospect?.visits ?? 0, 'visit')}` })),
      next: 'Send the next touch now instead of waiting',
      owner: 'Unassigned',
      draft: visited[0]?.email
        ? {
            to: visited[0].email,
            subject: 'Following up',
            body: `Hi ${firstName(visited[0].name) || 'there'},\n\nFollowing up on my note from ${day(visited[0].sends[0]?.sent_at)}. Happy to answer anything, or run the free check for ${o.name} so you have something concrete to look at.\n\nWould ${nextTwoDays(ref)} work for 15 minutes?\n\n${signOff(senderName(visited[0].sends[0]))}`,
          }
        : null,
      crm: crmUrl(visited[0] ?? null),
      links: [],
    });
  }

  // 6. Drafted sends that are due, and 7. follow-ups due, grouped per wave.
  const byWave = new Map<string, Send[]>();
  for (const s of x.sends) {
    const l = byWave.get(waveKey(s));
    if (l) l.push(s);
    else byWave.set(waveKey(s), [s]);
  }
  for (const [wave, list] of byWave) {
    const label = waveLabel(wave);
    const href = `#/outreach?w=${encodeURIComponent(wave)}`;
    const pending = list.filter((s) => !s.sent_at && !s.excluded && !s.opted_out && s.planned_at && graph.bySendId.get(s.id)?.stage === -1);
    const today = new Date(ref);
    today.setHours(0, 0, 0, 0);
    const overdue = pending.filter((s) => t(s.planned_at) < today.getTime());
    const dueToday = pending.filter((s) => t(s.planned_at) >= today.getTime() && t(s.planned_at) < today.getTime() + DAY);
    const duePending = [...dueToday, ...overdue];
    if (duePending.length) {
      const first = dueToday.length ? Math.min(...dueToday.map((s) => t(s.planned_at))) : Math.min(...overdue.map((s) => t(s.planned_at)));
      const arms = countBy(duePending, (s) => s.arm ?? 'No arm');
      const parts = [dueToday.length && `${plural(dueToday.length, 'drafted email')} planned for today`, overdue.length && `${overdue.length} past ${overdue.length === 1 ? 'its' : 'their'} date`].filter(Boolean);
      out.push({
        id: `send:${wave}:${today.toDateString()}`,
        kind: 'send_due',
        group: 'outreach',
        value: overdue.length ? 78 : 72,
        at: first,
        due: dueToday.length ? null : first,
        who: label,
        whoHref: href,
        context: null,
        headline: `has ${parts.join(', ')}`,
        evidence: [
          { at: null, text: arms.slice(0, 5).map(([k, n]) => `${k} ${n}`).join(', ') + (arms.length > 5 ? `, ${arms.length - 5} more pitches` : '') },
          ...overdue.slice(0, 3).map((s) => ({ at: t(s.planned_at), text: `${s.org ?? s.email ?? 'Unknown'}: planned, never marked sent` })),
        ],
        next: 'Send them, or move the planned date',
        owner: 'Unassigned',
        draft: null,
        crm: ATTIO_URL,
        links: [{ label: 'Open wave', href }],
      });
    } else if (pending.length) {
      const first = Math.min(...pending.map((s) => t(s.planned_at)));
      upcoming.push({ id: `send:${wave}`, at: first, text: `${plural(pending.length, 'drafted email')} in ${label}`, href });
    }
  }

  // 8. Someone checked that our email is real, recently, and we could not tie it to a prospect.
  for (const c of x.campaigns?.checks ?? []) {
    const at = t(c.at);
    if (c.pid || ref - at > 3 * DAY) continue;
    out.push({
      id: `check:${c.sid}`,
      kind: 'sender_check',
      group: 'outreach',
      value: 58 * decay(at, ref),
      at,
      due: null,
      who: c.org ?? 'Someone',
      whoHref: `#/site/visits?sid=${encodeURIComponent(c.sid)}`,
      context: c.place,
      headline: 'checked that our email is real',
      evidence: [{ at, text: `Opened ${c.pages.join(', ')}` }],
      next: 'Look for a reply in the inbox; they are deciding whether to answer',
      owner: 'Unassigned',
      draft: null,
      crm: null,
      links: [{ label: 'See the visit', href: `#/site/visits?sid=${encodeURIComponent(c.sid)}` }],
    });
  }

  // 9. Site problems that cost visitors (sample-gated).
  for (const pg of x.content?.pages ?? []) {
    if (pg.views < 40 || pg.exit_rate < 0.6 || pg.entries < pg.views * 0.5) continue;
    out.push({
      id: `site:exit:${pg.path}`,
      kind: 'site_fix',
      group: 'site',
      value: 40 + Math.min(20, pg.views / 20),
      at: ref,
      due: null,
      who: `${pageLabel(pg.path)} page`,
      whoHref: `#/site/page?p=${encodeURIComponent(sitePageKey(pg.path))}`,
      context: pg.path,
      headline: `ends ${pct(pg.exit_rate)} of visits, after ${secs(pg.median_engaged)}`,
      evidence: [
        { at: null, text: `${plural(pg.views, 'view')}, ${pct(pg.reached_75)} scroll past three quarters` },
        { at: null, text: `${plural(pg.conversions_here, 'conversion')} start here` },
      ],
      next: 'Fix the top of the page before the next wave lands',
      owner: 'Unassigned',
      draft: null,
      crm: null,
      links: [{ label: 'Page scorecard', href: `#/site/page?p=${encodeURIComponent(sitePageKey(pg.path))}` }],
    });
  }
  for (const v of x.quality?.vitals ?? []) {
    if (v.metric !== 'LCP' || v.p75 == null || v.samples < 20 || v.p75 <= v.good) continue;
    out.push({
      id: `site:lcp`,
      kind: 'site_fix',
      group: 'site',
      value: v.p75 > v.poor ? 62 : 48,
      at: ref,
      due: null,
      who: 'Page speed',
      whoHref: '#/site/problems',
      context: `${v.samples} loads measured`,
      headline: `takes ${(v.p75 / 1000).toFixed(1)}s to show the main content for 1 in 4 visitors`,
      evidence: (x.quality?.vitals_by_page ?? [])
        .filter((p) => (p.lcp ?? 0) > v.good && p.loads >= 5)
        .slice(0, 3)
        .map((p) => ({ at: null, text: `${pageLabel(p.path)}: ${((p.lcp ?? 0) / 1000).toFixed(1)}s` })),
      next: 'Under 2.5s is the bar; fix the slowest landing page first',
      owner: 'Unassigned',
      draft: null,
      crm: null,
      links: [],
    });
  }
  for (const i of x.overview?.insights ?? []) {
    if (!i.bad || i.score < 50 || i.category === 'Content') continue;
    const raw = i.html.replace(/<[^>]+>/g, '').trim().replace(/\.$/, '');
    const sample = raw.match(/\s*\(n=([^)]+)\)/);
    const text = raw.replace(/\s*\(n=[^)]+\)/, '');
    out.push({
      id: `site:insight:${slug(text).slice(0, 40)}`,
      kind: 'site_fix',
      group: 'site',
      value: 35 + i.score / 5,
      at: ref,
      due: null,
      who: '',
      whoHref: null,
      context: null,
      headline: text,
      evidence: sample ? [{ at: null, text: `Sample: ${sample[1]!.replace(/\s*\/\s*/g, ' vs ')} visits` }] : [],
      next: i.category === 'Mobile' ? 'Check the home page on a phone before the next wave' : 'Look into it',
      owner: 'Unassigned',
      draft: null,
      crm: null,
      links: [{ label: i.page ? 'Page scorecard' : 'Site problems', href: i.page ? `#/site/page?p=${encodeURIComponent(sitePageKey(i.page))}` : '#/site/problems' }],
    });
  }

  // 10. Opportunity: a channel converting well above average, with enough conversions to mean something.
  const k = x.overview?.kpis;
  for (const c of x.overview?.channels ?? []) {
    if (!k || c.conversions < 5 || c.visits < 30 || c.conversion_rate < k.conversion_rate * 2) continue;
    out.push({
      id: `opp:${c.channel}`,
      kind: 'opportunity',
      group: 'site',
      value: 42,
      at: ref,
      due: null,
      who: `${c.channel} visitors`,
      whoHref: `#/site/raw?t=sources`,
      context: null,
      headline: `convert ${(c.conversion_rate / k.conversion_rate).toFixed(1)}× the site average`,
      evidence: [{ at: null, text: `${c.conversions} of ${c.visits} visits converted vs ${pct(k.conversion_rate)} overall` }],
      next: `Put more into ${c.channel.toLowerCase()}`,
      owner: 'Unassigned',
      draft: null,
      crm: null,
      links: [],
    });
  }

  out.sort((a, b) => b.value - a.value || b.at - a.at);
  upcoming.sort((a, b) => a.at - b.at);
  return { tasks: out.map((t) => ({ ...t, owner: ownerOf(t.kind, t.group) })), upcoming };
}

export function countBy<T>(xs: T[], f: (x: T) => string): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const x of xs) m.set(f(x), (m.get(f(x)) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
}

// ---- wave ------------------------------------------------------------------------------

export type ArmRow = { arm: string; kind: ArmKind; cold: boolean; sent: number; visited: number; engaged: number; replied: number; door: number; call: number; pending: number };

export function armRows(people: Person[]): ArmRow[] {
  const m = new Map<string, ArmRow>();
  for (const p of people) {
    const arm = p.sends[0]?.arm ?? p.sends[0]?.campaign ?? 'No arm';
    const r = m.get(arm) ?? { arm, kind: armKind(arm), cold: isCold(arm), sent: 0, visited: 0, engaged: 0, replied: 0, door: 0, call: 0, pending: 0 };
    if (p.stage < 0) r.pending++;
    else {
      r.sent++;
      if (p.facts[1]) r.visited++;
      if (p.facts[2]) r.engaged++;
      if (p.facts[3]) r.replied++;
      if (p.facts[4]) r.door++;
      if (p.facts[5]) r.call++;
    }
    m.set(arm, r);
  }
  return [...m.values()].sort((a, b) => Number(b.cold) - Number(a.cold) || b.sent - a.sent || a.arm.localeCompare(b.arm));
}

export type Step = { key: string; label: string; at: string | null; late: boolean };
export type Progress = { steps: Step[]; note: string | null; tone: 'out' | 'planned' | 'active'; title?: string };

/**
 * What happened, in words: only the steps reached, in order ("Sent, Replied, Door 2").
 * Visited is folded into Engaged; a reply with no tracked visit says so instead of leaving a gap.
 */
export function progressOf(people: Person[]): Progress {
  const any = (i: number) => people.some((p) => p.facts[i]);
  const sends = people.flatMap((p) => p.sends);
  const first = (xs: Array<string | null | undefined>) => xs.filter((x): x is string => !!x).sort()[0] ?? null;
  const last = (xs: Array<string | null | undefined>) => xs.filter((x): x is string => !!x).sort().pop() ?? null;
  if (people.every((p) => p.status === 'out')) {
    const why = people.find((p) => p.outReason)?.outReason ?? 'Out';
    return { steps: any(0) ? [{ key: 'sent', label: 'Sent', at: first(sends.map((s) => s.sent_at)), late: false }] : [], note: why, tone: 'out' };
  }
  if (!any(0)) return { steps: [], note: `Planned ${day(first(sends.map((s) => s.planned_at)))}`.trim(), tone: 'planned' };
  const steps: Step[] = [{ key: 'sent', label: 'Sent', at: first(sends.map((s) => s.sent_at)), late: false }];
  const lastVisit = last(people.map((p) => p.signal?.last_visit ?? p.prospect?.last ?? null));
  if (any(2)) steps.push({ key: 'engaged', label: 'Engaged', at: lastVisit, late: false });
  else if (any(1)) steps.push({ key: 'visited', label: 'Visited', at: lastVisit, late: false });
  const replied = sends.find((s) => s.replied || s.door1 || s.door2);
  if (any(3)) steps.push({ key: 'replied', label: 'Replied', at: replied?.replied_at ?? null, late: false });
  if (any(4)) steps.push({ key: 'door', label: sends.some((s) => s.door2) ? 'Door 2' : sends.some((s) => s.door1) ? 'Door 1' : 'Door', at: replied?.replied_at ?? null, late: true });
  if (any(5)) steps.push({ key: 'call', label: 'Call booked', at: null, late: true });
  if (any(6)) steps.push({ key: 'won', label: 'Won', at: null, late: true });
  const note = any(3) && !any(1) ? 'no tracked visit' : !any(1) && !any(3) ? 'no response yet' : null;
  // Keep it short: later steps imply earlier ones (a Door implies a reply, anything implies the send).
  const implied = new Set<string>();
  if (steps.some((s) => s.key === 'door')) implied.add('replied');
  if (steps.length > 1) implied.add('sent');
  const shown = steps.filter((s) => !implied.has(s.key));
  const title = steps.map((s) => (s.at ? `${s.label} ${day(s.at)}` : s.label)).join(', ');
  return { steps: shown, note, tone: 'active', title };
}
