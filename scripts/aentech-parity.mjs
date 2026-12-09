#!/usr/bin/env node
// Side-by-side check: AenTech's portal (report.html + leads.json from visits-report.py) against a
// Dossier site fed by `dossier import aentech`. Prints aggregate numbers only (no visitor data).
//
//   REPORT=~/aen-visits/public/report.html LEADS=~/aen-visits/public/leads.json \
//   DOSSIER=http://127.0.0.1:8790/api/admin TOKEN=... [SITE=aentech] [HOST=aeneastech.com] \
//   node scripts/aentech-parity.mjs [--json]
//
// The old side is aggregated exactly like the portal's own script (rangeKeys + agg over the
// per-day slices of the prod host, bots off), so its numbers are what the portal shows.
import { readFileSync } from 'node:fs';

const env = process.env;
const REPORT = env.REPORT;
const DOSSIER = env.DOSSIER;
const SITE = env.SITE ?? 'aentech';
const HOST = env.HOST ?? 'aeneastech.com';
if (!REPORT || !DOSSIER || !env.TOKEN) {
  console.error('Set REPORT (report.html), DOSSIER (admin URL) and TOKEN (admin token). LEADS (leads.json) is optional.');
  process.exit(2);
}

// ---------------------------------------------------------------------------------------------
// Old portal: the JSON blob in report.html, aggregated like its APP_JS.
// ---------------------------------------------------------------------------------------------
const html = readFileSync(REPORT, 'utf8');
const m = /<script type="application\/json" id="aen-data">([\s\S]*?)<\/script>/.exec(html);
if (!m) throw new Error('no aen-data blob in REPORT');
const D = JSON.parse(m[1]);
const KI = Object.fromEntries(D.k.map((n, i) => [n, i]));
const S = D.s;
const HG = new Set(D.hg ?? []);
const leads = env.LEADS ? JSON.parse(readFileSync(env.LEADS, 'utf8')) : null;

