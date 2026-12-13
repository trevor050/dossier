import { ChartNoAxesColumn, ChevronDown, Inbox, ListTodo, Moon, ScanEye, Search, Send, Sun, UserRound } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { fixtureMode, useSiteBrand } from '../lib/api';
import { useGraph } from '../lib/data';
import { dashboard } from '../lib/dashboard';
import { clearLast, undoLast, useLocal } from '../lib/local';
import { STAGES, SITE_NAME } from '../lib/model';
import { useRoute } from '../lib/route';
import { Menu, cx } from './ui';

const NAV = [
  { id: 'today', label: 'Today', href: '#/', icon: ListTodo },
  { id: 'outreach', label: 'Outreach', href: '#/outreach', icon: Send },
  { id: 'site', label: 'Site', href: '#/site', icon: ChartNoAxesColumn },
  { id: 'inbox', label: 'Inbox', href: '#/inbox', icon: Inbox },
] as const;

export function Shell(props: { children: ReactNode; counts: Partial<Record<string, number>> }) {
  return dashboard.preset === 'analytics' ? <AnalyticsShell {...props} /> : <FullShell {...props} />;
}

function AnalyticsShell({ children }: { children: ReactNode }) {
  const route = useRoute();
  useEffect(() => {
    window.scrollTo({top:0});
  }, [route.path.join('/'), route.query.get('offset')]);
  const theme = useTheme();
  const brand = useSiteBrand();
  const [access, setAccess] = useState(false);
  const [demo, setDemo] = useState(false);
  useEffect(() => {
    if (fixtureMode !== 'off') return;
    fetch(`${location.pathname}?api=status`, { credentials: 'same-origin' })
      .then((r) => r.json()).then((status) => { setAccess(status.auth_via === 'access'); setDemo(status.demo === true); }).catch(() => {});
  }, []);
  const signOut = async () => {
    if (access) { location.href = '/cdn-cgi/access/logout'; return; }
    await fetch(`${location.pathname}?api=logout`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' });
    location.reload();
  };
  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-30 border-b border-rule bg-header backdrop-blur-xl">
        <div className="mx-auto flex h-14 max-w-[1200px] items-center gap-3 px-4 md:px-6">
          <a href="#/" aria-label="Dossier home" className="flex items-center gap-2 text-md font-semibold">
            {brand.data?.logo ? <img src={brand.data.logo} alt="" width={28} height={28} className="size-7 rounded-[7px] object-contain" /> : <span className="grid size-7 place-items-center rounded-[7px] bg-primary text-primary-ink"><ScanEye size={16} aria-hidden /></span>}
            Dossier
          </a>
          <span className="text-rule-2" aria-hidden>/</span>
          <span className="truncate text-sm text-muted">{brand.data?.name ?? SITE_NAME}</span>
          {(dashboard.outreach || dashboard.inbox) && <nav aria-label="Additional features" className="ml-2 flex gap-3 text-sm text-muted">{dashboard.outreach && <a href="#/outreach">Outreach</a>}{dashboard.inbox && <a href="#/inbox">Inbox</a>}</nav>}
          <div className="ml-auto flex items-center gap-3">
            <button type="button" onClick={() => theme.set(theme.effective === 'dark' ? 'light' : 'dark')} className="grid size-8 place-items-center text-muted" aria-label={theme.effective === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>{theme.effective === 'dark' ? <Sun size={16} /> : <Moon size={16} />}</button>
            {fixtureMode === 'off' && !demo && <button type="button" onClick={() => void signOut()} className="text-sm text-muted hover:text-ink">Sign out</button>}
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1200px] px-4 pt-6 pb-16 md:px-6 md:pt-8">{children}</main>
    </div>
  );
}

