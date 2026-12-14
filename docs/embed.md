# Embedding Dossier in your app

`@trevor050/dossier/embed` mounts Dossier's Site surface (overview, pages, paths, changes, problems, visits and visit detail, raw tables), or its analytics preset (activity overview, audience, engagement, visitor log), inside another web app, for example an internal workspace that already has its own sign-in. The embed:

- renders in a shadow root it creates on your element: your CSS cannot restyle it and its CSS cannot restyle your page;
- has no network access of its own: every data call goes through a `fetcher` you provide, which your backend proxies to Dossier with a read token;
- keeps its route in memory, or hands it to you if you want it in your URL;
- follows your theme: light or dark, with your colors mapped onto Dossier's design tokens.

React is bundled inside the embed, so your app can run any React version or none. The bundle is about 126 KB gzipped in total: 82 KB for the entry (React, data fetching and styles), and two code-split chunks (16 KB shared, 27 KB for the Site surface, which serves both views).

![The embed in a host workspace, light](screenshots/embed/overview-light-1440.png)

## In the browser

```ts
import { mountDossier } from '@trevor050/dossier/embed';

const handle = mountDossier(document.getElementById('analytics')!, {
  site: 'my-site',
  views: ['site'],
  fetcher: async (route, params) => {
    const res = await fetch(`/internal/dossier?${new URLSearchParams({ api: route, ...params })}`);
    if (!res.ok) throw Object.assign(new Error(res.statusText), { status: res.status });
    return res.json();
  },
  theme: { mode: 'light', tokens: { paper: '#f7f3ec', ink: '#2a2420', accent: '#b4532a' } },
});

// Later
handle.update({ theme: { mode: 'dark', tokens: darkTokens } });
handle.unmount();
```

In React, mount in an effect and unmount in its cleanup:

```tsx
const handle = useRef<DossierHandle | null>(null);
useEffect(() => {
  handle.current = mountDossier(ref.current!, { site, views: ['site'], fetcher, theme });
  return () => handle.current?.unmount();
}, [site]);
useEffect(() => handle.current?.update({ theme }), [theme]);
```

Types (`DossierHandle`, `DossierMountOptions`, `DossierDashboard`, `DossierTheme`, `DossierFetcher`) are exported from the same module.

### Views

| View | Shows | Same as |
|---|---|---|
| `site` | Overview, Pages, Paths, Changes, Problems, Visits and visit detail, raw tables | The standalone dashboard's Site tab (`dashboard.preset: 'full'`) |
| `analytics` | Activity overview with drilldowns, Audience, Engagement, visitor log, Pages, Paths, Changes, Problems | The standalone analytics preset (`dashboard.preset: 'analytics'`) |

Both are the Site surface in its two presets and answer the same `#/site/...` routes, so mount one of them; listing both throws. Both open at the home route `#/site`.

To degrade on an older or smaller build instead of catching the throw, check `supportedViews` first:

```ts
import { mountDossier, supportedViews } from '@trevor050/dossier/embed';
const view = supportedViews.includes('analytics') ? 'analytics' : 'site';
```

The embed renders its content in a labeled `<section>` (`aria-label="Site analytics"`), not a `<main>`: it sits inside your page's own main landmark.

![The analytics view in a host workspace, light](screenshots/embed/analytics-light-1440.png)

### Options

