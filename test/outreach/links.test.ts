import { expect, test } from "vitest";
import {
  assignToken, Book, buildLink, importManifest, importProspects, makeToken, mapColumns,
  normalizeSegment, parseManifest, tokenOf,
} from "../../src/outreach/index.js";
import { at, byOrg, ev, fixture, manifest } from "./helpers.js";

test("deterministic and case insensitive", () => {
  const token = makeToken("k", "Jane.Doe@Example.org", "dec-k12");
  expect(token).toBe(makeToken("k", "  jane.doe@example.org ", "dec-k12"));
  expect(token).not.toBe(makeToken("k", "jane.doe@example.org", "jan-k12"));
  expect(token).not.toBe(makeToken("other", "jane.doe@example.org", "dec-k12"));
});

test("token format and parser", () => {
  for (let i = 0; i < 500; i++) {
    const token = makeToken("k", `user${i}@x.org`, "c");
    expect(token).toMatch(/^[0-9abcdefghjkmnpqrstvwxyz]{8}$/);
    expect(tokenOf(`?o=${token}`)).toBe(token);
  }
});

test("links with and without UTM", () => {
  const url = buildLink("https://aeneastech.com/", "njsig-deductible", "abcd2345", "dec k12");
  expect(url).toBe("https://aeneastech.com/njsig-deductible?o=abcd2345&utm_source=email&utm_medium=outreach&utm_campaign=dec+k12");
  expect(buildLink("https://aeneastech.com", "/", "abcd2345", "c", false)).toBe("https://aeneastech.com/?o=abcd2345");
  expect(tokenOf(new URL(url).search)).toBe("abcd2345");
});

test("flexible headers and segment aliases", () => {
  expect(normalizeSegment("K-12 district")).toBe("school");
  expect(normalizeSegment("Township")).toBe("town");
  expect(normalizeSegment("business")).toBe("business");
  expect(mapColumns(["Full Name", "Email Address", "Organization", "Job Title", "Type"])).toEqual({
    name: "Full Name", email: "Email Address", org: "Organization", title: "Job Title", segment: "Type",
  });
  const csv = '\uFEFFSend Order,Send Window ET,Contact Email,Organization,Towns,Notes\r\n1,07:45,x@x.example,Alpha School,"A; B","Line 1\r\nLine ""2"""\r\n';
  const m = parseManifest("2026-12-09-w.csv", csv);
  expect(m.rows[0]).toMatchObject({ send_order: "1", send_window_et: "07:45", contact_email: "x@x.example", org_name: "Alpha School", notes: 'Line 1\r\nLine "2"' });
  expect(Book.load({}, [m]).prospects[0]?.places).toEqual(new Set(["a", "b"]));
});

test("a claimed token stays with its owner and a collision advances the attempt", () => {
  const email = "me@x.org";
  const original = makeToken("k", email, "c");
  expect(assignToken("k", email, "c", { [original]: { email: "someone@else.org", campaign: "c" } }))
    .toEqual([makeToken("k", email, "c", 1), 1]);
  expect(assignToken("k", email, "c", { [original]: { email, campaign: "c" } })).toEqual([original, 0]);
});

test("prospect CSV passes extra columns through and merges idempotently", () => {
  const csv = fixture("prospects.csv");
  const outreach = { zzzzzzzz: { name: "Old Prospect", email: "old@x.org", campaign: "nov", sent: "2026-11-01" } };
  const opts = { secret: "test-secret", campaign: "dec-k12", pages: ["/njsig-deductible"], sent: "2026-12-08", outreach };
  const first = importProspects(csv, opts);
  expect(first.rows).toHaveLength(4);
  const jane = first.rows[0]!;
  expect(jane.Notes).toBe("met at NJASBO");
  expect(jane.link).toBe(`https://aeneastech.com/njsig-deductible?o=${jane.token}&utm_source=email&utm_medium=outreach&utm_campaign=dec-k12`);
  expect(first.rows[3]?.token).toBe("");
  expect(first.outreach.zzzzzzzz).toEqual(outreach.zzzzzzzz);
  expect(first.outreach[jane.token!]).toMatchObject({
    name: "Jane Doe", org: "Montclair Public Schools", segment: "school", campaign: "dec-k12", sent: "2026-12-08",
  });
  const second = importProspects(csv, { ...opts, outreach: first.outreach, sent: "2026-12-09" });
  expect(second.outreach).toEqual(first.outreach);
  expect(second.rows).toEqual(first.rows);
  expect(second.stats.unchanged).toBe(3);
});

test("per-page columns", () => {
  const [row] = importProspects(fixture("prospects.csv"), {
    secret: "test-secret", campaign: "c", sent: "2026-12-08", pages: ["/njsig-deductible", "/cyber-jif-deductible"], utm: false,
  }).rows;
  expect(row?.["link_njsig-deductible"]).toBe(row?.link);
  expect(row?.["link_cyber-jif-deductible"]).toBe(`https://aeneastech.com/cyber-jif-deductible?o=${row?.token}`);
});

