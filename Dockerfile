# syntax=docker/dockerfile:1
# Dossier: collector + dashboard + health check as one Node server.
#   docker build -t dossier .
#   docker run --read-only --tmpfs /tmp -p 8787:8787 -e DATABASE_URL=... -e DOSSIER_ADMIN_TOKEN=... dossier
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
COPY dashboard ./dashboard
COPY ui ./ui
RUN npm run build \
 && npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=8787 \
    DOSSIER_LOG_FORMAT=json
WORKDIR /app
COPY --from=build --chown=root:root /app/package.json ./
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
# Runs as the unprivileged `node` user and writes nothing to disk, so it works with a
# read-only root filesystem (only /tmp needs to be writable, for Node itself).
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node", "dist/cli/index.js"]
CMD ["serve"]
