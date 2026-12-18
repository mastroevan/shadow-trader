FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
# CI audits the lockfile separately. Fetch dependencies only once.
# A stalled response body can fail after npm has retried individual requests.
# Reuse downloaded tarballs for one more attempt, then fail the build.
RUN --mount=type=cache,id=shadow-trader-npm,target=/root/.npm \
    for attempt in 1 2; do \
      npm ci --prefer-offline --no-audit --foreground-scripts --maxsockets=8 \
        --fetch-retries=2 --fetch-timeout=30000 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=10000 \
        && exit 0; \
    done; exit 1

FROM deps AS build
COPY tsconfig.json tsconfig.build.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build
RUN npm prune --omit=dev --offline --no-audit --ignore-scripts

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001

COPY --chown=node:node package*.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/prisma ./prisma
COPY --from=build --chown=node:node /app/prisma.config.ts ./prisma.config.ts

USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "const port = process.env.PORT || 3001; fetch(`http://127.0.0.1:${port}/health`).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));"]

CMD ["node", "dist/index.js"]
