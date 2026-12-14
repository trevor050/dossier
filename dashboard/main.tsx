import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import './styles.css';
import { ApiError, api, ago, post, setSite, setSiteOrigin, useNow, useRefresh } from './lib.js';
import { allowedView as moduleAllows } from './modules.js';
import { allStrips, allViews, viewFor, type RangeKey, type SiteInfo, type Status, type ViewContext } from './registry.js';
import { go, hv, link, useHash } from './state.js';
import { SEGMENT_LABELS, SegmentSelect } from './segments.js';
import { dashboard } from './config.js';
import { classicDestination } from './deep-links.js';
import './views/index.js';

/** Module tabs show only when the instance shows the module and it is on for the site (modules.ts). */
const allowedView = (id: string, site?: SiteInfo) => moduleAllows(id, dashboard, site);

function readPref<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(`dossier:${key}`);
    return v == null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}
function writePref(key: string, value: unknown) {
  try {
    localStorage.setItem(`dossier:${key}`, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const check = () =>
    api<Status>('status').then(setStatus, (e: Error) => setError(e.message));
  useEffect(() => void check(), []);

  if (error) return <Setup title="Can't reach the Dossier API" detail={error} />;
  if (!status) return null;
  const tokenAllowed = status.auth_modes.includes('token');
  if (!status.authed && !tokenAllowed) {
    return status.access_configured ? (
      <Setup title="Sign in through Cloudflare Access" detail="This dashboard only accepts Cloudflare Access sign-ins. Open it through its Access-protected URL." />
    ) : (
      <Setup title="Cloudflare Access is not configured" detail="Set DOSSIER_CF_TEAM_DOMAIN and DOSSIER_CF_AUD (the application's audience tag), or add token to DOSSIER_AUTH." />
    );
  }
  if (!status.authed && !status.token_configured) {
    return <Setup title="Set an admin token" detail="Add DOSSIER_ADMIN_TOKEN (at least 16 characters) to your environment, redeploy, then reload this page." />;
  }
  if (!status.authed && status.token_too_short) {
    return <Setup title="Admin token is too short" detail="DOSSIER_ADMIN_TOKEN must be at least 16 characters. Generate one with: openssl rand -base64 24" />;
  }
  if (!status.authed) return <Login onDone={check} />;
  if (new URLSearchParams(location.search).get('ui') === 'next') { location.reload(); return null; }
  if (!status.db_configured) {
    return <Setup title="No database configured" detail="Set DATABASE_URL to a Postgres connection string, run `npx dossier migrate`, and redeploy." />;
  }
  return <Shell status={status} />;
}

function Setup({ title, detail }: { title: string; detail: string }) {
  return (
    <main class="center">
      <div class="gate">
        <Wordmark />
        <h1>{title}</h1>
        <p class="muted">{detail}</p>
      </div>
    </main>
  );
}

function Wordmark() {
  return (
    <span class="wordmark">
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <rect x="5" y="3" width="22" height="26" rx="3" />
        <path d="M10 11h12M10 16.5h12M10 22h7" />
      </svg>
      Dossier
    </span>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post('login', { token });
      const status = await api<Status>('status');
      if (!status.authed) { setError('Sign-in succeeded, but the session cookie was not saved. Check your browser cookie settings.'); return; }
      const legacy = classicDestination(new URL(location.href));
      if (legacy) location.replace(legacy.href);
      else if (new URLSearchParams(location.search).get('ui') === 'classic') onDone();
      else location.reload();
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'error';
      setError(code === 'too_many_attempts' ? 'Too many attempts. Wait a few minutes.'
        : code === 'invalid_token' ? 'That token did not match.' : 'Could not confirm sign-in. Please try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <main class="center">
      <form class="gate" onSubmit={submit}>
        <Wordmark />
        <label for="token">Admin token</label>
        <input
          id="token"
          type="password"
          autocomplete="current-password"
          value={token}
          onInput={(e) => setToken((e.target as HTMLInputElement).value)}
          autofocus
        />
        {error && <p class="error">{error}</p>}
        <button class="primary" disabled={busy || !token}>
          {busy ? 'Checking…' : 'Sign in'}
        </button>
        <p class="muted small">Signing in sets an HttpOnly session cookie for 7 days. The token itself is not stored in the browser.</p>
      </form>
    </main>
  );
}

const RANGES: Array<[RangeKey, string, number]> = [
  ['today', 'Today', 1],
  ['7d', '7 days', 7],
  ['30d', '30 days', 30],
  ['90d', '90 days', 90],
  ['all', 'All', 3650],
];

const DEFAULT_ACCENT = '#f08a4b';
const DEFAULT_ACCENT_2 = '#e8d27f';

/** The tab a site opens on when the URL names none: the last one used, else Overview. */
function defaultTab(): string {
  const remembered = readPref<string>('tab', 'brief');
  return viewFor(remembered) && !viewFor(remembered)?.hidden && allowedView(viewFor(remembered)!.id) ? remembered : 'brief';
}

function Brand({ site }: { site: SiteInfo }) {
  const named = site.id !== 'default' || site.name !== 'Default';
  return (
    <a class="brand" href={link({ t: 'brief' })}>
      {site.brand.logo ? <img src={site.brand.logo} alt="" /> : !named && <Wordmark />}
      {named && <span class="brand-name">{site.name}</span>}
      <span class="brand-sub">analytics</span>
    </a>
  );
}

function Seg<T extends string>({ value, options, onPick, label }: { value: T; options: Array<[T, string]>; onPick: (v: T) => void; label: string }) {
  return (
    <div class="seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button type="button" aria-pressed={value === v} onClick={() => onPick(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

const QUALITY: Array<[string, string]> = [
  ['', 'Likely humans'],
  ['engaged', 'Engaged visits'],
  ['all', 'All visits'],
];

/** Which visits count: likely humans by default (no bots, empty or automated-looking visits). */
function QualitySelect({ value, class: cls = '' }: { value: string; class?: string }) {
  return (
    <select
      class={`pick ${value ? 'on' : ''} ${cls}`}
      value={value}
      onChange={(e) => go({ qt: (e.target as HTMLSelectElement).value || null }, { keep: true })}
      aria-label="Which visits count"
      title="Likely humans leaves out bots, hosting networks and far-away visits that never interacted, and visits that reported nothing"
    >
      {QUALITY.map(([k, l]) => (
        <option value={k}>{l}</option>
      ))}
    </select>
  );
}

function Shell({ status }: { status: Status }) {
  const demo = status.demo;
  const hash = useHash();
  const { at, refresh } = useRefresh(60_000);
  const now = useNow(10_000);

  // Site: the URL wins, then the remembered one, then the first site.
  const remembered = readPref<string>('site', 'default');
  const querySite = new URLSearchParams(location.search).get('site');
  const siteId = [hash.site, querySite, remembered].find((id) => id && status.sites.some((s) => s.id === id)) ?? status.sites[0]?.id ?? 'default';
  const site: SiteInfo = status.sites.find((s) => s.id === siteId) ?? {
    id: 'default',
    name: 'Default',
    hosts: [],
    team: false,
    brand: { logo: null, accent: null, accent2: null },
    timezone: null,
  };
  setSite(site.id);
  useEffect(() => writePref('site', site.id), [site.id]);
  const firstHost = site.hosts.find((h) => !h.startsWith('*.'));
  setSiteOrigin(firstHost ? `https://${firstHost}` : null);

  const t = hash.t ?? defaultTab();
  const candidate = viewFor(t);
  const view = (candidate && allowedView(candidate.id, site) ? candidate : undefined) ?? viewFor('brief') ?? allViews()[0]!;
  useEffect(() => {
    if (!view.hidden) writePref('tab', view.id);
  }, [view.id]);

  const range = (RANGES.find(([k]) => k === hv(hash, 'r'))?.[0] ?? '30d') as RangeKey;
  const days = RANGES.find(([k]) => k === range)![2];
  const hosts = site.hosts.filter((h) => !h.startsWith('*.') && !/^(localhost|127\.0\.0\.1)(:|$)/.test(h));
  const host = hosts.includes(hash.h ?? '') ? hash.h! : '';
  const bots = hash.b === '1';
  const staff = hash.staff === '1';
  const segment = SEGMENT_LABELS.has(hash.seg ?? '') && (dashboard.outreach || hash.seg !== 'target') ? hash.seg! : '';
  const quality = hash.qt === 'all' || hash.qt === 'engaged' ? hash.qt : '';
  const ctx: ViewContext = {
    status,
    site,
    range,
    days,
    host,
    bots,
    staff,
    segment,
    quality,
    hash,
    query: { range, ...(segment ? { seg: segment } : {}), ...(quality ? { qt: quality } : {}), ...(host ? { host } : {}), ...(bots ? { bots } : {}), ...(staff ? { staff } : {}), refresh: at },
  };
  const [sheet, setSheet] = useState(false);
  const tabsRef = useRef<HTMLElement>(null);
  // Keep the open tab visible in the scrolling tab strip.
  useEffect(() => {
    tabsRef.current?.querySelector('a.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [view.id]);
  const filterCount = (host ? 1 : 0) + (bots ? 1 : 0) + (staff ? 1 : 0) + (quality ? 1 : 0);

  // Per-site brand colors.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--accent', site.brand.accent ?? DEFAULT_ACCENT);
    root.style.setProperty('--accent-2', site.brand.accent2 ?? DEFAULT_ACCENT_2);
    document.title = site.id === 'default' && site.name === 'Default' ? 'Dossier' : `${site.name} · Dossier`;
  }, [site.id, site.brand.accent, site.brand.accent2]);

  const logout = async () => {
    await post('logout', {}).catch(() => {});
    location.reload();
  };
  const activeTab = view.tab ?? view.id;
  const tabs = allViews().filter((v) => allowedView(v.id, site) && !v.hidden && (!v.when || v.when(ctx)));
  const age = Math.max(0, now - at);

  return (
    <>
      {demo && (
        <div class="demo-banner">
          Demo mode. Everyone here is made up; open <a href="/" target="_blank" rel="noreferrer">the sample site</a> to add yourself.
        </div>
      )}
      <header class="hd">
        <div class="hd1">
          <Brand site={site} />
          <div class="ctl">
            {status.sites.length > 1 && (
              <select
                class="pick site-pick wide-only"
                value={site.id}
                onChange={(e) => go({ site: (e.target as HTMLSelectElement).value, t: view.hidden ? 'brief' : view.id, h: null })}
                aria-label="Site"
              >
                {status.sites.map((s) => (
                  <option value={s.id}>{s.name}</option>
                ))}
              </select>
            )}
            <span class="wide-only">
              <Seg label="Date range" value={range} options={RANGES.map(([k, l]) => [k, l])} onPick={(r) => go({ r }, { keep: true })} />
            </span>
            <select class="pick narrow-only" value={range} onChange={(e) => go({ r: (e.target as HTMLSelectElement).value }, { keep: true })} aria-label="Date range">
              {RANGES.map(([k, l]) => (
                <option value={k}>{k === 'today' || k === 'all' ? l : `Last ${l}`}</option>
              ))}
            </select>
            <SegmentSelect outreach={dashboard.outreach} value={segment} onPick={(v) => go({ seg: v || null }, { keep: true })} />
            <QualitySelect value={quality} class="wide-only" />
            {hosts.length > 1 && (
              <select class={`pick wide-only ${host ? 'on' : ''}`} value={host} onChange={(e) => go({ h: (e.target as HTMLSelectElement).value || null }, { keep: true })} aria-label="Host">
                <option value="">All hosts</option>
                {hosts.map((h) => (
                  <option value={h}>{h}</option>
                ))}
              </select>
            )}
            <button
              type="button"
              class="tg wide-only"
              aria-pressed={bots}
              onClick={() => go({ b: bots ? null : '1' }, { keep: true })}
              title="Automated traffic: crawlers, link previews, headless browsers, uptime monitors"
            >
              Bots {bots ? 'included' : 'excluded'}
            </button>
            {status.team_exclusion && (
              <button
                type="button"
                class="tg wide-only"
                aria-pressed={staff}
                onClick={() => go({ staff: staff ? null : '1' }, { keep: true })}
                title="Visits from networks that opened a team site or signed in to this dashboard that day"
              >
                Team {staff ? 'included' : 'excluded'}
              </button>
            )}
            <button type="button" class={`tg narrow-only ${filterCount ? 'on' : ''}`} aria-expanded={sheet} onClick={() => setSheet(true)}>
              Filters{filterCount ? ` · ${filterCount}` : ''}
            </button>
          </div>
          <div class="hd-end">
            <button type="button" class={`upd ${age > 600_000 ? 'stale' : ''}`} onClick={refresh} title="Data refreshes every minute. Click to refresh now.">
              {age > 600_000 ? 'Stale: updated ' : 'Updated '}
              {ago(new Date(at).toISOString(), now)}
            </button>
            <a class={`icon-link ${view.id === 'settings' ? 'on' : ''}`} href={link({ t: 'settings' })} title="Settings" aria-label="Settings">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M10 6.8a3.2 3.2 0 1 0 0 6.4 3.2 3.2 0 0 0 0-6.4Zm7 4.4v-2.4l-2-.5a5.6 5.6 0 0 0-.6-1.4l1.1-1.8-1.7-1.7-1.8 1.1c-.4-.3-.9-.5-1.4-.6L10.1 2H7.7l-.5 2a5.6 5.6 0 0 0-1.4.6L4 3.5 2.3 5.2l1.1 1.8c-.3.4-.5.9-.6 1.4l-2 .5v2.4l2 .5c.1.5.3 1 .6 1.4l-1.1 1.8L4 16.7l1.8-1.1c.4.3.9.5 1.4.6l.5 2h2.4l.5-2c.5-.1 1-.3 1.4-.6l1.8 1.1 1.7-1.7-1.1-1.8c.3-.4.5-.9.6-1.4l2-.5Z" />
              </svg>
            </a>
            {!demo &&
              (status.auth_via === 'access' ? (
                <a class="link wide-only" href="/cdn-cgi/access/logout" title={status.email ?? undefined}>
                  Sign out
                </a>
              ) : (
                <button class="link wide-only" onClick={logout}>
                  Sign out
                </button>
              ))}
          </div>
        </div>
        <nav class="tabs" aria-label="Views" ref={tabsRef}>
          {tabs.map((v) => (
            <a href={link({ t: v.id })} aria-current={activeTab === v.id ? 'page' : undefined} class={activeTab === v.id ? 'on' : ''}>
              {v.label}
              {v.badge && <v.badge ctx={ctx} />}
            </a>
          ))}
        </nav>
        {segment && (
          <div class="seg-banner">
            Showing <b>{SEGMENT_LABELS.get(segment)}</b> only
            <button type="button" class="link" onClick={() => go({ seg: null }, { keep: true })}>
              Show everyone
            </button>
          </div>
        )}
      </header>
      {sheet && (
        <div class="sheet-back" onClick={() => setSheet(false)}>
          <div class="sheet" role="dialog" aria-modal="true" aria-label="Filters" onClick={(e) => e.stopPropagation()}>
            <div class="sheet-head">
              <h2>Filters</h2>
              <button type="button" class="link" onClick={() => setSheet(false)}>
                Done
              </button>
            </div>
            {status.sites.length > 1 && (
              <label class="field">
                Site
                <select class="pick" value={site.id} onChange={(e) => go({ site: (e.target as HTMLSelectElement).value, t: view.hidden ? 'brief' : view.id, h: null })}>
                  {status.sites.map((s) => (
                    <option value={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
            )}
            <label class="field">
              Count
              <QualitySelect value={quality} />
            </label>
            {hosts.length > 1 && (
              <label class="field">
                Host
                <select class="pick" value={host} onChange={(e) => go({ h: (e.target as HTMLSelectElement).value || null }, { keep: true })}>
                  <option value="">All hosts</option>
                  {hosts.map((h) => (
                    <option value={h}>{h}</option>
                  ))}
                </select>
              </label>
            )}
            <label class="switch">
              <input type="checkbox" checked={bots} onChange={() => go({ b: bots ? null : '1' }, { keep: true })} />
              Include bots
            </label>
            {status.team_exclusion && (
              <label class="switch">
                <input type="checkbox" checked={staff} onChange={() => go({ staff: staff ? null : '1' }, { keep: true })} />
                Include team traffic
              </label>
            )}
            {!demo && (
              <p>
                {status.auth_via === 'access' ? (
                  <a class="link" href="/cdn-cgi/access/logout">
                    Sign out{status.email ? ` (${status.email})` : ''}
                  </a>
                ) : (
                  <button class="link" onClick={logout}>
                    Sign out
                  </button>
                )}
              </p>
            )}
          </div>
        </div>
      )}
      {dashboard.outreach && site.modules?.outreach !== false && allStrips().map((s) => (
        <s.component ctx={ctx} />
      ))}
      <main class="page" key={`${site.id}:${view.id}`}>
        <view.component ctx={ctx} />
      </main>
    </>
  );
}

render(<App />, document.getElementById('app')!);
