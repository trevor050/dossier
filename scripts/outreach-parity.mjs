// Run from any cwd: node scripts/outreach-parity.mjs [--benchmark]
// Override OUTREACH_REFERENCE_REPO to point at an AenTech checkout with the org remote.
import { deepStrictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixtures = join(root, "test/outreach/fixtures");
const source = process.env.OUTREACH_REFERENCE_REPO ?? join(homedir(), "codeprojects", "aeneastech-site-pages");
const git = (...args) => execFileSync("git", ["-C", source, ...args], { encoding: "utf8" });
const manifestName = "2026-12-09-wave1-fixture-manifest.csv";
const files = [manifestName, "outreach.json", "prospects.csv", "visits.jsonl"];
const dimensions = ["arm", "sender", "sender_domain", "campaign", "segment"];

const python = String.raw`
import _hermetic
import aen_prospects as ap
import contextlib, csv, importlib.util, io, json, os, sys

spec = importlib.util.spec_from_file_location("links", "outreach-links.py")
links = importlib.util.module_from_spec(spec)
spec.loader.exec_module(links)
manifest = "fixtures/" + sys.argv[1]
data = json.load(sys.stdin)

def summary(book, events):
    staff = ap.staff_networks(events)
    units = ap.Book.units(events, staff)
    def match(m):
        return {**m, "prospect": m["prospect"].pid}
    def resolution(r):
        return {**r, "prospect": r["prospect"].pid if r["prospect"] else None,
                "candidates": [match(m) for m in r["candidates"]]}
    attributed = book.attribute_all(events)
    return {
        "prospects": [p.to_dict() for p in book.prospects],
        "units": units,
        "matches": {uid: [match(m) for m in book.match(evs)] for uid, evs in units},
        "resolutions": {uid: resolution(book.resolve(book.match(evs))) for uid, evs in units},
        "attributeAll": attributed,
        "attribute": book.attribute(events),
        "rollup": {by: book.rollup(attributed["by_prospect"], by) for by in data["dimensions"]},
    }

os.environ["AEN_OUTREACH_SECRET"] = "parity-fixture-key"
with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
    links.import_manifest([manifest, "fixtures/2026-07-10-generated.csv", "--out", "manifest-links.csv",
                           "--outreach", "manifest-map.json"])
    links.main(["fixtures/prospects.csv", "--campaign", "dec-k12", "--sent", "2026-12-08",
                "--page", "/njsig-deductible", "--page", "/cyber-jif-deductible",
                "--out", "prospect-links.csv", "--outreach", "prospect-map.json"])
def json_file(name):
    with open(name) as f:
        return json.load(f)
def csv_file(name):
    with open(name, newline="") as f:
        return list(csv.DictReader(f))

with open("fixtures/visits.jsonl") as f:
    fixture_events = [json.loads(line) for line in f]
with open("combined-map.json", "w") as f:
    json.dump({**json_file("fixtures/outreach.json"), **json_file("manifest-map.json"), **data["outreach"]}, f)
combined = ap.Book.load("combined-map.json", [manifest, "fixtures/2026-07-10-generated.csv"])
result = {
    "imports": {
        "manifestMap": json_file("manifest-map.json"),
        "manifestRows": csv_file("manifest-links.csv"),
        "prospectMap": json_file("prospect-map.json"),
        "prospectRows": csv_file("prospect-links.csv"),
    },
    "fixtures": summary(ap.Book.load("fixtures/outreach.json", [manifest]), fixture_events),
    "generated": summary(combined, data["events"]),
}
os.environ["AEN_ASSUME_PLANNED_SENT"] = "1"
result["assumePlannedSent"] = summary(ap.Book.load("combined-map.json", [manifest, "fixtures/2026-07-10-generated.csv"]), data["events"])
print(json.dumps(result))
`;

const generatedManifestName = "2026-07-10-generated.csv";
const waveManifest = [
  "send_order,send_window_et,contact_email,contact_name,org_name,arm,county,sent_at,sender_mailbox,towns,website",
  "1,08:30,alpha@alpha.example,Al Example,Alpha School,NJSIG-A,Example,2026-07-10 08:30,one@sender.example,Alphavale,https://www.alpha.example/",
  "2,08:35,beta@beta.example,Be Example,Beta Borough,CYBERJIF-B,Example,2026-07-10 08:35,two@sender.example,Betavale,",
  "3,08:40,gamma@gamma.example,G Example,Gamma Borough,CYBERJIF-B,Example,,two@sender.example,Betavale,",
].join("\n") + "\n";

const generatedOutreach = {
  secondaa: { email: "alpha@alpha.example", campaign: "touch2", arm: "TOUCH2", sent_at: "2026-07-12T14:00:00Z" },
  unopened: { email: "planned@planned.example", org: "Planned School", campaign: "planned", planned_at: "2026-12-09T15:00:00Z" },
  shareone: { email: "one@shared.example", org: "North Willow School District", arm: "NJSIG-A", sent_at: "2026-12-09T14:00:00Z" },
  sharetwo: { email: "two@shared.example", org: "South Willow School District", arm: "NJSIG-B", sent_at: "2026-12-09T14:05:00Z" },
};

function generateEvents(map) {
  const token = org => Object.entries(map).find(([, p]) => p.org === org)?.[0];
  const fern = token("Fernbrook School District");
  const alpha = token("Alpha School");
  const events = [];
  const event = (ts, props) => ({ ts, k: "view", h: "aeneastech.com", c: "US", ...props });
  const add = (ts, props) => events.push(event(ts, props));

  add("2026-07-10T12:29:00Z", { s: "before", p: "/scan", org: "Alpha School", q: "?o=" + alpha });
  add("2026-07-11T16:00:00Z", { s: "one", n: "alpha", p: "/packages", q: "?o=" + alpha, rg: "NJ", city: "Alphavale" });
  add("2026-07-12T15:00:00Z", { s: "two", n: "alpha2", q: "?o=secondaa", rg: "NY", city: "New York" });
  add("2026-07-12T15:01:00Z", { s: "two", n: "alpha2", k: "chat", e: "vmsg" });
  add("2026-07-12T16:00:00Z", { s: "subsequent", org: "Alpha School" });
  add("2026-12-09T14:59:00Z", { s: "timing", n: "timing" });
  add("2026-12-09T15:01:00Z", { s: "timing", n: "timing", q: "?o=unopened" });
  add("2026-12-09T14:59:30Z", { s: "early", n: "else", q: "?o=unopened" });
  add("2026-12-09T16:00:00Z", { s: "competitor", n: "shared", p: "/scan", q: "?o=" + fern });
  add("2026-12-09T16:00:03Z", { s: "competitor", n: "shared", k: "scan", d: "shared.example" });
  add("2026-12-09T16:00:07Z", { n: "shared", k: "lookup", d: "shared.example", norg: "Fernbrook School District" });
  add("2026-12-09T16:00:10Z", { s: "other", n: "shared", p: "/contact" });
  add("2026-12-09T16:00:12Z", { n: "shared", k: "contact", p: "/contact" });
  add("2026-12-09T16:00:14Z", { s: "other", n: "shared", k: "form", e: "submit", p: "/contact" });
  add("2026-12-09T17:00:00Z", { n: "shared-2", k: "lookup", d: "portal.shared.example" });
  add("2026-12-09T18:10:00Z", { s: "wex", n: "wex", city: "Wexley", org: "NJEDge.Net", rg: "NJ", p: "/njsig-deductible/" });
  add("2026-12-09T18:15:00Z", { s: "wex", n: "wex", k: "form", e: "submit" });
  add("2026-12-09T23:55:00Z", { s: "overnight", n: "staff-net", q: "?o=" + fern, p: "/scan" });
  add("2026-12-09T23:56:00Z", { n: "staff-net", k: "lookup", d: "fernbrook-sd.example" });
  add("2026-12-09T23:57:00Z", { s: "staff-site", n: "staff-net", h: "DEMOSITE.AEN.TECH" });
  add("2026-12-10T00:05:00Z", { s: "overnight", n: "staff-net", q: "?o=" + fern, p: "/scan" });
  add("2026-12-10T00:05:15Z", { n: "staff-net", k: "lookup", d: "fernbrook-sd.example" });
  add("2026-12-10T00:05:30Z", { s: "overnight", n: "staff-net", k: "scan", d: "fernbrook-sd.example" });
  add("2026-12-10T00:06:15Z", { n: "staff-net", k: "contact", p: "/scan", staff: true });
  add("2026-12-10T00:20:00Z", { s: "bot", bot: true, q: "?o=" + fern });
  add("2026-12-10T00:25:00Z", { s: "ongoing-overnight", n: "old-hash", q: "?o=" + fern, p: "/scan", city: "Fernbrook", rg: "NJ" });
  add("2026-12-10T23:59:56Z", { s: "ongoing-overnight", n: "old-hash", k: "form", e: "submit", p: "/contact" });
  add("2026-12-11T00:00:01Z", { n: "new-hash", k: "contact", p: "/contact" });
  add("2026-12-11T00:00:05Z", { s: "ongoing-overnight", n: "new-hash", k: "form", e: "submit", p: "/contact" });
  add("2026-12-11T00:00:10Z", { s: "ongoing-overnight", n: "new-hash", k: "view", q: "campaign=x&also=" + fern, city: "Toronto", rg: "ON", c: "CA" });

  const variants = [
    { city: "Harlow", rg: "NJ", p: "/packages", org: "Harlow Township" },
    { city: "Halden", rg: "NJ", p: "/contacted" },
    { city: "Tarrow", rg: "NJ", p: "/njsig-deductible" },
    { city: "Kestrel", rg: "NJ", p: "/njsig-deductible", org: "NJEDge.Net" },
    { org: "Ostryville Public Schools" },
    { org: "North Willow Fiber Service" },
    { org: "Fernbrook Education", q: "?o=" + fern },
    { org: "Example Cable Company", rg: "NJ" },
  ];
  for (let i = 0; i < 128; i++) {
    const base = Date.UTC(2026, 11, 9 + i % 15, 17) + i * 60_000;
    const timestamp = seconds => new Date(base + seconds * 1000).toISOString();
    const s = "synth-" + i;
    const n = "rotation-" + (i % 12);
    add(timestamp(0), { s, n, ...variants[(i * 13 + 3) % variants.length] });
    add(timestamp(14), { s, n, k: "view", p: "/scan" });
    if (i % 3 === 0) {
      const d = i % 2 ? "fernbrookpto.example" : "harlowtwp.example";
      add(timestamp(36), { s, n, k: "scan", d });
      add(timestamp(37), { n, k: "lookup", d });
    } else {
      add(timestamp(36), { s, n, k: "form", e: "submit", p: "/contact" });
      add(timestamp(37), { n, k: "contact", p: "/contact" });
    }
  }
  return events;
}

function summarize(core, book, events) {
  const staffNets = core.staffNetworks(events);
  const units = core.units(events, staffNets);
  const matches = units.map(([id, evs]) => [id, book.match(evs)]);
  const match = m => ({ ...m, prospect: m.prospect.pid });
  const resolution = r => ({ ...r, prospect: r.prospect?.pid ?? null, candidates: r.candidates.map(match) });
  const attributed = book.attributeAll(events);
  return {
    prospects: book.prospects.map(p => p.toDict()),
    units,
    matches: Object.fromEntries(matches.map(([id, ms]) => [id, ms.map(match)])),
    resolutions: Object.fromEntries(matches.map(([id, ms]) => [id, resolution(book.resolve(ms))])),
    attributeAll: attributed,
    attribute: book.attribute(events),
    rollup: Object.fromEntries(dimensions.map(by => [by, book.rollup(attributed.by_prospect, by)])),
  };
}

// The reference builds evidence with Python sets, whose iteration order changes with
// PYTHONHASHSEED. Compare evidence and equally ranked candidates independent of that order.
function canonicalSummary(s) {
  const ordered = v => [...v].sort();
  const candidate = m => ({ ...m, reasons: ordered(m.reasons) });
  const pid = m => m.prospect ?? m.pid;
  const compareCandidates = (a, b) => b.confidence - a.confidence
    || Number(b.confirmed_send ?? true) - Number(a.confirmed_send ?? true)
    || (pid(a) < pid(b) ? -1 : pid(a) > pid(b) ? 1 : 0);
  const matches = a => a.map(candidate).sort(compareCandidates);
  const byProspect = a => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, { ...v, reasons: ordered(v.reasons) }]));
  return {
    ...s,
    matches: Object.fromEntries(Object.entries(s.matches).map(([k, v]) => [k, matches(v)])),
    resolutions: Object.fromEntries(Object.entries(s.resolutions).map(([k, v]) => [
      k, { ...v, reasons: ordered(v.reasons), candidates: matches(v.candidates) },
    ])),
    attribute: byProspect(s.attribute),
    attributeAll: {
      by_prospect: byProspect(s.attributeAll.by_prospect),
      ambiguous: s.attributeAll.ambiguous.map(a => ({ ...a, candidates: matches(a.candidates) })),
    },
  };
}

