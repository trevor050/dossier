// Real-browser checks of the embed in the host demo (scripts/embed-demo): style isolation in both
// directions, networking only through the host's fetcher, no writes to the host's URL unless the host
// owns the route, keyboard focus and accessible names inside the shadow root, the analytics view and
// dashboard options (never the host's meta tags), and screenshots of both views at 1440 and 390 in light
// and dark, and boards (grouped after the sections; their row scrolls instead of clipping). Fails on any console
// error in the main views.
// Usage: npm run demo; node scripts/embed-demo/server.mjs; node scripts/embed-check.mjs [outDir]
//   HOST=http://127.0.0.1:8790 (the embed host demo)
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const host = (process.env.HOST ?? 'http://127.0.0.1:8790').replace(/\/+$/, '');
const out = process.argv[2] ?? 'docs/screenshots/embed';
mkdirSync(out, { recursive: true });
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

const browser = await chromium.launch();

async function open(query, { width = 1440, height = 1000, scale = 1 } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, colorScheme: 'light' });
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${host}/${query}`, { waitUntil: 'networkidle' });
  if (!query.includes('noembed')) await (query.includes('view=analytics') ? readyAnalytics(page) : ready(page));
  return { page, context, requests, errors };
}

/** Waits until the overview has data (KPI values rendered inside the shadow root). */
async function ready(page) {
  await page.waitForFunction(() => {
    const root = document.querySelector('#dossier')?.shadowRoot;
    return !!root && root.querySelectorAll('dd.num').length >= 5 && !root.querySelector('.skeleton');
  }, null, { timeout: 20_000 });
  await page.waitForTimeout(300);
}

/** Waits until the analytics view has data (overview chart and ranked blocks, or the visitor log). */
async function readyAnalytics(page) {
  await page.waitForFunction(() => {
    const root = document.querySelector('#dossier')?.shadowRoot;
    const overview = !!root?.querySelector('.analytics-site .plot-svg') && root.querySelectorAll('.pulse-block').length >= 2;
    const log = !!root?.querySelector('.analytics-site form[role="search"]');
    return (overview || log) && !root.querySelector('.skeleton');
  }, null, { timeout: 20_000 });
  await page.waitForTimeout(300);
}

const PROPS = ['color', 'font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing', 'text-transform', 'box-sizing', 'margin-top', 'padding-top', 'padding-left', 'border-top-width', 'border-top-style', 'text-decoration-line', 'text-decoration-style', 'background-color', 'height'];

/** Computed styles of elements inside the embed, by role in the UI. */
const embedStyles = (page) =>
  page.evaluate((props) => {
    const root = document.querySelector('#dossier').shadowRoot;
    const pick = {
      root: root.querySelector('.dossier-embed'),
      navLink: root.querySelector('nav[aria-label="Site"] a'),
      // The range control's button (a selector list would return whichever button comes first in the DOM).
      segmentButton: root.querySelector('[role="radiogroup"] button') ?? root.querySelector('[role="group"] button') ?? root.querySelector('button'),
      kpi: root.querySelector('dd.num'),
      cell: root.querySelector('td'),
      heading: root.querySelector('h2'),
    };
    return Object.fromEntries(
      Object.entries(pick).map(([k, el]) => {
        if (!el) return [k, null];
        const cs = getComputedStyle(el);
        return [k, Object.fromEntries(props.map((p) => [p, cs.getPropertyValue(p)]))];
      }),
    );
  }, PROPS);

/** Computed styles of analytics-view elements (analytics.css, plain CSS scoped into the shadow root). */
const analyticsStyles = (page) =>
  page.evaluate((props) => {
    const root = document.querySelector('#dossier').shadowRoot;
    const pick = {
      site: root.querySelector('.analytics-site'),
      pulse: root.querySelector('.pulse'),
      block: root.querySelector('.pulse-block'),
      blockHeading: root.querySelector('.pulse-block h2'),
      rankRow: root.querySelector('.rank-row'),
      chart: root.querySelector('.plot-svg'),
    };
    return Object.fromEntries(
      Object.entries(pick).map(([k, el]) => {
        if (!el) return [k, null];
        const cs = getComputedStyle(el);
        return [k, Object.fromEntries(props.map((p) => [p, cs.getPropertyValue(p)]))];
      }),
    );
  }, PROPS);

const shadowText = (page) => page.evaluate(() => document.querySelector('#dossier').shadowRoot.textContent ?? '');

/** Computed styles of the host's own elements. */
const hostStyles = (page) =>
  page.evaluate((props) => {
    const sel = { body: 'body', h1: '.hq-bar h1', sample: '#sample', button: '#mode', navLink: '.hq-side a', container: '#dossier' };
    return Object.fromEntries(
      Object.entries(sel).map(([k, s]) => {
        const cs = getComputedStyle(document.querySelector(s));
        return [k, Object.fromEntries(props.filter((p) => p !== 'height').map((p) => [p, cs.getPropertyValue(p)]))];
      }),
    );
  }, PROPS);

const diff = (a, b) => {
  const out = [];
  for (const k of Object.keys(a)) for (const p of Object.keys(a[k] ?? {})) if (a[k][p] !== b[k]?.[p]) out.push(`${k}.${p}: ${a[k][p]} -> ${b[k]?.[p]}`);
  return out;
};

// 1. Host CSS cannot restyle the embed: the same elements compute the same styles under hostile CSS.
{
  const calm = await open('?theme=light');
  const hostile = await open('?theme=light&hostile=1');
  const a = await embedStyles(calm.page);
  const b = await embedStyles(hostile.page);
  check(Object.values(a).every(Boolean), 'embed elements found for the style comparison');
  const d = diff(a, b);
  check(d.length === 0, `hostile host CSS does not change the embed${d.length ? `\n      ${d.join('\n      ')}` : ''}`);
  check(a.root['font-size'] === '14px', `embed text size is 14px whatever the host root size (${a.root['font-size']})`);
  check(b.segmentButton['padding-left'] !== '0px', 'button { all: unset } on the host does not reach embed buttons');
  const hostileHost = await hostile.page.evaluate(() => getComputedStyle(document.querySelector('#sample')).color);
  check(hostileHost === 'rgb(255, 0, 0)', 'the hostile stylesheet really is active on the host page');
  for (const r of [calm, hostile]) await r.context.close();
}

// 2. The embed cannot restyle the host, and adds no stylesheet to the document.
{
  const without = await open('?theme=light&noembed=1');
  const withEmbed = await open('?theme=light');
  const d = diff(await hostStyles(without.page), await hostStyles(withEmbed.page));
  check(d.length === 0, `mounting the embed does not change host styles${d.length ? `\n      ${d.join('\n      ')}` : ''}`);
  const sheets = await withEmbed.page.evaluate(() => [document.styleSheets.length, document.adoptedStyleSheets.length]);
  const base = await without.page.evaluate(() => [document.styleSheets.length, document.adoptedStyleSheets.length]);
  check(sheets[0] === base[0] && sheets[1] === 0, `no stylesheet added to the document (${base} -> ${sheets})`);
  await without.context.close();
  await withEmbed.context.close();
}

// 3. Networking only through the host's fetcher; the route stays inside the embed.
{
  const r = await open('?theme=light');
  const before = r.page.url();
  const root = r.page.locator('#dossier');
  await root.getByRole('link', { name: 'Pages', exact: true }).click();
  await r.page.waitForFunction(() => document.querySelector('#dossier').shadowRoot.querySelector('nav[aria-label="Site"] a[aria-current="page"]')?.textContent?.includes('Pages'));
  await r.page.waitForLoadState('networkidle');
  check(r.page.url() === before, `in-app navigation leaves the host URL alone (${r.page.url()})`);
  const foreign = r.requests.filter((u) => {
    const url = new URL(u);
    return url.origin !== host || !(url.pathname === '/' || url.pathname.startsWith('/embed/') || url.pathname === '/hq-api/dossier');
  });
  check(foreign.length === 0, `every request goes to the host page, its embed files or its proxy${foreign.length ? `: ${foreign.join(', ')}` : ''}`);
  const routes = await r.page.evaluate(() => window.__fetches);
  check(routes.length > 0 && routes.every((x) => /^(analytics\.|sites$|deploys$)/.test(x)), `fetcher calls are analytics reads only (${[...new Set(routes)].join(', ')})`);
  check(r.errors.length === 0, `no console errors${r.errors.length ? `: ${r.errors.join(' | ')}` : ''}`);
  await r.context.close();
}

// 4. Host-owned route: navigate() writes the host URL, reload restores it, back moves the embed.
{
  const r = await open('?theme=light&hoststate=1');
  await r.page.locator('#dossier').getByRole('link', { name: 'Problems', exact: true }).click();
  await r.page.waitForFunction(() => new URL(location.href).searchParams.get('r') === '#/site/problems');
  check(true, 'navigate() hands the route to the host (?r=#/site/problems)');
  await r.page.reload({ waitUntil: 'networkidle' });
  const current = () => r.page.evaluate(() => document.querySelector('#dossier').shadowRoot.querySelector('nav[aria-label="Site"] a[aria-current="page"]')?.textContent?.trim());
  await r.page.waitForFunction(() => document.querySelector('#dossier').shadowRoot?.querySelector('nav[aria-label="Site"] a[aria-current="page"]'));
  check((await current()) === 'Problems', 'reload restores the route from the host URL');
  await r.page.goBack({ waitUntil: 'networkidle' });
  await r.page.waitForTimeout(300);
  check((await current()) === 'Overview', 'host back button moves the embed back');
  await r.context.close();
}

// 5. Keyboard and accessibility inside the shadow root.
{
  const r = await open('?theme=light');
  await r.page.focus('#mode');
  await r.page.keyboard.press('Tab');
  const focus = await r.page.evaluate(() => {
    const inner = document.querySelector('#dossier').shadowRoot.activeElement;
    const cs = inner && getComputedStyle(inner);
    return { outer: document.activeElement?.id, text: inner?.textContent?.trim(), outline: cs && `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}` };
  });
  check(focus.outer === 'dossier' && focus.text === 'Overview', `Tab moves from the host into the embed's first link (${JSON.stringify(focus)})`);
  check(/^solid 2px /.test(focus.outline ?? ''), `focus ring visible inside the shadow root (${focus.outline})`);
  await r.page.screenshot({ path: `${out}/focus-light-1440.png`, clip: { x: 220, y: 100, width: 1220, height: 260 } });
  await r.page.keyboard.press('Tab');
  await r.page.keyboard.press('Enter');
  await r.page.waitForFunction(() => document.querySelector('#dossier').shadowRoot.querySelector('nav[aria-label="Site"] a[aria-current="page"]')?.textContent?.includes('Pages'));
  check(true, 'Enter on a focused link navigates inside the embed');
  const aria = await r.page.locator('#dossier').ariaSnapshot();
  check(/navigation "Site"/.test(aria) && /link "Pages"/.test(aria) && /radiogroup|group|button/.test(aria), 'landmarks and controls are exposed to assistive technology');
  check(r.errors.length === 0, `no console errors${r.errors.length ? `: ${r.errors.join(' | ')}` : ''}`);
  await r.context.close();
}

