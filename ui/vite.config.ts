import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const run = promisify(execFile);

/**
 * Dev-only stand-in for the proposed `?api=deploys` route (docs/design/v0.5-ui.md §7):
 * production deploys from the deploy log on the site host (DEPLOY_LOG_SSH, e.g. "dossier-host:~/site-deploy/deploy.log")
 * plus main-branch commits with their changed files from GitHub (DEPLOY_REPO, via the local `gh` login).
 * Runs on the dev server only; nothing here ships in the build.
 */
function devDeploys(env: Record<string, string>): Plugin {
  let cache: { at: number; body: string } | null = null;
  async function load(): Promise<string> {
    const repo = env.DEPLOY_REPO;
    const since = env.DEPLOY_SINCE || '2026-11-01T00:00:00Z';
    const deploys: Array<{ at: string; sha: string }> = [];
    if (env.DEPLOY_LOG_SSH) {
      const [host, file] = env.DEPLOY_LOG_SSH.split(':');
      try {
        const { stdout } = await run('ssh', [host!, `grep -E ' site: healthy on ' ${file}`], { timeout: 20_000 });
        for (const line of stdout.split('\n')) {
          const m = line.match(/^(\S+) site: healthy on \S+:sha-([0-9a-f]{7,40})/);
          if (m) deploys.push({ at: new Date(m[1]!).toISOString(), sha: m[2]! });
        }
      } catch {
        /* deploy log unavailable: commits only */
      }
    }
    const commits: Array<{ at: string; sha: string; title: string; files: string[] }> = [];
    if (repo) {
      const { stdout } = await run('gh', ['api', `repos/${repo}/commits?sha=main&since=${since}&per_page=100`, '--jq', '.[] | [.sha, .commit.committer.date, (.commit.message|split("\\n")[0])] | @tsv'], { timeout: 30_000 });
      const rows = stdout.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
      const queue = [...rows];
      const work = async () => {
        for (let r = queue.shift(); r; r = queue.shift()) {
          const [sha, at, title] = r as [string, string, string];
          try {
            const f = await run('gh', ['api', `repos/${repo}/commits/${sha}`, '--jq', '.files[].filename'], { timeout: 30_000 });
            commits.push({ sha, at, title, files: f.stdout.trim().split('\n').filter(Boolean) });
          } catch {
            commits.push({ sha, at, title, files: [] });
          }
        }
      };
      await Promise.all(Array.from({ length: 8 }, work));
    }
    return JSON.stringify({ deploys, commits });
  }
  return {
    name: 'dev-deploys',
    configureServer(server) {
      server.middlewares.use('/__dev/deploys', async (_req, res) => {
        try {
          if (!cache || Date.now() - cache.at > 10 * 60_000) cache = { at: Date.now(), body: await load() };
          res.setHeader('content-type', 'application/json');
          res.end(cache.body);
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: String(err).slice(0, 200) }));
        }
      });
    },
  };
}

// Dev: `/api/admin` is proxied to a Dossier instance (DOSSIER_URL, default the dossier-host tunnel on
// 127.0.0.1:8790) with the admin token from ui/.env.local, so the browser never holds it.
// Production: the build is served by Dossier at its admin path and uses the session cookie.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const target = env.DOSSIER_URL || 'http://127.0.0.1:8790';
  const token = env.DOSSIER_ADMIN_TOKEN;
  return {
    base: './',
    plugins: [react(), tailwindcss(), devDeploys(env)],
    server: {
      port: 5190,
      proxy: {
        '/api/admin': {
          target,
          changeOrigin: true,
          headers: token ? { authorization: `Bearer ${token}` } : {},
        },
      },
    },
  };
});