function benchmark(core, map, manifests) {
  const book = core.Book.load(map, manifests);
  const events = [];
  const time = Date.UTC(2026, 11, 9, 20);
  const profiles = [
    { org: "Harlow Township", city: "Harlow", rg: "NJ", p: "/cyber-jif-deductible" },
    { org: "NJEDge.Net", city: "Wexley", rg: "NJ", p: "/packages" },
    { city: "Tarrow", rg: "NJ", p: "/njsig-deductible" },
    { org: "Example Cable Company", p: "/scan" },
  ];
  const token = Object.entries(map).find(([, p]) => p.org === "Fernbrook School District")[0];
  for (let i = 0; i < 100_000; i++) {
    const s = "bench-" + i;
    const n = "net-" + i % 1000;
    const ts = delta => new Date(time + i * 1000 + delta).toISOString();
    const q = i % 20 ? "" : "?o=" + token;
    events.push(
      { ts: ts(0), s, n, q, k: "view", ...profiles[i % profiles.length] },
      { ts: ts(30), s, n, k: "scan", d: i % 5 ? "elsewhere.example" : "fernbrook-sd.example" },
      { ts: ts(150), n, k: "lookup", d: i % 5 ? "elsewhere.example" : "fernbrook-sd.example" },
    );
  }
  const start = performance.now();
  const result = book.attributeAll(events);
  const rows = dimensions.map(by => book.rollup(result.by_prospect, by));
  const elapsed = performance.now() - start;
  const attributed = Object.values(result.by_prospect).reduce((n, p) => n + p.inferred_visits, 0);
  console.log(events.length.toLocaleString("en-US") + " events: " + (elapsed / 1000).toFixed(3)
    + " s (attributeAll + " + rows.length + " rollups, " + attributed + " attributed, "
    + result.ambiguous.length + " ambiguous, " + process.version + ")");
  if (elapsed >= 5000) process.exitCode = 1;
}