// 6. Analytics view and dashboard options.
{
  // The hostile page also carries the standalone dashboard's meta tags (preset full, outreach on): ignored.
  const hostileSite = await open('?theme=light&hostile=1');
  check(await hostileSite.page.evaluate(() => !!document.querySelector('meta[name="dossier-dashboard-outreach"][content="true"]')), 'the host page carries dashboard meta tags (outreach=true)');
  check(!(await shadowText(hostileSite.page)).includes('Target buyers'), 'the embed ignores host meta tags: no outreach UI without dashboard.outreach');
  await hostileSite.context.close();
  const withOutreach = await open('?theme=light&outreach=1');
  check((await shadowText(withOutreach.page)).includes('Target buyers'), 'dashboard: { outreach: true } shows the Target buyers filter');
  await withOutreach.context.close();

  const calm = await open('?view=analytics&theme=light');
  const hostile = await open('?view=analytics&theme=light&hostile=1');
  const a = await analyticsStyles(calm.page);
  const b = await analyticsStyles(hostile.page);
  check(Object.values(a).every(Boolean), 'analytics elements found for the style comparison');
  check(a.site?.['font-size'] === '14px' && a.pulse?.['box-sizing'] === 'border-box', 'analytics.css and the base styles apply inside the shadow root');
  const d = diff(a, b);
  check(d.length === 0, `hostile host CSS does not change the analytics view${d.length ? `\n      ${d.join('\n      ')}` : ''}`);
  check(!(await shadowText(hostile.page)).includes('Target buyers'), 'analytics view: no outreach UI');
  const without = await open('?theme=light&noembed=1');
  const hd = diff(await hostStyles(without.page), await hostStyles(calm.page));
  check(hd.length === 0, `mounting the analytics view does not change host styles${hd.length ? `\n      ${hd.join('\n      ')}` : ''}`);
  const sheets = await calm.page.evaluate(() => [document.styleSheets.length, document.adoptedStyleSheets.length]);
  const base = await without.page.evaluate(() => [document.styleSheets.length, document.adoptedStyleSheets.length]);
  check(sheets[0] === base[0] && sheets[1] === 0, `analytics view adds no stylesheet to the document (${base} -> ${sheets})`);
  const before = calm.page.url();
  await calm.page.locator('#dossier').getByRole('link', { name: 'Audience', exact: true }).click();
  await calm.page.waitForFunction(() => document.querySelector('#dossier').shadowRoot.querySelector('nav[aria-label="Site"] a[aria-current="page"]')?.textContent?.includes('Audience'));
  await calm.page.waitForLoadState('networkidle');
  check(calm.page.url() === before, 'analytics navigation leaves the host URL alone');
  const routes = await calm.page.evaluate(() => window.__fetches);
  check(routes.includes('analytics.pulse') && routes.every((x) => /^(analytics\.|sites$|deploys$)/.test(x)), `analytics fetcher calls are analytics reads only (${[...new Set(routes)].join(', ')})`);
  check(calm.errors.length === 0 && hostile.errors.length === 0, `analytics view: no console errors${[...calm.errors, ...hostile.errors].join(' | ')}`);
  for (const r of [calm, hostile, without]) await r.context.close();

  // The visitor log's search is a form submit (code navigation): it goes through navigate(), not location.
  const log = await open('?view=analytics&theme=light&hoststate=1&r=' + encodeURIComponent('#/site/visits'));
  const search = log.page.locator('#dossier').getByRole('search').locator('input');
  await search.fill('pricing');
  await search.press('Enter');
  await log.page.waitForFunction(() => (new URL(location.href).searchParams.get('r') ?? '').includes('q=pricing'), null, { timeout: 5000 }).then(
    () => check(true, 'visitor log search navigates through navigate() (host ?r= has q=pricing)'),
    () => check(false, `visitor log search navigates through navigate() (${log.page.url()})`),
  );
  check(!log.page.url().includes('#'), `visitor log search does not write the host hash (${log.page.url()})`);
  await log.context.close();
}

