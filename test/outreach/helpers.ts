import { readFileSync } from "node:fs";
import { Book, parseManifest } from "../../src/outreach/index.js";
import type { ArmSegments, BookOptions, OutreachEvent, OutreachMap } from "../../src/outreach/index.js";

/** The outreach settings of the fixture sender (its arms, campaign pages, own domains, home region). */
export const ARM_SEGMENTS: ArmSegments = [["K12", "school"], ["TOWN", "town"], ["SMB", "business"], ["PARTNER", "business"]];
export const OWN_DOMAINS = ["ourco.example", "ourco-mail.example", "ourco-tech.example"];
export const STAFF_HOST = "team.ourco.example";
export const BOOK_OPTIONS: BookOptions = {
  armSegments: ARM_SEGMENTS,
  campaignPages: ["/k12-offer", "/towns-offer", "/contacted", "/scan", "/packages", "/procurement"],
  ownDomains: OWN_DOMAINS,
  homeRegion: { regions: ["NJ", "NEW JERSEY"], country: "US", label: "New Jersey" },
  k12Networks: ["EduNet"],
  staffHosts: [STAFF_HOST],
};

export const manifestName = "2026-12-09-wave1-fixture-manifest.csv";
export const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
export const manifest = () => parseManifest(manifestName, fixture(manifestName));
export const book = (outreach: OutreachMap = {}, assumePlannedSent = false) =>
  Book.load(outreach, [manifest()], { ...BOOK_OPTIONS, assumePlannedSent });
export const byOrg = (b: Book, org: string) => b.prospects.find(p => p.org === org)!;
export const at = (day: number, hh: number, mm = 0, ss = 0) => new Date(Date.UTC(2026, 11, day, hh, mm, ss));
export const ev = (t: Date, fields: Partial<OutreachEvent> = {}): OutreachEvent => ({
  ts: t.toISOString().replace(".000Z", "Z"), k: "view", c: "US", h: "ourco.example", bot: false, ...fields,
});

/** Link minting for the fixture manifest: the sender's site, landing page and segment per arm. */
export const LINK_OPTIONS = {
  secret: "t", base: "https://ourco.example", armSegments: ARM_SEGMENTS, ownDomains: OWN_DOMAINS,
  armPages: [["K12", "/k12-offer"], ["TOWN", "/towns-offer"]] as const,
};
