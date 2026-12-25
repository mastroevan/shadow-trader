# Adaptive Strategy Optimization Engine

## Architecture Overview

Shadow Trader's Adaptive Strategy Optimization Engine transforms autonomous paper trading into a deterministic, explainable, evidence-driven feedback loop while preserving strict paper-only safety controls and deterministic risk gates.

```
Market Data (Finnhub / Yahoo / Coinbase)
  │
  ▼
Deterministic Pre-Screen (Liquidity, Spread, Volume, Trend, Market Hours)
  │
  ▼
Market Regime Detection (Closed Candles Only, Zero Look-Ahead)
  │
  ▼
Adaptive Strategy Scoring (Empirical-Bayes Shrinkage + Cold-Start Policy + Hysteresis)
  │
  ▼
AI Thesis Generation (Budgeted, Concurrency-Limited, Retried with Backoff)
  │
  ▼
Authoritative Trade Math + Risk Gate + Tamper-Proof Portfolio Risk Controls
  │
  ├── Strategy SUSPENDED? ──► Isolated ShadowTradeEvaluation (No Account Risk)
  │
  ▼
Paper Execution + Immutable TradeIntelligenceRecord Snapshot
  │
  ▼
Exit Tracking (MFE/MAE, Net P/L, Realized R) ──► Strategy Performance Re-Evaluation
```

## Database Schema (Additive Migration `20261223150000_adaptive_strategy_engine`)

All database additions are strictly additive and never modify or drop historical `TradeLifecycleEntry` or `ThesisRecord` rows:

- `TradeIntelligenceRecord` — Immutable entry-time snapshot (`entrySnapshotJson`), strategy/regime/AI metadata, live MFE/MAE, net exit outcome, realized R-multiple, and origin separation (`AUTONOMOUS_PAPER`, `MANUAL_PAPER`, `SIMULATED_BROKER`, `DEMO`, `BACKTEST`, `SYNTHETIC`).
- `AutonomousAccountConfig` — Durable account configuration (starting capital, daily/cumulative loss limits, risk limits, mode, `emergencyStop`, `requiresReArm`, circuit breaker state).
- `StrategyProfile` — Persisted strategy state, 0–100 score, breakdown JSON, allocation multiplier (`<= 1.0`), hysteresis counters, regime scores, and shadow recovery metrics.
- `OptimizationActivityEvent` — Persistent learning activity feed (promotions, downgrades, suspensions, restorations, risk limit hits, restart recoveries, research cycles).
- `AutonomousDecisionAudit` — Structured audit log of every candidate selection, rejection, size reduction, risk block, and shadow evaluation with `requestId` and `cycleId` correlation.
- `PortfolioEquitySnapshot` — Durable portfolio equity and drawdown curve history.
- `AiUsageLedger` — Daily UTC AI request budget, provider error breakdown, and screening/acceptance counters.
- `ShadowTradeEvaluation` — Isolated shadow trades for `SUSPENDED` strategies to gather recovery evidence without opening account-level positions.

## Strategy Scoring Methodology

Each canonical strategy (`BREAKOUT_MOMENTUM`, `VWAP_PULLBACK`, `MEAN_REVERSION`, `TREND_CONTINUATION`, `RANGE_REVERSAL`) receives an explainable score from **0 to 100** using documented heuristic risk-adjusted weights (these are transparent engineering priors, not claimed to be mathematically optimal):

| Component | Weight | Rationale |
|---|---|---|
| Net Historical Expectancy (R) | 25% | Primary measure of positive net edge after fees and slippage |
| Risk-Adjusted Returns (Sharpe/Sortino) | 15% | Rewards return consistency relative to volatility and downside tail |
| Profit Factor | 15% | Gross profit to gross loss balance (capped conservatively if 0 losses) |
| Drawdown Control | 15% | Penalizes peak-to-trough capital erosion |
| Consistency & Period Stability | 10% | Early-half vs late-half expectancy stability minus loss-streak penalties |
| Recent vs Historical Trend | 10% | Detects improving or deteriorating recent momentum |
| Empirical Regime Compatibility | 5% | Uses empirical performance in target regime only when $n \ge 3$ (neutral 50 otherwise) |
| Transaction Cost Efficiency | 5% | Penalizes strategies whose edge is consumed by fees/slippage |

