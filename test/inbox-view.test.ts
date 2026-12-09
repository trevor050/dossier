// @vitest-environment happy-dom
import { h, render, type VNode } from 'preact';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InboxDetailPanel, InboxRow, InboxView, mailto, mergePages, openKey, tel } from '../dashboard/views/inbox.js';
import type { InboxDetail, InboxItem, InboxList } from '../src/server/admin/inbox.js';
import type { InboxMessage } from '../src/server/messages.js';

const EVIL = '<img src=x onerror="window.__pwned=1">';
const times = { when: (s: string) => s, time: (s: string) => s, full: (s: string) => s };

const item: InboxItem = {
  key: 'm:msg_evil',
  kind: 'form',
  id: 'msg_evil',
  thread: null,
  at: '2026-12-09T10:00:00.000Z',
  first_at: '2026-12-09T10:00:00.000Z',
  topic: '<b>t</b>',
  topic_label: '<script>window.__pwned=3</script>',
  subject: '</script><script>window.__pwned=2</script>',
  name: `${EVIL}Mallory`,
  email: 'javascript:alert(1)//@example.org',
  org: '<svg onload="window.__pwned=4">',
  phone: '"><img src=x onerror=window.__pwned=5>',
  preview: '<iframe src="javascript:window.__pwned=6"></iframe>',
  delivery: 'sent',
  staff: true,
  page: '/contact?q=<script>x</script>',
  host: '<b>host</b>',
  network_org: '<i>org</i>',
  place: '<b>City</b>',
  messages: 1,
  visitor_messages: 1,
  joined: false,
  new: true,
};

const message = (over: Partial<InboxMessage>): InboxMessage => ({
  id: 'msg_evil',
  site_id: 'default',
  external_id: null,
  kind: 'form',
  thread: null,
  from: 'visitor',
  topic: null,
  topic_label: null,
  subject: null,
  name: null,
  email: null,
  org: null,
  phone: null,
  fields: null,
  body: null,
  page: null,
  delivery: 'sent',
  provider: '<b>p</b>',
  staff: false,
  session_id: null,
  visitor_id: null,
  joined_by: null,
  network_org: null,
  city: null,
  region: null,
  country: null,
  host: null,
  source: 'server',
  created_at: '2026-12-09T10:00:00.000Z',
  ...over,
});

