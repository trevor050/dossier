import { ChartNoAxesColumn, ChevronLeft, ChevronRight, Gauge, GitCommitHorizontal, ShieldCheck, TriangleAlert } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DailyBars } from '../components/DailyBars';
import { VisitDetail, visitMeta } from '../components/VisitDetail';
import { Empty, ErrorNote, ListSkeleton, Segmented, Skeleton, cx } from '../components/ui';
import { fixtureMode, useSiteBrand, useSiteVisits, useCompare, useSiteReport, useDeploys, useOverview, usePageDetail, type DeploysRaw } from '../lib/api';
import { TZ, ago, cleanLabel, day, dayTime, int, pageLabel, plural, secs } from '../lib/format';
import { patchQuery, useRoute } from '../lib/route';
import { useLinkCodes } from '../lib/data';
import {
  KEY_PAGES,
  MIN_COMPARE,
  MIN_VIEWS,
  OUTCOME_LABEL,
  QUICK_S,
  compareAround,
  keyLabel,
  pageKey,
  pagesFromFiles,
  paths,
  verdict,
  type Deploy,
  type Outcome,
  type PageStat,
  type PathRow,
  type Strip,
} from '../lib/site';
import type { Range, Story } from '../lib/types';
import { Explore } from './Explore';
import { boardRoute } from '../lib/board-route';
import { dashboard } from '../lib/dashboard';
import { Analytics, VisitorLog } from './Analytics';
import { SiteOverview } from './SiteOverview';
import { sectionsInBar, siteSections } from '../lib/nav';
import { sectionHref } from '../lib/site-href';
import { SECTION_ICONS } from '../components/nav-icons';

/** Metrics boards are an opt-in module: their code loads only when a board is opened. */
const Boards = lazy(() => import('./Boards'));


const OUTCOME_ORDER: Outcome[] = ['quick', 'read', 'untimed', 'onward', 'converted'];
/** Validated dataviz slots (see styles.css): losses magenta and yellow, progress blue, conversion aqua. */
const OUTCOME_FILL: Record<Outcome, string> = {
  quick: 'bg-viz-quick',
  read: 'bg-viz-read',
  untimed: 'hatch',
  onward: 'bg-viz-onward',
  converted: 'bg-viz-converted',
};

type Lens = 'all' | 'target';

function useSiteData(range: Range, lens: Lens, enabled: boolean) {
  const seg = lens === 'target' ? 'target' : undefined;
  const visits = useSiteReport(range, seg, enabled);
  const stats = visits.data?.pages ?? [];
  const strips = useMemo(() => new Map((visits.data?.strips ?? []).map((s) => [pageKey(s.path), s])), [visits.data]);
  return { visits, range, views: {length:stats.reduce((n,p)=>n+p.views,0)}, stats, strips, seg };

}

