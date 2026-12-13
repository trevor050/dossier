// @vitest-environment happy-dom
// Consumer contract, product shape: the built embed (dist/embed) mounted in the host's workspace,
// with the host's fetcher proxying to the admin API under the site's read token. Every request the
// embed makes must be one the read token may make, and the site view must render real data.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { issueReadToken } from '../../src/server/read-token.js';
import { productSite as fixture } from './fixtures.js';
import { COLLECTOR, startConsumer, type Harness } from './harness.js';
import type { DossierHandle } from '../../dist/embed/index.js';

const { mountDossier } = await import('../../dist/embed/index.js');

let h: Harness;
let token: string;

beforeAll(async () => {
  h = await startConsumer(fixture);
  token = await issueReadToken(h.db, h.site.id, 'workspace');
  // One visit to show (product.test.ts covers the relay write path).
  const { writeVisit } = await import('../../src/demo/visit-writer.js');
  await writeVisit(h.db, h.site.id, {
    sid: 'cs_embedvisit000000000001', vid: 'cl_embedvisit000000000001', start: new Date(Date.now() - 120_000), host: 'app.example', landing: '/pricing',
    pages: [{ path: '/pricing', at: 0, active: 30 }],
  });
});
afterAll(async () => {
  await h.close();
});

describe(`consumer: ${fixture.name} (embed)`, () => {
  it('renders the site view through the read token, and asks for nothing else', async () => {
    const statuses: Array<[string, number]> = [];
    const fetcher = async (route: string, params: Record<string, string>) => {
      const qs = new URLSearchParams({ ...params, api: route, site: h.site.id });
      const res = await h.admin(new Request(`https://${COLLECTOR}/api/admin?${qs}`, { headers: { authorization: `Bearer ${token}` } }));
      statuses.push([route, res.status]);
      if (!res.ok) throw Object.assign(new Error(String(res.status)), { status: res.status });
      return res.json();
    };
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('the embed must not use fetch'))));
    const el = document.createElement('section');
    document.body.appendChild(el);
    const handle: DossierHandle = mountDossier(el, { site: h.site.id, views: ['site'], fetcher, theme: { mode: 'light' } });
    const end = Date.now() + 5000;
    while (!statuses.some(([r]) => r === 'analytics.site') && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 200));
    const rendered = el.shadowRoot?.textContent ?? '';
    handle.unmount();
    vi.unstubAllGlobals();
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.filter(([, s]) => s !== 200)).toEqual([]);
    expect(statuses.map(([r]) => r)).toContain('analytics.site');
    expect(rendered).toMatch(/pricing/i);
  });
});
