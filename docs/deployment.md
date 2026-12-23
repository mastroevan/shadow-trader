# Deployment

Shadow Trader deploys as three Dockerized services backed by PostgreSQL 16:

- `shadow-trader-db`: Managed PostgreSQL 16 database (private network only).
- `shadow-trader-agent`: Python 3.11 FastAPI multi-provider AI agent (`apps/agent`) — **private service (`type: pserv`)**.
- `shadow-trader-api`: Node 22 / Express / Prisma 7 API (`apps/api`) — **private service (`type: pserv`)**.
- `shadow-trader-web`: Next.js 16 (React 19) UI + NextAuth v5 + server-side backend proxy (`apps/web`) — **public web service (`type: web`)**.

The active Blueprint definition is [render.yaml](../render.yaml).

For local use, copy `.env.example` to `.env` for the API and agent, and `apps/web/.env.example` to `apps/web/.env.local` for Next.js. Set the same `INTERNAL_API_KEY` in both files. Keep OAuth settings in the web file and backend-only credentials in the root file. See [local setup](using-shadow-trader.md) for details.

## Architecture & Service Discovery

All browser requests go exclusively to `shadow-trader-web`. Server-side proxy routes (`/api/backend/[...path]`) enforce the NextAuth session and fail-closed email allowlist, attach `x-api-key` and `x-request-id`, and forward requests over the private network to `shadow-trader-api`. Neither `shadow-trader-api` nor `shadow-trader-agent` needs public internet exposure.

- On Render, `render.yaml` wires private service discovery via `fromService` (`property: hostport`):
  - `shadow-trader-api` receives `AGENT_HOSTPORT` from `shadow-trader-agent` and `DATABASE_URL` from `shadow-trader-db`.
  - `shadow-trader-web` receives `API_INTERNAL_HOSTPORT` from `shadow-trader-api`.
  - Shared secrets (`AGENT_INTERNAL_KEY`, `INTERNAL_API_KEY`) are supplied once on the owning private service (`sync: false`) and mirrored to the caller via `fromService` (`envVarKey`).
- In local development or custom deployments, `AGENT_URL` (e.g. `http://localhost:8000/analyze`) and `API_INTERNAL_BASE_URL` (e.g. `http://localhost:3001`) take precedence over the `*_HOSTPORT` fallbacks.

## Render Blueprint Deployment

1. Push the repository to GitHub.
2. Create a Render Blueprint from `render.yaml`.
3. Supply all externally managed secret environment variables marked `sync: false`:
   - Agent: `AGENT_INTERNAL_KEY`, `OPENAI_API_KEY`, `FINNHUB_API_KEY`, and optionally `ANTHROPIC_API_KEY` and `GEMINI_API_KEY`.
   - API: `INTERNAL_API_KEY`, `FINNHUB_API_KEY`, and `BROKER_PERSISTENCE_ALERT_WEBHOOK_URL` (required before real broker execution).
   - Web: `AUTH_SECRET`, `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, `AUTH_ALLOWED_EMAILS`, and optionally `AUTH_GOOGLE_ID` / `AUTH_GOOGLE_SECRET`.
4. Update `AUTH_URL` (web) and `NEXT_PUBLIC_FRONTEND_URL` (API) if deploying to a custom domain instead of `https://shadow-trader-web.onrender.com`.
5. Render deploys `shadow-trader-db`, runs `preDeployCommand: ./node_modules/.bin/prisma migrate deploy` on `shadow-trader-api` before starting the API container (halting deployment if a migration fails), and health-checks `shadow-trader-web` at `/api/health`.

## Health & Readiness Endpoints