export function Site({ section, board }: { section: string | undefined; board?: string }) {
  const route = useRoute();
  const analytics = dashboard.preset === 'analytics';
  const sections = siteSections(dashboard.preset);
  // When Site is the only area, the phone's bottom bar carries these tabs (standalone app only).
  const tabsInBar = !__DOSSIER_EMBED__ && sectionsInBar(dashboard);
  const brand = useSiteBrand();
  const boards = brand.data?.boards ?? [];
  // A board link (or an old #/boards bookmark) mounts the boards module only once the site is known
  // to have boards; without any it falls back to the overview and calls no board endpoints.
  const boardView = section === 'board' ? boardRoute(board, { pending: brand.isPending, boards }) : 'fallback';
  const sec = section === 'page' ? 'page' : section === 'raw' ? 'raw' : boardView !== 'fallback' ? 'board' : (sections.find((s) => s.id === section)?.id ?? 'overview');
  const lens: Lens = !analytics && sec !== 'board' && dashboard.outreach && route.query.get('lens') === 'target' ? 'target' : 'all';
  const boardId = typeof boardView === 'object' ? boardView.id : undefined;
  // Overview answers "how was this week"; page scorecards need more visits, so they default to 90 days.
  const selectedRange = route.query.get('r') as Range | null;
  const chosen = selectedRange && ['today','7d','30d','90d','all'].includes(selectedRange) ? selectedRange : null;
  const fallback: Range = analytics ? dashboard.defaultRange : sec === 'overview' ? '7d' : sec === 'board' ? '30d' : '90d';
  const range = chosen || fallback;
  const summary = sec === 'audience' || sec === 'signals' || sec === 'overview';
  const data = useSiteData(range, lens, sec !== 'board' && (!analytics || (!summary && sec !== 'visits' && sec !== 'raw')));
  const keep = (extra: Record<string, string> = {}) => {
    const q = new URLSearchParams(extra);
    if (chosen) q.set('r', chosen);
    if (lens !== 'all') q.set('lens', lens);
    const s = q.toString();
    return s ? `?${s}` : '';
  };

  const tabLink = (id: string) => sectionHref({ id, current: sec, query: route.query, analytics, lens });
  // Boards are one tab after the analytics sections; with several, an open board lists them in a row of its own.
  const boardTabs = sec === 'board' && boards.length > 1;
  return (
    <div className={analytics ? "analytics-site" : undefined}>
      <div className={cx('flex flex-wrap items-center justify-between gap-3 border-b border-rule', boardTabs ? 'mb-3' : 'mb-6')}>
        <TabStrip className={tabsInBar ? 'hidden md:block' : undefined} label="Site" current={`${sec}:${boards.length}`}>
          {sections.map((s) => {
            const cur = sec === s.id || (sec === 'page' && s.id === 'pages');
            const Icon = SECTION_ICONS[s.id];
            return (
              <a
                key={s.id}
                href={tabLink(s.id)}
                aria-current={cur ? 'page' : undefined}
                className={cx(
                  'relative flex h-9 items-center gap-1.5 px-2 text-sm whitespace-nowrap transition-colors duration-[var(--dur-micro)] sm:px-2.5',
                  cur ? 'font-medium text-ink' : 'text-muted hover:text-ink',
                )}
              >
                <Icon size={16} strokeWidth={1.5} aria-hidden className="hidden shrink-0 sm:block" />
                {s.label}
                {cur && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-ink" aria-hidden />}
              </a>
            );
          })}
          {boards[0] && (
            <>
              <span aria-hidden className="mx-1 my-2.5 w-px shrink-0 bg-rule-2" />
              <a
                key="boards"
                href={`#/site/board/${encodeURIComponent(boardId && boards.some((b) => b.id === boardId) ? boardId : boards[0].id)}${keep()}`}
                aria-current={sec === 'board' ? 'page' : undefined}
                className={cx(
                  'relative flex h-9 items-center gap-1.5 px-2 text-sm whitespace-nowrap transition-colors duration-[var(--dur-micro)] sm:px-2.5',
                  sec === 'board' ? 'font-medium text-ink' : 'text-muted hover:text-ink',
                )}
              >
                <Gauge size={16} strokeWidth={1.5} aria-hidden className="hidden shrink-0 sm:block" />
                {boards.length === 1 ? boards[0].label : 'Boards'}
                {sec === 'board' && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-ink" aria-hidden />}
              </a>
            </>
          )}
        </TabStrip>
        <div className="flex flex-wrap items-center gap-2">
          {!analytics && sec !== 'board' && dashboard.outreach && <Segmented<Lens>
            label="Who"
            value={lens}
            onChange={(v) => patchQuery({ lens: v === 'all' ? null : v })}
            options={[
              { value: 'all', label: 'Everyone' },
              { value: 'target', label: 'Target buyers' },
            ]}
          />}
          <Segmented<Range>
            label="Date range"
            value={range}
            onChange={(v) => patchQuery({ r: v === fallback ? null : v, bucket: null, offset: null })}
            options={[
              { value: 'today', label: 'Today' },
              { value: '7d', label: '7 days' },
              { value: '30d', label: '30 days' },
              { value: '90d', label: '90 days' },
              { value: 'all', label: 'All' },
            ]}
          />
        </div>
      </div>

      {boardTabs && (
        <TabStrip label="Boards" current={boardId ?? ''} className="mb-6">
          {boards.map((b) => {
            const cur = boardId === b.id;
            return (
              <a
                key={b.id}
                href={`#/site/board/${encodeURIComponent(b.id)}${keep()}`}
                aria-current={cur ? 'page' : undefined}
                className={cx(
                  'flex h-8 items-center rounded-[var(--radius-input)] px-2.5 text-sm whitespace-nowrap transition-colors duration-[var(--dur-micro)]',
                  cur ? 'bg-paper-2 font-medium text-ink' : 'text-muted hover:text-ink',
                )}
              >
                {b.label}
              </a>
            );
          })}
        </TabStrip>
      )}

      {lens === 'target' && data.visits.data && <TargetNote n={data.visits.data.total} />}

      {sec === 'board' ? (
        boardId ? (
          <Suspense fallback={<ListSkeleton rows={6} />}>
            <Boards id={boardId} range={range} />
          </Suspense>
        ) : (
          <ListSkeleton rows={6} />
        )
      ) : sec === 'raw' ? (
        <Explore section={route.query.get('t') ?? 'sources'} embedded siteRange={range} />
      ) : analytics && (sec === 'overview' || sec === 'audience' || sec === 'signals') ? (
        <Analytics section={sec} range={range} key={sec + range} />
      ) : analytics && sec === 'visits' ? (
        <VisitorLog range={range} key={route.query.toString()} />
      ) : sec === 'overview' ? (
        <SiteOverview range={range} seg={data.seg} keep={keep} />
      ) : data.visits.error ? (
        <ErrorNote error={data.visits.error} retry={() => void data.visits.refetch()} />
      ) : data.visits.isPending ? (
        <ListSkeleton rows={6} />
      ) : sec === 'pages' ? (
        <Pages data={data} keep={keep} />
      ) : sec === 'page' ? (
        <PageView data={data} range={range} pageKeyParam={route.query.get('p') ?? '/'} keep={keep} />
      ) : sec === 'paths' ? (
        <Paths data={data} />
      ) : sec === 'changes' ? (
        <Changes data={data} range={range} />
      ) : sec === 'problems' ? (
        <Problems data={data} keep={keep} />
      ) : (
        <Visits data={data} />
      )}
      {sec !== 'raw' && sec !== 'board' && (!analytics || sec === 'problems') && (
        <p className="mt-12 text-sm text-muted">
          <a className="link" href={`#/site/raw${keep()}`}>
            Raw tables
          </a>{' '}
          (sources, pages, speed).
        </p>
      )}
    </div>
  );
}

/**
 * A row of tabs (Site's sections, or the boards) that scrolls sideways when the tabs outgrow it (many
 * boards, narrow screens). Faded edges show there is more; on mouse devices arrow buttons page through it. The
 * current tab is kept in view by scrolling the strip itself, never the page (an embed's host included).
 */
function TabStrip({ children, label, current, className }: { children: ReactNode; label: string; current: string; className?: string }) {
  const nav = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = nav.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((e) => (e.left === left && e.right === right ? e : { left, right }));
  }, []);
  useEffect(() => {
    const el = nav.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);
  useEffect(() => {
    const el = nav.current;
    const tab = el?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!el || !tab) return measure();
    const pad = 40;
    if (tab.offsetLeft - pad < el.scrollLeft) el.scrollLeft = Math.max(0, tab.offsetLeft - pad);
    else if (tab.offsetLeft + tab.offsetWidth + pad > el.scrollLeft + el.clientWidth) el.scrollLeft = tab.offsetLeft + tab.offsetWidth + pad - el.clientWidth;
    measure();
  }, [current, measure]);
  const page = (dir: 1 | -1) => nav.current?.scrollBy({ left: dir * nav.current.clientWidth * 0.75, behavior: 'smooth' });
  const fade = 32;
  const mask = edges.left || edges.right
    ? `linear-gradient(to right, ${edges.left ? `transparent, #000 ${fade}px` : '#000'}, ${edges.right ? `#000 calc(100% - ${fade}px), transparent` : '#000'})`
    : undefined;
  const arrow = 'absolute top-1/2 z-10 hidden size-7 -translate-y-1/2 place-items-center rounded-full border border-rule bg-cotton text-muted shadow-[var(--shadow-input)] transition-colors hover:text-ink pointer-fine:grid';
  return (
    <div className={cx('relative max-w-full shrink-0', className)}>
      <nav
        ref={nav}
        aria-label={label}
        onScroll={measure}
        className="-mx-1 flex gap-1 overflow-x-auto px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
      >
        {children}
      </nav>
      {edges.left && (
        <button type="button" tabIndex={-1} aria-hidden onClick={() => page(-1)} className={cx(arrow, '-left-2')}>
          <ChevronLeft size={16} strokeWidth={1.75} />
        </button>
      )}
      {edges.right && (
        <button type="button" tabIndex={-1} aria-hidden onClick={() => page(1)} className={cx(arrow, '-right-2')}>
          <ChevronRight size={16} strokeWidth={1.75} />
        </button>
      )}
    </div>
  );
}

