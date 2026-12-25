# Autonomous Paper Trading Operations Guide

## Safety Guarantees

- **LIVE TRADING IS DISABLED** for all autonomous research, optimization, and paper execution workflows.
- Both `ALPACA_EXECUTION_MODE` and `COINBASE_EXECUTION_MODE` must remain `paper` for autonomous mode to be available.
- AI agents may propose setups and narratives, but the deterministic Node/TypeScript backend retains sole authority over trade mathematics, risk gates, portfolio risk limits, and simulated fills.
- The optimization engine may **reduce** position sizes (multiplier $\in [0, 1.0]$) when performance deteriorates, and can **never** increase user-defined loss limits or risk tolerance.
- No martingale, loss-chasing, or doubling after losses is implemented.

## User Configuration (4 Primary Controls)

Users configure only four primary parameters via the dashboard or `POST /api/intelligence/config`:

1. **Starting Simulated Capital** (`startingCapital`, USD)
2. **Maximum Daily Loss** (`maxDailyLoss`, USD, resets at midnight UTC)
3. **Maximum Cumulative Loss** (`maxCumulativeLoss`, USD, persists across restarts and days)
4. **Autonomous Trading Enabled** (`autonomousEnabled`, boolean)

## Portfolio Risk & Loss-Limit Enforcement

All limits are enforced server-side inside serialized PostgreSQL advisory-lock transactions (`pg_advisory_xact_lock`):

- **Tamper-Proof Loss Accounting**: Daily and cumulative losses are computed from the union of `TradeLifecycleEntry` and immutable `TradeIntelligenceRecord` rows. Deleting or clearing displayed Trust Ledger entries **cannot** reset or bypass daily or cumulative loss limits.
- **Reserved Risk & Capital**: Open positions reserve both entry notional and `max(stopLossRisk, unrealizedLoss)` against available capital and remaining daily/cumulative loss budgets.
- **Portfolio Exposure Caps** (configurable defaults in `portfolioRisk.ts`):
  - Max simultaneous open positions: `5`
  - Max total portfolio exposure: `60%` of capital
  - Max single-symbol exposure: `20%` of capital
  - Max asset-class exposure (stocks vs crypto): `50%` of capital
  - Max correlated cluster exposure (e.g., `CRYPTO_MAJORS`, `US_MEGA_TECH_SEMIS`): `35%` of capital
  - Max account drawdown limit: `20%`
  - Consecutive-loss circuit breaker: `5` consecutive account losses pauses new entries
  - Post-loss symbol cooldown: `24` hours across canonical symbol aliases (e.g., `BTC/USD` and `BTC-USD`)

## Persistence & Restart Recovery

All account settings, loss budgets, strategy profiles, equity snapshots, learning events, and decision audits are persisted in PostgreSQL:

1. On API startup, `recoverAutomationScheduler()` restores `AutonomousAccountConfig` from PostgreSQL.
2. Open paper positions are reconciled and authoritative account balances are reconstructed.
3. **Emergency Stop** state is preserved across restarts — if Emergency Stop was active before shutdown, the system restarts in `stopped` mode.
4. **Explicit Re-Arming Required**: If `mode` was `automatic` before restart/crash/deployment, the API disarms to `review` mode with `requiresReArm = true` so autonomous entries **never** silently resume without explicit user confirmation. Protective monitoring of existing open positions remains safe in `review` mode unless Emergency Stop is active.

## AI Cost & Resource Management (Local MacBook Air Profile)

Environment variables (safe defaults in `.env.example`):

- `AI_DAILY_REQUEST_LIMIT=40` — Hard daily UTC ceiling on autonomous AI requests.
- `AI_MAX_CONCURRENT_REQUESTS=2` — Async semaphore capping parallel AI calls.
- `AI_MAX_RETRIES=2` & `AI_RETRY_BASE_DELAY_MS=500` — Bounded exponential backoff for transient 429/5xx errors (never retries 401/403/402 billing errors).
- `MARKET_SNAPSHOT_CACHE_TTL_MS=45000` — Bounded TTL snapshot cache.
- `DUPLICATE_ANALYSIS_SUPPRESS_MS=600000` — Suppresses repeat AI analyses on unchanged symbols within 10 minutes unless price moves $\ge 1.5\%$.
- `AI_PROVIDER_COOLDOWN_MS=900000` — Pauses AI calls cleanly when quota/billing exhaustion occurs; never fabricates fake AI responses.
- `RESPECT_MARKET_HOURS=false` — Set to `true` to restrict autonomous equity screening to approximate US regular trading hours while keeping crypto 24/7.

## Local Startup Instructions

Requires **Node.js 22** (`.nvmrc`), **Python 3.11**, and **PostgreSQL 16**.

```bash
# 1. Apply Prisma migrations to your local PostgreSQL database
cd apps/api && npx prisma migrate deploy && npm run prisma:generate

# 2. Start the Python FastAPI agent (Terminal 1)
cd apps/agent && source venv/bin/activate && uvicorn server:app --reload --port 8000

# 3. Start the Node/Express API (Terminal 2)
cd apps/api && npm run dev

# 4. Start the Next.js Web Dashboard (Terminal 3)
cd apps/web && npm run dev
```

## Troubleshooting

- **Automation shows "Disabled on server"**: Ensure `AUTOMATION_ENABLED=true`, `ALPACA_EXECUTION_MODE=paper`, and `COINBASE_EXECUTION_MODE=paper` in `.env`.
- **Restart re-arm banner appears**: This is intentional safety behavior after any API restart. Review limits and toggle **Auto paper entries** to re-arm.
- **Emergency Stop**: Click **Emergency stop** at any time to immediately halt all autonomous scans and research; click **Resume review** when safe.
