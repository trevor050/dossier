import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Dev: `/api/admin` is proxied to a Dossier instance (DOSSIER_URL, default `dossier demo` on
// 127.0.0.1:8787) with the admin token from ui/.env.local, so the browser never holds it.
// Production: the build is served by Dossier at its admin path and uses the session cookie.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const target = env.DOSSIER_URL || 'http://127.0.0.1:8787';
  const token = env.DOSSIER_ADMIN_TOKEN;
  return {
    base: './',
    plugins: [react(), tailwindcss()],
    define: { __DOSSIER_EMBED__: 'false' },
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
