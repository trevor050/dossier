import { describe, expect, test } from "vitest";
import { Book, importManifest, inferSegment, orgPlaces, parseWhen, placeKey } from "../../src/outreach/index.js";
import { ARM_SEGMENTS, at, book, byOrg, ev, LINK_OPTIONS, manifest } from "./helpers.js";

describe("normalization and manifest loading", () => {
  test("places", () => {
    const cases = {
      "Calder Twp": ["calder"], "Thistle Public School District": ["thistle"],
      "Redfern Borough": ["redfern"], "Ivy Hills Regional SD": ["ivy hills"],
      "Township of Larkspur": ["larkspur"], "Dunford County Vocational Technical Schools": [],
      "Saltmarsh-Vantor Regional School District": ["saltmarsh", "vantor", "saltmarsh vantor"],
    };
    for (const [org, places] of Object.entries(cases)) expect(orgPlaces(org)).toEqual(new Set(places));
    expect(placeKey("Calder Township")).toBe("calder");
    expect(placeKey("Harbor Twp")).toBe("harbor");
  });

  test("segments and Eastern send times", () => {
    expect(inferSegment("K12-A-Offer", "x", ARM_SEGMENTS)).toBe("school");
    expect(inferSegment("TOWN-PILOT", "x", ARM_SEGMENTS)).toBe("town");
    expect(inferSegment("K12-A-Offer", "x")).toBe("business");
    expect(inferSegment("DIRECT-1A", "Whitcombe Township", ARM_SEGMENTS)).toBe("town");
    expect(inferSegment("DIRECT-1A", "Fernbrook School District")).toBe("school");
    expect(inferSegment("PARTNER-CHANNEL", "Some School CPA LLP", ARM_SEGMENTS)).toBe("business");
    expect(parseWhen("", "2026-12-09", "07:45")).toEqual(at(9, 12, 45));
    expect(parseWhen("2026-12-09T09:24:00-05:00", "2026-12-09", "07:45")).toEqual(at(9, 14, 24));
    expect(parseWhen("2026-12-09 09:30")).toEqual(at(9, 14, 30));
  });

  test("Eastern daylight time and DST transitions", () => {
    expect(parseWhen("", "2026-07-09", "07:45")?.toISOString()).toBe("2026-07-09T11:45:00.000Z");
    expect(parseWhen("2026-03-08 02:30")?.toISOString()).toBe("2026-03-08T07:30:00.000Z");
    expect(parseWhen("2026-11-01 01:30")?.toISOString()).toBe("2026-11-01T05:30:00.000Z");
    expect(parseWhen("2026-03-08 03:00")?.toISOString()).toBe("2026-03-08T07:00:00.000Z");
    expect(parseWhen("2026-02-30 09:00")).toBeNull();
  });

  test("manifest fields", () => {
    const b = book();
    expect(b.prospects).toHaveLength(12);
    const f = byOrg(b, "Fernbrook School District");
    expect(f.domains).toEqual(new Set(["fernbrook-sd.example", "fernbrookboe.example", "fernbrookpto.example"]));
    expect([f.segment, f.county, f.places, f.arm, f.senderDomain]).toEqual(["school", "Ashby", new Set(["fernbrook"]), "DIRECT-1A", "ourco.example"]);
    expect(f.sent).toEqual(at(9, 12, 45));
    expect(byOrg(b, "Harlow Twp").sent).toEqual(at(9, 14, 24));
    const q = byOrg(b, "Quill & Vale LLP");
    expect([q.segment, q.county, q.places]).toEqual(["business", "Glenrock", new Set(["halden"])]);
    expect(byOrg(b, "Ashgrove-Lindell Regional School District").places).toEqual(new Set(["ashgrove", "lindell", "ashgrove lindell"]));
    expect(byOrg(b, "Marrow Public Schools").bounced).toBe(true);
    expect(byOrg(b, "Penmoor School District")).toMatchObject({ replied: true, callBooked: true, replyType: "door2" });
    expect(f.pid).toMatch(/^m-[a-f0-9]{10}$/);
    expect(f.pid).toBe(book().prospects[0]?.pid);
  });

  test("loading accepts explicit manifest sources and defaults to an empty book", () => {
    expect(Book.load({}, [manifest()]).prospects).toHaveLength(12);
    expect(Book.load().prospects).toEqual([]);
  });
});

