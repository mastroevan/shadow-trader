# AGENTS.md

This file provides guidance to Codex (claude.ai/code) and AI coding agents when working with code in this repository.

## What this is

Shadow Trader is a personal AI market research app: enter a ticker (stock or crypto), and the system fetches live quote/candle data, headlines, and technical signals, sends that evidence to a multi-provider AI agent (OpenAI, Anthropic Claude, or Google Gemini), and turns the response into a structured trading thesis plus a watchlist action plan. Watchlist entries can progress through a paper-trading or broker-backed lifecycle (watch → triggered → paper/broker trade → closed/ledger) gated by a risk-management module.

## Services (three apps, run independently)

- `apps/web` — Next.js 16 (App Router, `output: "standalone"`, `outputFileTracingRoot` & `turbopack.root` pinned to `apps/web`) + React 19 frontend + NextAuth v5 (GitHub OAuth + optional Google OAuth, `pages.error: "/login"`, stale OAuth callback cookie recovery, fail-closed `AUTH_ALLOWED_EMAILS` allowlist) + `proxy.ts` middleware + authenticated backend proxy (`/api/backend/[...path]`) + unauthenticated health endpoint (`/api/health`).
- `apps/api` — Node 22 / Express + TypeScript backend, Prisma 7 (`@prisma/adapter-pg`) over PostgreSQL 16.
- `apps/agent` — Python 3.11 FastAPI microservice supporting OpenAI, Anthropic Claude, and Google Gemini (plus LangGraph chat mode via `agent.py`).

Data flow: `web (Next.js UI)` → `web /api/backend/[...path]` proxy (requires NextAuth session & allowlisted email, adds `x-api-key` and `x-request-id`, resolves `API_INTERNAL_BASE_URL` or `API_INTERNAL_HOSTPORT`) → `api (Express, port 3001)` → Finnhub / Yahoo / Coinbase for market data, and `agent (FastAPI, port 8000, authenticated with x-agent-key, resolved via AGENT_URL or AGENT_HOSTPORT)` for the AI thesis → `api` persists everything to PostgreSQL via Prisma and returns to `web`.

## Common commands

Requires **Node.js 22** (`.nvmrc`) and **Python 3.11**. Install per app (there is no root workspace tooling):

```bash
cd apps/web && npm install
cd apps/api && npm install
cd apps/agent && python3.11 -m venv venv && source venv/bin/activate && pip install -r requirements-dev.txt
```

Run each service in its own terminal, in this order (agent, then api, then web):

```bash
cd apps/agent && source venv/bin/activate && uvicorn server:app --reload --port 8000
cd apps/api && npm run dev        # nodemon + tsx, watches src/
cd apps/web && npm run dev        # next dev
```

API (`apps/api`):

```bash
npm run build            # cleans dist/, runs prisma generate && tsc -p tsconfig.build.json (excludes tests)
npm run typecheck        # tsc --noEmit (typechecks source + tests)
npm run test             # NODE_ENV=test tsx --test "src/**/*.test.ts"
npm run test:integration # NODE_ENV=test tsx --test --test-concurrency=1 "src/**/*.integration.test.ts"
npx tsx --test src/services/tradeGatekeeper.test.ts   # run a single test file
npm run prisma:generate  # regenerate client into src/generated/prisma
npx prisma migrate dev   # create/apply a local migration (use `prisma migrate deploy` in production)
```

Tests use Node's built-in `node:test` + `node:assert/strict` (not Jest/Vitest). Test files sit next to the code they cover (`*.test.ts`, `*.integration.test.ts`).

Web (`apps/web`):

```bash
npm run lint             # eslint .
npx tsc --noEmit
npm run test             # tsx --test "tests/**/*.test.ts"
npm run test:browser     # node --test browser/*.test.mjs (Playwright Chromium)
npm run build            # next build (produces .next/standalone)
```

Agent (`apps/agent`):

```bash
source venv/bin/activate
ruff check .
pip-audit -r requirements.txt
python -m pytest tests -q
```

Root-level (`package.json` at repo root):

