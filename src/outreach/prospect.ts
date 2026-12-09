import { createHash } from "node:crypto";
import { domainOf, iso, orgCore, orgPlaces } from "./manifest.js";

export interface Send {
  /** Stored send id (Dossier). The reference loader leaves it unset. */
  id?: number;
  manifest: string;
  order: string;
  arm: string;
  campaign: string;
  sender: string;
  token: string | null;
  sent: Date | null;
  planned: Date | null;
  bounced: boolean;
  replied: boolean;
  call_booked: boolean;
  reply_type: string;
}

export class Prospect {
  readonly tokens: string[];
  name = "";
  title = "";
  org = "";
  county = "";
  arm = "";
  sender = "";
  campaign = "";
  segment = "business";
  places = new Set<string>();
  domains = new Set<string>();
  cc: string[] = [];
  listedTowns = new Set<string>();
  sends: Send[] = [];
  bounced = false;
  replied = false;
  callBooked = false;
  replyType = "";

  private cachedOrg?: { name: string; core: string; words: ReadonlySet<string> };
  private readonly emailId: string;

  constructor(readonly email = "", public token: string | null = null) {
    this.tokens = token ? [token] : [];
    this.emailId = "m-" + createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 10);
  }

  get orgKey() {
    if (this.cachedOrg?.name !== this.org) {
      const core = orgCore(this.org);
      this.cachedOrg = { name: this.org, core, words: new Set(core ? core.split(" ") : []) };
    }
    return this.cachedOrg;
  }

  get pid() {
    return this.token || this.emailId;
  }

  get sent() {
    return this.earliest("sent");
  }

  get planned() {
    return this.earliest("planned");
  }

  private earliest(field: "sent" | "planned"): Date | null {
    let earliest: Date | null = null;
    for (const s of this.sends) {
      const time = s[field];
      if (time && (!earliest || time < earliest)) earliest = time;
    }
    return earliest;
  }

  get confirmedSend() {
    return this.sends.some(s => s.sent !== null);
  }

  finishPlaces(): void {
    this.places = this.listedTowns.size ? new Set(this.listedTowns) : this.segment !== "business" ? orgPlaces(this.org) : new Set();
  }

  latestSend(): Send | null {
    let latest: Send | null = null;
    let time = -Infinity;
    for (const send of this.sends) {
      const t = (send.sent ?? send.planned)?.getTime() ?? -Infinity;
      if (!latest || t > time) {
        latest = send;
        time = t;
      }
    }
    return latest;
  }

  sendFor(token?: string, when = Infinity): Send | null {
    const own = token && this.sends.find(s => s.token === token);
    if (own) return own;
    let latest: Send | null = null;
    let before: Send | null = null;
    for (const s of this.sends) {
      if (!s.sent) continue;
      if (!latest || s.sent > latest.sent!) latest = s;
      if (s.sent.getTime() <= when && (!before || s.sent > before.sent!)) before = s;
    }
    return before ?? latest;
  }

  get senderDomain() {
    return domainOf(this.sender);
  }

  label(): string {
    return [this.name, this.org].filter(Boolean).join(", ") || this.email || this.pid;
  }

  toDict() {
    return {
      pid: this.pid, token: this.token, name: this.name, title: this.title, org: this.org, email: this.email,
      segment: this.segment, county: this.county, places: [...this.places].sort(), domains: [...this.domains].sort(),
      arm: this.arm, campaign: this.campaign || this.arm, sender: this.sender, sender_domain: this.senderDomain,
      sent: iso(this.sent), tokens: [...this.tokens], planned: iso(this.planned), confirmed_send: this.confirmedSend,
      bounced: this.bounced, replied: this.replied, reply_type: this.replyType, call_booked: this.callBooked,
    };
  }
}
