import { afterEach, describe, expect, it, vi } from 'vitest';
import { classicDestination } from '../dashboard/deep-links.js';
import { createAdminHandler } from '../src/server/admin/handler.js';

afterEach(() => vi.unstubAllEnvs());

describe('dashboard presentation configuration', () => {
  it('preserves special characters in a display name and the chosen range', async () => {
    const admin = createAdminHandler({ demo: true, dashboard: { name: 'A$&B "Lab"', defaultRange: 'today' } });
    const html = await (await admin(new Request('https://example.test/admin'))).text();
    expect(html).toContain('name="dossier-dashboard-name" content="A$&amp;B &quot;Lab&quot;"');
    expect(html).toContain('name="dossier-dashboard-range" content="today"');
  });

  it('supplies full defaults to both dashboard shells', async () => {
    for (const url of ['https://example.test/admin', 'https://example.test/admin?ui=classic']) {
      const html = await (await createAdminHandler({ demo: true })(new Request(url))).text();
      expect(html).toContain('name="dossier-dashboard-preset" content="full"');
      expect(html).toContain('name="dossier-dashboard-outreach" content="true"');
      expect(html).toContain('name="dossier-dashboard-inbox" content="true"');
    }
  });
  it('uses analytics defaults, environment flags, and explicit option overrides', async () => {
    vi.stubEnv('DOSSIER_DASHBOARD_PRESET', 'analytics');
    vi.stubEnv('DOSSIER_DASHBOARD_INBOX', '1');
    vi.stubEnv('DOSSIER_DASHBOARD_OUTREACH', '0');
    const admin = createAdminHandler({ demo: true, dashboard: { outreach: true } });
    for (const url of ['https://example.test/admin', 'https://example.test/admin?ui=classic']) {
      const html = await (await admin(new Request(url))).text();
      expect(html).toContain('name="dossier-dashboard-preset" content="analytics"');
      expect(html).toContain('name="dossier-dashboard-outreach" content="true"');
      expect(html).toContain('name="dossier-dashboard-inbox" content="true"');
    }
    vi.stubEnv('DOSSIER_DASHBOARD_INBOX', '');
    const html = await (await createAdminHandler({ demo: true })(new Request('https://example.test/admin'))).text();
    expect(html).toContain('name="dossier-dashboard-inbox" content="false"');
    expect(html).toContain('name="dossier-dashboard-outreach" content="false"');
  });
});

describe('UI build version', () => {
  it('answers ?api=version without auth, uncached, with only the release and the page build', async () => {
    const { NEXT_BUILD } = await import('../src/generated/next-assets.js');
    const { VERSION } = await import('../src/version.js');
    const res = await createAdminHandler()(new Request('https://example.test/admin?api=version'));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ version: VERSION, build: NEXT_BUILD });
    expect((await createAdminHandler()(new Request('https://example.test/admin?api=version', { method: 'POST' }))).status).toBe(405);
  });

  it('stamps the React page with its build and how the viewer signed in', async () => {
    const { NEXT_BUILD } = await import('../src/generated/next-assets.js');
    const html = await (await createAdminHandler({ demo: true })(new Request('https://example.test/admin'))).text();
    expect(html).toContain(`<meta name="dossier-build" content="${NEXT_BUILD}">`);
    expect(html).toContain('<meta name="dossier-auth" content="demo">');
  });
});

describe('site theme', () => {
  it('passes the site setting to the React page as one escaped meta, and nothing when unset', async () => {
    const { createPgliteDb } = await import('../src/server/db.js');
    const { migrate } = await import('../src/server/migrations.js');
    const { createSite } = await import('../src/server/sites.js');
    const db = await createPgliteDb();
    try {
      await migrate(db);
      await createSite(db, { id: 'themed', settings: { theme: { light: { accent: '#b4532a', 'font-sans': '"Inter", sans-serif' } } } });
      await createSite(db, { id: 'plain' });
      const page = async (site: string) => (await createAdminHandler({ db, demo: true })(new Request(`https://example.test/admin?site=${site}`))).text();
      expect(await page('themed')).toContain('<meta name="dossier-theme" content="{&quot;light&quot;:{&quot;accent&quot;:&quot;#b4532a&quot;,&quot;font-sans&quot;:&quot;\\&quot;Inter\\&quot;, sans-serif&quot;}}">');
      expect(await page('plain')).not.toContain('dossier-theme');
    } finally {
      await db.close();
    }
  });
});

describe('sign-in destinations', () => {
  const url = 'https://example.test/private/dashboard?site=docs';
  it('leaves React routes, including their filters, with the default app', () => {
    for (const hash of ['', '#/', '#/site/visits?r=7d&pg=%2Fintro', '#/inbox?id=abc']) {
      expect(classicDestination(new URL(url + hash))).toBeNull();
    }
  });
  it('keeps legacy notification links with their original site and fragment', () => {
    for (const hash of ['#/p/abc', '#/s/session', '#t=person&id=abc', '#site=docs&t=visits']) {
      const next = classicDestination(new URL(url + hash))!;
      expect(next.href).toBe(url + '&ui=classic' + hash);
      expect(classicDestination(next)).toBeNull();
    }
  });
});