- **Web liveness (`GET /api/health`):** Unauthenticated HTTP `200` returning `{"status":"ok","service":"shadow-trader-web"}` with `Cache-Control: no-store, max-age=0`. Excluded from NextAuth redirects in `apps/web/proxy.ts`. Used by Render `healthCheckPath` and Docker `HEALTHCHECK`.
- **API liveness (`GET /health`):** Unauthenticated HTTP `200` returning `{"status":"ok","service":"shadow-trader-api"}`. Used by Docker `HEALTHCHECK`. Remains `200` even if downstream dependencies are temporarily degraded.
- **API readiness (`GET /api/observability/health`):** Protected by `x-api-key` (or `Authorization: Bearer`). Performs a bounded PostgreSQL `SELECT 1` check and verifies the Python agent's `/health` JSON response (`status === "ok"`). Returns `200` when both dependencies are healthy and `503` (`status: "degraded"`) when either is unreachable, times out, or returns an invalid/unhealthy response. Includes `storage.malformedPayloadCount` and omits internal URLs, credentials, and stack traces.
- **Agent liveness (`GET /health`):** Unauthenticated HTTP `200` JSON with `Cache-Control: no-store, max-age=0`. Used by Docker `HEALTHCHECK` and API readiness checks.

## Docker Production Images

All three production Dockerfiles (`apps/agent/Dockerfile`, `apps/api/Dockerfile`, `apps/web/Dockerfile`):

- Run as non-root users (`node` UID `1000` for API/web, `app` UID `10001` for agent).
- Use direct PID 1 entrypoints (`node dist/index.js`, `node server.js`, `python run_server.py`) for clean `SIGTERM`/`SIGINT` draining.
- Honor dynamically supplied `PORT` values.
- Include built-in `HEALTHCHECK` instructions without requiring extra `curl`/`wget` packages.
- Exclude tests, local `.env` files, databases, and dev artifacts via `.dockerignore` and `apps/api/tsconfig.build.json`.
- Bundle the lockfile-pinned Prisma CLI (`prisma`) in the API runner image so `./node_modules/.bin/prisma migrate deploy` runs offline and as non-root in Render `preDeployCommand` and CI containers.

Verify all three images together on an isolated Docker network with PostgreSQL 16:

```bash
docker build -t shadow-trader-agent:ci apps/agent
docker build -t shadow-trader-api:ci apps/api
docker build -t shadow-trader-web:ci apps/web
bash scripts/docker_smoke.sh
```

The smoke test verifies a correlated, authenticated agent model lookup, a wrong-key rejection and the API fallback during an outage. The model registry reports `source: "agent"` or `source: "fallback"`. The test removes its anonymous PostgreSQL volume and temporary files on exit. CI runs production dependency audits separately from the bounded npm installation steps.

## Database Migration

Production disables runtime schema creation (`NODE_ENV=production` forces `shouldAutoInitSchema() === false`, and `DB_AUTO_INIT_SCHEMA=false` is set explicitly). Never use `prisma db push` in production.

For a fresh database or one already tracked by Prisma, migrations run automatically via Render's `preDeployCommand` (`./node_modules/.bin/prisma migrate deploy`), or manually from `apps/api` (or the API Docker image) with `DATABASE_URL` exported:

```bash
./node_modules/.bin/prisma migrate deploy && ./node_modules/.bin/prisma migrate status
```

`prisma migrate deploy` is idempotent on already-migrated databases and exits nonzero if a migration fails, preventing unsafe application startup.

### Existing installation without Prisma history

If an earlier pre-migration deployment created tables automatically, a normal deploy can report `P3005`. Take a restorable backup and rehearse on a restored copy first. Pause API traffic and background workers during the one-time baseline because replacing the legacy partial unique ledger index can block writes. Only use this procedure for legacy Shadow Trader tables in `public` with **no migration records**:

```bash
cd apps/api
npm run db:baseline:legacy &&
  npx prisma migrate deploy &&
  npx prisma migrate status
```

The baseline script validates columns, primary keys, required indexes, and empty migration history before marking only the initial migration as applied; `prisma migrate deploy` then applies the subsequent P2 indexes and unique ledger key atomically while preserving existing trade and broker reconciliation records. Never reset a populated database or force-baseline over schema drift.

