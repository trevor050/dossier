import { useEffect, useRef, useState } from 'preact/hooks';
import type { InboxDetail, InboxItem, InboxList } from '../../src/server/admin/inbox.js';
import type { InboxMessage } from '../../src/server/messages.js';
import { ApiError, api, duration, plural, post, useApi } from '../lib.js';
import { registerView, type ViewContext } from '../registry.js';
import { go, link } from '../state.js';

/**
 * Inbox: every form submission and chat conversation the site received, newest first.
 *
 * Hash keys (view-local): `id=<message id>` or `cid=<thread id>` opens one entry (the deep
 * links alerts use, same as AenTech's portal), `iq` search, `ik` kind, `idl` delivery
 * (`failed` | `sent`), `it` topic, `tt=1` shows team tests. The inbox is all time: the
 * date range does not apply.
 */

type Filters = { q: string; kind: string; delivery: string; topic: string; team: boolean };

export function openKey(hash: Record<string, string>): string | null {
  if (hash.cid) return `t:${hash.cid}`;
  if (hash.id) return hash.id.startsWith('m:') || hash.id.startsWith('t:') ? hash.id : `m:${hash.id}`;
  return null;
}

/** The hash patch that opens (or, when already open, closes) an entry. */
function toggleLink(item: InboxItem, open: boolean): string {
  if (open) return link({ id: null, cid: null }, true);
  return item.kind === 'chat' ? link({ cid: item.id, id: null }, true) : link({ id: item.id, cid: null }, true);
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;
export const mailto = (email: string | null) => (email && EMAIL_RE.test(email) ? `mailto:${email}` : null);
export const tel = (phone: string | null) => {
  const digits = phone ? phone.replace(/[^\d+]/g, '') : '';
  return digits.length >= 7 ? `tel:${digits}` : null;
};

function formatter(tz: string | null, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(undefined, { ...opts, ...(tz ? { timeZone: tz } : {}) });
  } catch {
    return new Intl.DateTimeFormat(undefined, opts);
  }
}

function useTimes(tz: string | null) {
  const day = formatter(tz, { month: 'short', day: 'numeric' });
  const dayYear = formatter(tz, { month: 'short', day: 'numeric', year: 'numeric' });
  const time = formatter(tz, { hour: 'numeric', minute: '2-digit' });
  const full = formatter(tz, { dateStyle: 'full', timeStyle: 'long' });
  const year = new Date().getFullYear();
  return {
    when: (iso: string) => {
      const d = new Date(iso);
      return `${(d.getFullYear() === year ? day : dayYear).format(d)}, ${time.format(d)}`;
    },
    time: (iso: string) => time.format(new Date(iso)),
    full: (iso: string) => full.format(new Date(iso)),
  };
}
type Times = ReturnType<typeof useTimes>;

export function DeliveryBadge({ item }: { item: Pick<InboxItem, 'kind' | 'delivery'> }) {
  if (item.kind === 'chat') return <span class="dl chat">Chat</span>;
  switch (item.delivery) {
    case 'sent':
      return (
        <span class="dl ok" title="Delivered to the team by email">
          Emailed
        </span>
      );
    case 'send_failed':
      return (
        <span class="dl bad" title="The email to the team failed: nobody got this by email">
          Email failed
        </span>
      );
    case 'not_sent':
      return (
        <span class="dl bad" title="No email was sent for this (no provider configured, or the site fell back to a mailto draft)">
          Not emailed
        </span>
      );
    default:
      return null;
  }
}

/** A team line captured in the visitor's browser (anyone could have posted it), as opposed to one your server sent. */
const isUnverifiedReply = (m: InboxMessage) => m.source === 'browser' && (m.from === 'operator' || m.from === 'bot');

const FROM: Record<string, string> = { visitor: 'Visitor', operator: 'Team', bot: 'Bot', form: 'Pre-chat form' };

function chatSubject(i: InboxItem): string {
  return i.subject ?? `Chat · ${plural(i.visitor_messages, 'visitor message')}`;
}

