// A stand-in host app for the embed: serves a workspace page that mounts `@trevor050/dossier/embed`
// from dist/embed, and a backend route that proxies the embed's fetcher calls to a Dossier admin API.
// The browser never talks to Dossier and never holds the token.
//
// Usage: node scripts/embed-demo/server.mjs
//   DOSSIER_URL    Dossier instance (default http://127.0.0.1:8787, `npm run demo`)
//   DOSSIER_TOKEN  read token for the site (`dsr_...`); not needed against `dossier demo`
//   PORT           host page port (default 8790)
//   SITES          sites the host may show, comma separated (default northfield,quillmark; `?site=` picks one)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// In an app: import { READ_TOKEN_ROUTES } from '@trevor050/dossier/routes';
import { READ_TOKEN_ROUTES } from '../../dist/routes.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const dist = join(here, '../../dist/embed');
const dossier = (process.env.DOSSIER_URL ?? 'http://127.0.0.1:8787').replace(/\/+$/, '');
const token = process.env.DOSSIER_TOKEN ?? '';
const port = Number(process.env.PORT ?? 8790);
// The host decides what the embed may read: the read-only routes a read token allows, never writes or other sites.
const ALLOWED = READ_TOKEN_ROUTES;
const SITES = new Set((process.env.SITES ?? process.env.SITE ?? 'northfield,quillmark').split(',').map((s) => s.trim()));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

async function proxy(url, res) {
  const params = new URLSearchParams(url.search);
  const route = params.get('api') ?? '';
  if (!ALLOWED.has(route) || !SITES.has(params.get('site') ?? '')) {
    res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"forbidden"}');
    return;
  }
  const upstream = await fetch(`${dossier}/api/admin?${params}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  }).catch((err) => ({ ok: false, status: 502, text: async () => String(err) }));
  const body = await upstream.text();
  res.writeHead(upstream.ok ? 200 : upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(upstream.ok ? body : JSON.stringify({ error: body.slice(0, 200) }));
}

async function file(path, res) {
  try {
    const body = await readFile(path);
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  if (url.pathname === '/hq-api/dossier') return void proxy(url, res);
  if (url.pathname.startsWith('/embed/')) {
    const path = normalize(join(dist, url.pathname.slice('/embed/'.length)));
    if (!path.startsWith(dist + sep)) return void res.writeHead(404).end();
    return void file(path, res);
  }
  if (url.pathname === '/' || url.pathname === '/analytics') return void file(join(here, 'index.html'), res);
  res.writeHead(404).end('not found');
}).listen(port, '127.0.0.1', () => console.log(`embed host demo on http://127.0.0.1:${port}/ (Dossier ${dossier}, sites ${[...SITES].join(', ')})`));