const temp = mkdtempSync(join(tmpdir(), "dossier-outreach-parity-"));
try {
  git("fetch", "-q", "org");
  const ref = git("rev-parse", "org/main").trim();
  for (const name of ["aen_prospects.py", "outreach-links.py", "_hermetic.py"]) {
    writeFileSync(join(temp, name), git("show", ref + ":scripts/" + name));
  }
  mkdirSync(join(temp, "fixtures"));
  for (const name of files) {
    const fromReference = git("show", ref + ":scripts/fixtures/" + name);
    deepStrictEqual(readFileSync(join(fixtures, name), "utf8"), fromReference, name + " differs from Python fixture");
    writeFileSync(join(temp, "fixtures", name), fromReference);
  }
  writeFileSync(join(temp, "fixtures", generatedManifestName), waveManifest);
  const bundle = join(temp, "outreach.mjs");
  await build({ entryPoints: [join(root, "src/outreach/index.ts")], bundle: true, platform: "node", format: "esm", outfile: bundle });
  const core = await import(pathToFileURL(bundle));
  const text = name => readFileSync(join(fixtures, name), "utf8");
  const manifest = core.parseManifest(manifestName, text(manifestName));
  const manifests = [manifest, core.parseManifest(generatedManifestName, waveManifest)];
  const secret = "parity-fixture-key";
  const imported = core.importManifest(manifests, { secret });
  const prospects = core.importProspects(text("prospects.csv"), {
    secret, campaign: "dec-k12", sent: "2026-12-08", pages: ["/njsig-deductible", "/cyber-jif-deductible"],
  });
  // DictWriter fills absent fields when multiple manifest schemas share the output CSV.
  const columns = [...new Set(imported.rows.flatMap(row => Object.keys(row)))];
  const manifestRows = imported.rows.map(row => Object.fromEntries(columns.map(k => [k, row[k] ?? ""])));
  const imports = { manifestMap: imported.outreach, manifestRows, prospectMap: prospects.outreach, prospectRows: prospects.rows };
  const fixtureMap = JSON.parse(text("outreach.json"));
  const fixtureEvents = text("visits.jsonl").trim().split("\n").map(line => JSON.parse(line));
  const map = { ...fixtureMap, ...imported.outreach, ...generatedOutreach };
  const events = generateEvents(map);
  const input = JSON.stringify({ outreach: generatedOutreach, events, dimensions });
  const reference = JSON.parse(execFileSync("python3", ["-c", python, manifestName], {
    cwd: temp, input, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, PYTHONHASHSEED: "0" },
  }));

  deepStrictEqual(imports, reference.imports, "CSV imports and token maps");
  const cases = {
    fixtures: summarize(core, core.Book.load(fixtureMap, [manifest]), fixtureEvents),
    generated: summarize(core, core.Book.load(map, manifests), events),
    assumePlannedSent: summarize(core, core.Book.load(map, manifests, { assumePlannedSent: true }), events),
  };
  for (const [name, result] of Object.entries(cases)) {
    const expected = canonicalSummary(reference[name]);
    const actual = canonicalSummary(result);
    for (const key of Object.keys(actual)) deepStrictEqual(actual[key], expected[key], name + " " + key);
  }
  console.log("0 differences against " + ref.slice(0, 12) + " (imports and three attribution cases, "
    + fixtureEvents.length + " fixture events and " + events.length + " generated events)");
  if (process.argv.includes("--benchmark")) benchmark(core, map, manifests);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
