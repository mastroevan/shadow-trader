# Walk-Forward Strategy Validation & Overfitting Protection

## Purpose

The walk-forward validation engine (`apps/api/src/services/intelligence/walkForwardValidation.ts`, exposed at `POST /api/backtest/walk-forward`) evaluates strategies chronologically on unseen data to guard against curve-fitting, look-ahead bias, and statistically insignificant parameter selection.

## Methodology

1. **Chronological Development vs Holdout Split**:
   - Historical candles are strictly ordered chronologically and split into a **Development Set** (default 80%) and an untouched **Holdout Set** (default 20%, configurable 15%–35%).
   - No bar from the holdout set is ever visible during parameter selection.
2. **Expanding/Rolling Walk-Forward Folds**:
   - Within the Development Set, chronological folds train candidate `minRiskReward` parameters (`[1.5, 2.0, 2.5, 3.0]`) strictly on the earlier training slice (`trainStart..trainEnd`), using a drawdown-penalized and sample-shrunk objective.
   - The chosen parameter is frozen and tested strictly out-of-sample on the immediately following `testStart..testEnd` slice (zero bar overlap).
3. **Conservative Execution & Cost Modeling**:
   - Signals evaluate only on confirmed closed bars.
   - Next-bar open is observed first; when both stop loss and take profit lie within the same bar's high-low range, **stop loss is conservatively assumed to trigger first**.
   - Realistic default transaction friction (`feePercent: 0.1%`, `slippagePercent: 0.05%`) is applied on entry and exit.
4. **Parameter Stability Sweep**:
   - Tests the full `minRiskReward` grid on out-of-sample data to compute a 0–100 `stabilityScore` (`STABLE`, `MODERATE`, `FRAGILE`, or `INSUFFICIENT_DATA`).
5. **Volatility & Slippage Sensitivity**:
   - Re-evaluates out-of-sample performance under `2x` slippage stress and reports the share of high-volatility bars and return impact.
6. **Monte Carlo Trade-Sequence Resampling**:
   - Deterministic seeded bootstrap (250 iterations) on out-of-sample trade P&Ls when `oosTotalTrades >= 5`, reporting 5th/50th/95th percentile net return, 95th percentile worst drawdown, and probability of loss. Returns `null` (`N/A`) when fewer than 5 OOS trades exist.
7. **Baseline Comparison**:
   - Every fold and the holdout window are compared against chronological **Buy-and-Hold** over the exact same timestamps.

## Anti-Overfitting Promotion Guard

A strategy policy is marked `promotionEligible: true` (`VALIDATED`) **only** when ALL of the following hold:
- `dataSource === "MARKET"` (synthetic demo candles are **never** eligible for promotion)
- Out-of-sample trade count $\ge 10$
- Out-of-sample compounded return $> 0\%$
- Untouched holdout return $\ge 0\%$
- Parameter stability score $\ge 50 / 100$
- In-sample vs out-of-sample return gap $\le 8\%$

When historical market data is too short or generates fewer than 10 out-of-sample trades, the engine explicitly returns `verdict: "INSUFFICIENT_EVIDENCE"` with clear limitation warnings.

## Testing Instructions

Run the complete test suites across API, Web, Agent, Proofs, Deployment, and Browser:

```bash
# Unit & non-DB tests across all services
DATABASE_URL="" npm test

# Full PostgreSQL integration tests (uses isolated ephemeral databases per test)
DATABASE_URL="" TEST_DATABASE_URL="postgresql://$USER@localhost:5432/postgres" npm run test:integration --prefix apps/api

# Playwright Chromium browser workflow & Performance Intelligence tests
npm run test:browser --prefix apps/web

# Typechecking, lint, and Python ruff
npm run typecheck --prefix apps/api
cd apps/web && npx tsc --noEmit && npm run lint
cd apps/agent && source venv/bin/activate && ruff check .
```