### Legacy development databases with historical `BrokerOrder` / `TradingControl` migration

Some early local databases contain an unmerged historical migration (`20260905000000_add_broker_orders_and_trading_control`) and legacy `BrokerOrder` / `TradingControl` tables alongside the active `TradeLifecycleEntry` and `ThesisRecord` tables. The current application stores all broker lifecycle, reconciliation, and ledger evidence inside `TradeLifecycleEntry` and configures risk/trading controls via environment variables, so fresh installations and Render production databases do **not** require `BrokerOrder` or `TradingControl`.

Non-destructive backup, audit, upgrade, and recovery procedure for supported legacy databases:

1. **Take a restorable backup first** (and rehearse on a restored copy):
   ```bash
   # From the repository root. Substitute the actual host, port, user and database.
   # Use .pgpass for credentials and the server's required PGSSLMODE.
   export PGHOST=127.0.0.1 PGPORT=5432 PGUSER="$(whoami)"
   archive="shadow_trader_backup_$(date +%Y%m%d_%H%M%S).dump"
   restored="shadow_restore_$(date +%Y%m%d_%H%M%S)"
   bash scripts/database_archive.sh backup shadow_trader "$archive" &&
     createdb -T template0 "$restored" &&
     bash scripts/database_archive.sh restore "$restored" "$archive" &&
     psql -d "$restored" -c '\dt'
   ```
   The archive script accepts plain database names. Prisma URL options such as `?schema=public` stay out of PostgreSQL client commands. Match both archive tools to the server major version for a same-version restore. Newer clients can emit settings such as `transaction_timeout` that PostgreSQL 16 rejects. The restore skips ownership and grants, so verify both separately. Compare row counts and migration history with the source. Point `DATABASE_URL` at the restored copy for rehearsal before upgrading the original.
2. **Audit migration history and tables (read-only)** and review the JSON classifications of tracked and extra migrations and legacy tables.
   ```bash
   (cd apps/api && npm run db:audit:migrations)
   ```
3. **Apply tracked migrations non-destructively and verify idempotency:**
   ```bash
   (cd apps/api && npx prisma migrate deploy && npx prisma migrate deploy && npx prisma migrate status)
   ```
   `prisma migrate deploy` applies any pending repository migrations (`20261215120000_p2_indexes_and_alignment`, `20261215130000_align_legacy_ledger_key`) while preserving existing `TradeLifecycleEntry`, `ThesisRecord`, `BrokerOrder`, and `TradingControl` rows intact, and `prisma migrate status` reports `Database schema is up to date!`.