export function InboxRow({ item, open, times, detail }: { item: InboxItem; open: boolean; times: Times; detail?: preact.ComponentChildren }) {
  const mail = mailto(item.email);
  const phone = tel(item.phone);
  return (
    <article class={`ib-row${open ? ' open' : ''}${item.new ? ' new' : ''}`} id={`ib-${item.key}`}>
      <a class="ib-head" href={toggleLink(item, open)} aria-expanded={open}>
        <div class="ib-meta">
          <time dateTime={item.at} title={times.full(item.at)}>
            {times.when(item.at)}
          </time>
          <DeliveryBadge item={item} />
          {item.staff && (
            <span class="dl team" title="Sent by the team (a team network, a team site, or marked staff by the site)">
              team test
            </span>
          )}
          {(item.topic_label ?? item.topic) && <span class="ib-topic">{item.topic_label ?? item.topic}</span>}
        </div>
        <div class="ib-who">
          <b>
            {item.new && <i class="ib-dot" title="New in the last 24 hours" />}
            {item.name ?? '(no name)'}
          </b>
          {item.org && <span>{item.org}</span>}
        </div>
        <div class="ib-contact">
          {item.email && <span>{item.email}</span>}
          {item.phone && <span>{item.phone}</span>}
        </div>
        <div class="ib-text">
          {(item.kind === 'chat' || item.subject) && <b>{item.kind === 'chat' ? chatSubject(item) : item.subject}</b>}
          {item.preview && <span>{item.preview}</span>}
        </div>
      </a>
      {open && (
        <div class="ib-actions-inline">
          {mail && <a href={mail}>Reply by email</a>}
          {phone && <a href={phone}>Call</a>}
        </div>
      )}
      {open && detail}
    </article>
  );
}

function Kv({ rows }: { rows: Array<[string, preact.ComponentChildren]> }) {
  const shown = rows.filter(([, v]) => v != null && v !== '' && v !== false);
  if (!shown.length) return null;
  return (
    <dl class="kv">
      {shown.map(([k, v]) => (
        <>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </>
      ))}
    </dl>
  );
}

function fieldValue(v: string | number | boolean): string {
  return typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
}

