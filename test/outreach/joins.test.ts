import { expect, test } from "vitest";
import { Book, isStaff, joinServerEvents, staffNetworks, units } from "../../src/outreach/index.js";
import { at, book, ev, manifest, STAFF_HOST } from "./helpers.js";

const two = {
  aaaaaaaa: { email: "a@alpha.example", org: "Alpha School", arm: "A", sent_at: "2026-12-09T12:00:00Z" },
  bbbbbbbb: { email: "b@beta.example", org: "Beta School", arm: "B", sent_at: "2026-12-09T12:00:00Z" },
};
const e = (hh: number, mm: number, ss: number, fields: Parameters<typeof ev>[1]) => ev(at(9, hh, mm, ss), fields);

test("a contact joins only the submitting session", () => {
  const b = Book.load(two);
  const result = b.attributeAll([
    e(16, 0, 0, { s: "a", n: "shared", q: "?o=aaaaaaaa", p: "/contact" }),
    e(16, 0, 20, { k: "form", s: "a", n: "shared", e: "submit", p: "/contact" }),
    e(16, 0, 30, { k: "contact", n: "shared", p: "/contact", e: "assessment" }),
    e(16, 1, 0, { s: "b", n: "shared", q: "?o=bbbbbbbb" }),
  ]);
  expect(result.by_prospect).toMatchObject({ aaaaaaaa: { inferred_converted: true }, bbbbbbbb: { inferred_converted: false } });
});

test("server join anchor, fallback, time, page and network rules", () => {
  const contact = e(16, 10, 0, { k: "contact", n: "n1", p: "/contact" });
  const view = (h: number, m: number, s: string, p = "/contact", n = "n1") => e(h, m, 0, { s, p, n });
  const form = (m: number, sec: number, s: string) => e(16, m, sec, { k: "form", s, p: "/contact", n: "n1", e: "submit" });
  expect(joinServerEvents([view(16, 0, "old"), form(0, 5, "old"), view(16, 9, "new"), form(9, 50, "new"), contact]).slice(1))
    .toEqual([{ new: [contact] }, []]);
  expect(joinServerEvents([view(15, 50, "x"), view(16, 5, "y", "/packages"), contact])[1]).toEqual({ x: [contact] });
  expect(joinServerEvents([view(15, 30, "x"), view(16, 9, "w", "/contact", "n2"), view(16, 11, "later"), contact]).slice(1))
    .toEqual([{}, [contact]]);
  const bare = { ...contact, p: undefined };
  expect(joinServerEvents([view(16, 9, "x"), bare]).slice(1)).toEqual([{}, [bare]]);
  expect(joinServerEvents([form(9, 55, "x"), bare])[1]).toEqual({ x: [bare] });
  const lookup = { ...bare, k: "lookup", d: "alpha.example" };
  expect(joinServerEvents([
    e(16, 9, 59, { k: "scan", s: "scan", n: "n1", d: "ALPHA.example", e: "domain_searched" }),
    e(16, 9, 58, { s: "other", n: "n1", p: "/scan" }), lookup,
  ])[1]).toEqual({ scan: [lookup] });
});

test("a tokened session scanning another domain counts only for its token", () => {
  const b = Book.load(two);
  const events = [
    e(16, 0, 0, { s: "scan", n: "n", q: "?o=aaaaaaaa", p: "/scan" }),
    e(16, 0, 10, { k: "scan", s: "scan", n: "n", d: "beta.example", p: "/scan" }),
    e(16, 0, 11, { k: "lookup", n: "n", d: "beta.example" }),
  ];
  expect(b.match(events).map(m => m.prospect.pid)).toEqual(["aaaaaaaa", "bbbbbbbb"]);
  expect(Object.keys(b.attribute(events))).toEqual(["aaaaaaaa"]);
});

test("one shared-domain scan is one ambiguous unit", () => {
  const b = Book.load({
    cccccccc: { ...two.aaaaaaaa, email: "ba@gamma.example", name: "Casey BA", org: "Gamma SD" },
    dddddddd: { ...two.bbbbbbbb, email: "it@gamma.example", name: "Dana IT", org: "Gamma SD" },
  });
  const result = b.attributeAll([
    e(16, 0, 0, { s: "g", n: "n", p: "/scan" }),
    e(16, 0, 10, { k: "scan", s: "g", n: "n", d: "gamma.example" }),
    e(16, 0, 11, { k: "lookup", n: "n", d: "gamma.example" }),
  ]);
  expect(result.by_prospect).toEqual({});
  expect(result.ambiguous).toMatchObject([{ unit: "s:g", candidates: [{ label: "Casey BA, Gamma SD" }, { label: "Dana IT, Gamma SD" }] }]);
});