### Small-Sample Protection (Empirical-Bayes Shrinkage)

To prevent a strategy with 3 lucky winning trades from outranking a strategy with 100 consistently profitable trades, raw composite scores are shrunk toward neutral ($50.0$):

$$w = \frac{n}{n + k}, \quad \text{FinalScore} = 50 \cdot (1 - w) + \text{RawComposite} \cdot w$$

With default prior $k = 20$:
- At $n = 3$, $w = 0.130$: even a 95 raw score shrinks to $\approx 55.9$.
- At $n = 100$, $w = 0.833$: an 85 raw score reaches $\approx 79.2$.

## Cold-Start Behavior

- Forward-tested trades (`AUTONOMOUS_PAPER`, `MANUAL_PAPER`, `SIMULATED_BROKER`) are strictly separated from `BACKTEST`, `DEMO`, and `SYNTHETIC` data.
- At $n < 5$ forward trades (`INSUFFICIENT_DATA`), eligible strategies remain active with neutral preferences, conservative allocation (`60%`), and a bounded exploration tie-breaker (`+3.0` points) so the system never deadlocks waiting for historical trades.
- Optional out-of-sample backtest priors are strictly capped at $\le 15\%$ influence at $n = 0$ and decay linearly to $0\%$ by $n = 10$ forward trades.

## Strategy Lifecycle States & Hysteresis

| State | Entry Criteria | Allocation Cap | Notes |
|---|---|---|---|
| `INSUFFICIENT_DATA` | $n < 5$ forward trades | 60% | Cold-start eligible; protected from premature suspension |
| `OBSERVATION` | $5 \le n < 15$ | 75% | Accumulating evidence; only suspended on severe capital breach |
| `ACTIVE` | $n \ge 15$, score $\ge 50$ | 90% | Standard forward operation |
| `PREFERRED` | $n \ge 30$, score $\ge 70$, positive expectancy, PF $\ge 1.25$, DD $\le 12\%$ | 100% | Highest ranking priority; never exceeds user risk limits |
| `REDUCED_PRIORITY` | $n \ge 15$, score $< 45$ or degradation warning | 35%–50% | De-prioritized and sized down |
| `SUSPENDED` | Severe drawdown ($\ge 15\%$), $\ge 6$ consecutive losses, or score $< 30$ with critical degradation | 0% | Opens isolated shadow evaluations only; never blocks exits on existing open positions |
| `RECOVERY` | Was `SUSPENDED` + $\ge 5$ closed shadow trades with WR $\ge 45\%$ and positive shadow expectancy | 35% | Restores to `ACTIVE` after $\ge 8$ profitable forward recovery trades |

Non-emergency transitions require `hysteresisCycles = 2` consecutive evaluation cycles meeting the target state, preventing whipsaw from short-term noise.

## Market Regime Detection

`classifyMarketRegime` classifies instruments deterministically into:
- `STRONG_BULLISH_TREND`, `STRONG_BEARISH_TREND`, `SIDEWAYS_RANGING`, `HIGH_VOLATILITY`, `LOW_VOLATILITY`, `BREAKOUT_CONDITIONS`, `MEAN_REVERSION_CONDITIONS`, `UNCERTAIN_INSUFFICIENT_DATA`.

Indicators computed strictly from **confirmed closed candles** at or before the decision timestamp (`closedCandles`): ATR(14), ATR%, realized log-return volatility, EMA(9/20/50) alignment and slope, RSI(14), VWAP distance, relative volume, range expansion, 20-bar channel breakout, z-score, and Wilder ADX(14). Stocks and cryptocurrencies use separate volatility and slope calibration thresholds.

## Known Limitations

- Past paper or historical performance never guarantees future profitability.
- US equity market-hours detection uses approximate UTC regular session hours rather than a full exchange holiday calendar.
- Correlation clusters are static sector/asset groupings rather than rolling covariance matrices.