export function InboxDetailPanel({
  detail,
  times,
  onDelete,
  deleting,
  error,
}: {
  detail: InboxDetail;
  times: Times;
  onDelete?: () => void;
  deleting?: boolean;
  error?: string | null;
}) {
  const { item, messages, fields, visit } = detail;
  const first: InboxMessage | undefined = messages[0];
  const fieldKeys = Object.keys(fields);
  const transcript = messages.filter((m) => m.body);
  return (
    <div class="ib-detail">
      <div class="ib-main">
        {item.kind === 'chat' ? (
          <>
            {fieldKeys.length > 0 && (
              <>
                <h3>Pre-chat form</h3>
                <Kv rows={fieldKeys.map((k) => [k, fieldValue(fields[k]!)])} />
              </>
            )}
            <h3>Transcript</h3>
            {transcript.length ? (
              <ol class="ib-chat">
                {transcript.map((m) => (
                  <li class={`from-${m.from ?? 'visitor'}`}>
                    <span class="ib-chat-who">
                      {FROM[m.from ?? 'visitor'] ?? m.from}
                      {isUnverifiedReply(m) && (
                        <span
                          class="ib-via"
                          title="Captured in the visitor's browser by chat capture, not sent by your server: it cannot be verified as your team's"
                        >
                          {' '}
                          · via browser, unverified
                        </span>
                      )}{' '}
                      · <time dateTime={m.created_at}>{times.time(m.created_at)}</time>
                    </span>
                    <span class="ib-chat-text">{m.body}</span>
                  </li>
                ))}
              </ol>
            ) : (
              <p class="muted">No messages, only the pre-chat form.</p>
            )}
          </>
        ) : (
          <>
            <pre class="ib-body">{first?.body ?? '(no message)'}</pre>
            {fieldKeys.length > 0 && <Kv rows={fieldKeys.map((k) => [k, fieldValue(fields[k]!)])} />}
          </>
        )}
        <Kv
          rows={[
            ['Delivery', item.kind === 'form' && first?.delivery ? `${first.delivery.replace('_', ' ')}${first.provider ? ` via ${first.provider}` : ''}` : null],
          ]}
        />
      </div>
      <div class="ib-side">
        <Kv
          rows={[
            ['Sent from', [item.host, item.page].filter(Boolean).join('') || null],
            ['Place', item.place],
            ['Network', item.network_org],
          ]}
        />
        <h3>Visit before sending</h3>
        {visit ? (
          <Kv
            rows={[
              [
                'Arrived',
                <>
                  {times.when(visit.started_at)} from {visit.source}
                </>,
              ],
              ['Landed on', visit.landing],
              [
                'Pages',
                visit.pages.length > 1 || visit.views > 1 ? (
                  <>
                    {visit.pages.join(' → ')} <span class="muted">({plural(visit.views, 'view')})</span>
                  </>
                ) : null,
              ],
              ['Engaged', visit.engaged_seconds == null ? 'not measured' : duration(visit.engaged_seconds)],
              ['Device', visit.device],
              [
                'Visitor',
                <>
                  <a href={link({ t: 'person', id: visit.vid })}>{visit.person_name ?? 'Open person'}</a>
                  {' · '}
                  <a href={link({ t: 'session', sid: visit.sid })}>session</a>
                  {visit.is_bot && <span class="muted"> · flagged as a bot</span>}
                </>,
              ],
            ]}
          />
        ) : (
          <p class="muted">
            {detail.visit_missing === 'expired'
              ? 'The visit behind this message was deleted by retention; the message itself is kept.'
              : 'No matching visit (the browser may block analytics, or the network changed before sending).'}
          </p>
        )}
        {detail.related.length > 0 && (
          <>
            <h3>Also from them</h3>
            <ul class="ib-related">
              {detail.related.map((r) => (
                <li>
                  <a href={r.key.startsWith('t:') ? link({ cid: r.key.slice(2), id: null }, true) : link({ id: r.key.slice(2), cid: null }, true)}>
                    {r.subject ?? r.topic_label ?? (r.kind === 'chat' ? 'Chat' : 'Message')}
                  </a>{' '}
                  <span class="muted">{times.when(r.at)}</span> <DeliveryBadge item={r} />
                </li>
              ))}
            </ul>
          </>
        )}
        {onDelete && (
          <div class="ib-delete">
            <button type="button" class="danger small" onClick={onDelete} disabled={deleting}>
              {deleting ? 'Deleting…' : item.kind === 'chat' ? 'Delete conversation' : 'Delete message'}
            </button>
            {error && <span class="error">{error}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

function OpenDetail({ itemKey, times, onDeleted }: { itemKey: string; times: Times; onDeleted: () => void }) {
  const { data, error } = useApi<InboxDetail>('inbox_item', { key: itemKey });
  const [deleting, setDeleting] = useState(false);
  const [delError, setDelError] = useState<string | null>(null);
  if (error) return <p class="error ib-detail">{error.message === 'not_found' ? 'This message was deleted.' : error.message}</p>;
  if (!data) return <p class="muted ib-detail">Loading…</p>;
  const remove = async () => {
    const what = data.item.kind === 'chat' ? 'this whole conversation' : 'this message';
    if (!confirm(`Permanently delete ${what}? This cannot be undone.`)) return;
    setDeleting(true);
    setDelError(null);
    try {
      await post('inbox_delete', { key: data.item.key });
      onDeleted();
    } catch (err) {
      setDelError(err instanceof ApiError && err.status === 403 ? 'Deleting is turned off here.' : err instanceof Error ? err.message : 'Could not delete.');
    } finally {
      setDeleting(false);
    }
  };
  return <InboxDetailPanel detail={data} times={times} onDelete={remove} deleting={deleting} error={delError} />;
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: 'bad' }) {
  return (
    <div class={`ib-stat${tone && value ? ` ${tone}` : ''}`}>
      <b>{value.toLocaleString()}</b>
      <span>{label}</span>
    </div>
  );
}

function Chip({ on, href, children, title }: { on: boolean; href: string; children: preact.ComponentChildren; title?: string }) {
  return (
    <a class="chip" href={href} aria-pressed={on} title={title}>
      {children}
    </a>
  );
}

function SearchBox({ value }: { value: string }) {
  const [text, setText] = useState(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => setText(value), [value]);
  return (
    <input
      class="ib-search"
      type="search"
      placeholder="Search name, organization, email, message"
      aria-label="Search the inbox"
      value={text}
      onInput={(e) => {
        const v = (e.target as HTMLInputElement).value;
        setText(v);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => go({ iq: v.trim() || null, id: null, cid: null }, { replace: true, keep: true }), 250);
      }}
    />
  );
}

/**
 * The first page followed by every older page loaded so far. Pages are kept as a union (by key,
 * newest first), so when the first page refreshes and shifts, nothing between it and the older
 * pages goes missing.
 */
export function mergePages(first: InboxItem[], older: InboxItem[]): InboxItem[] {
  const shown = new Set(first.map((i) => i.key));
  const rest = older.filter((i) => !shown.has(i.key)).sort((a, b) => b.at.localeCompare(a.at));
  return [...first, ...rest];
}

export function InboxView({ ctx }: { ctx: ViewContext }) {
  const h = ctx.hash;
  const f: Filters = { q: h.iq ?? '', kind: h.ik ?? '', delivery: h.idl ?? '', topic: h.it ?? '', team: h.tt === '1' || ctx.staff };
  const focus = openKey(h);
  const params = {
    q: f.q || undefined,
    kind: f.kind || undefined,
    delivery: f.delivery || undefined,
    topic: h.it,
    staff: f.team,
    focus: focus ?? undefined,
  };
  const { data, error, loading, reload } = useApi<InboxList>('inbox', { ...params, refresh: ctx.query.refresh });
  // Older pages, fetched with the `next` cursor. Dropped when the filters change.
  const filterKey = JSON.stringify([f.q, f.kind, f.delivery, h.it ?? null, f.team]);
  const [older, setOlder] = useState<{ key: string; items: InboxItem[]; next: string | null } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const extra = older?.key === filterKey ? older : null;
  const times = useTimes(ctx.site.timezone);
  const scrolled = useRef<string | null>(null);
  // A deep link scrolls its entry into view once it is on the page.
  useEffect(() => {
    if (!data || !focus || scrolled.current === focus) return;
    scrolled.current = focus;
    const el = document.getElementById(`ib-${data.focus ?? focus}`);
    if (!el) return;
    // Below the sticky header, whatever its height at this width.
    const header = (document.querySelector('.hd') as HTMLElement | null)?.offsetHeight ?? 0;
    window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - header - 8 });
  }, [data, focus]);

  if (error) return <p class="error">{error.message}</p>;
  if (!data) return loading ? <p class="muted">Loading…</p> : null;
  const open = data.focus ?? focus;
  const s = data.stats;
  const items = extra ? mergePages(data.items, extra.items) : data.items;
  const next = extra ? extra.next : data.next;
  const loadMore = async () => {
    if (!next) return;
    setLoadingMore(true);
    try {
      const page = await api<InboxList>('inbox', { ...params, cursor: next });
      // Keep what is on screen now, so a later refresh of the first page cannot open a gap.
      const kept = new Map<string, InboxItem>();
      for (const i of [...(extra?.items ?? []), ...data.items, ...page.items]) kept.set(i.key, i);
      setOlder({ key: filterKey, items: [...kept.values()], next: page.next });
    } finally {
      setLoadingMore(false);
    }
  };
  const set = (patch: Record<string, string | null>) => link({ ...patch, id: null, cid: null }, true);

  return (
    <section class="inbox">
      <div class="block-head">
        <h2>Inbox</h2>
        <span class="muted">Every form submission and chat, newest first, all time. Kept even when the email to the team failed.</span>
      </div>
      {s.not_emailed > 0 && f.delivery !== 'failed' && (
        <p class="ib-note bad">
          {plural(s.not_emailed, 'request')} never reached anyone by email. <a href={set({ idl: 'failed' })}>Show {s.not_emailed === 1 ? 'it' : 'them'}</a>
        </p>
      )}
      <div class="ib-stats">
        <Stat label="Messages" value={s.total} />
        <Stat label="New, last 24 h" value={s.new_24h} />
        <Stat label="Not emailed" value={s.not_emailed} tone="bad" />
        {s.chats > 0 && <Stat label="Chats" value={s.chats} />}
      </div>
      <div class="chips" role="group" aria-label="Filter the inbox">
        <Chip on={!f.delivery && !f.kind} href={set({ idl: null, ik: null })}>
          All
        </Chip>
        <Chip on={f.delivery === 'failed'} href={set({ idl: 'failed', ik: null })}>
          Not emailed
        </Chip>
        <Chip on={f.delivery === 'sent'} href={set({ idl: 'sent', ik: null })}>
          Emailed
        </Chip>
        <Chip on={f.kind === 'form'} href={set({ ik: 'form', idl: null })}>
          Forms
        </Chip>
        <Chip on={f.kind === 'chat'} href={set({ ik: 'chat', idl: null })}>
          Chats
        </Chip>
        {(s.staff > 0 || f.team) && (
          <Chip on={f.team} href={set({ tt: h.tt === '1' ? null : '1' })} title="Messages from team networks, team sites, or marked staff by the site">
            Team tests <span class="muted">{s.staff}</span>
          </Chip>
        )}
      </div>
      {data.topics.length > 1 && (
        <div class="chips" role="group" aria-label="Topic">
          <Chip on={!f.topic} href={set({ it: null })}>
            All topics
          </Chip>
          {data.topics.map((t) => (
            <Chip on={f.topic === t.topic} href={set({ it: t.topic || null })}>
              {t.label} <span class="muted">{t.count}</span>
            </Chip>
          ))}
        </div>
      )}
      <SearchBox value={f.q} />
      {!s.total && !data.items.length ? (
        <p class="empty">
          No messages yet. Post form submissions from your site's backend with its server key (<code>?kind=message</code>), and turn on{' '}
          <code>chat_capture</code> to keep chat transcripts. See docs/inbox.md.
        </p>
      ) : !items.length ? (
        <p class="empty">No messages match these filters.</p>
      ) : (
        <div class="ib-list">
          {items.map((item) => (
            <InboxRow
              item={item}
              open={item.key === open}
              times={times}
              detail={
                item.key === open ? (
                  <OpenDetail itemKey={item.key} times={times} onDeleted={() => (setOlder(null), go({ id: null, cid: null }, { keep: true }), reload())} />
                ) : null
              }
            />
          ))}
        </div>
      )}
      {next && (
        <button type="button" class="more" onClick={loadMore} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : `Show more (${Math.max(0, data.matching - items.length).toLocaleString()} older)`}
        </button>
      )}
    </section>
  );
}

/** Tab badge: items new in the last 24 hours (accent), else the total (faint). Team tests never count. */
function InboxBadge({ ctx }: { ctx: ViewContext }) {
  const { data } = useApi<{ new_24h: number; total: number }>('inbox_badge', { refresh: ctx.query.refresh });
  if (!data || (!data.new_24h && !data.total)) return null;
  return data.new_24h ? (
    <b class="badge" title="New in the last 24 hours">
      {data.new_24h}
    </b>
  ) : (
    <b class="badge faint" title="Messages, all time">
      {data.total}
    </b>
  );
}

registerView({ id: 'inbox', label: 'Inbox', order: 25, component: InboxView, badge: InboxBadge });
