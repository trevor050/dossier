// Screenshots every dashboard tab at desktop and phone width from a running demo, and fails on
// console errors or horizontal page overflow.
// Usage: node scripts/screenshots-tabs.mjs <outDir> [tab ...]   (BASE=http://localhost:8787, SITE=<site id>)
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const base = process.env.BASE ?? 'http://localhost:8787';
const site = process.env.SITE ? `site=${process.env.SITE}&` : '';
const extra = process.env.HASH ? `&${process.env.HASH}` : '';
const out = process.argv[2] ?? 'shots';
const tabs = process.argv.slice(3).length
  ? process.argv.slice(3)
  : ['brief', 'visits', 'people', 'segments', 'flows', 'attention', 'sources', 'actions', 'quality', 'live', 'settings'];
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const problems = [];
for (const [label, width, height, phone] of [
  ['desktop', 1440, 1000, false],
  ['mobile', 390, 844, true],
]) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone });
  const page = await context.newPage();
  page.on('console', (m) => m.type() === 'error' && problems.push(`${label}: ${m.text()}`));
  page.on('pageerror', (e) => problems.push(`${label}: ${e.message}`));
  for (const tab of tabs) {
    const hash = tab.includes('=') ? tab : `t=${tab}`;
    await page.goto(`${base}/api/admin#${site}${hash}${extra}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(500);
    const name = tab.replace(/[^a-z0-9]+/gi, '_');
    await page.screenshot({ path: `${out}/${label}-${name}.png`, fullPage: true });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    if (overflow > 0) problems.push(`${label} ${tab}: page overflows by ${overflow}px`);
    console.log(`saved ${out}/${label}-${name}.png`);
  }
  await context.close();
}
await browser.close();
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
}