let root: HTMLElement;
afterEach(() => {
  if (root) render(null, root);
  root?.remove();
  delete (window as unknown as Record<string, unknown>).__pwned;
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mount(vnode: VNode<any>) {
  root = document.createElement('div');
  document.body.appendChild(root);
  render(vnode, root);
  return root;
}

describe('inbox view escaping', () => {
  it('renders hostile form data as text, with no markup, handlers or javascript: links', () => {
    const detail: InboxDetail = {
      item,
      messages: [message({ body: `Line one\n${EVIL}\n<script>window.__pwned=7</script>` })],
      fields: { [EVIL]: '<a href="javascript:window.__pwned=9">click</a>' },
      visit: null,
      visit_missing: 'not_joined',
      related: [{ key: 't:<x>', kind: 'chat', at: item.at, subject: EVIL, topic_label: null, delivery: null, preview: '' }],
    };
    const el = mount(h(InboxRow, { item, open: true, times, detail: h(InboxDetailPanel, { detail, times }) }));
    expect(el.querySelectorAll('img, script, iframe, svg, [onerror], [onload]').length).toBe(0);
    const text = el.textContent ?? '';
    for (const s of [`${EVIL}Mallory`, '<svg onload="window.__pwned=4">', '</script><script>window.__pwned=2</script>', '<script>window.__pwned=7</script>', '<b>City</b>']) {
      expect(text).toContain(s);
    }
    const hrefs = [...el.querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
    expect(hrefs.some((x) => /^\s*javascript:/i.test(x))).toBe(false);
    // The bogus address is not offered as a mailto link; the phone keeps only digits.
    expect(hrefs.some((x) => x.startsWith('mailto:'))).toBe(false);
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
  });

  it('renders a hostile chat transcript as text', () => {
    const chatItem: InboxItem = { ...item, key: 't:conv', kind: 'chat', id: 'conv', thread: 'conv', delivery: null };
    const detail: InboxDetail = {
      item: chatItem,
      messages: [
        message({ kind: 'chat', from: 'form', fields: { [EVIL]: EVIL }, body: null }),
        message({ kind: 'chat', from: 'visitor', body: EVIL }),
        message({ kind: 'chat', from: 'operator', body: '<a href="javascript:x">y</a>' }),
      ],
      fields: { [EVIL]: EVIL },
      visit: null,
      visit_missing: null,
      related: [],
    };
    const el = mount(h(InboxDetailPanel, { detail, times }));
    expect(el.querySelectorAll('.ib-chat li')).toHaveLength(2);
    expect(el.querySelectorAll('img, [onerror]').length).toBe(0);
    expect([...el.querySelectorAll('a')].some((a) => /javascript:/i.test(a.getAttribute('href') ?? ''))).toBe(false);
    expect(el.textContent).toContain(EVIL);
  });
});

describe('chat provenance', () => {
  it('marks team lines captured in the browser as unverified, and server lines not', () => {
    const chatItem: InboxItem = { ...item, key: 't:c', kind: 'chat', id: 'c', thread: 'c', delivery: null, staff: false };
    const detail: InboxDetail = {
      item: chatItem,
      messages: [
        message({ kind: 'chat', from: 'visitor', body: 'question', source: 'browser' }),
        message({ kind: 'chat', from: 'operator', body: 'browser reply', source: 'browser' }),
        message({ kind: 'chat', from: 'bot', body: 'browser bot', source: 'browser' }),
        message({ kind: 'chat', from: 'operator', body: 'server reply', source: 'server' }),
      ],
      fields: {},
      visit: null,
      visit_missing: null,
      related: [],
    };
    const el = mount(h(InboxDetailPanel, { detail, times }));
    const who = [...el.querySelectorAll('.ib-chat-who')].map((n) => n.textContent ?? '');
    expect(who.map((w) => w.includes('via browser'))).toEqual([false, true, true, false]);
    expect(who[1]).toMatch(/^Team · via browser, unverified/);
    expect(el.querySelector('.ib-via')!.getAttribute('title')).toContain('cannot be verified');
  });
});

describe('inbox view helpers', () => {
  it('builds safe mailto and tel links only from plausible values', () => {
    expect(mailto('pat@example.org')).toBe('mailto:pat@example.org');
    expect(mailto('javascript:alert(1)//@example.org')).toBeNull();
    expect(mailto('a@b')).toBeNull();
    expect(mailto(null)).toBeNull();
    expect(tel('(555) 010-0142 ext 7')).toBe('tel:55501001427');
    expect(tel('"><img src=x onerror=1>')).toBeNull();
  });

  it('reads deep links: id (message) and cid (conversation), like AenTech alert links', () => {
    expect(openKey({ id: 'msg_1' })).toBe('m:msg_1');
    expect(openKey({ id: 'm:msg_1' })).toBe('m:msg_1');
    expect(openKey({ cid: 'conv-9' })).toBe('t:conv-9');
    expect(openKey({ cid: 'conv-9', id: 'msg_1' })).toBe('t:conv-9');
    expect(openKey({})).toBeNull();
  });
});

describe('loading older pages', () => {
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, 100 - n)).toISOString();
  const row = (n: number): InboxItem => ({ ...item, key: `m:msg_${n}`, id: `msg_${n}`, at: at(n), subject: `Message ${n}`, name: `Person ${n}`, staff: false, new: false });
  const list = (items: InboxItem[], next: string | null): InboxList => ({
    items,
    matching: 7,
    next,
    stats: { total: 7, new_24h: 0, not_emailed: 0, staff: 0, chats: 0, forms: 7 },
    topics: [],
    focus: null,
  });

  afterEach(() => vi.unstubAllGlobals());

  it('follows the next cursor until the last page, appending each page', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      calls.push(url);
      const cursor = new URL(url, 'http://x').searchParams.get('cursor');
      const body = cursor === null ? list([1, 2, 3].map(row), 'c1') : cursor === 'c1' ? list([4, 5, 6].map(row), 'c2') : list([7].map(row), null);
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const ctx = { hash: {}, staff: false, site: { timezone: null }, query: { refresh: 1 } } as unknown as Parameters<typeof InboxView>[0]['ctx'];
    const el = mount(h(InboxView, { ctx }));
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const subjects = () => [...el.querySelectorAll('.ib-text b')].map((b) => b.textContent);
    await settle();
    expect(subjects()).toEqual(['Message 1', 'Message 2', 'Message 3']);
    (el.querySelector('button.more') as HTMLButtonElement).click();
    await settle();
    expect(subjects()).toEqual(['Message 1', 'Message 2', 'Message 3', 'Message 4', 'Message 5', 'Message 6']);
    (el.querySelector('button.more') as HTMLButtonElement).click();
    await settle();
    expect(subjects()).toHaveLength(7);
    expect(el.querySelector('button.more')).toBeNull();
    expect(calls.filter((c) => c.includes('cursor=c1'))).toHaveLength(1);
    expect(calls.filter((c) => c.includes('cursor=c2'))).toHaveLength(1);
  });

  it('keeps older pages in order and without duplicates when the first page shifts', () => {
    const first = [0, 1, 2].map(row); // a refresh: message 0 arrived, message 3 left the first page
    const older = [1, 2, 3, 4, 5, 6].map(row);
    expect(mergePages(first, older).map((i) => i.key)).toEqual([0, 1, 2, 3, 4, 5, 6].map((n) => `m:msg_${n}`));
  });
});