function TargetNote({ n }: { n: number }) {
  return n > 0 ? null : <p className="mb-5 text-sm text-muted">No target buyers in this range.</p>;
}

type Data = ReturnType<typeof useSiteData>;

// ---- Pages -------------------------------------------------------------------------------

function OutcomeLegend() {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted" aria-label="Legend">
      {OUTCOME_ORDER.map((o) => (
        <span key={o} className="flex items-center gap-1.5">
          <span className={cx('size-2.5 rounded-[2px]', OUTCOME_FILL[o])} />
          {OUTCOME_LABEL[o]}
        </span>
      ))}
    </div>
  );
}

function OutcomeBar({ p, className }: { p: PageStat; className?: string }) {
  return (
    <div className={cx('flex h-2 w-full gap-[2px] overflow-hidden rounded-full', className)} role="img" aria-label={OUTCOME_ORDER.map((o) => `${OUTCOME_LABEL[o]}: ${p.outcomes[o]}`).join(', ')}>
      {OUTCOME_ORDER.filter((o) => p.outcomes[o] > 0).map((o) => (
        <span key={o} title={`${OUTCOME_LABEL[o]}: ${p.outcomes[o]} of ${p.views}`} className={OUTCOME_FILL[o]} style={{ flex: p.outcomes[o] }} />
      ))}
    </div>
  );
}