4. **Local schema development (`prisma migrate dev`):** Do not run `prisma migrate dev` against a legacy database containing untracked tables or historical extra migrations (Prisma's shadow-DB drift check will prompt to reset). Use a clean local development database created via `prisma migrate deploy` for future schema authoring.
5. **Rollback / restore** — Stop writes, restore the backup into a new empty database as above, verify records and run the audit and `npx prisma migrate status` from `apps/api` with `DATABASE_URL` pointing to the restored database. Pending migrations may be expected on the pre-upgrade snapshot. Confirm compatibility with the previous release before switching traffic.

### OAuth host consistency & cookie handling (Local HTTP vs Production HTTPS)

- **Local development (`http://localhost:3000`):** Keep `AUTH_URL=http://localhost:3000`, `AUTH_TRUST_HOST=true`, and access the app via `http://localhost:3000` (not `127.0.0.1:3000`) so Auth.js PKCE/state cookies match the OAuth callback host.
- **Production (`https://...`):** Set `AUTH_URL` to the exact public HTTPS origin (matching the GitHub/Google OAuth callback URL `<AUTH_URL>/api/auth/callback/github`), keep `AUTH_TRUST_HOST=true`, and use a stable 32+ byte `AUTH_SECRET`. Auth.js automatically issues `Secure` cookies on HTTPS; failed callbacks clear transient check cookies. Explicit `InvalidCheck` failures show `OAuthStateError`. Generic `Configuration` failures retain their original code for diagnosis.

For local development schema work:

```bash
cd apps/api
npx prisma migrate dev
```

## Environment Variables

### Agent service (`shadow-trader-agent`)

```text
PORT=8000
APP_ENV=production                       # Disables /docs, /redoc, /openapi.json
AGENT_INTERNAL_KEY=<shared secret>       # Required; agent returns 503 if unset
SHADOW_TRADER_PROVIDER=openai            # openai | anthropic | google
SHADOW_TRADER_MODE=fast                  # fast | deep
OPENAI_API_KEY=<secret>
OPENAI_MODEL_FAST=gpt-4o-mini
OPENAI_MODEL_DEEP=gpt-4o
OPENAI_TIMEOUT_MS=60000
ANTHROPIC_API_KEY=<optional secret>
ANTHROPIC_MODEL_FAST=claude-haiku-4-5-20251001
ANTHROPIC_MODEL_DEEP=claude-sonnet-4-5-20250929
GEMINI_API_KEY=<optional secret>
GOOGLE_MODEL_FAST=gemini-3.5-flash-lite
GOOGLE_MODEL_DEEP=gemini-3.8-flash
FINNHUB_API_KEY=<secret>
LOG_LEVEL=info
```

### API service (`shadow-trader-api`)

```text
NODE_ENV=production
PORT=3001
DATABASE_URL=<postgres connection string>
DB_AUTO_INIT_SCHEMA=false
AGENT_HOSTPORT=shadow-trader-agent:8000  # Or AGENT_URL=http://localhost:8000/analyze
AGENT_INTERNAL_KEY=<same as agent>
AGENT_TIMEOUT_MS=95000
AGENT_HEALTH_URL=                        # Optional; empty/whitespace derives /health from AGENT_URL/AGENT_HOSTPORT
READINESS_DB_TIMEOUT_MS=3000
READINESS_AGENT_TIMEOUT_MS=5000
INTERNAL_API_KEY=<shared secret>         # Required in production (API fails closed with 500 if unset)
FINNHUB_API_KEY=<secret>
NEXT_PUBLIC_FRONTEND_URL=https://shadow-trader-web.onrender.com
STARTUP_SCAN_ENABLED=false               # Disabled by default in production
AUTOMATION_ENABLED=false                 # Opt-in background trigger polling
ALPACA_EXECUTION_MODE=paper              # paper | live
COINBASE_EXECUTION_MODE=paper            # paper (always simulated) | live
BROKER_PERSISTENCE_ALERT_WEBHOOK_URL=<Discord-compatible critical alert webhook>
LOG_LEVEL=info
```

Optional tuning knobs (all have safe defaults in `.env.example`): trade risk gate thresholds (`ACCOUNT_BALANCE`, `RISK_PER_TRADE_PERCENT`, `MIN_RISK_REWARD_RATIO`, `MIN_CONFIDENCE_SCORE`, `MIN_VOLUME_RATIO`, `MIN_TREND_STRENGTH`, `COOLDOWN_HOURS_AFTER_LOSS`), startup scanner (`STARTUP_SCAN_*`), automation (`AUTOMATION_*`, `DISCORD_WEBHOOK_URL`, `TWILIO_*`), rate limits and shutdown (`RATE_LIMIT_*`, `MAX_SSE_STREAMS`, `SHUTDOWN_TIMEOUT_MS`), and PostgreSQL pool limits (`DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`).

### Web service (`shadow-trader-web`)

```text
NODE_ENV=production
PORT=3000
API_INTERNAL_HOSTPORT=shadow-trader-api:3001  # Or API_INTERNAL_BASE_URL=http://localhost:3001
INTERNAL_API_KEY=<same as API>
AUTH_TRUST_HOST=true
AUTH_SECRET=<random secret, e.g. openssl rand -base64 32>
AUTH_URL=https://shadow-trader-web.onrender.com
AUTH_GITHUB_ID=<GitHub OAuth app client ID>
AUTH_GITHUB_SECRET=<GitHub OAuth app client secret>
AUTH_GOOGLE_ID=<optional Google OAuth client ID>
AUTH_GOOGLE_SECRET=<optional Google OAuth client secret>
AUTH_ALLOWED_EMAILS=<required comma-separated email allowlist; empty denies all sign-ins>
```

`AUTH_GOOGLE_ID`/`AUTH_GOOGLE_SECRET` are optional — the "Continue with Google" button only appears on `/login` when both are set, and Google sign-in requires a verified email matching `AUTH_ALLOWED_EMAILS`.

## Broker Execution, Safety & Reconciliation

- **Paper vs. live defaults:** Both `ALPACA_EXECUTION_MODE` and `COINBASE_EXECUTION_MODE` default to `paper`. Without broker API keys, connectors simulate fills locally; Coinbase has no paper API, so `COINBASE_EXECUTION_MODE=paper` always simulates fills locally even with keys set.
- **Two-step confirmation:** Clients must call `GET /api/watchlist/:id/broker-preview`, display the returned terms and `maxQuantity`, and submit `confirmationId`, `executionMode`, and explicit `quantity` to `POST /api/watchlist/:id/broker-execute`. HTTP `409` indicates stale terms or a conflict (refresh and re-confirm; never auto-resubmit); HTTP `422` indicates a risk-gate or cooldown rejection.
- **Persistence alert destination:** Real broker execution refuses to submit orders unless `BROKER_PERSISTENCE_ALERT_WEBHOOK_URL` (or fallback `DISCORD_WEBHOOK_URL` / Twilio SMS) is configured. If an accepted broker order cannot be persisted, the API dispatches an alert with broker order ID, symbol, mode, and quantity for manual reconciliation.
- **Reconciliation & recovery:** Broker-backed trades remain active while entry or exit orders are submitted or partially filled; use the trade list's broker sync action (`POST /api/trade-list/:id/broker-sync`) to reconcile fills. Confirmed unfilled cancellations/rejections archive to the ledger. A trade moves to `Closed Trade` only after full exit quantity and authoritative fill price are confirmed. If an exit fails ambiguously after claiming the close, reconcile the broker account manually before retrying to prevent duplicate exits.

## Client Compatibility Notes

- Model comparison results return `SPLIT` when no option has a strict majority and `INSUFFICIENT` (with `agreementScore: null`) when fewer than two models succeed.
- Setup analyses and model comparisons compute an authoritative server-side `calculatedRiskReward` object (`setup.riskReward` is always the mathematically verified ratio or `N/A`, while original AI commentary is preserved separately in `setup.aiRiskRewardEstimate`).
- Backtests support configurable `initialCapital` (`100` to `100,000,000`, default `10,000`), `lookbackDays` (`7` to `365`, presets `30/60/90/180/365`), provider/exchange attribution, `coverage` metadata, zero-trade `diagnostics`, and `null` for statistically undefined performance ratios (`winRate`, `profitFactor`, `sharpeRatio`, `sortinoRatio`, `averageWin`, `averageLoss`, `averageHoldingBars`). Coinbase history is capped at 36 pages of 300 completed candles, and synthetic fallback runs only when explicitly opted in (`30` to `10,800` candles).
- `apps/web/next.config.mjs` explicitly pins `outputFileTracingRoot` and `turbopack.root` to `apps/web` while preserving `output: "standalone"` so `.next/standalone/server.js` builds without workspace-root warnings locally and in Docker/Render.

## Post-Deploy Verification

```bash
curl -fsS https://shadow-trader-web.onrender.com/api/health
```

Because `shadow-trader-api` and `shadow-trader-agent` run as Render private services, verify internal readiness from within the private network (or via an authenticated admin session through the web proxy `/api/backend/observability/health`) rather than exposing the API publicly.