```bash
DATABASE_URL="" npm test                      # runs test:api, test:web, test:agent, test:proofs, test:deployment
npm run test:proofs                           # node --test scripts/proofs.test.mjs
npm run test:deployment                       # Docker build and cleanup regressions
npm run proof:e2e -- --cleanup                # scripts/e2e_proof.mjs (stock E2E proof)
npm run proof:e2e:btc -- --write --cleanup    # scripts/e2e_btc_proof.mjs (BTC/USD E2E proof)
bash demo/seed.sh --cleanup                   # local BTC/USD demo seed + isolated trigger check
bash scripts/docker_smoke.sh                  # isolated Postgres 16 + 3-container Docker integration smoke test
```

Copy `.env.example` to `.env` for the API and agent. Copy `apps/web/.env.example` to `apps/web/.env.local` for Next.js, including OAuth credentials and the email allowlist. Match `INTERNAL_API_KEY` across both files. Keep database, broker, agent and AI credentials out of the web app. See `docs/deployment.md` for deployment settings.

## API architecture (`apps/api/src`)

- `index.ts` — Express server bootstrap and graceful `SIGTERM`/`SIGINT` shutdown draining HTTP connections, schedulers, SSE streams, active automation, and Prisma pool (`Shadow Trader API shutdown complete.`).
- `app.ts` — Express app factory. Attaches `requestLoggerMiddleware` (`X-Request-Id` correlation + structured JSON logs), security headers, `/health` (unauthenticated liveness), `requireApiKey` middleware (`middleware/apiKeyAuth.ts` — guards `/api/*` via `x-api-key` or `Authorization: Bearer`, failing closed with HTTP 500 outside `development`/`test` if `INTERNAL_API_KEY` is unset), and tiered rate limiters.
- `utils/logger.ts` + `middleware/requestLogger.ts` — lightweight structured JSON logger with `AsyncLocalStorage` request correlation and sensitive-value redaction (redacts auth headers, API keys, cookies, DB connection strings, webhook URLs, and sensitive query parameters).
- `utils/agentUrl.ts` — resolves `AGENT_URL` / `AGENT_HOSTPORT` and derives `/health`, `/models`, `/analyze/compare` cleanly (empty/whitespace `AGENT_HEALTH_URL` falls back properly).
- `routes/observability.ts` — authenticated readiness endpoint (`GET /api/observability/health`) performing bounded PostgreSQL `SELECT 1` and Python agent `/health` checks (200 healthy / 503 degraded), exposing `malformedPayloadCount`, and omitting internal URLs/credentials.
- `services/setupAnalysis.ts` + `utils/riskReward.ts` — orchestrates `POST /api/setups/analyze` and `POST /api/setups/compare`, forwarding `x-agent-key` and `x-request-id`, and computes authoritative server-side risk/reward ratios (`reconcileThesisRiskReward`) while keeping unverified AI commentary separate. Falls back to deterministic `buildFallbackThesis` (`agentStatus: "RULE_BASED_FALLBACK"`) on agent failures/timeouts.
- `services/watchlist.ts` + `routes/watchlist.ts` — manages the `TradeLifecycleEntry` lifecycle (`WATCHLIST`, `PAPER_TRADE`, `LEDGER`). Dedicated `/api/proofs/*` routes use per-run `x-proof-token` ownership, transactional PostgreSQL advisory locks across canonical symbol aliases (`getCanonicalSymbolVariants`), `PROOF_TOKEN_CONFLICT` handling, and fail-closed broker metadata checks (`hasBrokerMetadata`) on cleanup.
- `services/tradeGatekeeper.ts` + `services/tradeRiskConfig.ts` — risk gate enforcing entry/stop/target levels, confidence, R:R, volume ratio, trend strength, risk-based position size, and post-loss symbol cooldown.
- `services/automation.ts` + `automationScheduler.ts` — opt-in polling (`AUTOMATION_ENABLED`, default `false` in `.env.example` / `render.yaml`) and isolated `triggerDemoEntry` (never scans unrelated rows, sends notifications, or triggers broker orders).
- `services/startupScanner.ts` — optional startup universe scan (`STARTUP_SCAN_ENABLED=false` in `.env.example` and `render.yaml`).
- `services/brokers/` — `AlpacaBrokerConnector` and `CoinbaseBrokerConnector` behind `BrokerConnector`; two-step `broker-preview` + `broker-execute` with confirmation hash, risk gate + cooldown enforcement, proof-record block (`PROOF_PAPER_ONLY`), and `persistenceAlert.ts` critical alerts + reconciliation guards.
- `services/db.ts` — Prisma 7 (`@prisma/adapter-pg`) pool management. Runtime schema auto-init is disabled in production (`NODE_ENV=production` or `DB_AUTO_INIT_SCHEMA=false`); production uses `prisma migrate deploy`.
- `src/generated/prisma/` — generated Prisma 7 client (`moduleFormat: cjs`). Do not hand-edit; regenerate with `npm run prisma:generate`.

