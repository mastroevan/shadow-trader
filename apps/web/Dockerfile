FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
# A stalled response body can fail after npm has retried individual requests.
# Reuse downloaded tarballs for one more attempt, then fail the build.
RUN --mount=type=cache,id=shadow-trader-npm,target=/root/.npm \
    for attempt in 1 2; do \
      npm ci --prefer-offline --no-audit --foreground-scripts --maxsockets=8 \
        --fetch-retries=2 --fetch-timeout=30000 --fetch-retry-mintimeout=2000 --fetch-retry-maxtimeout=10000 \
        && exit 0; \
    done; exit 1

FROM node:22-alpine AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV NEXT_TELEMETRY_DISABLED=1

RUN mkdir -p .next && chown -R node:node /app
COPY --from=build --chown=node:node /app/.next/standalone ./
COPY --from=build --chown=node:node /app/.next/static ./.next/static

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "const port = process.env.PORT || 3000; fetch(`http://127.0.0.1:${port}/api/health`).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));"]

CMD ["node", "server.js"]