| Option | Type | |
|---|---|---|
| `site` | `string` | The Dossier site id. Sent as `params.site` on every fetcher call. |
| `views` | `('site' \| 'analytics')[]` | The view to show; see [Views](#views). Outreach, Inbox, CRM and Today are not part of the embed bundle. |
| `fetcher` | `(route, params) => Promise<unknown>` | Called for every data request; see below. |
| `theme` | `{ mode: 'light' \| 'dark', tokens?: Record<string, string> }` | See [Theming](#theming). |
| `navigate` | `(hash, { replace }) => void` | Optional. Called after each in-app navigation with the embed's route (`#/site/pages?r=30d`). `replace` is true for refinements (date range, filters) that should not add a history entry. |
| `route` | `string` | Optional initial route, for example one you restored from your URL. Defaults to the first view. |
| `dashboard` | `DossierDashboard` | Optional presentation options; see below. |

`dashboard` is the embed's version of the admin handler's `dashboard` option (`<meta name="dossier-dashboard-*">` in the standalone app). The embed never reads meta tags from your page.

| Key | Default | |
|---|---|---|
| `preset` | from the view | `'full'` for `site`, `'analytics'` for `analytics`. A value that disagrees with the view throws. |
| `outreach` | `false` | Shows outreach-only UI inside the Site surface: today, the "Who: Everyone / Target buyers" filter (`seg=target`). It never adds the Outreach views, which are not in the bundle. |
| `inbox` | `false` | Accepted for parity with the admin option; the embed has no inbox UI. |
| `name` | none | Display name of the site. |
| `defaultRange` | `'30d'` | The range the analytics preset opens with: `today`, `7d`, `30d`, `90d` or `all`. |

Unlike the standalone app, where `outreach` and `inbox` default to on for the full preset, the embed defaults both to off.

`mountDossier` throws a `TypeError` for invalid options. One embed can be mounted per page at a time (the second call throws until the first is unmounted); after `unmount()` the same element can be mounted again.

The handle:

- `update({ theme })` switches mode or tokens without remounting.
- `update({ route })` moves the embed to a route, for example when your back button changes your URL. It does not call `navigate`.
- `update({ dashboard })` replaces the dashboard options (keys you leave out return to their defaults). The view re-renders; loaded data is kept.
- `unmount()` unmounts React, drops cached data and empties the shadow root.

### The fetcher

`fetcher(route, params)` receives the admin API route (`analytics.site`, `analytics.overview`, `analytics.visits`, `analytics.content`, `analytics.acquisition`, `analytics.quality`, `analytics.compare`, `analytics.page`, `analytics.pulse`, `deploys`) and its query parameters, always including `site`. Resolve with the parsed JSON body of

```
GET <dossier>/api/admin?api=<route>&<params>
```

Reject to show an error in the embed. A rejection with a numeric `status` is shown like an HTTP error (401 reads "Signed out").

The embed never calls `fetch`, `XMLHttpRequest` or `sendBeacon` itself, never reads Cloudflare Access identity, and never reads or writes your `location` or `history`.

## On your backend

Your backend holds a **read token** for the site and forwards the embed's calls. Read tokens require the `embed` module (enabled by the `product` preset or `modules={"embed":true}`; see [presets.md](presets.md)). A read token (`dsr_...`) authenticates read-only analytics and metrics routes for one site and nothing else (see [relay.md](relay.md#path-policy-and-dashboard-access) and [privacy.md](privacy.md#metrics-signals-and-read-tokens)):

```sh
dossier site token my-site --read --label workspace
```

Store it as a secret on your backend. The browser never sees it, and the browser never talks to Dossier.

An Express handler:

```js
import { READ_TOKEN_ROUTES } from '@trevor050/dossier/routes'; // the exact set a read token reaches (no server code loaded)

const DOSSIER = 'https://dossier.example.internal';

app.get('/internal/dossier', requireStaff, async (req, res) => {
  const params = new URLSearchParams(req.query);
  if (!READ_TOKEN_ROUTES.has(params.get('api') ?? '') || params.get('site') !== 'my-site') return res.status(403).json({ error: 'forbidden' });
  const upstream = await fetch(`${DOSSIER}/api/admin?${params}`, {
    headers: { authorization: `Bearer ${process.env.DOSSIER_READ_TOKEN}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  res.status(upstream.status).set('cache-control', 'no-store').type('application/json').send(await upstream.text());
});
```

The same shape works as a Next.js route handler, a Cloud Function or a Worker. Keep these properties:

- **Your auth first.** Only people allowed to see analytics reach the proxy (`requireStaff` above).
- **Allow-list routes and the site.** Dossier enforces the read token's scope too; checking on your side keeps mistakes out of your logs and Dossier's.
- **GET only, no redirects, a timeout.** Forward no cookies or visitor headers.
- **`cache-control: no-store`** on responses that contain visit details.
- **Forward the other query parameters as they are.** Dossier validates every parameter itself, and the read token pins the site, so no parameter can reach data of another site or a write route. Within the site, a few parameters widen what is returned: `qt=all` (every quality tier, not only likely humans), `bots=1` (bot visits) and `staff=1` (your own team's visits). The embed sends `qt=all&bots=1&mode=excluded` only for the visitor log's "Filtered out" view, and never `staff=1`. Strip them in the proxy if your viewers must not see filtered traffic.

`scripts/embed-demo/server.mjs` in this repository is a complete, dependency-free example.

## Theming

Every color the embed paints comes from a design token, so a theme can restyle all of it. `mode` picks Dossier's light or dark palette. `tokens` overrides individual tokens on top of it. Pass the tokens for the current mode; when your app switches mode, call `update({ theme })` with the other set.

Token names are the UI's CSS custom properties without the leading `--`. Color tokens can drop the `color-` prefix (`paper` is `--color-paper`).

| Token | Used for |
|---|---|
| `paper`, `paper-2`, `paper-3` | Page background, subtle fills, skeletons |
| `cotton` | Raised surfaces (selected segment, cards, arrow buttons) |
| `ink`, `ink-2` | Primary and secondary text |
| `muted`, `faint` | Labels, metadata, chevrons |
| `rule`, `rule-2` | Dividers and borders |
| `accent`, `accent-2`, `accent-wash` | Conversions, highlighted text, section shading |
| `focus` | Keyboard focus ring |
| `primary`, `primary-ink` | Solid buttons |
| `good`, `warn`, `bad` | Better, attention, worse |
| `bar`, `bar-soft` | Daily bars and their track |
| `viz-quick`, `viz-read`, `viz-onward`, `viz-converted`, `viz-conv` | Page outcome and conversion marks |
| `viz-1` ... `viz-8` | Board series, in order (categorical) |
| `header`, `scrim` | Translucent header and the backdrop behind sheets (standalone dashboard) |
| `badge`, `badge-ink` | Count badges and their text |
| `font-sans`, `font-mono` | Text and numbers |
| `radius-card`, `radius-input` | Corner radii |
| `shadow-pop`, `shadow-seg`, `shadow-input` | Menus and popovers, the selected segment, inputs and small buttons |

The chart colors (`viz-*`, `bar`) were checked for color-vision deficiencies and contrast in both modes: `viz-1` to `viz-8` against `paper` (light mode passes with a contrast warning, which is why every multi-series board has a legend with values). Leave them alone unless you validate your replacements the same way. Check text tokens for contrast against your `paper` and `cotton` (4.5:1 for `muted` and `faint` text).

**Following your own palette.** Token values can be `var(--your-token)`. Custom properties inherit into the shadow root (the embed's `all: initial` reset does not touch them), so one map such as `{ paper: 'var(--app-bg)', ink: 'var(--app-fg)', accent: 'var(--app-accent)' }` follows your light and dark themes without an `update` on every switch; still pass the matching `mode`, which picks the chart palette.

**Fonts.** The embed uses the font family of the element you mount it on, read at mount and on each `update`, so it matches your app. If that element only has the browser's default serif, it uses the system sans-serif. Override with `tokens: { 'font-sans': '...' }`. Dossier's own Geist fonts are not bundled (`@font-face` does not apply inside a shadow root).

**Spacing.** The embed pads its content (16 px at the sides when it is narrow, 24 px from 768 px wide). Set the `--dossier-padding` custom property on your element to change it, for example `--dossier-padding: 16px 0` when your layout already provides gutters. It is the one value that crosses into the embed from your CSS on purpose.

![Dark mode at 390 px](screenshots/embed/overview-dark-390.png)

## Routes and URL state

Without `navigate`, the route lives inside the embed and resets on reload. Links inside the embed (`#/site/pages`) are followed in memory; they never change your page's hash.

