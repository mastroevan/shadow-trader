# Performance Intelligence & Attribution Reference

## Overview

The Performance Intelligence Engine (`apps/api/src/services/intelligence/performanceEngine.ts`) computes deterministic, backend-authoritative performance metrics across forward-tested paper trades and exposes them via `GET /api/intelligence/overview` and `GET /api/intelligence/strategies`.

## Data Integrity & Origin Separation

- Entry-time decision features are stored as an **immutable** JSON snapshot (`TradeIntelligenceRecord.entrySnapshotJson`) when a trade opens. Post-entry information is never backfilled into historical entry snapshots.
- Legacy trades opened before Phase 2 are migrated/closed with explicit `null` / `UNKNOWN` values for unavailable entry indicators; missing fields are never fabricated.
- Forward-tested origins (`AUTONOMOUS_PAPER`, `MANUAL_PAPER`, `SIMULATED_BROKER`) are strictly isolated from `BACKTEST`, `DEMO`, and `SYNTHETIC` records.

## Mathematical Formulas

All realized metrics use **net P/L after estimated fees and slippage**.

- **Outcome Classification**:
  - Win: $\text{PnL} > 10^{-6}$
  - Loss: $\text{PnL} < -10^{-6}$
  - Breakeven: $|\text{PnL}| \le 10^{-6}$
- **Win Rate**: $\frac{N_{\text{win}}}{N_{\text{total}}} \times 100\%$ (`N/A` when $N_{\text{total}} = 0$).
- **Expected Value per Trade (\$)**:
  $$E[\text{PnL}] = P(\text{win}) \cdot \overline{\text{Win}} + P(\text{loss}) \cdot \overline{\text{Loss}} + P(\text{breakeven}) \cdot 0$$
  (where $\overline{\text{Loss}} < 0$).
- **Realized R-Multiple & Expectancy (R)**:
  $$R_i = \frac{\text{PnL}_i}{\text{PlannedDollarRisk}_i}, \quad E[R] = \frac{1}{m}\sum_{i=1}^{m} R_i$$
  (`N/A` if planned risk is missing or zero).
- **Profit Factor**: $\frac{\sum \text{Wins}}{\left|\sum \text{Losses}\right|}$ (`N/A` when gross loss $= 0$ or $N_{\text{total}} = 0$; never `Infinity`).
- **Drawdown & Recovery Factor**:
  - Peak-to-trough dollar and percentage drawdown tracked on cumulative simulated equity starting from `startingCapital`.
  - Recovery Factor: $\frac{\text{Net PnL}}{\text{Max Drawdown}}$ (`N/A` when $\text{Max Drawdown} = 0$).
- **Sharpe & Sortino Ratios**:
  - Computed strictly from chronologically aggregated **daily portfolio returns** ($r_d = \frac{\text{DailyPnL}_d}{\text{StartOfDayEquity}_d}$), with $R_f = 0$, annualized by $\sqrt{252}$ (equities/mixed) or $\sqrt{365}$ (crypto-only).
  - Requires at least **5 distinct return days** and non-zero sample standard deviation (Sharpe) / downside deviation (Sortino). Otherwise returned as `null` and displayed as `N/A`. Individual trade dollar P&Ls are never silently annualized.
- **Statistical Uncertainty**:
  - Win-rate 95% Wilson score confidence interval.
  - Expectancy standard error $\text{SE} = \frac{s}{\sqrt{n}}$ and 95% normal CI ($\bar{x} \pm 1.96 \cdot \text{SE}$).
  - Reliability tiers: `INSUFFICIENT` ($n < 5$), `LOW` ($5 \le n < 15$), `MODERATE` ($15 \le n < 30$), `HIGH` ($n \ge 30$).

## Attribution Dimensions

Performance is attributed across:
1. Strategy (`BREAKOUT_MOMENTUM`, `VWAP_PULLBACK`, `MEAN_REVERSION`, `TREND_CONTINUATION`, `RANGE_REVERSAL`, `UNKNOWN`)
2. Asset Class (`stock`, `crypto`)
3. Symbol
4. Direction (`LONG`, `SHORT`)
5. Market Regime
6. Timeframe
7. AI Confidence Range (`<65%`, `65%-75%`, `75%-85%`, `85%+`)
8. Relative Volume Range (`<1.2x`, `1.2x-1.8x`, `1.8x-2.5x`, `2.5x+`)
9. Trend Strength Range
10. Time of Day (UTC session buckets)
11. AI Provider / Model
12. Strategy Version

## Dashboard Usage

The **Performance Intelligence** section at the bottom of the main desk displays:
- **Portfolio Overview**: Live simulated equity, available/reserved capital, realized/unrealized P/L, daily & cumulative loss remaining, and drawdown.
- **Strategy Leaderboard**: Sortable/scrollable table with state badges, 0–100 scores, sample sizes, and click-to-inspect **Score Breakdowns**.
- **Market Regime Panel**: Current regime classification, confidence/data quality, compatible strategies, and suspended/avoided strategies.
- **AI Budget & Resource Controls**: Daily request usage, remaining budget, screening funnel, and provider errors.
- **Performance Charts**: Accessible tabbed charts (Equity & Return, Drawdown, Rolling Expectancy, Strategy Comparison, Win/Loss Distribution, By Market Regime, By Asset Class).
- **Learning Activity Feed** & **Decision Explanation Panel**: Full auditability from candidate screening through risk approval and exit.