// 7. Screenshots: both views in light and dark at 1440 and 390, plus the hostile host page.
for (const theme of ['light', 'dark']) {
  for (const [label, width, height, scale] of [
    ['1440', 1440, 1000, 1],
    ['390', 390, 844, 2],
  ]) {
    for (const [name, query] of [['overview', ''], ['analytics', 'view=analytics&']]) {
      const r = await open(`?${query}theme=${theme}`, { width, height, scale });
      const overflow = await r.page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      check(overflow <= 0, `${name} ${theme} ${label}: no horizontal overflow (${overflow}px)`);
      await r.page.screenshot({ path: `${out}/${name}-${theme}-${label}.png` });
      check(r.errors.length === 0, `${name} ${theme} ${label}: no console errors${r.errors.length ? `: ${r.errors.join(' | ')}` : ''}`);
      await r.context.close();
    }
  }
}
{
  const r = await open('?theme=dark&hostile=1');
  await r.page.screenshot({ path: `${out}/hostile-dark-1440.png` });
  await r.context.close();
}

// 8. Boards: the section strip ends with one "Boards" tab after a divider, and an open board lists the
// boards in a row of their own (scrolls when they outgrow it; current board kept in view). Board styles
// live in the shadow root, never in the host document. The host's `sites` answer is padded with extra
// boards (only the demo's real ones are opened).
const padBoards = (page, labels) =>
  page.route('**/hq-api/dossier?*api=sites*', async (route) => {
    const res = await route.fetch();
    const body = await res.json();
    const site = new URL(route.request().url()).searchParams.get('site');
    for (const s of body.sites ?? []) if (s.id === site) s.boards = [...(s.boards ?? []), ...labels.map((label, i) => ({ id: `extra-${i}`, label }))];
    await route.fulfill({ response: res, json: body });
  });
