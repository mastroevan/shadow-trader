# Shadow Trader

[![CI](https://github.com/mastroevan/shadow-trader/actions/workflows/ci.yml/badge.svg)](https://github.com/mastroevan/shadow-trader/actions/workflows/ci.yml)

Shadow Trader is a personal AI market research app: enter a stock or crypto ticker, and the system gathers live quote/candle data, recent headlines, and technical signals, sends that evidence to a multi-provider AI agent (OpenAI, Anthropic Claude, or Google Gemini), and turns the response into a structured trading thesis and watchlist action plan with risk-gated paper trading and optional broker execution.

Focus area: **Financial Services**

## What It Does

- Fetches stock quotes and company news from Finnhub, stock intraday candles from Yahoo Finance, crypto headlines from Finnhub's crypto market feed, and crypto quotes/candles from Coinbase Exchange.
- Displays provider timestamps and fetch age for quotes and candles.
- Generates intraday technical signals and sends structured evidence to the Python FastAPI agent (supporting OpenAI, Anthropic Claude, and Google Gemini, plus multi-model comparison).
- Produces a structured thesis with two bullish factors, two bearish factors, setup levels, mathematically verified risk/reward ratios (separated from unverified AI commentary), and a watchlist plan.
- Runs historical strategy backtests (Breakout Momentum, VWAP Pullback, Mean Reversion) with configurable initial capital ($100–$100,000,000, default $10,000), expanded lookbacks (30d, 60d, 90d, 180d, 365d, or custom 7–365d), provider/exchange attribution, zero-trade diagnostics, and trade quantities.
- Evaluates confidence tiers (`75%+` auto-adds, `60–74%` manual review, `<60%` rejected from watchlist) and enforces a deterministic trade risk gate (minimum confidence, risk/reward ratio, volume ratio, trend strength, risk-based position sizing, and post-loss symbol cooldown).
- Tracks setups across Watch List → Triggered Review → Paper Trade / Broker Trade → Trust Ledger in PostgreSQL via Prisma 7.
- Protects the web UI with NextAuth v5 (GitHub OAuth + optional Google OAuth), automatic stale OAuth cookie recovery on callback failures, and a fail-closed email allowlist (`AUTH_ALLOWED_EMAILS`).

## Architecture

```mermaid
flowchart LR
  UI["Next.js 16 UI + Auth Proxy<br/>(public web service)"] -->|"x-api-key + x-request-id"| API["Node 22 / Express API<br/>(private service)"]
  API --> Finnhub["Finnhub quote/news"]
  API --> Yahoo["Yahoo intraday candles"]
  API --> Coinbase["Coinbase Exchange quotes/candles"]
  API -->|"x-agent-key + x-request-id"| Agent["Python 3.11 FastAPI Agent<br/>(private service)"]
  Agent --> LLM["OpenAI / Anthropic / Google"]
  API --> Postgres["PostgreSQL 16 via Prisma 7"]
```

- All browser traffic passes through `apps/web/app/api/backend/[...path]` (the UI never connects directly to PostgreSQL or the Python agent, and never exposes `INTERNAL_API_KEY`).
- All three services emit structured JSON operational logs with `X-Request-Id` correlation and sensitive-value redaction.

## Health & Readiness Endpoints

- **Web liveness:** `GET /api/health` — unauthenticated HTTP `200` JSON (`Cache-Control: no-store`), no OAuth redirect.
- **API liveness:** `GET /health` — unauthenticated HTTP `200` JSON.
- **API readiness:** `GET /api/observability/health` — requires `x-api-key` (or `Authorization: Bearer`), runs a bounded PostgreSQL `SELECT 1` and Python agent `/health` check, returns `200` when healthy or `503` when degraded, and includes `malformedPayloadCount` without leaking internal URLs or credentials.
- **Agent liveness:** `GET /health` — unauthenticated HTTP `200` JSON (`Cache-Control: no-store`).

## Local Setup

Requires **Node.js 22**, **Python 3.11**, and **PostgreSQL 16+**.

Run these commands from the repository root. Keep existing local files if you have already configured them.

```bash
cp -n .env.example .env
cp -n apps/web/.env.example apps/web/.env.local
npm ci --prefix apps/web
npm ci --prefix apps/api
python3.11 -m venv apps/agent/venv
source apps/agent/venv/bin/activate
python -m pip install -r apps/agent/requirements-dev.txt
```

- In [the root template](.env.example), review the settings for the API and Python agent. Set `DATABASE_URL` in `.env` using your PostgreSQL role (for example, `postgresql://YOUR_ROLE@localhost:5432/shadow_trader`), `AGENT_INTERNAL_KEY`, `FINNHUB_API_KEY`, and the key for your selected AI provider.
- Next.js reads [the web template](apps/web/.env.example) once copied to `apps/web/.env.local`. Set `AUTH_SECRET`, `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, and `AUTH_ALLOWED_EMAILS` there. Keep the local URL defaults. Google OAuth is optional and needs both Google values.
- Set the same random `INTERNAL_API_KEY` in **both** files. Use distinct random values for `AUTH_SECRET` and `AGENT_INTERNAL_KEY`. Keep database, broker, agent and AI credentials out of the web directory. Never commit either local file.

Create the database once, then apply the versioned migrations from the repository root.

```bash
createdb shadow_trader
(cd apps/api && npx prisma migrate deploy)
```

Run the three services in separate terminals (agent, then API, then web):

```bash
cd apps/agent && source venv/bin/activate && uvicorn server:app --reload --port 8000
cd apps/api && npm run dev
cd apps/web && npm run dev
```

Open [http://localhost:3000](http://localhost:3000). See [docs/using-shadow-trader.md](docs/using-shadow-trader.md) for a full walkthrough and troubleshooting guide.

## Docker & Render Deployment

Each service ships with a hardened, non-root Dockerfile (`apps/agent/Dockerfile`, `apps/api/Dockerfile`, `apps/web/Dockerfile`) featuring direct PID 1 entrypoints, dynamic `PORT` support, `HEALTHCHECK` instructions, and clean `.dockerignore` exclusions.

Build and run the isolated multi-container Docker integration smoke test (PostgreSQL 16 + agent + API + web):

```bash
docker build -t shadow-trader-agent:ci apps/agent
docker build -t shadow-trader-api:ci apps/api
docker build -t shadow-trader-web:ci apps/web
bash scripts/docker_smoke.sh
```

The Render Blueprint at [render.yaml](render.yaml) provisions PostgreSQL 16, runs `shadow-trader-agent` and `shadow-trader-api` as private services (`type: pserv`), runs `./node_modules/.bin/prisma migrate deploy` as the API `preDeployCommand`, and exposes only `shadow-trader-web` publicly with `healthCheckPath: /api/health`. See [docs/deployment.md](docs/deployment.md) for full deployment, migration, broker reconciliation, and environment variable documentation.

## Running the Tests

Use **Node.js 22** and **Python 3.11**. Activate the agent environment, install dev test tools, and point `TEST_DATABASE_URL` at a dedicated disposable PostgreSQL database whose role can create temporary databases (never use a production database):

```bash
source apps/agent/venv/bin/activate
python -m pip install -r apps/agent/requirements-dev.txt
npm run build --prefix apps/api
DATABASE_URL="" npm test
DATABASE_URL="" npm run test:integration --prefix apps/api
```

- Root `npm test` runs the API, web, Python agent, proof-helper, and deployment suites.
- `npm run test:integration --prefix apps/api` runs the PostgreSQL integration suite serially (`--test-concurrency=1`), including mocked end-to-end execution of the stock proof, BTC proof, and demo seed scripts.
- Run Chromium workflow tests, linters, and dependency audits:

```bash
(cd apps/web && npx playwright install chromium --only-shell)
npm run test:browser --prefix apps/web
npm run lint --prefix apps/web
(cd apps/agent && ruff check . && pip-audit -r requirements.txt)
npm audit --prefix apps/api --omit=dev --audit-level=high
npm audit --prefix apps/web --omit=dev --audit-level=high
```

For databases created before Prisma migration tracking, see the [legacy upgrade procedure](docs/deployment.md#existing-installation-without-prisma-history).

## Proof Run & Demo Seed

Use an isolated local database with the API, agent, and PostgreSQL running (`STARTUP_SCAN_ENABLED=false` leaves proof symbols available). The stock and crypto proofs call the configured AI provider and may incur charges; use the integration tests above for mocked runs.

```bash
npm run proof:e2e -- --cleanup             # Stock E2E proof (default NVDA)
npm run proof:e2e:btc -- --write --cleanup # Crypto BTC/USD E2E proof + artifact
bash demo/seed.sh --cleanup                # Local demo BTC/USD seed + trigger check
```

- Both proofs require `AI_AGENT` (rejecting `RULE_BASED_FALLBACK`) and preserve real risk evidence; BTC uses the risk gate's `positionSize` (add `--require-approved` to require a completed paper trade).
- Each proof/demo run uses a private per-run `x-proof-token` and dedicated endpoints (`/api/proofs/*`) that refuse to overwrite active user setups or submit broker orders.
- **Failure cleanup is automatic** even when `--cleanup` is omitted (including after lost HTTP responses or failed `--write` artifact writes). On success, `--cleanup` removes the run's owned lifecycle record while retaining analysis history; omitting `--cleanup` keeps the verified entry (for example, keeping a triggered demo setup on the dashboard for manual paper confirmation).
- The demo evaluates only its own entry via `POST /api/proofs/trigger` and sends no alerts. Non-local targets require `DEMO_ALLOW_REMOTE=true`.

## Key Environment Variables

See [.env.example](.env.example), [apps/web/.env.example](apps/web/.env.example) and [docs/deployment.md](docs/deployment.md) for the complete reference:

- **Core required:** `DATABASE_URL`, `FINNHUB_API_KEY`, `OPENAI_API_KEY` (or `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`), `INTERNAL_API_KEY`, `AGENT_INTERNAL_KEY`, `AUTH_SECRET`, `AUTH_URL`, `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, `AUTH_ALLOWED_EMAILS`.
- **Safe production defaults:** `DB_AUTO_INIT_SCHEMA=false`, `STARTUP_SCAN_ENABLED=false`, `AUTOMATION_ENABLED=false`, `ALPACA_EXECUTION_MODE=paper`, `COINBASE_EXECUTION_MODE=paper`, `AUTH_TRUST_HOST=true`, `APP_ENV=production`.
