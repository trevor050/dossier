// Prints one JSON line per visit with its quality tier, for before/after comparisons of the
// classifier on a real database. No IPs: only org, ASN, country, pages and interaction counts.
//   docker compose run --rm -T -v "$PWD/quality-dump.mjs:/app/quality-dump.mjs:ro" --entrypoint node cli /app/quality-dump.mjs <site>
import { createPgDb } from './dist/server/db.js';
import { getConfig } from './dist/server/config.js';
import { loadSites, siteConfig } from './dist/server/sites.js';
import { loadVisits } from './dist/server/analytics/visits.js';
import { homeCountries, networkAllow, sourceLabels } from './dist/server/analytics/report.js';

const siteId = process.argv[2];
if (!siteId) {
  console.error('usage: node quality-dump.mjs <site id>');
  process.exit(1);
}
const db = createPgDb(process.env.DATABASE_URL);
const site = (await loadSites(db)).find((s) => s.id === siteId);
if (!site) throw new Error(`no site ${siteId}`);
const config = siteConfig(getConfig(), site);
const { visits } = await loadVisits(db, {
  siteId,
  from: new Date('2000-01-01T00:00:00Z'),
  to: new Date(),
  includeBots: false,
  includeStaff: false,
  host: null,
  goals: config.goals,
  ownHosts: site.hosts,
  // The same site settings the reports apply.
  homeCountries: homeCountries(site),
  networkAllow: networkAllow(site),
  sourceLabels: sourceLabels(site),
  eventTypes: ['form_start', 'form_submit', 'scan', 'contact', 'lookup'],
  clicks: true,
});
const out = [];
for (const v of visits) {
  out.push(
    JSON.stringify({
      sid: v.sid,
      start: new Date(v.start).toISOString(),
      tier: v.tier,
      reason: v.tierReason,
      org: v.org,
      asn: v.asn,
      country: v.geo.country,
      who: v.who,
      pages: v.views.map((p) => p.path),
      engaged: v.engaged,
      interactions: v.interactions,
      clicks: v.clicks.length,
      events: [...new Set(v.events.map((e) => e.type))],
      conversions: [...v.conversions.keys()],
      device: v.device,
      channel: v.attribution.channel,
      signals: v.signals ?? null,
      link_label: v.linkLabel ?? null,
    }),
  );
}
await db.close?.();
// Piped stdout is asynchronous: exit only once everything is written, or the tail is lost.
process.stdout.write(out.join('\n') + '\n', () => process.exit(0));