function FullShell({ children, counts }: { children: ReactNode; counts: Partial<Record<string, number>> }) {
  const route = useRoute();
  const local = useLocal();
  const [searching, setSearching] = useState(false);
  const theme = useTheme();
  const brand = useSiteBrand();
  const nav = NAV.filter((n) => (n.id !== 'today' || dashboard.preset !== 'analytics') && (n.id !== 'outreach' || dashboard.outreach) && (n.id !== 'inbox' || dashboard.inbox));
  const active = route.path[0] === 'org' || route.path[0] === 'person' ? 'outreach' : (route.path[0] ?? (dashboard.preset === 'analytics' ? 'site' : 'today'));

  useEffect(() => {
    if (!dashboard.outreach) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearching(true);
      }
      if (e.key === '/' && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        e.preventDefault();
        setSearching(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [route.path.join('/')]);

  return (
    <div className="min-h-dvh pb-[calc(64px+env(safe-area-inset-bottom))] md:pb-0">
      <header className="sticky top-0 z-30 border-b border-rule bg-header backdrop-blur-xl backdrop-saturate-150">
        <div className="mx-auto flex h-14 max-w-[1200px] items-center gap-3 px-4 md:gap-5 md:px-6">
          <a href="#/" aria-label="Dossier home" className="flex shrink-0 items-center gap-2 rounded-[var(--radius-input)] py-1 pr-1">
            {brand.data?.logo ? (
              <img src={brand.data.logo} alt="" width={28} height={28} className="size-7 rounded-[7px] object-contain" />
            ) : (
              <span className="grid size-7 place-items-center rounded-[7px] bg-primary text-primary-ink shadow-[var(--shadow-seg)]">
                <ScanEye size={16} strokeWidth={1.75} aria-hidden />
              </span>
            )}
            <span className="text-md font-semibold tracking-[-0.02em]">Dossier</span>
          </a>
          <span className="-mx-1 text-lg font-light text-rule-2" aria-hidden>
            /
          </span>
          <span className="max-w-[96px] truncate text-sm text-muted sm:max-w-none" title="Site">
            {brand.data?.name ?? SITE_NAME}
          </span>
          <nav aria-label="Main" className="ml-2 hidden items-center gap-0.5 md:flex">
            {nav.map((n) => (
              <a
                key={n.id}
                href={n.href}
                aria-current={active === n.id ? 'page' : undefined}
                className={cx(
                  'flex h-8 items-center gap-1.5 rounded-[var(--radius-input)] px-2.5 text-sm transition-[background-color,color] duration-[var(--dur-micro)]',
                  active === n.id ? 'bg-paper-2 font-medium text-ink shadow-[inset_0_0_0_1px_var(--color-rule)]' : 'text-muted hover:bg-paper-2/70 hover:text-ink',
                )}
              >
                <n.icon size={16} strokeWidth={1.5} aria-hidden className={active === n.id ? 'text-ink' : 'text-muted'} />
                {n.label}
                {!!counts[n.id] && <span className={cx('num ml-0.5 rounded-full px-1.5 text-[11px] leading-[18px] font-medium', n.id === 'today' ? 'bg-accent-wash text-accent-2' : 'bg-paper-3 text-ink-2')}>{counts[n.id]}</span>}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            {fixtureMode !== 'off' && <span className="hidden text-xs text-warn sm:inline">Synthetic data</span>}
            {dashboard.outreach && <button
              type="button"
              onClick={() => setSearching(true)}
              className="flex h-8 items-center gap-2 rounded-[var(--radius-input)] border border-rule bg-cotton px-2.5 text-sm text-muted shadow-[0_1px_1px_rgb(0_0_0/0.03)] transition-[border-color,color] duration-[var(--dur-micro)] hover:border-rule-2 hover:text-ink md:w-60"
              aria-label="Search organizations and people"
            >
              <Search size={15} strokeWidth={1.5} aria-hidden />
              <span className="hidden md:inline">Find an org or person</span>
              <kbd className="ml-auto hidden rounded border border-rule bg-paper-2 px-1.5 font-sans text-[11px] leading-4 text-muted md:inline">⌘K</kbd>
            </button>}
            <button
              type="button"
              onClick={() => theme.set(theme.effective === 'dark' ? 'light' : 'dark')}
              className="grid size-8 place-items-center rounded-[var(--radius-input)] text-muted transition-[background-color,color] duration-[var(--dur-micro)] hover:bg-paper-2 hover:text-ink"
              aria-label={theme.effective === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              title={theme.effective === 'dark' ? 'Light mode' : 'Dark mode'}
            >
              {theme.effective === 'dark' ? <Sun size={16} strokeWidth={1.5} aria-hidden /> : <Moon size={16} strokeWidth={1.5} aria-hidden />}
            </button>
            <Menu
              trigger={
                <button type="button" className="flex h-8 items-center gap-1.5 rounded-full py-0.5 pr-2 pl-0.5 text-sm text-muted transition-colors hover:bg-paper-2 hover:text-ink" aria-label={local.name || local.me !== 'Unassigned' ? `Signed in as ${local.name ?? local.me}` : 'Account'}>
                  <span className="grid size-7 place-items-center rounded-full bg-paper-3 text-xs font-semibold text-ink-2 shadow-[inset_0_0_0_1px_var(--color-rule)]">
                    {initials(local.me) ?? <UserRound size={15} strokeWidth={1.5} aria-hidden />}
                  </span>
                  <ChevronDown size={14} strokeWidth={1.5} aria-hidden />
                </button>
              }
              header={local.name ? `Signed in as ${local.name}` : undefined}
              items={[
                { label: 'Light', checked: theme.choice === 'light', onSelect: () => theme.set('light') },
                { label: 'Dark', checked: theme.choice === 'dark', onSelect: () => theme.set('dark') },
                { label: 'Match system', checked: theme.choice === null, onSelect: () => theme.set(null) },
              ]}
            />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1200px] px-4 pt-6 pb-16 md:px-6 md:pt-8">{children}</main>

      <nav aria-label="Main" className="fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-header pb-[env(safe-area-inset-bottom)] backdrop-blur-xl backdrop-saturate-150 md:hidden">
        <div className="flex">
          {nav.map((n) => (
            <a
              key={n.id}
              href={n.href}
              aria-current={active === n.id ? 'page' : undefined}
              className={cx('relative flex h-16 flex-1 flex-col items-center justify-center gap-1 text-[11px] transition-colors duration-[var(--dur-micro)] active:scale-[0.97]', active === n.id ? 'font-medium text-ink' : 'text-muted')}
            >
              {active === n.id && <span className="absolute top-0 h-0.5 w-8 rounded-full bg-ink" aria-hidden />}
              <span className="relative">
                <n.icon size={22} strokeWidth={active === n.id ? 1.9 : 1.5} aria-hidden />
                {!!counts[n.id] && <span className="num absolute -top-1.5 -right-3 min-w-[18px] rounded-full bg-badge px-1 text-center text-[10px] leading-[18px] font-medium text-white ring-2 ring-paper">{counts[n.id]}</span>}
              </span>
              {n.label}
            </a>
          ))}
        </div>
      </nav>

      {searching && <SearchDialog onClose={() => setSearching(false)} />}
      <UndoBar />
    </div>
  );
}

function UndoBar() {
  const { last } = useLocal();
  const fresh = last && Date.now() - last.at < 6000;
  useEffect(() => {
    if (!last) return;
    const id = setTimeout(clearLast, Math.max(0, 6000 - (Date.now() - last.at)));
    return () => clearTimeout(id);
  }, [last]);
  if (!fresh) return null;
  return (
    <div role="status" className="fixed inset-x-4 bottom-[calc(76px+env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-md items-center gap-3 rounded-[var(--radius-card)] bg-primary px-4 py-2.5 text-sm text-primary-ink shadow-[var(--shadow-pop)] md:bottom-6">
      <span className="min-w-0 flex-1 truncate">{last.label}</span>
      <button type="button" onClick={undoLast} className="-my-1 rounded px-2 py-1 font-medium underline underline-offset-3">
        Undo
      </button>
    </div>
  );
}

const initials = (name: string) => (/^[A-Z]/.test(name) && name !== 'Unassigned' ? name.slice(0, 1) : null);

type ThemeChoice = 'light' | 'dark' | null;

function readThemeChoice(): ThemeChoice {
  const t = document.documentElement.dataset.theme;
  return t === 'light' || t === 'dark' ? t : null;
}

/** The chosen theme (null = match system) and the one actually showing, kept in sync with the OS setting. */
function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(readThemeChoice);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const set = (t: ThemeChoice) => {
    if (t) document.documentElement.dataset.theme = t;
    else delete document.documentElement.dataset.theme;
    try {
      if (t) localStorage.setItem('dossier.theme', t);
      else localStorage.removeItem('dossier.theme');
    } catch {
      /* storage blocked: the choice lasts for this page only */
    }
    setChoice(t);
  };
  return { choice, effective: choice ?? (systemDark ? 'dark' : 'light'), set } as const;
}

function SearchDialog({ onClose }: { onClose: () => void }) {
  const { graph } = useGraph();
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const results = useMemo(() => {
    if (!graph) return [];
    const needle = q.trim().toLowerCase();
    const orgs = [...graph.orgs.values()].map((o) => ({
      key: `o:${o.key}`,
      href: `#/org/${encodeURIComponent(o.key)}`,
      title: o.name,
      sub: `${o.people.length} ${o.people.length === 1 ? 'person' : 'people'}${o.stage >= 0 ? `, ${STAGES[o.stage]}` : ', not sent'}`,
      hay: `${o.name} ${o.county ?? ''} ${o.people.map((p) => `${p.name} ${p.email}`).join(' ')}`.toLowerCase(),
      heat: o.heat,
    }));
    const people = [...graph.people.values()]
      .filter((p) => p.name || p.email)
      .map((p) => ({
        key: `p:${p.key}`,
        href: `#/person/${encodeURIComponent(p.key)}`,
        title: p.name ?? p.email ?? '',
        sub: [p.title, p.org].filter(Boolean).join(', '),
        hay: `${p.name} ${p.email} ${p.title} ${p.org}`.toLowerCase(),
        heat: p.heat,
      }));
    const all = [...orgs, ...people];
    const hits = needle ? all.filter((r) => r.hay.includes(needle)) : orgs.sort((a, b) => b.heat - a.heat);
    return hits.slice(0, 12);
  }, [graph, q]);

  const go = (h: string) => {
    location.hash = h.slice(1);
    onClose();
  };

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
      className="mx-auto mt-[12vh] w-[min(560px,calc(100vw-32px))] rounded-[var(--radius-card)] border border-rule bg-cotton p-0 text-ink shadow-[var(--shadow-pop)] backdrop:bg-[var(--color-scrim)]"
    >
      <div className="flex items-center gap-2 border-b border-rule px-3">
        <Search size={16} aria-hidden className="text-muted" />
        <input
          autoFocus
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSel((s) => Math.min(results.length - 1, s + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            } else if (e.key === 'Enter' && results[sel]) go(results[sel]!.href);
          }}
          placeholder="Organization, person or email"
          aria-label="Search"
          name="q"
          autoComplete="off"
          className="h-12 flex-1 bg-transparent text-md outline-none placeholder:text-faint"
        />
        <kbd className="text-xs text-faint">esc</kbd>
      </div>
      <ul role="listbox" aria-label="Results" className="max-h-[50vh] overflow-y-auto p-1">
        {results.length === 0 && <li className="px-3 py-6 text-sm text-muted">{graph ? 'No organization or person matches.' : 'Loading…'}</li>}
        {results.map((r, i) => (
          <li key={r.key} role="option" aria-selected={i === sel}>
            <a
              href={r.href}
              onClick={(e) => {
                e.preventDefault();
                go(r.href);
              }}
              onPointerEnter={() => setSel(i)}
              className={cx('flex flex-col rounded px-3 py-2', i === sel && 'bg-paper-2')}
            >
              <span className="truncate text-sm font-medium">{r.title}</span>
              <span className="truncate text-xs text-muted">{r.sub}</span>
            </a>
          </li>
        ))}
      </ul>
    </dialog>
  );
}