test("manifest merge is idempotent and preserves confirmed and planned times", () => {
  const m = manifest();
  const { outreach, rows, stats } = importManifest([m], { secret: "t" });
  expect(Object.keys(outreach)).toHaveLength(12);
  const fern = Object.values(outreach).find(v => v.org === "Fernbrook School District");
  expect(fern).toMatchObject({
    arm: "SNIPER-1A", campaign: "SNIPER-1A", sender: "trosato@aeneastech.com", sent: "2026-12-09",
    sent_at: "2026-12-09T12:45:00Z", county: "Morris", cc: ["bsec@fernbrook-sd.example", "it@fernbrookboe.example"],
    domains: ["fernbrookpto.example"],
  });
  expect(Object.values(outreach).find(v => v.org === "Tarrow Borough School District")).toMatchObject({
    sent: "", sent_at: "", planned_at: "2026-12-09T15:15:00Z",
  });
  const links = Object.fromEntries(rows.map(r => [r.org_name, r.link]));
  expect(links["Kestrel Township School District"]).toMatch(/^https:\/\/aeneastech\.com\/njsig-deductible\?o=[0-9a-z]{8}$/);
  expect(links["Harlow Twp"]).toContain("/cyber-jif-deductible?o=");
  expect(links["Quill & Vale LLP"]).toMatch(/^https:\/\/aeneastech\.com\/\?o=/);
  expect(rows.find(r => r.org_name === "Penmoor Charter School")?.token).toBe("");
  expect(stats.new).toBe(12);
  expect(importManifest([m], { secret: "t", outreach })).toMatchObject({ outreach, stats: { unchanged: 12 } });
  const b = Book.load(outreach);
  const f = byOrg(b, "Fernbrook School District");
  expect(f).toMatchObject({ arm: "SNIPER-1A", sender: "trosato@aeneastech.com", sent: at(9, 12, 45), places: new Set(["fernbrook"]) });
  expect(f.domains.has("fernbrookpto.example")).toBe(true);
  expect(byOrg(b, "Tarrow Borough School District").confirmedSend).toBe(false);
  expect(byOrg(b, "Ostry School District").places).toEqual(new Set(["ostryville", "ostry plains"]));
});

test("two campaigns and tokens belong to one prospect with two sends", () => {
  const first = { email: "same@alpha.example", org: "Alpha School", arm: "A", campaign: "first", sent_at: "2026-12-09T12:00:00Z" };
  const b = Book.load({ aaaaaaaa: first, zzzzzzzz: { ...first, arm: "B", campaign: "second", sent_at: "2026-12-09T13:00:00Z" } });
  expect(b.prospects).toHaveLength(1);
  const p = b.prospects[0]!;
  expect(p.tokens).toEqual(["aaaaaaaa", "zzzzzzzz"]);
  expect(b.byToken.get("zzzzzzzz")).toBe(p);
  expect(p.sends.map(s => [s.token, s.arm, s.campaign])).toEqual([["aaaaaaaa", "A", "first"], ["zzzzzzzz", "B", "second"]]);
  const att = b.attribute([ev(at(9, 16), { s: "a", q: "?o=aaaaaaaa" }), ev(at(9, 16, 1), { s: "z", q: "?o=zzzzzzzz" })]);
  expect(att[p.pid]?.inferred_visits).toBe(2);
  expect(b.rollup(att).map(r => [r.arm, r.sent, r.inferred_visits, r.inferred_link_opens])).toEqual([["A", 1, 1, 1], ["B", 1, 1, 1]]);
  expect(b.rollup(att, "campaign").map(r => [r.campaign, r.inferred_visits])).toEqual([["first", 1], ["second", 1]]);
});

test("a manifest token attaches to its own send", () => {
  const m = parseManifest("2026-12-09-w.csv", "send_order,send_window_et,sender_mailbox,arm,org_name,county,contact_name,contact_email,sent_at\n1,07:45,t@aen.tech,NJSIG-A,Alpha School District,Morris,Al,al@alpha.example,2026-12-09 07:46\n");
  const b = Book.load({
    aaaaaaaa: { email: "al@alpha.example", arm: "NJSIG-A", campaign: "NJSIG-A", manifest: m.stem, sent_at: "2026-12-09T12:46:00Z" },
    bbbbbbbb: { email: "al@alpha.example", arm: "TOUCH2", campaign: "touch2", sent_at: "2026-12-14T14:00:00Z" },
  }, [m]);
  expect(b.prospects[0]?.sends.map(s => [s.arm, s.token])).toEqual([["NJSIG-A", "aaaaaaaa"], ["TOUCH2", "bbbbbbbb"]]);
  expect(b.rollup({}).map(r => r.sent)).toEqual([1, 1]);
  const att = b.attribute([ev(at(14, 15), { s: "v", org: "Alpha School District" })]);
  expect(b.rollup(att).map(r => r.inferred_visits)).toEqual([0, 1]);
});

test("use time of the token itself rather than start of the session", () => {
  const b = Book.load({ cccccccc: { email: "c@gamma.example", arm: "C", planned_at: "2026-12-09T15:00:00Z" } });
  const before = ev(at(9, 14, 59), { s: "c" });
  const after = ev(at(9, 15, 1), { s: "c" });
  const query = { q: "?o=cccccccc" };
  const matches = b.match([before, { ...after, ...query }]);
  expect(matches[0]?.confirmed_send).toBe(true);
  expect(b.resolve(matches).status).toBe("matched");
  expect(b.match([{ ...before, ...query }, after])[0]?.confirmed_send).toBe(false);
  const attribution = b.attribute([before, { ...after, ...query }]);
  expect(attribution.cccccccc?.inferred_visits).toBe(1);
  expect(b.rollup(attribution)[0]).toMatchObject({ sent: 0, planned_unconfirmed: 1, inferred_visits: 0 });
});