## Agent architecture (`apps/agent`)

- `run_server.py` — direct Python PID 1 entrypoint reading `HOST` and `PORT` (default `0.0.0.0:8000`) for Docker/Render deployments.
- `server.py` — FastAPI app (`docs_url`/`redoc_url`/`openapi_url` disabled when `APP_ENV=production`), `require_agent_key` (`x-agent-key`, fails closed with 503 if `AGENT_INTERNAL_KEY` is unset), HTTP `X-Request-Id` correlation middleware (`logging_utils.py`), `/health`, `/models`, `/analyze`, and `/analyze/compare`.
- `providers.py` — OpenAI, Anthropic Claude, and Google Gemini HTTP provider adapters with error sanitization.
- `agent.py` — LangGraph `StateGraph` chat mode with tools in `tools/` (`market_data.py`, `technicals.py`, `news.py`).
- Preserve the `try/except ModuleNotFoundError` import pattern so modules work both as `apps.agent.*` and bare local imports.

## Web architecture (`apps/web`)

- `auth.ts` + `authAllowlist.ts` + `authRecovery.ts` + `proxy.ts` — NextAuth v5 with GitHub OAuth and optional Google OAuth (`AUTH_GOOGLE_ID`/`AUTH_GOOGLE_SECRET`, verified email required), JWT sessions, `trustHost` (`AUTH_TRUST_HOST`), `pages.error: "/login"`, automatic stale transient OAuth cookie clearing on failed `/api/auth/callback/*` redirects, and fail-closed `AUTH_ALLOWED_EMAILS`. `proxy.ts` protects UI pages while excluding `/api/*`, `/login`, and static assets.
- `app/api/health/route.ts` — unauthenticated `GET /api/health` returning `200` JSON with `Cache-Control: no-store`.
- `app/api/backend/[...path]/route.ts` + `proxyHelpers.ts` — sole bridge from browser to `apps/api`: enforces session + allowlist + same-origin check on mutations, injects `x-api-key` and `x-request-id`, resolves `API_INTERNAL_BASE_URL` or `API_INTERNAL_HOSTPORT`, and streams SSE responses.
- `app/page.tsx` composes UI components (`app/components/`), hooks (`app/hooks/`), and pure helpers (`app/utils/`).

## Don't do

- Do not hand-edit files in `apps/api/src/generated/prisma/`.
- Do not use `prisma db push` in production; use `prisma migrate deploy`.
- Put new UI pieces in `app/components/` and stateful logic in `app/hooks/` rather than growing `app/page.tsx`.
- Do not add Vitest or Jest dependencies; tests must use `node:test` and `node:assert/strict`.
- Do not expose `INTERNAL_API_KEY` or `AGENT_INTERNAL_KEY` to the browser bundle or logs.

## Documentation

- `docs/deployment.md` — Render Blueprint, Docker, migrations, broker reconciliation, and environment variable reference.
- `docs/using-shadow-trader.md` — Local setup, testing, proof runs, and troubleshooting.
- `render.yaml` — Render Blueprint (PostgreSQL 16 + private agent/API + public web).
- `apps/api/prisma/schema.prisma` — Source of truth for database schema and relations.
- `apps/api/src/services/tradeRiskConfig.ts` — Default thresholds for risk rules and paper-trading approval.
