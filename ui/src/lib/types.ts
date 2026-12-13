/**
 * Response shapes the prototype reads from the Dossier admin API. Hand-written subsets of the
 * server types (src/server/outreach/views.ts, src/server/analytics/*, src/server/admin/inbox.ts);
 * fields the UI does not use are left out.
 */

export type Send = {
  id: number;
  campaign: string | null;
  arm: string | null;
  link_id: string | null;
  manifest: string;
  email: string | null;
  name: string | null;
  title: string | null;
  org: string | null;
  county: string | null;
  segment: string | null;
  sender: string | null;
  planned_at: string | null;
  sent_at: string | null;
  bounced: boolean;
  replied: boolean;
  reply_type: string;
  call_booked: boolean;
  notes: string | null;
  door1: boolean;
  door2: boolean;
  opted_out: boolean;
  excluded: boolean;
  stage: string | null;
  hook: string | null;
  external_id: string | null;
  /** Proposed (docs/design/v0.5-ui.md): deep link to the CRM record. */
  crm_url?: string | null;
  crm_notes?: unknown;
  replied_at?: string | null;
  next_step?: string | null;
  /** CRM value; normalize with waitingParty(). */
  waiting_on?: 'Us' | 'Prospect' | 'Nobody' | null;
  /** When the current waiting period started. */
  waiting_since?: string | null;
  next_step_updated_at?: string | null;
  waiting_period_at?: string | null;
  created_at?: string | null;
  waiting_task_epoch?: string | null;
};

export type SendAnalytics = {
  send_id: number;
  email: string | null;
  campaign: string | null;
  arm: string | null;
  link: string | null;
  visits: number;
  last_visit: string | null;
  engaged_seconds: number;
  lead_score: number;
  hot: boolean;
  checked_our_email: boolean;
  scanned_own_domain: boolean;
  link_opened: boolean;
  match_confidence: number | null;
  send_status: 'sent' | 'planned' | 'inferred' | string;
  sent_at_inferred: string | null;
};

export type ProspectRow = {
  pid: string;
  name: string | null;
  title: string | null;
  org: string | null;
  email: string | null;
  campaign: string | null;
  arm: string | null;
  confidence: number;
  reasons: string[];
  link_opened: boolean;
  sender_check: boolean;
  score: number;
  visits: number;
  days: number;
  views: number;
  engaged: number;
  conv: string[];
  first: string | null;
  last: string | null;
  last_text: string;
  hot: boolean;
  now: boolean;
};

export type ProspectsData = { prospects: ProspectRow[]; prospects_total: number; sends_total: number };

export type ProspectDetail = {
  pid: string;
  name: string | null;
  org: string | null;
  email: string | null;
  visits: Array<{
    sid: string;
    at: string;
    views: number;
    engaged: number;
    score: number;
    org: string | null;
    place: string | null;
    confidence: number;
    reasons: string[];
    link_opened: boolean;
    timeline: Array<{ at: string; text: string }>;
  }>;
};

export type CampaignRow = {
  key: string;
  sent: number;
  bounced: number;
  replied: number;
  door1: number;
  door2: number;
  calls_booked: number;
  opted_out: number;
  planned_unconfirmed: number;
  reply_rate: number;
  inferred_visited_prospects: number;
  inferred_visits: number;
  inferred_conversions: number;
  inferred_link_opens: number;
  inferred_sent: number;
  sender_checks: number;
  small_n: boolean;
};

export type CampaignsData = {
  totals: { sent: number; planned_unconfirmed: number; sender_checks: number; matched_prospects: number };
  rollups: Record<'arm' | 'sender' | 'sender_domain' | 'campaign' | 'segment', CampaignRow[]>;
  checks: Array<{ at: string; sid: string; pid: string | null; prospect: string | null; org: string | null; place: string | null; pages: string[] }>;
};

export type InboxItem = {
  key: string;
  kind: 'form' | 'chat';
  at: string;
  first_at: string;
  topic_label: string | null;
  subject: string | null;
  name: string | null;
  email: string | null;
  org: string | null;
  phone: string | null;
  preview: string;
  delivery: 'sent' | 'send_failed' | 'not_sent' | null;
  staff: boolean;
  page: string | null;
  host: string | null;
  network_org: string | null;
  place: string | null;
  messages: number;
  joined: boolean;
  new: boolean;
};
export type InboxData = { items: InboxItem[]; stats: { total: number; new_24h: number; not_emailed: number } };

export type Step =
  | { kind: 'page'; ts: string; path: string; label: string; seconds: number | null; scroll: number | null }
  | { kind: 'event'; ts: string; type: string; label: string; detail: string | null; conversion: boolean };

export type Story = {
  sid: string;
  vid: string;
  start: string;
  last: string;
  engaged: number | null;
  who: {
    tier?: string;
    tier_reason?: string;
    name: string | null;
    org: string | null;
    segment: string | null;
    segment_label: string | null;
    /** Organization outreach credits the visit to (a prospect we are working). */
    prospect?: string | null;
    place: string | null;
    device: string | null;
    returning: boolean;
  };
  source: { channel: string; source: string | null; label: string };
  steps: Step[];
  conversions: string[];
};
export type VisitsData = {
  truncated?: boolean;
  total: number;
  summary: { visits: number; people: number; median_engaged: number | null; pages_per_visit: number; converted: number };
  stories: Story[];
  offset: number;
};

export type Kpis = { visits: number; people: number; pageviews: number; median_engaged: number | null; bounce_rate: number; conversions: number; conversion_rate: number };

export type OverviewData = {
  kpis: Kpis;
  /** The same KPIs for the previous period (today: yesterday up to the same time); null when there is no fair comparison. */
  prev: Kpis | null;
  /** Chart series, index-aligned with the previous period. Today runs hourly to midnight; hours ahead are null. */
  series?: { hourly: boolean; keys: string[]; visits: Array<number | null>; conversions: Array<number | null>; prev: number[] | null };
  trend: Array<{ key: string; visits: number; pageviews: number; conversions: number }>;
  conversions: Array<{ type: string; label: string; visits: number }>;
  channels: Array<{ channel: string; visits: number; engaged_rate: number; bounce_rate: number; conversions: number; conversion_rate: number }>;
  insights: Array<{ score: number; bad: boolean; category: string; html: string; page?: string }>;
};

export type PageRow = {
  path: string;
  views: number;
  visits: number;
  entries: number;
  exits: number;
  exit_rate: number;
  median_engaged: number | null;
  reached_75: number;
  conversions_here: number;
  assisted: number;
};
export type ContentData = { pages: PageRow[] };

export type AcquisitionData = {
  channels: OverviewData['channels'];
  sources: Array<{ channel: string; source: string; visits: number; engaged_rate: number; conversions: number; conversion_rate: number }>;
};

export type QualityData = {
  population?:{total:number;included:number;tiers:Array<{key:string;label:string;visits:number;included:number;reasons?:Array<{reason:string;visits:number}>}>};
  vitals: Array<{ metric: string; p75: number | null; good: number; poor: number; samples: number; mobile?: number | null; mobile_samples?: number; desktop?: number | null; desktop_samples?: number }>;
  vitals_by_page: Array<{ path: string; lcp: number | null; inp?: number | null; loads: number }>;
  errors?: Array<{ message?: string; key?: string; count?: number; visits?: number; page?: string; path?: string }>;
  not_found?: Array<{ path?: string; key?: string; visits?: number; count?: number; internal?: number; referrers?: Array<{ key: string; visits: number }> }>;
};

export type Range = 'today' | '7d' | '30d' | '90d' | 'all';