test("an unjoinable contact stays anonymous", () => {
  const visit = e(16, 1, 0, { s: "b", n: "shared", q: "?o=bbbbbbbb", p: "/" });
  const contact = e(16, 0, 30, { k: "contact", n: "shared", p: "/contact", e: "assessment" });
  expect(units([visit, contact])).toEqual([["s:b", [visit]], ["n:shared", [contact]]]);
  expect(Book.load(two).attribute([visit, contact])).toMatchObject({ bbbbbbbb: { inferred_converted: false } });
});

const lookup = e(16, 0, 6, { k: "lookup", d: "fernbrook-sd.example", o: "ok", n: "n1" });
const demo = e(15, 0, 0, { h: STAFF_HOST, s: "staff-tab", n: "n1", p: "/staff/analytics" });

test("a staff lookup is no evidence", () => {
  const b = book();
  expect(b.match([{ ...lookup, staff: true }])).toEqual([]);
  expect(b.match([lookup])).toHaveLength(1);
});

test("a staff lookup joins no session and is no unit", () => {
  const staff = { ...lookup, staff: true };
  const view = e(16, 0, 0, { s: "v", n: "n1", p: "/scan" });
  const scan = e(16, 0, 5, { k: "scan", s: "v", n: "n1", d: lookup.d, e: "domain_searched" });
  expect(joinServerEvents([view, scan, staff])).toEqual([{ v: [view, scan] }, {}, []]);
  expect(units([view, scan, staff])).toEqual([["s:v", [view, scan]]]);
  expect(book().attributeAll([staff])).toEqual({ by_prospect: {}, ambiguous: [] });
});

test("only networks that opened the staff site that UTC day count as staff", () => {
  const publicView = e(16, 0, 0, { s: "v", n: "n2" });
  const nets = staffNetworks([demo, publicView], [STAFF_HOST]);
  expect(nets.size).toBe(1);
  expect(isStaff(e(23, 59, 0, { n: "n1" }), nets)).toBe(true);
  expect(isStaff(e(1, 0, 0, { n: "n1" }), nets)).toBe(true);
  expect(isStaff(ev(at(10, 1), { n: "n1" }), nets)).toBe(false);
  expect(isStaff(publicView, nets)).toBe(false);
  expect(isStaff(e(16, 0, 0, { n: "n1" }))).toBe(false);
  expect(isStaff({ ...demo, ts: "2026-12-10T00:30:00+01:00" }, nets)).toBe(true);
});

test("a staff network never provides evidence, joins or visit units that day", () => {
  const b = book();
  const nets = staffNetworks([demo], [STAFF_HOST]);
  expect(b.match([lookup])).toHaveLength(1);
  expect(b.match([lookup], { staffNets: nets })).toEqual([]);
  expect(joinServerEvents([lookup], nets)).toEqual([{}, {}, []]);
  expect(units([lookup], nets)).toEqual([]);
  expect(b.attributeAll([demo, lookup])).toEqual({ by_prospect: {}, ambiguous: [] });
  expect(Object.keys(b.attribute([lookup]))).toHaveLength(1);
});

test("a skewed submit may join an existing session across midnight, with ties resolved by session id", () => {
  const contact = ev(at(10, 0, 0, 1), { k: "contact", n: "new-hash", p: "/contact/?from=email" });
  const start = ev(at(9, 23, 59, 59), { s: "a", n: "old-hash" });
  const submit = ev(at(10, 0, 0, 5), { k: "form", e: "submit", s: "a", n: "new-hash", p: "/contact" });
  const later = ev(at(10, 0, 0, 2), { k: "form", e: "submit", s: "late", n: "new-hash", p: "/contact" });
  const [, attached, orphans] = joinServerEvents([{ ...start, s: "z" }, { ...submit, s: "z" }, later, start, submit, contact]);
  expect(attached).toEqual({ a: [contact] });
  expect(orphans).toEqual([]);
});

test("units keep session encounter order for numeric session ids", () => {
  const events = [e(16, 0, 0, { s: "21" }), e(16, 0, 1, { s: "8" })];
  expect(units(events)).toEqual([["s:21", [events[0]]], ["s:8", [events[1]]]]);
});

test("custom staff hosts use UTC days and remain local to the caller's options", () => {
  const custom = { ...demo, h: "TEAM.EXAMPLE" };
  expect(Book.load({}, [manifest()], { staffHosts: ["team.example"] }).attribute([custom, lookup])).toEqual({});
  expect(Object.keys(book().attribute([custom, lookup]))).toHaveLength(1);
});