With `navigate`, keep the route in your own URL. For example, as a query parameter:

```ts
const handle = mountDossier(el, {
  ...options,
  route: new URLSearchParams(location.search).get('r') ?? undefined,
  navigate: (hash, { replace }) => {
    const url = new URL(location.href);
    url.searchParams.set('r', hash);
    history[replace ? 'replaceState' : 'pushState'](null, '', url);
  },
});
addEventListener('popstate', () => handle.update({ route: new URLSearchParams(location.search).get('r') ?? '#/site' }));
```

`#/site` is the home route of both views: `update({ route: '#/site' })` goes back to the overview.

## Isolation details

- Styles live in a constructable stylesheet adopted by the shadow root (a `<style>` element inside it on browsers without constructable stylesheets). Nothing is added to your document.
- The embed's root resets every inherited property (`all: initial`), so inherited host styles such as `color`, `letter-spacing` or `text-transform` stop at its edge. Only custom properties inherit in, and the embed defines all of its own tokens on its root.
- Sizes are in `px`, not `rem`, so your root font size does not scale the embed.
- The analytics view's stylesheet is compiled into the same shadow stylesheet; the build fails if any view would emit CSS outside it.
- Breakpoints are container queries on the embed's root: the layout follows the width you give the embed, not the window.
- The only listeners on your window are the data library's focus and online events (to refresh data when your tab comes back).

The repository's `scripts/embed-check.mjs` checks these properties in Chromium against a host page with hostile global CSS (`* { color: red !important; box-sizing: content-box }`, `button { all: unset }`, `html { font-size: 10px }` and more), for both views. The hostile page also carries the standalone dashboard's meta tags, which the embed must ignore. `?view=analytics` on the host page mounts the analytics view and `?outreach=1` turns on `dashboard.outreach`:

```sh
npm run demo                          # Dossier with demo data on :8787 (DOSSIER_URL=... for another port)
node scripts/embed-demo/server.mjs    # the host page on :8790
node scripts/embed-check.mjs docs/screenshots/embed
```

![The host page under hostile CSS; the embed is unaffected](screenshots/embed/hostile-dark-1440.png)
