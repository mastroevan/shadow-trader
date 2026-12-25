# Using and Testing Shadow Trader

Shadow Trader is an AI market research and paper-trading application. Enter a stock ticker or crypto pair to generate an evidence-backed thesis from live quotes, candles, headlines, and technical signals, store analysis history in PostgreSQL, and walk setups through a risk-gated Watch List → Paper Trade → Trust Ledger lifecycle.

## Prerequisites

- **Node.js 22** and npm (see `.nvmrc`)
- **Python 3.11** for the FastAPI agent
- **PostgreSQL 16+** running locally or in Docker

## Install and configure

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

- In [the root template](../.env.example), review the settings for the API and Python agent. Set `DATABASE_URL` in `.env` using your PostgreSQL role (for example, `postgresql://YOUR_ROLE@localhost:5432/shadow_trader`), `AGENT_INTERNAL_KEY`, `FINNHUB_API_KEY`, and the key for your selected AI provider.
- Next.js reads [the web template](../apps/web/.env.example) once copied to `apps/web/.env.local`. Set `AUTH_SECRET`, `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, and `AUTH_ALLOWED_EMAILS` there. Keep the local URL defaults. Google OAuth is optional and needs both Google values.
- Set the same random `INTERNAL_API_KEY` in **both** files. Use distinct random values for `AUTH_SECRET` and `AGENT_INTERNAL_KEY`. Keep database, broker, agent and AI credentials out of the web directory. Never commit either local file.

Create the database once, then apply the versioned migrations from the repository root.

```bash
createdb shadow_trader
(cd apps/api && npx prisma migrate deploy)
```

## Run Locally

Start the three services in separate terminals (agent, then API, then web):

### 1. Python Agent (port 8000)

```bash
cd apps/agent
source venv/bin/activate
uvicorn server:app --reload --host 0.0.0.0 --port 8000
```

Health check:

```bash
curl -s http://127.0.0.1:8000/health
```

### 2. Node API (port 3001)

```bash
cd apps/api
npm run dev
```

Liveness and authenticated readiness checks:

```bash
curl -s http://127.0.0.1:3001/health
# In a separate shell from the repository root, load the API key for this check.
node --env-file=.env -e 'fetch("http://127.0.0.1:3001/api/observability/health", {headers: {"x-api-key": process.env.INTERNAL_API_KEY}}).then(r => r.json()).then(console.log)'
```

### 3. Web App (port 3000)

```bash
cd apps/web
npm run dev
```

Unauthenticated web health check (returns `200` without an OAuth redirect):

```bash
curl -s http://127.0.0.1:3000/api/health
```

Open [http://localhost:3000](http://localhost:3000) and sign in with an allowlisted GitHub or Google account.

## Using the Desk

1. Select `crypto` or `stock`, enter a ticker (e.g. `BTC/USD`, `NVDA`, `AAPL`), and click **Scan Setup**.
2. Inspect the quote freshness timestamp, technical signals, multi-provider AI thesis, setup levels, server-calculated risk/reward ratio (shown separately from any unverified AI commentary), and risk explanation.
3. Watchlist confidence tiers:
   - **75%+:** auto-added to the Watch List.
   - **60–74%:** manual review — click **Add to Watch List** if desired.
   - **Below 60%:** rejected from watchlist tracking (still recorded in analysis history).
4. Lifecycle & risk gate:
   - Setups start in `Watching` and are evaluated against minimum confidence, R:R ratio, volume ratio, trend strength, position sizing, and post-loss cooldown.
   - Open a risk-sized paper trade (or preview + confirm a simulated/broker order), update mark-to-market prices, and close to the Trust Ledger.
   - Background automation (`AUTOMATION_ENABLED=false`) and startup scanning (`STARTUP_SCAN_ENABLED=false`) are disabled by default in `.env.example` and `render.yaml`; trigger automation manually via `POST /api/automation/run` or opt in via env vars.

## Local autonomous paper trading

Use one API instance and a dedicated, migrated paper database. Keep the internal API key configured on the API and web proxy. From `apps/api` on the local Mac, start the API with the following overrides after starting the agent.

```bash
DATABASE_URL="postgresql://$(whoami)@localhost:5432/shadow_trader_paper?schema=public" \
PORT=3001 AGENT_URL=http://127.0.0.1:8000/analyze \
DB_AUTO_INIT_SCHEMA=false STARTUP_SCAN_ENABLED=false \
AUTOMATION_ENABLED=true AUTOMATION_INTERVAL_MS=60000 \
ALPACA_EXECUTION_MODE=paper COINBASE_EXECUTION_MODE=paper \
npm run dev
```

Start the web app and sign in. Check the watchlist before enabling **Auto paper entries**. The switch affects all eligible watched symbols on this API. The server polls even with the browser closed. Keep the Mac awake and the API running. The default interval is 15 minutes and the minimum is one minute. Price moves between polls may be missed.

- **Review** is the startup mode. Approved triggers require confirmation. Local paper positions still receive automatic marks and exits.
- **Auto paper entries** opens eligible watchlist setups at the observed quote with server-calculated sizing and closes local paper positions at the observed stop or target crossing. The scheduler never submits broker orders. Proof records and broker positions are excluded.
- **Emergency stop** pauses entries, marks and exits. It leaves positions open. **Resume review** restores monitoring. Restarting the API also restores review mode when scheduling is enabled. For a persistent shutdown, set `AUTOMATION_ENABLED=false` and restart the API.
- **Last scan** shows activity and errors. Quotes older than two minutes are rejected. The gate checks the current price and cooldown against the saved setup, including saved confidence, volume and trend. Refresh the analysis to update these signals. Watchlist-only mode does not discover symbols or repeatedly call the AI. Skipped setups need a new watchlist submission. Pending reviews remain manual.

### Autonomous paper research

In review mode, expand **Set up autonomous research**. Enter simulated capital, a daily loss limit, and a total loss limit in USD. Select **Start paper research**. This arms automatic entries for eligible existing watchlist setups too. No deposit or brokerage connection is needed.

- The first screen starts immediately. Another is due every 15 minutes on the next scheduler tick. Each cycle considers up to 32 configured candidates, ranks those passing volume and trend checks by trend strength times relative volume capped at 3×, and requests up to two AI analyses. Continuous use can make up to 192 billable analyses per 24 hours. The score measures signal strength and does not estimate profits.
- The default universe includes NVDA, AAPL, MSFT, TSLA, META, AMZN, GOOGL, AMD, NFLX, AVGO, JPM and DIS, plus USD pairs for BTC, ETH, SOL, LTC, LINK, ADA, AVAX and DOGE. Override the stock and crypto lists using `STARTUP_SCAN_STOCK_TICKERS` and `STARTUP_SCAN_CRYPTO_TICKERS`. Leave the separate startup scanner disabled.
- Only fresh AI setups passing the risk gate can join automatically. Research may replace rejected watches or refresh its own records. Skips, pending reviews, open trades and manually approved setups are protected. Research approvals expire for automation after 15 minutes. A card can remain visible after expiry. Entry checks use the saved levels and a fresh quote. Natural language conditions are not individually interpreted at execution.
- Automatic sizing respects the original gate, remaining simulated capital, 1% of starting capital per position, remaining loss budgets and open exposure. Remaining capital subtracts historical losses and open entry value. Wins do not refill risk allowances. Both budgets reserve the greater of stop risk and current unrealized loss per position. Daily losses reset at midnight UTC. Total losses cover all retained closed trades in this database, including earlier tests, excluding proofs. Deleting ledger records changes these calculations.
- Limits block new autonomous positions. They do not force liquidation or guarantee a maximum loss. Manual actions are separate. Scheduled marks and exits continue in review. Emergency stop pauses monitoring too. Turning automatic entries back on in the same session resumes configured research. An API restart clears the settings and disarms entries. Re-enter limits to restart research.

## Historical Backtesting

Open **Backtest** to replay `Breakout Momentum`, `VWAP Pullback`, or `Mean Reversion` against historical market candles (Yahoo Finance Chart API for stocks; Coinbase Exchange with bounded pagination for crypto):

- **Initial Capital:** Editable from `$100` to `$100,000,000` (default `$10,000`), validated consistently on the client and API.
- **Lookback Period:** Choose `30d`, `60d`, `90d`, `180d`, `365d`, or a custom integer between `7` and `365` days. Lookbacks under 45 days default to `1h` candles; 45 days and above default to `1d` candles.
- **Data Provenance & Coverage:** Results display the actual data provider, exchange, historical versus synthetic classification, requested duration versus actual candle coverage (accounting for equity weekends/holidays and flagging partial coverage explicitly), data retrieval timestamp, fee/slippage assumptions, and per-trade share/unit quantities.
- **Zero-Trade Diagnostics & Unavailable Metrics:** When a strategy produces zero trades, Shadow Trader explains why (candle count, 20-bar warm-up, eligible entry bars, failed entry conditions, or insufficient capital) instead of showing an unexplained blank table. Statistically undefined metrics (e.g., Sharpe/Sortino with fewer than 2 trades or zero variance/downside, Profit Factor with zero losses) display `N/A`, preserving legitimate `0` values.
- **Synthetic Demo Opt-In:** Historical market data failures never silently fall back to synthetic candles; synthetic demo data runs only when explicitly requested via **Run Deterministic Demo** (`allowSynthetic: true`).

## Compare AI models

Add `GEMINI_API_KEY` from [Google AI Studio](https://aistudio.google.com/apikey) to the repository's root `.env` to enable Gemini locally. Keep the key out of the web app. Leave `SHADOW_TRADER_PROVIDER=openai` to keep OpenAI as the default scanner. Optional `GOOGLE_MODEL_FAST` and `GOOGLE_MODEL_DEEP` settings select the Gemini models.

Restart the Python agent after changing its environment. Open **Compare AI** and click **Refresh models** if the dialog was already open. The dialog preselects the fast model for each configured provider. Select up to five models, including fast and deep models from the same provider. Each selection can incur a separate provider charge. A configured key does not guarantee access to every model.

## Automated Tests

From the repository root with Node 22, Python 3.11 (`apps/agent/venv`), and a dedicated disposable PostgreSQL database (`TEST_DATABASE_URL`, never production):

```bash
source apps/agent/venv/bin/activate
python -m pip install -r apps/agent/requirements-dev.txt
npm run build --prefix apps/api
DATABASE_URL="" npm test
DATABASE_URL="" npm run test:integration --prefix apps/api
npm run test:browser --prefix apps/web
```

Lint, typecheck, and dependency audits:

```bash
npm run typecheck --prefix apps/api
npm run lint --prefix apps/web && (cd apps/web && npx tsc --noEmit) && npm run build --prefix apps/web
(cd apps/agent && ruff check . && pip-audit -r requirements.txt)
npm audit --prefix apps/api --omit=dev --audit-level=high
npm audit --prefix apps/web --omit=dev --audit-level=high
```

## Proof Scripts & Demo Seed

Run against a local stack with `STARTUP_SCAN_ENABLED=false` (stock/BTC proofs invoke the configured AI provider; use `npm run test:integration --prefix apps/api` for zero-cost mocked runs):

```bash
npm run proof:e2e -- --cleanup
npm run proof:e2e:btc -- --write --cleanup
bash demo/seed.sh --cleanup
```

- Proofs use per-run ownership tokens (`/api/proofs/*`) and refuse to overwrite active user setups or submit broker orders.
- Any failure automatically cleans up the run's owned lifecycle record, even when `--cleanup` is omitted.
- Omit `--cleanup` on `bash demo/seed.sh` to retain a verified `Triggered Review` demo entry on the dashboard for manual paper confirmation.

## Docker Integration Smoke Test

Build all three production images and run the isolated PostgreSQL 16 + agent + API + web smoke suite:

```bash
docker build -t shadow-trader-agent:ci apps/agent
docker build -t shadow-trader-api:ci apps/api
docker build -t shadow-trader-web:ci apps/web
bash scripts/docker_smoke.sh
```

## Troubleshooting

- **HTTP 401 on direct API calls:** Include `-H "x-api-key: $INTERNAL_API_KEY"`. Outside `development`/`test`, the API returns `500` if `INTERNAL_API_KEY` is unset.
- **HTTP 503 on `/api/observability/health`:** Check `database.reason` and `agent.reason` in the response and correlate with `X-Request-Id` in the structured JSON logs across web, API, and agent.
- **Sign-in denied:** Confirm your verified GitHub/Google email is listed in `AUTH_ALLOWED_EMAILS` (an empty allowlist denies all sign-ins) and `AUTH_TRUST_HOST=true` behind reverse proxies.
- **GitHub OAuth `InvalidCheck` / `pkceCodeVerifier value could not be parsed` or `OAuthStateError`:** This typically occurs when stale `authjs.*` browser cookies exist from a prior `AUTH_SECRET` or when starting sign-in from a different host than `AUTH_URL` (for example, opening `http://127.0.0.1:3000` when `AUTH_URL=http://localhost:3000`). Shadow Trader automatically clears stale transient OAuth cookies on failed callbacks and redirects to `/login` with a recovery prompt—open the exact `AUTH_URL` host and click **Continue with GitHub** again.
- **`npx prisma migrate dev` fails with `P1010`:** Ensure your local Postgres user owns the database and has `CREATEDB` permission for Prisma's shadow database.
- **Proof conflict (`409 PROOF_SYMBOL_CONFLICT`):** An active watchlist setup or paper trade already exists for that symbol or one of its aliases (e.g. `BTC`, `BTC-USD`, `BTC/USD`). Use an unused symbol or a disposable database.
