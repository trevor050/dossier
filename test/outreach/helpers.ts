import { readFileSync } from "node:fs";
import { Book, parseManifest } from "../../src/outreach/index.js";
import type { OutreachEvent, OutreachMap } from "../../src/outreach/index.js";

export const manifestName = "2026-12-09-wave1-fixture-manifest.csv";
export const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
export const manifest = () => parseManifest(manifestName, fixture(manifestName));
export const book = (outreach: OutreachMap = {}, assumePlannedSent = false) =>
  Book.load(outreach, [manifest()], { assumePlannedSent });
export const byOrg = (b: Book, org: string) => b.prospects.find(p => p.org === org)!;
export const at = (day: number, hh: number, mm = 0, ss = 0) => new Date(Date.UTC(2026, 11, day, hh, mm, ss));
export const ev = (t: Date, fields: Partial<OutreachEvent> = {}): OutreachEvent => ({
  ts: t.toISOString().replace(".000Z", "Z"), k: "view", c: "US", h: "aeneastech.com", bot: false, ...fields,
});