const shiftDay = (k, n) => {
  const d = new Date(`${k}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const RANGE_DAYS = { today: 1, '7d': 7, '30d': 30, '90d': 90, all: 0 };
function rangeKeys(r) {
  const n = RANGE_DAYS[r];
  if (!n) return D.days.filter((d) => d >= D.first);
  const cur = [];
  for (let i = n - 1; i >= 0; i--) cur.push(shiftDay(D.today, -i));
  return cur;
}
function agg(keys, parts) {
  const A = { k: new Array(D.k.length).fill(0), t: {} };
  const names = Object.keys(D.schema);
  for (const n of names) A.t[n] = new Map();
  if ((D.ob ?? []).length) A.partial = true; // old-day blocks are not expanded here
  for (const day of keys) {
    const dd = D.d[day];
    if (!dd) continue;
    for (const p of parts) {
      const sl = dd[p];
      if (!sl) continue;
      for (let i = 0; i < sl.k.length; i++) A.k[i] += sl.k[i];
      for (const name of names) {
        const f = sl[name];
        if (!f) continue;
        const [kc, vc] = D.schema[name];
        const nk = kc.length;
        const stp = nk + vc.length;
        const M = A.t[name];
        if (HG.has(name)) {
          for (let g = 0; g < f.length; ) {
            const base = f.slice(g, g + nk - 1);
            const cnt = f[g + nk - 1];
            g += nk;
            for (let q = 0; q < cnt; q++, g += 2) {
              const kk = base.concat([f[g]]);
              const key = kk.join(',');
              const row = M.get(key);
              if (row) row.v[0] += f[g + 1];
              else M.set(key, { k: kk, v: [f[g + 1]] });
            }
          }
          continue;
        }
        for (let i = 0; i < f.length; i += stp) {
          const key = nk === 1 ? String(f[i]) : f.slice(i, i + nk).join(',');
          const row = M.get(key);
          if (!row) M.set(key, { k: f.slice(i, i + nk), v: f.slice(i + nk, i + stp) });
          else for (let j = 0; j < vc.length; j++) row.v[j] += f[i + nk + j];
        }
      }
    }
  }
  return A;
}
const R = (A, n) => A.k[KI[n]] ?? 0;
const rows = (A, n) => [...A.t[n].values()];
function hq(h, edges, q) {
  let tot = 0;
  for (const n of h.values()) tot += n;
  if (!tot) return NaN;
  const bs = [...h.keys()].sort((a, b) => a - b);
  const target = q * tot;
  let cum = 0;
  for (const b of bs) {
    const n = h.get(b);
    if (cum + n >= target) {
      const lo = D.edges.t[b];
      const hi = D.edges.t[b + 1] ?? lo;
      return lo + (hi - lo) * ((target - cum) / n);
    }
    cum += n;
  }
  return D.edges.t[bs[bs.length - 1]];
}
function oldSide(range, bots) {
  const keys = rangeKeys(range);
  const parts = bots ? [0, 1] : [0];
  const A = agg(keys, parts);
  const et = new Map();
  for (const r of rows(A, 'et')) et.set(r.k[0], (et.get(r.k[0]) ?? 0) + r.v[0]);
  const idx = bots ? 1 : 0;
  const se = R(A, 'sessions');
  const scans = Object.fromEntries(rows(A, 'scn').map((r) => [S[r.k[0]], r.v[1]]));
  return {
    visits: se,
    people: keys.reduce((t, k) => t + ((D.nd[k] ?? [])[idx] ?? 0), 0),
    pageviews: R(A, 'views'),
    engaged: R(A, 'engaged'),
    median_engaged_s: Math.round(hq(et, D.edges.t, 0.5) / 100) / 10,
    bounce_rate: se ? R(A, 'bounces') / se : 0,
    conversions: R(A, 'cv_contact') + R(A, 'cv_scan') + R(A, 'cv_chat') + R(A, 'cv_tel') + R(A, 'cv_mail') + R(A, 'conv_orphan'),
    converting_visits: R(A, 'conv_sessions'),
    conv: { contact: R(A, 'cv_contact'), scan: R(A, 'cv_scan'), chat: R(A, 'cv_chat'), tel: R(A, 'cv_tel'), mail: R(A, 'cv_mail'), unmatched_contact: R(A, 'conv_orphan') },
    scan_visits: scans,
    lookups: rows(A, 'lk').reduce((t, r) => t + r.v[0], 0),
    lookup_visits: R(A, 'lookup_s'),
    chat_click_visits: R(A, 'chat_click_s'),
    not_found: R(A, 'nf'),
    errors: R(A, 'errors'),
    vitals_samples: R(A, 'vitals'),
    pages: rows(A, 'pg').map((r) => ({ path: S[r.k[0]], views: r.v[0], visits: r.v[1], entries: r.v[2] })).sort((a, b) => b.views - a.views || (a.path < b.path ? -1 : 1)),
    sources: rows(A, 'src').map((r) => ({ channel: S[r.k[0]], source: S[r.k[1]], visits: r.v[0] })).sort((a, b) => b.visits - a.visits),
    inbox: { total: (D.inbox ?? []).length, staff: (D.inbox ?? []).filter((e) => e.staff).length },
    outreach: leads ? { prospects_matched: leads.prospects.length, accounts: leads.accounts.length } : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Dossier: the admin API the dashboard uses.
// ---------------------------------------------------------------------------------------------
async function api(route, params = {}) {
  const u = new URL(DOSSIER);
  u.searchParams.set('api', route);
  u.searchParams.set('site', SITE);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, String(v));
  const res = await fetch(u, { headers: { authorization: `Bearer ${env.TOKEN}` } });
  if (!res.ok) throw new Error(`${route}: HTTP ${res.status}`);
  return res.json();
}
async function dossierSide(range, qt, bots) {
  const p = { range, host: HOST, qt, bots: bots ? 1 : null };
  const [ov, content, acq, fun, quality] = await Promise.all([
    api('analytics.overview', p),
    api('analytics.content', p),
    api('analytics.acquisition', p),
    api('analytics.funnels', p),
    api('analytics.quality', p),
  ]);
  const scanner = (fun.configured ?? fun.funnels ?? []).find?.((f) => f.name === 'Scanner');
  return {
    visits: ov.kpis.visits,
    people: ov.kpis.people,
    pageviews: ov.kpis.pageviews,
    engaged_rate: ov.kpis.engaged_rate,
    median_engaged_s: ov.kpis.median_engaged,
    bounce_rate: ov.kpis.bounce_rate,
    conversions: ov.kpis.conversions,
    conversion_rate: ov.kpis.conversion_rate,
    conv: Object.fromEntries(ov.conversions.map((c) => [c.type, c.visits + (c.unattached ? `+${c.unattached} unattached` : '')])),
    scanner: scanner ? scanner.steps.map((s) => `${s.label}: ${s.visits}`).join(', ') : null,
    not_found: (quality.not_found ?? []).reduce((t, r) => t + (r.count ?? r.n ?? r.hits ?? 0), 0),
    errors: (quality.errors ?? []).reduce((t, r) => t + (r.count ?? r.n ?? 0), 0),
    vitals_samples: (quality.vitals ?? []).reduce((t, r) => t + (r.samples ?? 0), 0),
    bots: quality.bots?.visits ?? null,
    team: quality.team?.visits ?? null,
    pages: content.pages.map((r) => ({ path: r.path, views: r.views, visits: r.visits, entries: r.entries })),
    sources: acq.sources.map((r) => ({ channel: r.channel, source: r.source, visits: r.visits })),
  };
}

const ranges = ['7d', 'all'];
const out = { generated: new Date().toISOString(), old_generated: new Date(D.gen * 1000).toISOString(), site: SITE, host: HOST, ranges: {} };
for (const r of ranges) {
  out.ranges[r] = {
    old: oldSide(r, false),
    old_bots: oldSide(r, true),
    dossier_all: await dossierSide(r, 'all', false),
    dossier_humans: await dossierSide(r, null, false),
    dossier_bots: await dossierSide(r, 'all', true),
  };
}
const inbox = await api('inbox', { limit: 1 });
out.dossier_inbox = inbox.stats;
const prospects = await api('prospects', { range: 'all' });
out.dossier_outreach = { prospects_total: prospects.prospects_total, sends_total: prospects.sends_total, prospects_visited: prospects.prospects.length };

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 1));
  process.exit(0);
}

const f = (v) => (v == null || Number.isNaN(v) ? '–' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v < 1 ? `${(100 * v).toFixed(1)}%` : v.toFixed(1)) : String(v));
console.log(`Old portal generated ${out.old_generated}; Dossier read ${out.generated}. Host ${HOST}, team excluded.\n`);
console.log('| Metric | Range | Old (bots off) | Dossier, all quality | Dossier, likely humans | Old, bots on | Dossier, bots on |');
console.log('| --- | --- | --- | --- | --- | --- | --- |');
for (const r of ranges) {
  const x = out.ranges[r];
  const line = (label, o, a, h, ob, db) => console.log(`| ${label} | ${r} | ${f(o)} | ${f(a)} | ${f(h)} | ${f(ob)} | ${f(db)} |`);
  line('Visits', x.old.visits, x.dossier_all.visits, x.dossier_humans.visits, x.old_bots.visits, x.dossier_bots.visits);
  line('People', x.old.people, x.dossier_all.people, x.dossier_humans.people, x.old_bots.people, x.dossier_bots.people);
  line('Page views', x.old.pageviews, x.dossier_all.pageviews, x.dossier_humans.pageviews, x.old_bots.pageviews, x.dossier_bots.pageviews);
  line('Engaged visits', x.old.engaged, Math.round(x.dossier_all.engaged_rate * x.dossier_all.visits), Math.round(x.dossier_humans.engaged_rate * x.dossier_humans.visits), x.old_bots.engaged, Math.round(x.dossier_bots.engaged_rate * x.dossier_bots.visits));
  line('Median engaged (s)', x.old.median_engaged_s, x.dossier_all.median_engaged_s, x.dossier_humans.median_engaged_s, x.old_bots.median_engaged_s, x.dossier_bots.median_engaged_s);
  line('Bounce rate', x.old.bounce_rate, x.dossier_all.bounce_rate, x.dossier_humans.bounce_rate, x.old_bots.bounce_rate, x.dossier_bots.bounce_rate);
  line('Conversions', x.old.conversions, x.dossier_all.conversions, x.dossier_humans.conversions, x.old_bots.conversions, x.dossier_bots.conversions);
  line('404s', x.old.not_found, x.dossier_all.not_found, x.dossier_humans.not_found, x.old_bots.not_found, x.dossier_bots.not_found);
  line('JS errors', x.old.errors, x.dossier_all.errors, x.dossier_humans.errors, x.old_bots.errors, x.dossier_bots.errors);
  line('Vitals samples', x.old.vitals_samples, x.dossier_all.vitals_samples, x.dossier_humans.vitals_samples, x.old_bots.vitals_samples, x.dossier_bots.vitals_samples);
}
console.log('\nConversions by type');
for (const r of ranges) {
  const x = out.ranges[r];
  console.log(`- ${r}: old ${JSON.stringify(x.old.conv)}; Dossier (all quality) ${JSON.stringify(x.dossier_all.conv)}`);
  console.log(`  scanner: old visits per scan event ${JSON.stringify(x.old.scan_visits)}, lookups ${x.old.lookups} in ${x.old.lookup_visits} visits; Dossier funnel ${x.dossier_all.scanner}`);
}
for (const r of ranges) {
  const x = out.ranges[r];
  console.log(`\nTop pages, ${r} (views: old / Dossier all quality / Dossier likely humans)`);
  const dA = new Map(x.dossier_all.pages.map((p) => [p.path, p]));
  const dH = new Map(x.dossier_humans.pages.map((p) => [p.path, p]));
  console.log('| Page | Old | Dossier, all | Dossier, humans |\n| --- | --- | --- | --- |');
  for (const p of x.old.pages.slice(0, 12)) console.log(`| ${p.path} | ${p.views} | ${dA.get(p.path)?.views ?? 0} | ${dH.get(p.path)?.views ?? 0} |`);
  console.log(`\nSources, ${r} (visits: old / Dossier all quality)`);
  const ds = new Map(x.dossier_all.sources.map((s) => [`${s.channel}|${s.source}`, s.visits]));
  console.log('| Channel · source (old) | Old | Dossier (channel · source) | Dossier |\n| --- | --- | --- | --- |');
  const dl = x.dossier_all.sources.slice(0, 10);
  const ol = x.old.sources.slice(0, 10);
  for (let i = 0; i < Math.max(dl.length, ol.length); i++) {
    const o = ol[i];
    const d = dl[i];
    console.log(`| ${o ? `${o.channel} · ${o.source}` : ''} | ${o?.visits ?? ''} | ${d ? `${d.channel} · ${d.source}` : ''} | ${d?.visits ?? ''} |`);
  }
  void ds;
}
console.log(`\nInbox: old ${JSON.stringify(out.ranges.all.old.inbox)}; Dossier ${JSON.stringify(out.dossier_inbox)}`);
console.log(`Outreach: old ${JSON.stringify(out.ranges.all.old.outreach)}; Dossier ${JSON.stringify(out.dossier_outreach)}`);