const boardsState = (page) =>
  page.evaluate(() => {
    const root = document.querySelector('#dossier').shadowRoot;
    const box = (el) => el?.getBoundingClientRect();
    const site = root.querySelector('nav[aria-label="Site"]');
    const boards = root.querySelector('nav[aria-label="Boards"]');
    const cur = box(boards?.querySelector('[aria-current="page"]'));
    const b = box(boards);
    const num = box(root.querySelector('.boards .stat-number'));
    const sub = box(root.querySelector('.boards .stat .subline'));
    return {
      siteOverflow: site.scrollWidth > site.clientWidth,
      gaugeTabs: site.querySelectorAll('a:has(svg.lucide-gauge)').length,
      boardsTab: [...site.querySelectorAll('a')].at(-1)?.textContent,
      boardLinks: boards ? boards.querySelectorAll('a').length : 0,
      boardsOverflow: !!boards && boards.scrollWidth > boards.clientWidth,
      curInView: !!cur && cur.left >= b.left - 1 && cur.right <= b.right + 1,
      statStacked: !!num && !!sub && sub.top >= num.bottom - 1,
      hostLeak:
        !!document.getElementById('dossier-boards-css') ||
        [...document.styleSheets].some((sheet) => {
          try {
            return [...sheet.cssRules].some((r) => r.selectorText?.includes('.boards'));
          } catch {
            return false;
          }
        }),
      hostY: scrollY,
      hostOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
const boardsReady = (page) =>
  page.waitForFunction(() => {
    const root = document.querySelector('#dossier')?.shadowRoot;
    return !!root?.querySelector('nav[aria-label="Boards"]') && !!root.querySelector('.boards .stat-number') && !root.querySelector('.boards .skeleton');
  }, null, { timeout: 20_000 });

for (const width of [1440, 390]) {
  const context = await browser.newContext({ viewport: { width, height: width > 600 ? 1000 : 844 }, deviceScaleFactor: width > 600 ? 1 : 2, colorScheme: 'light' });
  const page = await context.newPage();
  await padBoards(page, ['Activation', 'Support load']);
  await page.goto(`${host}/?site=quillmark&theme=light`, { waitUntil: 'networkidle' });
  await page.locator('#dossier nav[aria-label="Site"] a:has-text("Boards")').click();
  await boardsReady(page);
  await page.waitForTimeout(400);
  const s = await boardsState(page);
  if (width > 600) check(!s.siteOverflow, 'boards 1440: the section strip fits in one row with five boards');
  check(s.gaugeTabs === 1 && s.boardsTab === 'Boards', `boards ${width}: one "Boards" tab ends the section strip`);
  check(s.boardLinks === 5 && s.curInView, `boards ${width}: an open board lists all five boards, current one in view`);
  check(s.statStacked, `boards ${width}: a stat's caption sits under its value`);
  check(!s.hostLeak, `boards ${width}: board styles stay out of the host document`);
  await page.screenshot({ path: `${out}/boards-5-${width}.png`, fullPage: width < 600 });
  await context.close();
}

// Many boards at 1440: the board row scrolls (arrow buttons) and keeps the last board in view.
for (const [name, query] of [['overview', ''], ['analytics', 'view=analytics&']]) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' });
  const page = await context.newPage();
  await padBoards(page, ['Activation funnel', 'Retention cohorts', 'Billing health', 'Support load', 'Search quality', 'Onboarding', 'Accounts', 'Usage by plan', 'Invoices', 'Latency budget']);
  await page.goto(`${host}/?${query}site=quillmark&theme=light`, { waitUntil: 'networkidle' });
  await page.locator('#dossier nav[aria-label="Site"] a:has-text("Boards")').click();
  await boardsReady(page);
  const strip = '#dossier div:has(> nav[aria-label="Boards"])';
  const next = page.locator(`${strip} > button:has(svg.lucide-chevron-right)`);
  const before = await boardsState(page);
  check(!before.siteOverflow, `many boards ${name} 1440: the section strip still fits in one row`);
  check(before.boardsOverflow, `many boards ${name} 1440: the boards outgrow their row (test setup)`);
  check(await next.isVisible(), `many boards ${name} 1440: a next arrow shows the hidden boards`);
  await page.screenshot({ path: `${out}/tabs-many-boards-${name}-1440.png`, clip: { x: 0, y: 0, width: 1440, height: 320 } });
  for (let i = 0; i < 6 && (await next.isVisible()); i++) {
    await next.click();
    await page.waitForTimeout(450);
  }
  await page.locator('#dossier nav[aria-label="Boards"] a').last().click();
  await page.waitForTimeout(800);
  const after = await boardsState(page);
  check(after.curInView, `many boards ${name} 1440: the last board opens fully in view`);
  check(after.hostY === 0 && after.hostOverflow <= 0, `many boards ${name} 1440: the host page neither scrolls nor overflows`);
  await page.screenshot({ path: `${out}/tabs-many-boards-${name}-1440-end.png`, clip: { x: 0, y: 0, width: 1440, height: 320 } });
  await context.close();
}

await browser.close();
console.log(failures.length ? `\n${failures.length} check(s) failed` : `\nall checks passed; screenshots in ${out}`);
process.exitCode = failures.length ? 1 : 0;
