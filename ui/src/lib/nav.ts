/**
 * Navigation model shared by the shell and the Site view. One shell serves every preset: the preset and
 * the site's modules decide which destinations exist, never what the app looks like.
 *
 * Pure (no React, no DOM, no icons, no imports) so it can be tested directly.
 */

/** The dashboard flags navigation depends on (a subset of `DashboardConfig`). */
export type NavConfig = { preset: 'full' | 'analytics'; outreach: boolean; inbox: boolean };

/** Top-level destinations. Order is the bar order. */
export type AreaId = 'today' | 'outreach' | 'site' | 'inbox';

export const AREA_LABELS: Record<AreaId, string> = { today: 'Today', outreach: 'Outreach', site: 'Site', inbox: 'Inbox' };

/** The areas this dashboard shows. Today lists tasks; the analytics preset has none, so it has no Today. */
export function areas(config: NavConfig): AreaId[] {
  const out: AreaId[] = [];
  if (config.preset !== 'analytics') out.push('today');
  if (config.outreach) out.push('outreach');
  out.push('site');
  if (config.inbox) out.push('inbox');
  return out;
}

/** The area a route belongs to. The empty route opens the first area. */
export function activeArea(path: readonly string[], list: readonly AreaId[]): AreaId {
  const head = path[0];
  if (head === 'org' || head === 'person') return 'outreach';
  if (head === 'explore' || head === 'boards') return 'site';
  if (head && (list as readonly string[]).includes(head)) return head as AreaId;
  return list[0] ?? 'site';
}

export type SectionId = 'overview' | 'audience' | 'pages' | 'signals' | 'paths' | 'visits' | 'changes' | 'problems';
export type Section = { id: SectionId; label: string };

const S = {
  overview: { id: 'overview', label: 'Overview' },
  audience: { id: 'audience', label: 'Audience' },
  pages: { id: 'pages', label: 'Pages' },
  signals: { id: 'signals', label: 'Engagement' },
  paths: { id: 'paths', label: 'Paths' },
  visits: { id: 'visits', label: 'Visits' },
  changes: { id: 'changes', label: 'Changes' },
  problems: { id: 'problems', label: 'Problems' },
} as const satisfies Record<SectionId, Section>;

/** Site's sections, in tab order. The analytics preset adds Audience and Engagement. */
export function siteSections(preset: NavConfig['preset']): Section[] {
  return preset === 'analytics'
    ? [S.overview, S.audience, S.pages, S.signals, S.paths, S.visits, S.changes, S.problems]
    : [S.overview, S.pages, S.paths, S.changes, S.problems, S.visits];
}

/** At most this many items fit the phone bar, "More" included. */
export const BAR_MAX = 5;
/** Sections promoted to the phone bar when Site is the only area; the rest go to the More sheet. */
const PRIMARY: readonly SectionId[] = ['overview', 'pages', 'visits', 'problems'];

export type MoreItem = { kind: 'section'; id: SectionId; label: string } | { kind: 'board'; id: string; label: string };

/**
 * What the phone's bottom bar holds. With several areas it lists them (Site's sections stay in-page);
 * with Site alone a one-item bar is pointless, so Site's main sections take the bar and the rest go
 * behind "More".
 */
export type PhoneBar =
  | { kind: 'areas'; items: AreaId[] }
  | { kind: 'sections'; items: Section[]; more: MoreItem[] };

export function phoneBar(config: NavConfig, boards: ReadonlyArray<{ id: string; label: string }> = []): PhoneBar {
  const list = areas(config);
  if (list.length > 1) return { kind: 'areas', items: list };
  const all = siteSections(config.preset);
  const items = all.filter((s) => PRIMARY.includes(s.id)).slice(0, BAR_MAX - 1);
  const more: MoreItem[] = [
    ...all.filter((s) => !items.includes(s)).map((s) => ({ kind: 'section' as const, id: s.id, label: s.label })),
    ...boards.map((b) => ({ kind: 'board' as const, id: b.id, label: b.label })),
  ];
  // Nothing left over: the primaries fit on their own and need no More item.
  if (!more.length) return { kind: 'sections', items: all.slice(0, BAR_MAX), more: [] };
  return { kind: 'sections', items, more };
}

/** True when the phone bar carries Site's sections, so the in-page section tabs are hidden on phones. */
export function sectionsInBar(config: NavConfig): boolean {
  return areas(config).length === 1;
}

/**
 * The Site section a route shows (the empty route and unknown sections show the overview). A single page
 * belongs to Pages; boards and raw tables are reported as such.
 */
export function activeSection(path: readonly string[], preset: NavConfig['preset']): SectionId | 'board' | 'raw' {
  const [head, sec, board] = path;
  if (head === 'boards') return 'board';
  if (head !== 'site' && head !== 'explore') return 'overview';
  if (sec === 'page') return 'pages';
  if (sec === 'raw') return 'raw';
  if (sec === 'board' && board) return 'board';
  return siteSections(preset).find((s) => s.id === sec)?.id ?? 'overview';
}