function Pages({ data, keep }: { data: Data; keep: (x?: Record<string, string>) => string }) {
  const byKey = new Map(data.stats.map((s) => [s.key, s]));
  // Even a single view can be the visit that matters on a small site.
  const allPages = dashboard.preset === 'analytics';
  const key = allPages ? [...data.stats].sort((a, b) => b.views - a.views)
    : KEY_PAGES.map((k) => byKey.get(k.key) ?? emptyStat(k.key)).filter(Boolean);
  const others = allPages ? [] : data.stats.filter((s) => !KEY_PAGES.some((k) => k.key === s.key) && s.views >= 3).sort((a, b) => b.views - a.views);
  const visits = data.visits.data!.total;
  const top = (data.visits.data?.problems ?? []).slice(0,3);
  if (visits === 0) return <Empty icon={ChartNoAxesColumn} title="No visits in this range.">Try a longer range{keep().includes('lens') ? ' or Everyone' : ''}.</Empty>;
  return (
    <div className="max-w-[980px]">
      <h1 className="sr-only">Pages</h1>
      {top.length > 0 && (
        <section aria-labelledby="start-h" className="mb-8">
          <h2 id="start-h" className="mb-2 font-medium">
            Start here
          </h2>
          <ol className="flex flex-col gap-2">
            {top.map((p) => {
              const body = (
                <>
                  <TriangleAlert size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-warn" />
                  <span className="min-w-0 flex-1">{p.title}</span>
                  <span className="num shrink-0 text-xs text-muted">
                    {p.affected} {p.unit}
                  </span>
                  {p.href && <ChevronRight size={16} strokeWidth={1.5} aria-hidden className="shrink-0 text-muted" />}
                </>
              );
              const cls = 'flex items-center gap-3 rounded-[var(--radius-card)] border border-rule bg-cotton px-3.5 py-2.5 text-sm transition-[border-color] duration-[var(--dur-micro)]';
              return (
                <li key={p.id}>
                  {p.href ? (
                    <a className={cx(cls, 'hover:border-rule-2')} href={p.href.replace(/^#\/site\/page\?/, `#/site/page${keep()}${keep() ? '&' : '?'}`)}>
                      {body}
                    </a>
                  ) : (
                    <div className={cls}>{body}</div>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      <p className="mb-1 text-lg">
        <span className="num font-semibold">{int((data.visits.data?.total??0))}</span> likely-human visits, <span className="num font-semibold">{int(data.views.length)}</span> page views.
      </p>
      {(data.visits.data?.total??0) < visits && <p className="mb-1 text-sm text-warn">Based on the latest {int((data.visits.data?.total??0))} of {int(visits)} visits.</p>}
      <p className="mb-5 text-sm text-muted">Each bar splits a page's views by what happened next. Pages under {MIN_VIEWS} views show one mark per view and no verdict.</p>
      <OutcomeLegend />
      <ul className="mt-4 divide-y divide-rule border-y border-rule">
        {key.map((p) => (
          <ScoreRow key={p.key} p={p} strip={data.strips.get(p.key)} href={`#/site/page${keep({ p: p.key })}`} />
        ))}
      </ul>
      {others.length > 0 && (
        <details className="mt-8">
          <summary className="cursor-pointer text-sm text-muted hover:text-ink">Other pages ({others.length})</summary>
          <ul className="mt-2 divide-y divide-rule border-y border-rule">
            {others.map((p) => (
              <ScoreRow key={p.key} p={p} strip={data.strips.get(p.key)} href={`#/site/page${keep({ p: p.key })}`} />
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

/** One mark per view for small samples, so 1 of 2 never looks like half a page. */
function OutcomePips({ p }: { p: PageStat }) {
  const marks = OUTCOME_ORDER.flatMap((o) => Array.from({ length: p.outcomes[o] }, () => o));
  return (
    <span className="mt-1.5 flex gap-[3px]" role="img" aria-label={OUTCOME_ORDER.filter((o) => p.outcomes[o]).map((o) => `${OUTCOME_LABEL[o]}: ${p.outcomes[o]}`).join(', ')}>
      {marks.map((o, i) => (
        <span key={i} title={OUTCOME_LABEL[o]} className={cx('h-2.5 w-2.5 rounded-[2px]', OUTCOME_FILL[o])} />
      ))}
    </span>
  );
}

function emptyStat(key: string): PageStat {
  return { key, label: keyLabel(key), views: 0, visits: 0, entries: 0, outcomes: { quick: 0, read: 0, onward: 0, converted: 0, untimed: 0 }, medianSeconds: null, next: [], mobile: { views: 0, quick: 0 }, desktop: { views: 0, quick: 0 }, paths: [] };
}

function ScoreRow({ p, strip, href }: { p: PageStat; strip: Strip | undefined; href: string }) {
  return (
    <li>
      <a href={href} className="group grid grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-1.5 py-3.5 md:grid-cols-[11rem_minmax(0,1fr)_7.5rem]">
        <span className="min-w-0">
          <span className="block font-semibold group-hover:underline group-hover:decoration-rule-2 group-hover:underline-offset-3">{p.label}</span>
          <span className="num block text-xs text-muted">
            {p.views} views, {p.entries} entries
          </span>
        </span>
        <span className="col-span-2 min-w-0 md:col-span-1 md:row-start-1 md:col-start-2">
          {p.views >= MIN_VIEWS ? <OutcomeBar p={p} className="mt-1.5" /> : p.views > 0 ? <OutcomePips p={p} /> : <span className="mt-1 block h-2.5 rounded-[3px] bg-paper-2" />}
          <span className="mt-2 block text-sm text-ink-2">{p.views ? (p.verdict ?? verdict(p, strip)) : 'No views in this range.'}</span>
        </span>
        <span className="num col-start-2 row-start-1 text-right text-sm whitespace-nowrap text-muted md:col-start-3">{p.medianSeconds != null && p.views >= MIN_VIEWS ? `${secs(p.medianSeconds)} median` : ''}</span>
      </a>
    </li>
  );
}

// ---- Page detail -------------------------------------------------------------------------

function PageView({ data, range, pageKeyParam, keep }: { data: Data; range: Range; pageKeyParam: string; keep: (x?: Record<string, string>) => string }) {
  const p = data.stats.find((s) => s.key === pageKeyParam) ?? emptyStat(pageKeyParam);
  const strip = data.strips.get(pageKeyParam) ?? null;
  const mainPath = pageKeyParam.endsWith('/*') ? (p.paths[0]?.[0] ?? null) : pageKeyParam;
  const detail = usePageDetail(mainPath, range, data.seg, fixtureMode !== 'off');
  const details = fixtureMode === 'off' ? p : detail.data;
  const deploys = useDeploys();
  const touched = useMemo(() => buildDeploys(deploys.data).filter((d) => d.pages.includes(pageKeyParam) || d.pages.includes('site-wide')), [deploys.data, pageKeyParam]);
  const recent = touched[0];
  const compared = useCompare(recent?.at,30,data.seg,pageKeyParam);
  const cmp = compared.data?.comparisons[0] ?? null;


  return (
    <div>
      <a href={`#/site/pages${keep()}`} className="link text-sm text-muted">
        Pages
      </a>
      <h1 className="mt-1 text-xl font-semibold tracking-[-0.02em]">{p.label}</h1>
      <p className="mt-1 max-w-[70ch] text-md text-ink-2">{p.views ? (p.verdict ?? verdict(p, strip)) : 'No views in this range.'}</p>

      <div className="mt-6 grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="min-w-0">
          <h2 className="mb-3 font-medium">What happened after a view</h2>
          {p.views >= MIN_VIEWS ? <OutcomeBar p={p} className="h-2.5" /> : p.views > 0 ? <OutcomePips p={p} /> : null}
          <dl className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] gap-y-1.5 text-sm sm:max-w-md">
            {OUTCOME_ORDER.map((o) => (
              <div key={o} className="contents">
                <dt className="flex items-center gap-2 text-muted">
                  <span className={cx('size-2.5 rounded-[2px]', OUTCOME_FILL[o])} />
                  {OUTCOME_LABEL[o]}
                </dt>
                <dd className="num text-right">
                  {p.outcomes[o]}
                  <span className="text-muted"> of {p.views}</span>
                </dd>
              </div>
            ))}
          </dl>

          <h2 className="mt-10 mb-3 font-medium">What they read</h2>
          <Silhouette strip={strip} />

          <h2 className="mt-10 mb-3 font-medium">Visits that included this page</h2>
          <LazyStories range={range} seg={data.seg} filters={{page_group:pageKeyParam}} highlight={pageKeyParam} />
        </div>

        <aside className="flex min-w-0 flex-col gap-8 text-sm">
          {cmp && recent && (
            <div>
              <h2 className="mb-1 font-medium">Since the last change</h2>
              <p className="text-muted">
                {day(recent.at)}: {recent.title}
              </p>
              <p className={cx('mt-2', cmp.tone === 'better' ? 'text-good' : cmp.tone === 'worse' ? 'text-bad' : 'text-ink-2')}>{cmp.verdict}</p>
              <a href={`#/site/changes${keep({ d: recent.sha })}`} className="link mt-1 inline-block text-muted">
                Compare around other changes
              </a>
            </div>
          )}
          <div>
            <h2 className="mb-2 font-medium">Phone vs desktop</h2>
            <dl className="grid grid-cols-[1fr_auto] gap-y-1">
              <dt className="text-muted">Phones, left within {QUICK_S}s</dt>
              <dd className="num text-right">
                {p.mobile.quick} <span className="text-muted">of {p.mobile.views}</span>
              </dd>
              <dt className="text-muted">Desktop, left within {QUICK_S}s</dt>
              <dd className="num text-right">
                {p.desktop.quick} <span className="text-muted">of {p.desktop.views}</span>
              </dd>
            </dl>
          </div>
          <CountList title="Came from" rows={(details?.from ?? []).slice(0, 6).map((r) => [prettyFrom(r.key), r.visits])} loading={fixtureMode !== 'off' && detail.isPending && !!mainPath} />
          <CountList title="Went next" rows={p.next.slice(0, 6)} empty="Nobody went on from here." />
          <CountList title="Clicked" rows={(details?.clicks ?? []).slice(0, 6).map((c) => [cleanLabel(c.label).slice(0, 48), c.visits])} loading={fixtureMode !== 'off' && detail.isPending && !!mainPath} empty="No clicks recorded." unit="visits" />
          {p.paths.length > 1 && <CountList title="Pages in this group" rows={p.paths.slice(0, 8).map(([k, n]) => [pageLabel(k), n])} unit="views" />}
        </aside>
      </div>
    </div>
  );
}

/** "Email · email (entry)" -> "Email (landed here)"; "/packages" -> "Packages page". */
const prettyFrom = (k: string) => {
  if (k.startsWith('/')) return `${pageLabel(k)} page`;
  const entry = / \(entry\)$/.test(k);
  const parts = k.replace(/ \(entry\)$/, '').split(' · ');
  const uniq = parts.filter((p, i) => parts.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i);
  return `${uniq.join(': ')}${entry ? ' (landed here)' : ''}`;
};

function CountList({ title, rows, loading, empty = 'Nothing yet.', unit }: { title: string; rows: Array<[string, number]>; loading?: boolean; empty?: string; unit?: string }) {
  return (
    <div>
      <h2 className="mb-2 font-medium">{title}</h2>
      {loading ? (
        <Skeleton className="h-16 w-full" />
      ) : rows.length === 0 ? (
        <p className="text-muted">{empty}</p>
      ) : (
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
          {rows.map(([k, n]) => (
            <div key={k} className="contents">
              <dt className="truncate">{k}</dt>
              <dd className="num text-right text-muted">
                {unit ? plural(n, unit.replace(/s$/, '')) : n}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

/** The page's real sections top to bottom, shaded by how many views reached each one. */
function Silhouette({ strip }: { strip: Strip | null }) {
  if (!strip || strip.sections.length < 2) {
    return (
      <p className="max-w-[60ch] text-sm text-muted">
        {strip && strip.sections.length === 1
          ? `Only one section ("${strip.sections[0]!.label}") is reported for this page, so there is nothing to compare. The page needs a marker on each block.`
          : 'No section data for this page yet. Sections appear once the tracker reports them for this page.'}
      </p>
    );
  }
  const max = Math.max(1, ...strip.sections.map((s) => s.median_seconds ?? 0));
  const shade = strip.n >= 5;
  return (
    <div className="max-w-[560px]">
      <p className="mb-3 text-sm text-muted">
        {shade
          ? `From ${plural(strip.n, 'view')} with section data. Shade is the share that reached each section; the small bar is median time there.`
          : `Only ${plural(strip.n, 'view')} with section data so far, too few to shade. Sections in page order:`}
      </p>
      <ol className="flex flex-col gap-[3px]">
        {strip.sections.map((s) => {
          const reached = Math.round(s.seen_share * strip.n);
          return (
            <li key={s.key} className="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 overflow-hidden rounded-[4px] border border-rule px-3 py-2 text-sm">
              {shade && <span className="absolute inset-y-0 left-0 bg-accent-wash" style={{ width: `${Math.max(2, s.seen_share * 100)}%` }} aria-hidden />}
              <span className="relative min-w-0 truncate font-medium">{prettySection(s.label)}</span>
              <span className="num relative text-xs text-ink-2">
                {reached} of {strip.n}
                {s.median_seconds != null && (
                  <>
                    , {secs(s.median_seconds)}
                    <span className="ml-2 inline-block h-1.5 rounded-full bg-ink-2/60 align-middle" style={{ width: `${Math.max(2, ((s.median_seconds ?? 0) / max) * 48)}px` }} />
                  </>
                )}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const prettySection = (s: string) => {
  const t = s.replace(/[-_]+/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

// ---- Paths -------------------------------------------------------------------------------

function Paths({ data }: { data:Data }) {
  const p = data.visits.data?.paths ?? paths([]);
  return (
    <div className="grid max-w-[1100px] gap-x-12 gap-y-10 lg:grid-cols-2">
      <h1 className="sr-only">Paths</h1>
      <PathList title="Right before converting" total={p.convertingTotal} rows={p.converting} noun={p.convertingTotal === 1 ? 'converting visit' : 'converting visits'} data={data} accent />
      <PathList title="Right before leaving" total={p.leavingTotal} rows={p.leaving} noun={p.leavingTotal === 1 ? 'visit left without converting' : 'visits left without converting'} data={data} />
    </div>
  );
}

function PathList({ title, total, rows, noun, accent, data }: { title: string; total: number; rows: PathRow[]; noun: string; accent?: boolean; data:Data }) {
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const shown = all ? rows : rows.slice(0, 6);
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <section className="min-w-0">
      <h2 className="font-medium">{title}</h2>
      <p className="mb-3 text-sm text-muted">
        {int(total)} {noun}. Last pages, in order.
      </p>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">None in this range.</p>
      ) : (
        <ol className="divide-y divide-rule border-y border-rule">
          {shown.map((r) => {
            const id = r.steps.join('>') + r.end;
            return (
            <li key={id}>
              <button type="button" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)} className="grid w-full grid-cols-[minmax(0,1fr)_3.5rem] items-center gap-3 py-2.5 text-left hover:bg-paper-2/60">
              <span className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-sm">
                {r.steps.map((s, i) => (
                  <span key={i} className="flex items-center gap-1">
                    {i > 0 && <ChevronRight size={12} aria-hidden className="text-faint" />}
                    <span className="font-medium">{s}</span>
                  </span>
                ))}
                <ChevronRight size={12} aria-hidden className="text-faint" />
                <span className={cx(accent ? 'font-medium text-accent-2' : 'text-muted')}>{r.end}</span>
              </span>
              <span className="flex items-center justify-end gap-2">
                <span className={cx('h-1.5 rounded-full', accent ? 'bg-viz-conv' : 'bg-ink-2/50')} style={{ width: `${(r.count / max) * 28}px` }} aria-hidden />
                <span className="num text-sm">{r.count}</span>
              </span>
              </button>
              {open === id && (
                <div className="mb-3">
                  <LazyStories range={data.range} seg={data.seg} filters={{path_id:r.id}} />
                </div>
              )}
            </li>
            );
          })}
        </ol>
      )}
      {rows.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="mt-2 text-sm text-muted underline decoration-rule-2 underline-offset-3 hover:text-ink">
          {rows.length - shown.length} less common paths
        </button>
      )}
    </section>
  );
}

// ---- Changes -----------------------------------------------------------------------------

export function buildDeploys(raw: DeploysRaw | undefined): Deploy[] {
  if (!raw) return [];
  if (!raw.commits) return raw.deploys.filter((d)=>d.pages.length);
  const commits = [...raw.commits].sort((a, b) => a.at.localeCompare(b.at));
  const out: Deploy[] = [];
  const firstExact = raw.deploys.length ? Math.min(...raw.deploys.map((d) => Date.parse(d.at))) : Infinity;
  // Exact production deploys: everything merged since the previous deploy went live at this moment.
  const exact = [...raw.deploys].sort((a, b) => a.at.localeCompare(b.at));
  // The log starts mid-history: the first logged deploy only owns the day of commits before it.
  let prevAt = exact[0] ? Date.parse(exact[0].at) - 86_400_000 : -Infinity;
  for (const d of exact) {
    const shipped = commits.filter((c) => Date.parse(c.at) > prevAt && Date.parse(c.at) <= Date.parse(d.at));
    const pages = [...new Set(shipped.flatMap((c) => pagesFromFiles(c.files, c.title)))];
    const facing = shipped.filter((c) => pagesFromFiles(c.files, c.title).length);
    prevAt = Date.parse(d.at);
    if (!facing.length) continue;
    out.push({ at: d.at, sha: d.sha.slice(0, 7), title: facing[facing.length - 1]!.title, exact: true, count: facing.length, pages });
  }
  // Before the deploy log existed: one marker per day of visitor-facing main commits (deploy time approximate).
  const byDay = new Map<string, typeof commits>();
  for (const c of commits) {
    if (Date.parse(c.at) >= firstExact - 86_400_000 || !pagesFromFiles(c.files, c.title).length) continue;
    const k = c.at.slice(0, 10);
    byDay.set(k, [...(byDay.get(k) ?? []), c]);
  }
  for (const [, cs] of byDay) {
    const last = cs[cs.length - 1]!;
    out.push({ at: last.at, sha: last.sha.slice(0, 7), title: last.title, exact: false, count: cs.length, pages: [...new Set(cs.flatMap((c) => pagesFromFiles(c.files, c.title)))] });
  }
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

function Changes({ data, range }: { data: Data; range: Range }) {
  const route = useRoute();
  const deploys = useDeploys();
  const overview = useOverview(range, data.seg);
  const list = useMemo(() => buildDeploys(deploys.data), [deploys.data]);
  const selSha = route.query.get('d') ?? list[0]?.sha;
  const sel = list.find((d) => d.sha === selSha) ?? list[0];
  const [days, setDays] = useState(14);
  const named = sel ? sel.pages.filter((p) => p !== 'site-wide') : [];
  const shared = !!sel?.pages.includes('site-wide');
  const primaryKeys = named.length ? named : shared ? ['/'] : [];
  const otherKeys = shared ? KEY_PAGES.map((k) => k.key).filter((k) => !primaryKeys.includes(k)) : [];
  const compared = useCompare(sel?.at,days,data.seg);
  const comparisons=compared.data?.comparisons ?? (fixtureMode==='off'?[]:compareAround([],sel?Date.parse(sel.at):0,days,[...primaryKeys,...otherKeys]));
  const cmp=comparisons.filter((c)=>primaryKeys.includes(c.key));
  const others=comparisons.filter((c)=>otherKeys.includes(c.key));
  const markers = list.map((d) => ({ key: localDay(d.at), label: `Change: ${d.title}`, selected: d.sha === sel?.sha }));
  const trend = overview.data ? trimLeading(overview.data.trend, list.length ? localDay(list[list.length - 1]!.at) : null) : [];
  const anyVisits = trend.some((d) => d.visits > 0);

  return (
    <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_340px]">
      <div className="min-w-0">
        <h1 className="sr-only">Changes</h1>
        {anyVisits && range !== 'all' && (
          <>
            <DailyBars title="Visits per day with site changes" data={trend.map((d) => ({ key: d.key, value: d.visits, sub: d.conversions }))} markers={markers} subUnit="conversion" />
            <div className="mt-3 mb-8 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-bar" /> Visits
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-sm bg-viz-conv" /> Converted
              </span>
              <span className="flex items-center gap-1.5">
                <span className="h-2.5 w-px bg-ink-2" /> Site change (selected is solid)
              </span>
            </div>
          </>
        )}
        {deploys.isPending ? (
          <ListSkeleton rows={3} />
        ) : !sel ? (
          <Empty icon={GitCommitHorizontal} title={deploys.error ? 'Deploy history unavailable.' : 'No visitor-facing changes yet.'} />
        ) : (
          <>
            <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-0">
                <h2 className="font-medium">
                  {day(sel.at)}: {sel.title}
                </h2>
                <p className="text-sm text-muted">
                  {sel.exact ? 'Deployed' : 'Merged to main (deploy time approximate)'} {dayTime(sel.at)}
                  {sel.count > 1 ? `, ${sel.count} commits` : ''}. Touches {pagesText(sel.pages, 6)}.
                </p>
              </div>
              <Segmented<string>
                label="Window"
                value={String(days)}
                onChange={(v) => setDays(Number(v))}
                options={[
                  { value: '7', label: '7 days' },
                  { value: '14', label: '14 days' },
                  { value: '30', label: '30 days' },
                ]}
              />
            </div>
            <CompareList rows={cmp} />
            {others.length > 0 && (
              <details className="mt-4">
                <summary className="cursor-pointer text-sm text-muted hover:text-ink">Other pages under the shared code ({others.length})</summary>
                <div className="mt-2">
                  <CompareList rows={others} />
                </div>
              </details>
            )}
            <p className="mt-4 text-sm text-muted">
              Same number of days on each side ({cmp[0]?.days ?? days} here), cut at today. A verdict needs {MIN_COMPARE} visits on each side; at about five visitors a day, use the 30-day window.
            </p>
          </>
        )}
      </div>
      <aside className="min-w-0 text-sm">
        <h2 className="mb-2 font-medium">Visitor-facing changes</h2>
        {deploys.error && <p className="text-warn">Could not load deploy history.</p>}
        {!deploys.isPending && list.length === 0 && <p className="text-muted">None yet.</p>}
        <ol className="flex flex-col">
          {list.map((d) => (
            <li key={d.sha + d.at}>
              <a
                href={`#/site/changes?d=${d.sha}`}
                onClick={(e) => {
                  e.preventDefault();
                  patchQuery({ d: d.sha });
                }}
                aria-current={sel?.sha === d.sha ? 'true' : undefined}
                className={cx('-mx-2 grid grid-cols-[3.5rem_minmax(0,1fr)] gap-2 rounded-[var(--radius-input)] px-2 py-1.5', sel?.sha === d.sha ? 'bg-paper-2' : 'hover:bg-paper-2')}
              >
                <span className="num text-xs leading-5 text-muted">{day(d.at)}</span>
                <span className="min-w-0">
                  <span className="block truncate">{d.title}</span>
                  <span className="block truncate text-xs text-muted">
                    {d.exact ? 'Deployed' : 'Merged'}
                    {d.count > 1 ? `, ${d.count} commits` : ''}, {pagesText(d.pages, 3)}
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ol>
      </aside>
    </div>
  );
}

/** Rows, not a wide table: each page states its verdict, then before and after in visits. */
function CompareList({ rows }: { rows: ReturnType<typeof compareAround> }) {
  return (
    <ul className="divide-y divide-rule border-y border-rule">
      {rows.map((c) => (
        <li key={c.key} className="grid gap-x-6 gap-y-1 py-3 sm:grid-cols-[9rem_minmax(0,1fr)]">
          <span className="font-medium">{c.label}</span>
          <span className="min-w-0">
            <span className={cx('block text-sm', c.tone === 'better' ? 'text-good' : c.tone === 'worse' ? 'text-bad' : 'text-ink-2')}>{c.verdict}</span>
            <span className="mt-1 block text-xs text-muted tabular-nums">
              Visits {c.before.visits} before, {c.after.visits} after. Left within {QUICK_S}s {c.before.quickVisits} and {c.after.quickVisits}. Converted {c.before.converted} and {c.after.converted}.
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Drop empty days before the first visit, but never past the oldest change in view. */
const trimLeading = <T extends { key: string; visits: number }>(xs: T[], keepFrom: string | null) => {
  let i = xs.findIndex((x) => x.visits > 0);
  if (keepFrom) {
    const k = xs.findIndex((x) => x.key >= keepFrom);
    if (k >= 0 && k < i) i = k;
  }
  return i <= 0 ? xs : xs.slice(Math.max(0, i - 1));
};
const pagesText = (pages: string[], max = 4) => {
  const names = pages.map((p) => (p === 'site-wide' ? 'shared code' : keyLabel(p)));
  return names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', ');
};

const localDay = (iso: string) => new Date(iso).toLocaleDateString('en-CA', { timeZone: TZ });

// ---- Problems ----------------------------------------------------------------------------

function Problems({ data, keep }: { data: Data; keep: (x?: Record<string, string>) => string }) {
  const q = {data:data.visits.data?.quality,isPending:data.visits.isPending,error:data.visits.error,refetch:data.visits.refetch};
  const list = data.visits.data?.problems ?? [];
  const vitals = q.data?.vitals ?? [];
  const loads = Math.max(0, ...vitals.map((v) => v.samples));
  const strips = data.strips.size;
  return (
    <div className="grid max-w-[1100px] gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0">
        <h1 className="sr-only">Problems</h1>
        <p className="mb-4 text-sm text-muted">Ranked by how many visitors each one touched.</p>
        {q.isPending ? (
          <ListSkeleton rows={3} />
        ) : list.length === 0 ? (
          <Empty icon={ShieldCheck} title="Nothing broken that we can see." />
        ) : (
          <ol className="divide-y divide-rule border-y border-rule">
            {list.map((p) => (
              <li key={p.id} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3 py-3">
                <span className="leading-tight">
                  <span className="num block text-lg">{p.affected}</span>
                  <span className="block text-xs text-muted">{p.unit}</span>
                </span>
                <span className="min-w-0">
                  {p.href ? (
                    <a href={p.href.replace(/^#\/site\/page\?/, `#/site/page${keep()}${keep() ? '&' : '?'}`)} className="font-medium hover:underline">
                      {p.title}
                    </a>
                  ) : (
                    <span className="font-medium">{p.title}</span>
                  )}
                  <span className="block text-sm text-muted">{p.detail}</span>
                </span>
              </li>
            ))}
          </ol>
        )}
        {q.data?.population && <div className="mt-8 text-sm"><h2 className="mb-2 font-medium">Traffic quality</h2><p className="mb-2 text-muted">{q.data.population.included} of {q.data.population.total} non-bot visits included. Each excluded group lists why.</p><dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-y-1">{q.data.population.tiers.map((t)=><div key={t.key} className="contents"><dt>{t.label}</dt><dd className="num">{t.visits}</dd>{(t.reasons??[]).length>1&&t.reasons!.slice(0,4).map((r)=><div key={r.reason} className="contents text-muted"><dt className="pl-4">{r.reason}</dt><dd className="num">{r.visits}</dd></div>)}</div>)}</dl></div>}
        <dl className="mt-8 grid grid-cols-[minmax(0,1fr)_auto] gap-y-1.5 text-sm">
          <dt className="text-muted">Pages not found (404)</dt>
          <dd className="num text-right">{q.data?.not_found?.length ?? 0} seen</dd>
          <dt className="text-muted">Script errors</dt>
          <dd className="num text-right">{q.data?.errors?.length ?? 0} seen</dd>
        </dl>
      </div>
      <aside className="min-w-0 text-sm">
        <h2 className="mb-2 font-medium">What we cannot see yet</h2>
        <ul className="flex flex-col gap-2 text-ink-2">
          {loads < 20 && <li>Page speed: {plural(loads, 'page load')} measured. Speed numbers need about 20 per page.</li>}
          {strips < 4 && <li>Sections: only {plural(strips, 'page')} report{strips === 1 ? 's' : ''} section data, so most pages show no reading depth.</li>}
        </ul>
      </aside>
    </div>
  );
}

// ---- Visits ------------------------------------------------------------------------------

function Visits({data}:{data:Data}) {
  const route=useRoute();
  const sid=route.query.get('sid')??undefined;
  const [filter,setFilter]=useState<'all'|'deep'|'converted'>('all');
  const summary=data.visits.data?.summary;
  return <div className="max-w-[980px]">
    <h1 className="sr-only">Visits</h1>
    {sid?<a href="#/site/visits" className="link text-sm text-muted">Show all visits</a>:<Segmented label="Which visits" value={filter} onChange={setFilter} options={[
      {value:'all',label:'All',count:summary?.visits??0},
      {value:'deep',label:'Read more than one page or 30 s',count:summary?.deep??0},
      {value:'converted',label:'Converted',count:summary?.converted??0},
    ]}/>}
    <LazyStories key={`${sid??''}:${filter}`} range={sid?'all':data.range} seg={sid?undefined:data.seg} filters={{sid,mode:filter}} open={!!sid}/>
  </div>;
}
function LazyStories({range,seg,filters,highlight,open}:{range:Range;seg?:string;filters:{page_group?:string;path_id?:string;sid?:string;mode?:string};highlight?:string;open?:boolean}) {
  const [offset,setOffset]=useState(0);
  const query=useSiteVisits(range,seg,filters,offset);
  if(query.isPending)return <ListSkeleton/>;
  if(query.error)return <ErrorNote error={query.error} retry={()=>{void query.refetch();}}/>;
  return <div><StoryList stories={query.data.stories} highlight={highlight} open={open}/>
    <div className="mt-3 flex gap-4 text-sm">
      {offset>0&&<button className="link" onClick={()=>setOffset(Math.max(0,offset-40))}>Previous visits</button>}
      {offset+40<query.data.total&&<button className="link" onClick={()=>setOffset(offset+40)}>Next visits ({int(query.data.total)} total)</button>}
    </div>
  </div>;
}

/** One line per visit: when, the page trail, then who and how long. Expands to the steps. */
export function StoryList({ stories, highlight, open }: { stories: Story[]; highlight?: string; open?: boolean }) {
  const codes = useLinkCodes();
  if (!stories.length) return <p className="text-sm text-muted">No visits.</p>;
  return (
    <ul className="divide-y divide-rule border-y border-rule">
      {stories.map((s) => (
        <StoryLine key={s.sid} s={s} highlight={highlight} codes={codes} initial={!!open && stories.length === 1} />
      ))}
    </ul>
  );
}

function StoryLine({ s, highlight, codes, initial }: { s: Story; highlight?: string; codes: Map<string, string>; initial?: boolean }) {
  const [open, setOpen] = useState(!!initial);
  const pages = s.steps.filter((x) => x.kind === 'page') as Array<Extract<Story['steps'][number], { kind: 'page' }>>;
  const trail = pages.filter((p, i) => p.path !== pages[i - 1]?.path);
  return (
    <li>
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="grid w-full grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 py-2.5 text-left hover:bg-paper-2/60">
        <span className="num pt-0.5 text-xs text-muted" title={dayTime(s.start)}>
          {dashboard.preset === 'analytics' ? dayTime(s.start) : ago(s.start)}
        </span>
        <span className="min-w-0">
          <span className="flex min-w-0 flex-wrap items-center gap-x-1 text-sm">
            {trail.slice(0, 7).map((p, i) => (
              <span key={i} className="flex items-center gap-1">
                {i > 0 && <ChevronRight size={11} aria-hidden className="text-faint" />}
                <span className={cx(highlight ? (pageKey(p.path) === highlight ? 'font-semibold text-ink' : 'text-ink-2') : 'font-medium')}>{p.label || pageLabel(p.path)}</span>
                {p.seconds != null && <span className="num text-xs text-muted">{secs(p.seconds)}</span>}
              </span>
            ))}
            {trail.length > 7 && <span className="text-xs text-muted">+{trail.length - 7}</span>}
            {s.conversions.length > 0 && <span className="ml-1 font-medium text-accent-2">{s.conversions.join(', ')}</span>}
          </span>
          <span className={cx('mt-0.5 block text-xs text-muted', !open && 'truncate')}>{visitMeta(s, codes)}</span>
          {dashboard.preset === 'analytics' && s.who.tier_reason && (open || !['light','engaged','converted'].includes(s.who.tier || '')) &&
            <span className="mt-1 block text-xs text-ink-2">{s.who.tier_reason}</span>}
        </span>
      </button>
      {open && <VisitDetail story={s} meta={false} className="mb-3" />}
    </li>
  );
}
