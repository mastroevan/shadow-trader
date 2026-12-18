# Shadow Trader

[![CI](https://github.com/mastroevan/shadow-trader/actions/workflows/ci.yml/badge.svg)](https://github.com/mastroevan/shadow-trader/actions/workflows/ci.yml)

Shadow Trader is a personal AI market research project: enter a ticker, and the agent gathers live quote data, recent headlines, technical signals, then turns that evidence into a directional thesis and a watchlist action plan.

Focus area: **Financial Services**

## What It Does

- Fetches stock quotes and company news from Finnhub, crypto headlines from Finnhub's crypto market feed, and crypto quotes and candles from Coinbase Exchange.
- Shows the source and provider timestamp for quotes and candles, alongside their age when fetched.
- Adds technical context with a 20-day SMA trend signal.
- Sends quote, signals, and headlines to an OpenAI/LangGraph Python agent.
- Lets the user pick the market while the AI chooses strategy, analysis timeframe, expected hold, setup type, bias, and confidence.
- Produces a structured thesis with exactly two bullish and two bearish factors.
- Generates an actionable watchlist plan with trigger, invalidation, watch conditions, entry zone, stop loss, take profit, risk/reward, and warnings.
- Handles watchlist eligibility from confidence: `75%+` auto-adds, `60-74%` requires manual review, and below `60%` is rejected from watchlist tracking.
- Saves watchlist, paper-trade, ledger, and thesis records through the Node API.

## Architecture

```mermaid
flowchart LR
  UI["Next.js UI"] --> API["Node API"]
  API --> Finnhub["Finnhub quote/news"]
  API --> Yahoo["Yahoo chart data"]
  API --> Coinbase["Coinbase Exchange quotes/candles"]
  API --> Agent["Python OpenAI/LangGraph agent"]
  Agent --> OpenAI["OpenAI model"]
  API --> Postgres["PostgreSQL via Prisma"]
  UI --> Postgres
```

## Demo Flow

1. Open the app.
2. Select `crypto` or `stock`, then enter a symbol or click a demo ticker.
3. Click `Scan Setup`.
4. Review the AI Analysis output: strategy, trading style, analysis timeframe, expected hold, setup type, bias, confidence, and reason.
5. Explain the confidence decision: high-confidence setups are added automatically, moderate-confidence setups can be added manually, and low-confidence setups are rejected from watchlist tracking.

## Local Setup

Copy the example environment file:

```bash
cp .env.example .env
```

Install dependencies:

```bash
cd apps/web && npm install
cd ../api && npm install
cd ../agent && python3 -m venv venv && source venv/bin/activate && pip install -r requirements.txt
```

Create a local Postgres database, then run Prisma migrations:

```bash
createdb shadow_trader
cd apps/api
npx prisma migrate dev
```

Run the services in three terminals:

```bash
cd apps/agent
source venv/bin/activate
uvicorn server:app --reload --port 8000
```

```bash
cd apps/api
npm run dev
```

```bash
cd apps/web
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Running the tests

Use Node 22 and Python 3.11. From the repository root, activate the agent environment and install its test dependencies. Set `TEST_DATABASE_URL` to a dedicated, disposable PostgreSQL database whose role can create databases. The migration and isolation tests create and remove temporary sibling databases on the same server. Never use a production database for testing.

```bash
source apps/agent/venv/bin/activate
python -m pip install -r apps/agent/requirements-dev.txt
npm run build --prefix apps/api
DATABASE_URL="" npm test
DATABASE_URL="" npm run test:integration --prefix apps/api
```

The root command runs the API, web, agent and proof-helper tests. Without `TEST_DATABASE_URL`, database tests are skipped, including the tests that execute all three proof/demo commands against an isolated API with mocked providers. The separate integration command repeats the database suite serially. Build the API first because shutdown tests launch the compiled server.

Run the Chromium keyboard and workflow checks separately. From the repository root, after installing the web dependencies, run

```bash
(cd apps/web && npx playwright install chromium --only-shell)
npm run test:browser --prefix apps/web
```

For a database created before Prisma migration tracking, see the [legacy upgrade procedure](docs/deployment.md#existing-installation-without-prisma-history).

## Environment Variables

Required:

- `DATABASE_URL`
- `FINNHUB_API_KEY`
- `OPENAI_API_KEY`
- `OPENAI_MODEL_FAST` defaults to `gpt-4o-mini`
- `OPENAI_MODEL_DEEP` defaults to `gpt-4o`
- `INTERNAL_API_KEY`
- `AGENT_INTERNAL_KEY` (the same secret on API and agent)
- `AUTH_SECRET`
- `AUTH_URL`
- `AUTH_GITHUB_ID`
- `AUTH_GITHUB_SECRET`
- `AUTH_ALLOWED_EMAILS` (comma-separated; an empty value denies access)

Optional:

- `AGENT_URL`
- `AGENT_TIMEOUT_MS`
- `NEXT_PUBLIC_FRONTEND_URL`
- `API_INTERNAL_BASE_URL`
- `AUTOMATION_ENABLED`
- `AUTOMATION_INTERVAL_MS`
- `AUTOMATION_ENTRY_MOVE_PCT`
- `STARTUP_SCAN_ENABLED` defaults to `true`; set to `false` to disable startup scans
- `STARTUP_SCAN_STOCK_TICKERS` defaults to `NVDA,AAPL,MSFT,TSLA,META`
- `STARTUP_SCAN_CRYPTO_TICKERS` defaults to `BTC/USD,ETH/USD,SOL/USD`
- `STARTUP_SCAN_TICKERS` optional mixed list; supports values like `stock:AMD,crypto:BTC/USD`
- `STARTUP_SCAN_MIN_CONFIDENCE` defaults to `0.75`
- `STARTUP_SCAN_TIMEFRAME` defaults to `5m`
- `PORT`

## Deployment

The hosted Render deployment is currently paused, so demos run on the local stack (see [Local Setup](#local-setup)).

This repo includes a Render Blueprint at `render.yaml` plus Dockerfiles for the web, API, and agent services. See [docs/deployment.md](docs/deployment.md) for the exact environment variables and deployment order.

## Proof Run & Demo Seed

Use an isolated local database and start the updated API, agent and PostgreSQL. Set `STARTUP_SCAN_ENABLED=false` before starting the API so the scanner leaves the proof symbols available. The stock and crypto proofs call the configured AI provider and may incur charges. To run the same workflows with mocked providers, use the integration tests above. For the local stack, run

```bash
npm run proof:e2e -- --cleanup             # Stock E2E proof (default NVDA)
npm run proof:e2e:btc -- --write --cleanup # Crypto BTC/USD E2E proof + artifact
bash demo/seed.sh --cleanup                # Local demo BTC/USD seed + trigger check
```

Both proofs require `AI_AGENT` and use the analysis risk evidence. BTC uses the gate's position size. A rejected setup is reported without opening a trade. Add `--require-approved` to the BTC command to require a completed paper trade. `--write` saves a JSON artifact. The commands change application data even without `--write`.

The API refuses to overwrite active setups and trades for the same symbol. A conflict means you should choose an unused symbol or a clean test database. Proof and demo setups cannot submit broker orders.

On failure, all three commands automatically attempt to remove their own watchlist, paper trade or ledger entry using a private per-run token. Use `--cleanup` to remove it after success too. Analysis history is retained. Cleanup refuses records with broker metadata and demo entries that a user has opened as paper trades. If the API becomes unreachable or the process is killed, inspect the watchlist, paper trades and ledger for the reported ID before retrying.

The demo evaluates only its new setup and sends no alerts. Omit `--cleanup` to keep it for manual paper confirmation. It accepts `API_URL` or `API_BASE_URL` and defaults to `http://127.0.0.1:3001`. Non-local targets require `DEMO_ALLOW_REMOTE=true`. `DEMO_PRICE_OVERRIDE` replaces the initial BTC spot request only. The API still fetches a quote for the trigger. For a different `DEMO_SYMBOL`, supply a matching `COINBASE_SPOT_URL` or price override. `DEMO_TIMEOUT_SECONDS` defaults to 20 per request.

## Project Notes

- Hosting: Render deployment paused; run locally.
- License: included in this repository.
- Personal walkthrough target: about 3 minutes.
- Primary use case: Financial Services market research workflow.
