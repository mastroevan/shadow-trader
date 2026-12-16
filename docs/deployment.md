# Deployment

Shadow Trader deploys as three services:

- `shadow-trader-agent`: Python FastAPI OpenAI/LangGraph agent from `apps/agent`.
- `shadow-trader-api`: Node/Express API from `apps/api`.
- `shadow-trader-web`: Next.js UI from `apps/web`.

The active deployment definition is `render.yaml`.

## Required Services

Provision a PostgreSQL database before deploying the API. The API uses Prisma 7 with the `@prisma/adapter-pg` driver adapter and requires `DATABASE_URL`.

The Python agent is a separate HTTP service. The API calls it through `AGENT_URL`, which should point to the agent `/analyze` endpoint.

## Render Blueprint

1. Push the repo to GitHub.
2. Create a Render Blueprint from `render.yaml`.
3. Add the secret environment variables marked `sync: false`.
4. Deploy the agent first.
5. Deploy the API after the agent URL and database URL are set.
6. Deploy the web app after the API URL and public API key are set.

## P1 client compatibility

Deploy the API, agent and web changes together. Existing broker clients need a fresh order preview before submitting an entry.

1. Call `GET /api/watchlist/:id/broker-preview`. Display the returned symbol, side, connector, simulation status, execution mode, price levels and maximum quantity.
2. Ask the user to review the terms and choose a positive quantity up to `maxQuantity`. Send `confirmationId`, `executionMode` and that explicit `quantity` to `POST /api/watchlist/:id/broker-execute`. The server selects the connector and price levels.
3. On HTTP 409, refresh the setup and request a new confirmation. Never automatically resubmit an order. HTTP 422 means the risk gate rejected the setup or size.

Comparison results use `SPLIT` when no option has a strict majority and `INSUFFICIENT` with a null agreement score when fewer than two models succeed. Each successful comparison includes its own risk fields and trace ID.

Backtest responses include the actual first and last candle timestamps in UTC. Coinbase history is limited to 36 pages of 300 completed candles. Missing candles or a larger request produce a data error unless demo fallback was explicitly enabled. Synthetic runs support 30 to 10,800 candles at the displayed interval.

## Environment Variables

Agent service:

```text
OPENAI_API_KEY
AGENT_INTERNAL_KEY=<random shared secret, same value as API service>
OPENAI_MODEL_FAST=gpt-4o-mini
OPENAI_MODEL_DEEP=gpt-4o
GOOGLE_MODEL_FAST=gemini-3.5-flash-lite
GOOGLE_MODEL_DEEP=gemini-3.8-flash
SHADOW_TRADER_MODE=fast
FINNHUB_API_KEY
APP_ENV=production
```

API service:

```text
DATABASE_URL=<postgres connection string>
FINNHUB_API_KEY
AGENT_URL=https://shadow-trader-agent.onrender.com/analyze
AGENT_INTERNAL_KEY=<same value as agent service>
AGENT_TIMEOUT_MS=95000
NEXT_PUBLIC_FRONTEND_URL=https://shadow-trader-web.onrender.com
INTERNAL_API_KEY
BROKER_PERSISTENCE_ALERT_WEBHOOK_URL=<Discord-compatible critical alert webhook>
```

Optional, API service (all have defaults — see `.env.example` for the full list): trade risk gate tuning (`ACCOUNT_BALANCE`, `RISK_PER_TRADE_PERCENT`, `MIN_RISK_REWARD_RATIO`, `MIN_CONFIDENCE_SCORE`, `MIN_VOLUME_RATIO`, `MIN_TREND_STRENGTH`, `COOLDOWN_HOURS_AFTER_LOSS`), the startup scanner (`STARTUP_SCAN_*`), automation notifications (`DISCORD_WEBHOOK_URL`, `TWILIO_*`), tiered rate limits and SSE caps (`RATE_LIMIT_ENABLED`, `RATE_LIMIT_WINDOW_MS`, `RATE_LIMIT_GENERAL_MAX`, `RATE_LIMIT_EXPENSIVE_MAX`, `RATE_LIMIT_EXECUTION_MAX`, `MAX_SSE_STREAMS`, `SHUTDOWN_TIMEOUT_MS`), and PostgreSQL pool limits (`DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`).