describe("matching and attribution", () => {
  test("own domain scan", () => {
    const b = book();
    const after = ev(at(9, 15), { k: "lookup", d: "portal.fernbrook-sd.example", n: "n1", norg: "Some ISP" });
    const m = b.match([after])[0]!;
    expect(m.prospect.org).toBe("Fernbrook School District");
    expect(m.confidence).toBeGreaterThanOrEqual(0.95);
    expect(m.reasons[0]).toContain("portal.fernbrook-sd.example was scanned");
    expect(b.match([ev(at(9, 15), { k: "scan", e: "domain_searched", d: "fernbrookpto.example", s: "x" })])[0]?.prospect.org).toBe(m.prospect.org);
    const before = b.match([ev(at(8, 15), { k: "lookup", d: "fernbrook-sd.example" })])[0]!;
    // The reference matcher still scores a pre-send scan (0.6, "before our email"). Dossier's
    // resolver never credits it: see test/outreach/rulings.test.ts (P1-2).
    expect(before.confidence).toBe(0.6);
    expect(before.reasons[0]).toContain("before our email");
    expect(b.match([{ ...after, d: "ourco.example" }])).toEqual([]);
  });

  test("network organization and lookup network organization", () => {
    const b = book();
    const view = ev(at(9, 16), { s: "a", p: "/", org: "Harlow Township" });
    const lookup = ev(at(9, 16), { k: "lookup", d: "other.example" });
    expect(b.match([view])[0]).toMatchObject({ prospect: { org: "Harlow Twp" }, confidence: 0.85 });
    expect(b.match([{ ...view, org: "Fernbrook Board of Education" }])[0]?.prospect.org).toBe("Fernbrook School District");
    expect(b.match([{ ...lookup, org: "Harlow Township" }])).toEqual([]);
    expect(b.match([{ ...lookup, norg: "Harlow Township" }])[0]?.prospect.org).toBe("Harlow Twp");
    expect(b.match([{ ...view, org: "Ashby County Library" }])).toEqual([]);
  });

  test("city signal and time window", () => {
    const b = book();
    const view = ev(at(10, 14), { p: "/contacted", s: "c", city: "Halden", rg: "NJ" });
    const m = b.match([view])[0]!;
    expect(m.prospect.org).toBe("Quill & Vale LLP");
    expect(m.confidence).toBeCloseTo(0.7, 2);
    expect(m.reasons[0]).toContain("viewed /contacted");
    expect(b.match([{ ...view, rg: "", p: "/about" }])[0]?.confidence).toBeLessThan(0.6);
    const shared = b.match([ev(at(9, 18), { p: "/k12-offer", s: "k", city: "Kestrel", rg: "NJ" })]);
    expect(shared).toHaveLength(2);
    expect(shared[0]?.reasons[0]).toContain("one of 2 prospects");
    expect(shared[0]?.confidence).toBeLessThan(0.6);
    for (const day of [8, 30]) expect(b.match([{ ...view, ts: at(day, 14).toISOString() }])).toEqual([]);
  });

  test("a shared K-12 network narrows by county and confirmed K-12 sends", () => {
    const b = book();
    const view = ev(at(9, 17), { p: "/k12-offer", s: "n", org: "EduNet Example" });
    const m = b.match([{ ...view, city: "Harlow", rg: "NJ" }]).find(m => m.prospect.org === "Fernbrook School District")!;
    expect(m.confidence).toBeLessThanOrEqual(0.3);
    expect(m.reasons[0]).toContain("EduNet (K-12 network) on campaign pages from Ashby County");
    expect(b.k12Hint([view])).toMatchObject({ county: null });
    expect(b.k12Hint([view])?.candidates).toHaveLength(7);
    expect(b.k12Hint([{ ...view, ts: at(13, 17).toISOString() }])).toBeNull();
    expect(b.match([view])).toEqual([]);
  });

  test("signals combine", () => {
    const m = book().match([ev(at(9, 16), { p: "/towns-offer", s: "a", org: "Harlow Township", city: "Harlow", rg: "NJ" })])[0]!;
    expect(m.confidence).toBeGreaterThan(0.85);
    expect(m.reasons).toHaveLength(2);
  });

  test("token becomes the pid and supplies direct evidence", () => {
    const b = book(importManifest([manifest()], LINK_OPTIONS).outreach);
    const f = byOrg(b, "Fernbrook School District");
    expect(f.pid).toBe(f.token);
    expect(b.match([ev(at(14, 14), { p: "/", q: `?o=${f.token}`, s: "t" })])[0]).toMatchObject({ prospect: { pid: f.pid }, confidence: 0.99 });
  });

  test("token beats shared town and proves the send for matching", () => {
    const b = book(importManifest([manifest()], LINK_OPTIONS).outreach);
    const borough = byOrg(b, "Kestrel Borough");
    const result = b.resolve(b.match([ev(at(14, 14), { p: "/towns-offer", q: `?o=${borough.token}`, s: "k", city: "Kestrel", rg: "NJ" })]));
    expect(result).toMatchObject({ status: "matched", prospect: { pid: borough.pid }, candidates: [{ confirmed_send: true }] });
  });

  test("one visit per unit and per-send rollup", () => {
    const b = book();
    const path = "/towns-offer";
    const events = [
      ev(at(9, 16), { p: path, s: "h1", n: "nh", org: "Harlow Township" }),
      ev(at(9, 16, 4), { k: "form", e: "submit", p: path, d: "assessment", s: "h1", n: "nh", org: "Harlow Township" }),
      ev(at(9, 16, 5), { k: "contact", e: "assessment", p: path, n: "nh" }),
      ev(at(10, 14), { p: "/contacted", s: "q1", city: "Halden", rg: "NJ" }),
      ev(at(9, 18), { p: "/k12-offer", s: "k1", city: "Kestrel", rg: "NJ" }),
      ev(at(9, 18), { p: "/", s: "bot", org: "Harlow Township", bot: true }),
    ];
    const result = b.attributeAll(events);
    const harlow = byOrg(b, "Harlow Twp");
    expect(Object.keys(result.by_prospect)).toEqual([harlow.pid, byOrg(b, "Quill & Vale LLP").pid]);
    expect(result.by_prospect[harlow.pid]).toMatchObject({ inferred_converted: true, inferred_visits: 1 });
    expect(result.ambiguous).toHaveLength(1);
    expect(result.ambiguous[0]?.candidates.map(c => c.label).sort()).toEqual(["Morgan Lee, Kestrel Borough", "Rowan Pike, Kestrel Township School District"]);
    const rows = b.rollup(result.by_prospect, "arm");
    expect(rows.find(r => r.arm === "TOWN-PILOT")).toMatchObject({ sent: 2, inferred_visited_prospects: 1, inferred_conversions: 1 });
    expect(rows.find(r => r.arm === "K12-A-Offer")).toMatchObject({ sent: 3, bounced: 1, planned_unconfirmed: 1 });
    expect(rows.find(r => r.arm === "K12-B-Signal")).toMatchObject({ replied: 1, calls_booked: 1, reply_rate: 0.333 });
    expect(rows.reduce((n, r) => n + r.inferred_visits, 0)).toBe(2);
    expect(Object.fromEntries(b.rollup(result.by_prospect, "sender_domain").map(r => [r.sender_domain, r.sent]))).toEqual({
      "ourco.example": 1, "ourco-tech.example": 4, "ourco-mail.example": 6,
    });
  });

  test("rollup column names distinguish ground truth and inference", () => {
    expect(Object.keys(book().rollup({})[0]!).sort()).toEqual([
      "arm", "sent", "bounced", "replied", "calls_booked", "reply_rate", "planned_unconfirmed",
      "inferred_visited_prospects", "inferred_visits", "inferred_conversions", "inferred_link_opens", "inferred_visit_rate",
    ].sort());
  });

  const plannedVisit = [ev(at(9, 18), { p: "/k12-offer", s: "t1", n: "nt", city: "Tarrow", rg: "NJ" })];
  test("unconfirmed send is capped and excluded from attribution and sent count", () => {
    const b = book();
    const p = byOrg(b, "Tarrow Borough School District");
    expect(p.confirmedSend).toBe(false);
    expect(p.sent).toBeNull();
    expect(p.planned).toEqual(at(9, 15, 15));
    const matches = b.match(plannedVisit);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ prospect: { pid: p.pid }, confirmed_send: false });
    expect(matches[0]?.confidence).toBeLessThanOrEqual(0.5);
    expect(matches[0]?.reasons[0]).toContain("send not confirmed");
    expect(b.resolve(matches).status).toBe("none");
    const result = b.attributeAll(plannedVisit);
    expect(result).toEqual({ by_prospect: {}, ambiguous: [] });
    expect(b.rollup(result.by_prospect).find(r => r.arm === "K12-A-Offer")).toMatchObject({
      sent: 3, planned_unconfirmed: 1, inferred_visits: 0,
    });
  });

  test("explicit assume-planned-sent option", () => {
    const b = book({}, true);
    const p = byOrg(b, "Tarrow Borough School District");
    expect(p.sent).toEqual(at(9, 15, 15));
    expect(b.attribute(plannedVisit)).toHaveProperty(p.pid);
    expect(b.rollup({}).find(r => r.arm === "K12-A-Offer")).toMatchObject({ sent: 4, planned_unconfirmed: 0 });
  });

  test("domain matching exposes an unconfirmed candidate without confirming it", () => {
    const b = book();
    expect(b.domainMatch("tarrowsd.example")).toHaveLength(1);
    expect(b.resolve(b.match([ev(at(9, 18), { k: "lookup", d: "tarrowsd.example" })]))).toMatchObject({
      status: "none", candidates: [{ confirmed_send: false, confidence: 0.5 }],
    });
  });

  test("two districts in one town on a shared K-12 network stay ambiguous even after a contact", () => {
    const b = book();
    const common = { p: "/k12-offer", s: "w1", n: "nw", org: "EduNet Example" };
    const events = [
      ev(at(9, 17), { ...common, city: "Wexley", rg: "NJ" }),
      ev(at(9, 17, 2), { ...common, k: "leave", ms: 90000, sc: 80 }),
      ev(at(9, 17, 2, 30), { ...common, k: "form", e: "submit" }),
      ev(at(9, 17, 3), { k: "contact", e: "assessment", p: common.p, n: common.n }),
    ];
    const res = b.resolve(b.match(events));
    expect(res.status).toBe("ambiguous");
    expect(res.candidates.map(m => m.prospect.org).sort()).toEqual(["Wexley Public Schools", "Wexley Valley Regional High School District"]);
    const result = b.attributeAll(events);
    expect(result.by_prospect).toEqual({});
    expect(result.ambiguous).toMatchObject([{ inferred_converted: true }]);
    expect(b.rollup(result.by_prospect).reduce((n, r) => n + r.inferred_visits + r.inferred_conversions, 0)).toBe(0);
  });

  test("towns column overrides name-derived places", () => {
    const b = book();
    const p = byOrg(b, "Ostry School District");
    expect(p.places).toEqual(new Set(["ostryville", "ostry plains"]));
    expect(byOrg(b, "Wexley Valley Regional High School District").places).toEqual(new Set(["wexley", "brannock"]));
    const view = ev(at(9, 18), { p: "/contacted", s: "o", city: "Ostry", rg: "NJ" });
    expect(b.match([view])).toEqual([]);
    expect(b.match([{ ...view, city: "Ostryville" }])[0]?.prospect.pid).toBe(p.pid);
  });

  test("token from two cities is a possible forward", () => {
    const b = book(importManifest([manifest()], LINK_OPTIONS).outreach);
    const f = byOrg(b, "Fernbrook School District");
    const first = ev(at(14, 14), { p: "/", q: `?o=${f.token}`, s: "a", n: "n1", city: "Fernbrook", rg: "NJ" });
    const second = ev(at(14, 16), { ...first, ts: at(14, 16).toISOString(), s: "b", n: "n2", city: "Boston", rg: "MA" });
    expect(b.attribute([first, second])[f.pid]).toMatchObject({
      link_opened: true, forwarded_suspect: true,
      forwarded_reasons: ["used from Boston, MA, US, outside New Jersey", "used from more than one network on the same day", "used from 2 cities (Boston, Fernbrook)"],
    });
    expect(b.forwardedSuspect(f, [first])).toEqual([]);
    expect(b.match([first])[0]?.reasons[0]).toContain("their link was opened");
  });
});
