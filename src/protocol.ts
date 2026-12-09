/** Wire format shared by the browser tracker and the collector. */

export type WireEvent = {
  type: string;
  ts: string;
  seq: number;
  data?: Record<string, unknown>;
};

/** Time spent on one section. `label` is the visible name (a heading's text) when it differs from the key. */
export type Dwell = { key: string; seconds: number; label?: string };

export type WireSummary = {
  /** Random id for this page load. Summaries are cumulative per page load. */
  pageview_id?: string;
  /** Increments with every summary sent for this page load; the highest wins. */
  seq?: number;
  /** When this page load started (ISO 8601). Orders pages within a session. */
  started_at?: string;
  session_seconds?: number;
  active_seconds?: number;
  idle_seconds?: number;
  interactions?: number;
  first_interaction_seconds?: number | null;
  /** Seconds each `[data-section]` / `section[id]` element was on screen while the visitor was active. */
  sections?: Dwell[];
  /** Legacy (0.1): app-reported overlay dwell. Still accepted. */
  overlays?: Dwell[];
  overlays_unique?: number;
  pages?: string[];
  max_scroll_pct?: number;
};

export type WireClient = {
  webdriver?: boolean;
  screen?: string;
  tz?: string;
  lang?: string;
};

export type CollectBody = {
  vid: string;
  sid: string;
  scid?: string;
  fpid?: string;
  ref_tag?: string;
  page?: string;
  referrer?: string;
  is_mobile?: boolean;
  orientation?: 'portrait' | 'landscape';
  events?: WireEvent[];
  summary?: WireSummary;
  client?: WireClient;
  /** Set by the tracker when the visitor opted out mid-session; the collector drops the request. */
  internal?: boolean;
  /**
   * The browser keeps no identifiers (`persist: 'none'`, or an untagged `persist: 'link'` visit).
   * The collector ignores `vid`, `sid`, `scid` and `fpid` and derives daily ids itself.
   */
  cookieless?: boolean;
  /**
   * `persist: 'link'` with a tag this browser has not kept yet. The collector stores the request
   * under `vid`/`sid` when the tag names a registered link, and as a cookieless visit otherwise,
   * and answers `200 {"link": true|false}` so the tracker knows whether to keep its ids.
   */
  link_pending?: boolean;
};

/** The collector's answer to a request with `link_pending`. */
export type CollectResponse = { link: boolean };

/** A chat line or pre-chat form from a widget (`POST ?kind=chat`), sent only with `chatCapture: true`. */
export type ChatBody = {
  vid: string;
  sid: string;
  cookieless?: boolean;
  link_pending?: boolean;
  pageview_id?: string;
  page?: string;
  ts?: string;
  event: 'click' | 'ready' | 'fail' | 'open' | 'close' | 'start' | 'message' | 'form';
  from?: 'visitor' | 'operator' | 'bot';
  thread?: string;
  text?: string;
  fields?: Record<string, string | number | boolean>;
};

export type ReplayBody = {
  vid: string;
  sid: string;
  chunk_seq?: number;
  events: unknown[];
};
