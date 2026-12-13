// Consumer contract: a personal static site (named links, `persist: 'link'`, heading sections, notifications).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PRESETS } from '../../src/presets.js';
import { installPreset, presetFor } from '../../src/server/alerts/defaults.js';
import { runAlerts } from '../../src/server/alerts/engine.js';
import { createLink } from '../../src/server/links.js';
import { issueReadToken } from '../../src/server/read-token.js';
import { personalSite as fixture } from './fixtures.js';
import { checkContract, expectNoOffModuleQueries, startConsumer, visitBody, type Harness } from './harness.js';

let h: Harness;
const notices: Array<{ url: string; body: Record<string, unknown> }> = [];

beforeAll(async () => {
  h = await startConsumer(fixture);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init: RequestInit) => {
      notices.push({ url: String(url), body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(null, { status: 204 });
    }),
  );
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await h.close();
});

describe(`consumer: ${fixture.name}`, () => {
  it('gets the personal preset: link persistence and heading sections by default', () => {
    expect(h.site.settings).toMatchObject({ preset: 'personal', persist: 'link', sections: 'headings' });
    expect(PRESETS.personal.tracker).toEqual({ persist: 'link', sections: 'headings' });
  });

  it('ingests its traffic: a named link opened once (notified), then an untagged cookieless visit', async () => {
    const from = h.queries.length;
    const link = await createLink(h.db, h.site.id, { label: 'Example recruiter', slug: 'recruiter' });
    // `persist: 'link'` + a new tag: the tracker asks whether the link is registered before keeping ids.
    const tagged = visitBody('folio-tagged-1', '/work', {
      ref_tag: link.slug,
      link_pending: true,
      summary: {
        pageview_id: 'pv-folio-tagged-1', seq: 1, started_at: new Date().toISOString(), active_seconds: 40, idle_seconds: 0,
        sections: [{ key: 'h-selected-work', seconds: 25, label: 'Selected work' }, { key: 'h-about', seconds: 15, label: 'About' }], pages: ['/work'],
      },
    });
    const res = await h.browser(tagged, { ip: '198.51.100.21' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ link: true });
    await h.settle();
    expect(notices.map((n) => n.url)).toEqual(['https://notify.example/hooks/folio']);
    expect(notices[0]!.body).toMatchObject({ type: 'link.opened', link: { slug: 'recruiter', label: 'Example recruiter' } });

    // Untagged: cookieless, nothing identifying kept.
    expect((await h.browser(visitBody('folio-anon-1', '/', { cookieless: true }), { ip: '198.51.100.22' })).status).toBe(204);
    const { rows } = await h.raw.query<{ vid: string; link_id: string | null }>(`SELECT vid, link_id FROM sessions WHERE site_id = 'folio' ORDER BY started_at`);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.link_id === link.id)?.vid).toBe('v-folio-tagged-1');
    expect(rows.find((r) => !r.link_id)?.vid).toMatch(/^cl_/);
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('loads its dashboard: links, visits and heading sections', async () => {
    const from = h.queries.length;
    const links = await h.json<{ links: Array<{ slug: string; visits: number }> }>('links');
    expect(links.links).toMatchObject([{ slug: 'recruiter', visits: 1 }]);
    const overview = await h.json<{ kpis: { visits: number } }>('analytics.overview', { range: '7d', qt: 'all' });
    expect(overview.kpis.visits).toBe(2);
    const attention = await h.json<{ strips?: unknown }>('analytics.attention', { range: '7d', qt: 'all' });
    expect(JSON.stringify(attention)).toContain('h-selected-work');
    await checkContract(h, fixture);
    expectNoOffModuleQueries(h, fixture, from);
  });

  it('does not accept or run what it does not use', async () => {
    const from = h.queries.length;
    // Inbox: server messages and browser chat capture.
    expect((await h.server('message', { messages: [{ kind: 'form', email: 'a@example.org', body: 'hi', page: '/contact' }] })).status).toBe(404);
    expect((await h.browser({ vid: 'v-folio-anon-1', sid: 'folio-anon-1', event: 'message', from: 'visitor', text: 'hello', ts: new Date().toISOString() }, { query: '?kind=chat' })).status).toBe(404);
    // Replay: chunks and the recorder script.
    expect((await h.browser({ vid: 'v-folio-tagged-1', sid: 'folio-tagged-1', chunk_seq: 0, events: [{ type: 2 }] }, { query: '?kind=replay' })).status).toBe(404);
    expect((await h.asset('recorder')).status).toBe(404);
    // Embed: read tokens have no API on this site.
    const token = await issueReadToken(h.db, h.site.id, 'stray embed');
    expect((await h.api('analytics.overview', {}, { token })).status).toBe(404);
    expectNoOffModuleQueries(h, fixture, from);
    // Alerts: stored rules are never evaluated.
    await installPreset(h.db, h.site.id, presetFor('visit-log')!);
    const run = await runAlerts(h.db, { siteId: h.site.id, mode: 'shadow', fetch: async () => new Response(null) });
    expect(run.sites.map((s) => s.site)).not.toContain(h.site.id);
    // Only the explicit rule install above wrote alert rows; the engine read nothing.
    const afterInstall = h.queries.length;
    await runAlerts(h.db, { siteId: h.site.id, mode: 'shadow', fetch: async () => new Response(null) });
    expectNoOffModuleQueries(h, fixture, afterInstall);
  });
});