Risk settings outside the ranges documented in `.env.example` use their defaults. Confirm effective values before enabling broker execution.

Set `BROKER_PERSISTENCE_ALERT_WEBHOOK_URL` to a Discord-compatible webhook before broker execution. If unset, the API uses `DISCORD_WEBHOOK_URL`, then configured Twilio SMS settings. When an accepted broker order cannot be stored, the API sends the broker order ID, symbol, mode, and quantity for manual reconciliation and returns an error to the caller. Check the alert destination with a test webhook before live trading.

The setup view shows quote and candle provider timestamps and their age at fetch time. Crypto news comes from Finnhub's crypto market feed and is filtered to headlines or summaries mentioning the selected asset; it uses the existing `FINNHUB_API_KEY`.

Web service:

```text
API_INTERNAL_BASE_URL=https://shadow-trader-api.onrender.com
INTERNAL_API_KEY=<same value as API service>
AUTH_SECRET=<random secret, e.g. `openssl rand -base64 32`>
AUTH_URL=https://shadow-trader-web.onrender.com
AUTH_GITHUB_ID=<GitHub OAuth app client ID>
AUTH_GITHUB_SECRET=<GitHub OAuth app client secret>
AUTH_ALLOWED_EMAILS=<required comma-separated email allowlist; empty denies all sign-ins>
AUTH_GOOGLE_ID=<optional Google OAuth client ID>
AUTH_GOOGLE_SECRET=<optional Google OAuth client secret>
AUTH_TRUST_HOST=true
```

`AUTH_GOOGLE_ID`/`AUTH_GOOGLE_SECRET` are optional — the "Continue with Google" button only appears on `/login` when both are set.

Broker-backed trades remain active while entry or exit orders are submitted or partially filled. Use the trade list's broker sync action to reconcile fills. A confirmed unfilled entry cancellation moves to the ledger as a canceled order; a trade moves to the closed ledger only after the broker confirms the full exit quantity and price. If an exit request fails after the API has claimed the close but before its order ID is saved, reconcile the broker account manually before retrying to avoid a duplicate exit.

## Database Migration

Production disables runtime schema creation. Run migrations from a checkout with the API development dependencies installed, using the same exported `DATABASE_URL` throughout. Check the target database and take a restorable backup before an upgrade. Pause API traffic and background workers during a legacy upgrade because rebuilding the unique ledger index can block writes.

For a fresh database or one already tracked by Prisma, use the normal release procedure from `apps/api`:

```bash
npx prisma migrate deploy && npx prisma migrate status
```

### Existing installation without Prisma history

If an earlier version created the tables automatically, a normal deploy can report P3005. First rehearse on a restored copy. Only use this one-time procedure for the legacy Shadow Trader tables in the public schema with **no migration records**. Record the counts of both tables and check representative ledger IDs and thesis payloads before and after.

```bash
cd apps/api
npm run db:baseline:legacy &&
  npx prisma migrate deploy &&
  npx prisma migrate status
```

The baseline command checks columns, primary keys, required indexes and migration history before marking only the initial migration as applied. It accepts the legacy partial ledger key. Deployment adds the P2 indexes and replaces that partial key atomically while preserving ledger IDs. If preflight fails, stop and reconcile the schema differences. Never reset a populated database or force the baseline. If the baseline succeeded but deployment was interrupted, check migration status and resume the normal release procedure. Restart services only after verifying migration status and data preservation.

For local development, use:

```bash
cd apps/api
npx prisma migrate dev
```

## Hosted URL

Default deployed web URL:

```text
https://shadow-trader-web.onrender.com
```

If service names change, update `render.yaml`, `README.md`, and the environment variable URLs.

## Verification

After deployment:

```bash
curl https://shadow-trader-agent.onrender.com/health
curl https://shadow-trader-api.onrender.com/health
```

Then run a full proof against the hosted API:

```bash
API_BASE_URL=https://shadow-trader-api.onrender.com npm run proof:e2e:btc
```
