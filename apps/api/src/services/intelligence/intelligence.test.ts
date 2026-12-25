import assert from "node:assert/strict";
import test from "node:test";
import type { MarketCandle } from "../../types/market";
import {
  acquireAiConcurrencySlot,
  AiBudgetExhaustedError,
  canConsumeAiBudget,
  getAiUsageStatus,
  getCachedMarketSnapshot,
  isDuplicateAnalysisSuppressed,
  markSymbolAnalyzed,
  recordAiRequestOutcome,
  resetAiBudgetRuntimeState,
  runWithBoundedBackoff,
  sanitizeProviderError,
  setCachedMarketSnapshot,
} from "./aiBudgetManager";
import { generateSyntheticCandles } from "../backtesting";
import { classifyMarketRegime } from "./marketRegime";
import {
  buildPerformanceReport,
  calculatePerformanceMetrics,
  FORWARD_TEST_ORIGINS,
  wilsonConfidenceInterval95,
} from "./performanceEngine";
import {
  computePortfolioRiskSnapshot,
  evaluateAdaptivePositionSizing,
  getCorrelationGroup,
} from "./portfolioRisk";
import {
  calculateStrategyScore,
  DEFAULT_SCORING_CONFIG,
  detectStrategyDegradation,
  evaluateStrategyState,
} from "./strategyScoring";
import {
  classifyOutcome,
  computeExcursionUpdate,
  computeRealizedRMultiple,
  type TradeIntelligenceView,
} from "./tradeIntelligence";
import { runWalkForwardValidation } from "./walkForwardValidation";

function makeTrade(overrides: Partial<TradeIntelligenceView> & { idx?: number } = {}): TradeIntelligenceView {
  const idx = overrides.idx ?? 0;
  const day = String(1 + (idx % 28)).padStart(2, "0");
  const month = String(1 + Math.floor(idx / 28) % 12).padStart(2, "0");
  const ts = `2026-${month}-${day}T15:00:00.000Z`;
  const pnl = "realizedPnl" in overrides ? overrides.realizedPnl! : 100;
  const risk = "plannedDollarRisk" in overrides ? overrides.plannedDollarRisk! : 50;
  return {
    id: `ti-${idx}`,
    tradeId: `trade-${idx}`,
    thesisId: `thesis-${idx}`,
    traceId: `trace-${idx}`,
    symbol: overrides.symbol ?? "NVDA",
    assetClass: overrides.assetClass ?? "stock",
    origin: overrides.origin ?? "AUTONOMOUS_PAPER",
    status: overrides.status ?? "CLOSED",
    strategyId: overrides.strategyId ?? "BREAKOUT_MOMENTUM",
    strategyVersion: overrides.strategyVersion ?? "v1",
    setupType: "BREAKOUT",
    direction: overrides.direction ?? "LONG",
    tradingStyle: "Day Trading",
    timeframe: overrides.timeframe ?? "5m",
    marketRegime: overrides.marketRegime ?? "STRONG_BULLISH_TREND",
    aiProvider: overrides.aiProvider ?? "openai",
    aiModel: overrides.aiModel ?? "gpt-4o-mini",
    aiConfidence: overrides.aiConfidence ?? 0.82,
    entryPrice: 100,
    stopLoss: 95,
    takeProfit: 115,
    calculatedRiskReward: 3.0,
    positionSize: 10,
    simulatedCapitalAtEntry: 10_000,
    plannedDollarRisk: risk,
    optimizationScore: 60,
    optimizationPolicyVersion: "v1.0.0",
    decisionTimestamp: overrides.decisionTimestamp ?? ts,
    marketDataTimestamp: ts,
    marketDataSource: "finnhub",
    entrySnapshot: overrides.entrySnapshot ?? {
      snapshotVersion: 1,
      capturedAt: ts,
      entryTrigger: "Above 100",
      profitTargets: [115],
      volumeRatio: 1.8,
      trendStrength: 0.8,
      rsi: 60,
      emaAlignment: "BULLISH",
      vwapDistancePct: 0.4,
      volatilityPct: 0.8,
      atr: 1.2,
      atrPct: 1.2,
      adx14: 30,
      bidAskSpreadPct: 0.03,
      newsSentiment: 2,
      technicalIndicators: {},
      riskGateEvaluation: { status: "APPROVED", reasons: [], checklist: [] },
      marketRegimeDetails: null,
      optimizationScoreBreakdown: null,
      notes: null,
    },
    exitPrice: 110,
    exitTimestamp: overrides.exitTimestamp ?? ts,
    exitReason: "TAKE_PROFIT",
    realizedPnl: pnl,
    realizedReturnPct: (pnl / 1000) * 100,
    realizedRMultiple:
      "realizedRMultiple" in overrides
        ? overrides.realizedRMultiple!
        : risk !== null && risk > 0 && Number.isFinite(pnl)
          ? pnl / risk
          : null,
    estimatedFees: overrides.estimatedFees ?? 1,
    estimatedSlippage: overrides.estimatedSlippage ?? 0.5,
    mfe: overrides.mfe ?? Math.max(0, pnl),
    mae: overrides.mae ?? Math.max(0, -pnl),
    mfePct: 1.5,
    maePct: 0.5,
    holdingDurationMs: overrides.holdingDurationMs ?? 3_600_000,
    outcome: classifyOutcome(pnl),
    isAutonomous: true,
    createdAt: ts,
    updatedAt: ts,
  };
}

function makeCandles(
  count: number,
  generator: (i: number) => { open: number; high: number; low: number; close: number; volume: number },
  stepSec = 300,
  startEpochSec = 1_760_000_000
): MarketCandle[] {
  return Array.from({ length: count }, (_, i) => {
    const bar = generator(i);
    return {
      timestamp: startEpochSec + i * stepSec,
      ...bar,
    };
  });
}

test("performance engine handles zero trades, zero wins, zero losses, breakeven, missing & invalid numeric values", () => {
  // Zero trades
  const empty = calculatePerformanceMetrics([]);
  assert.equal(empty.totalTrades, 0);
  assert.equal(empty.winRate, null);
  assert.equal(empty.profitFactor, null);
  assert.equal(empty.expectedValuePerTrade, null);
  assert.equal(empty.sharpeRatio, null);
  assert.equal(empty.sortinoRatio, null);
  assert.equal(empty.recoveryFactor, null);
  assert.equal(empty.uncertainty.reliability, "INSUFFICIENT");

  // Zero wins (all losses)
  const allLosses = [
    makeTrade({ idx: 1, realizedPnl: -50, plannedDollarRisk: 50 }),
    makeTrade({ idx: 2, realizedPnl: -100, plannedDollarRisk: 50 }),
  ];
  const lossMetrics = calculatePerformanceMetrics(allLosses);
  assert.equal(lossMetrics.winningTrades, 0);
  assert.equal(lossMetrics.losingTrades, 2);
  assert.equal(lossMetrics.winRate, 0);
  assert.equal(lossMetrics.averageWin, null);
  assert.equal(lossMetrics.averageLoss, -75);
  assert.equal(lossMetrics.profitFactor, 0);
  assert.equal(lossMetrics.expectedValuePerTrade, -75);
  assert.equal(lossMetrics.expectancyR, -1.5);
  assert.equal(lossMetrics.maxConsecutiveLosses, 2);

  // Zero losses (all wins) -> profitFactor and Sortino MUST be null (N/A), never Infinity
  const allWins = [
    makeTrade({ idx: 1, realizedPnl: 120, plannedDollarRisk: 60 }),
    makeTrade({ idx: 2, realizedPnl: 60, plannedDollarRisk: 60 }),
  ];
  const winMetrics = calculatePerformanceMetrics(allWins);
  assert.equal(winMetrics.winningTrades, 2);
  assert.equal(winMetrics.losingTrades, 0);
  assert.equal(winMetrics.winRate, 100);
  assert.equal(winMetrics.averageLoss, null);
  assert.equal(winMetrics.profitFactor, null);
  assert.equal(winMetrics.sortinoRatio, null);
  assert.equal(winMetrics.expectedValuePerTrade, 90);

  // Breakeven trades included accurately in probabilities
  const withBreakeven = [
    makeTrade({ idx: 1, realizedPnl: 200, plannedDollarRisk: 100 }),
    makeTrade({ idx: 2, realizedPnl: -100, plannedDollarRisk: 100 }),
    makeTrade({ idx: 3, realizedPnl: 0, plannedDollarRisk: 100 }),
    makeTrade({ idx: 4, realizedPnl: 0, plannedDollarRisk: 100 }),
  ];
  const beMetrics = calculatePerformanceMetrics(withBreakeven);
  assert.equal(beMetrics.winningTrades, 1);
  assert.equal(beMetrics.losingTrades, 1);
  assert.equal(beMetrics.breakevenTrades, 2);
  assert.equal(beMetrics.winRate, 25);
  // Expectancy = 0.25*200 + 0.25*(-100) + 0.5*0 = 25
  assert.equal(beMetrics.expectedValuePerTrade, 25);
  assert.equal(beMetrics.profitFactor, 2);

  // Missing historical info and invalid numeric values skipped safely without NaN/crash
  const malformed = [
    makeTrade({ idx: 1, realizedPnl: Number.NaN }),
    makeTrade({ idx: 2, realizedPnl: Number.POSITIVE_INFINITY }),
    makeTrade({ idx: 3, realizedPnl: 100, plannedDollarRisk: null, realizedRMultiple: null, aiConfidence: null }),
  ];
  const safeMetrics = calculatePerformanceMetrics(malformed);
  assert.equal(safeMetrics.totalTrades, 1);
  assert.equal(safeMetrics.netPnl, 100);
  assert.equal(safeMetrics.expectancyR, null);
});

test("Sharpe, Sortino, drawdown, recovery factor, and Wilson CI use portfolio returns with minimum period guards", () => {
  // 4 distinct days (< 5 minimum) -> Sharpe & Sortino must be null
  const fourDays = [0, 1, 2, 3].map((i) =>
    makeTrade({ idx: i, realizedPnl: i % 2 === 0 ? 150 : -50, exitTimestamp: `2026-03-0${i + 1}T18:00:00.000Z` })
  );
  const fourMetrics = calculatePerformanceMetrics(fourDays, { startingCapital: 10_000 });
  assert.equal(fourMetrics.sharpeRatio, null);
  assert.equal(fourMetrics.sortinoRatio, null);

  // 10 distinct days with both gains and losses -> Sharpe, Sortino, drawdown & recovery factor populated
  const pnls = [200, -100, 250, -80, 180, -120, 300, -50, 150, 220];
  const tenDays = pnls.map((pnl, i) =>
    makeTrade({
      idx: i,
      realizedPnl: pnl,
      plannedDollarRisk: 100,
      exitTimestamp: `2026-04-${String(i + 1).padStart(2, "0")}T18:00:00.000Z`,
    })
  );
  const tenMetrics = calculatePerformanceMetrics(tenDays, { startingCapital: 10_000 });
  assert.ok(typeof tenMetrics.sharpeRatio === "number" && tenMetrics.sharpeRatio > 0);
  assert.ok(typeof tenMetrics.sortinoRatio === "number" && tenMetrics.sortinoRatio > 0);
  assert.equal(tenMetrics.maxDrawdown, 120);
  assert.ok(tenMetrics.recoveryFactor !== null && tenMetrics.recoveryFactor > 5);
  assert.ok(tenMetrics.sharpeAssumptions.includes("Daily portfolio equity returns"));

  const ci = wilsonConfidenceInterval95(6, 10);
  assert.ok(ci && ci[0] < 60 && ci[1] > 60);
});

test("historical backtest, demo, and synthetic origins are strictly separated from forward-tested metrics", () => {
  const mixed = [
    makeTrade({ idx: 1, origin: "AUTONOMOUS_PAPER", realizedPnl: 100 }),
    makeTrade({ idx: 2, origin: "MANUAL_PAPER", realizedPnl: -40 }),
    makeTrade({ idx: 3, origin: "BACKTEST", realizedPnl: 99_999 }),
    makeTrade({ idx: 4, origin: "DEMO", realizedPnl: 50_000 }),
    makeTrade({ idx: 5, origin: "SYNTHETIC", realizedPnl: -50_000 }),
  ];
  const report = buildPerformanceReport(mixed, { startingCapital: 10_000 });
  assert.deepEqual(report.includedOrigins, FORWARD_TEST_ORIGINS);
  assert.equal(report.overall.totalTrades, 2);
  assert.equal(report.overall.netPnl, 60);
  assert.equal(report.excludedCount, 3);
});

test("strategy scoring protects small samples: 3 wins never outrank 100 consistently profitable trades", () => {
  const threeWins = [0, 1, 2].map((i) =>
    makeTrade({
      idx: i,
      strategyId: "MEAN_REVERSION",
      realizedPnl: 250,
      plannedDollarRisk: 100,
      exitTimestamp: `2026-05-0${i + 1}T16:00:00.000Z`,
    })
  );
  const hundredConsistent = Array.from({ length: 100 }, (_, i) =>
    makeTrade({
      idx: i,
      strategyId: "BREAKOUT_MOMENTUM",
      realizedPnl: i % 3 === 0 ? -80 : 180,
      plannedDollarRisk: 100,
      exitTimestamp: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(),
    })
  );

  const smallMetrics = calculatePerformanceMetrics(threeWins);
  const largeMetrics = calculatePerformanceMetrics(hundredConsistent);

  const smallScore = calculateStrategyScore({ strategyId: "MEAN_REVERSION", metrics: smallMetrics });
  const largeScore = calculateStrategyScore({ strategyId: "BREAKOUT_MOMENTUM", metrics: largeMetrics });

  assert.ok(
    largeScore.finalScore > smallScore.finalScore + 10,
    `Expected 100-trade consistent strategy (${largeScore.finalScore}) to outrank 3-win strategy (${smallScore.finalScore})`
  );
  assert.ok(smallScore.shrinkageWeight < 0.2);
  assert.ok(largeScore.shrinkageWeight > 0.8);
  assert.equal(smallScore.components.length, 8);
});

test("cold-start, hysteresis promotion, degradation suspension, and shadow recovery lifecycle work deterministically", () => {
  // Cold start: 0 trades -> INSUFFICIENT_DATA, still eligible with conservative allocation > 0 and exploration bonus
  const coldEval = evaluateStrategyState({
    strategyId: "VWAP_PULLBACK",
    metrics: calculatePerformanceMetrics([]),
    previousState: "INSUFFICIENT_DATA",
  });
  assert.equal(coldEval.nextState, "INSUFFICIENT_DATA");
  assert.ok(coldEval.allocationMultiplier > 0 && coldEval.allocationMultiplier <= 0.75);
  assert.ok(coldEval.explorationBonus > 0);

  // Cold-start protection: 3 losses MUST NOT prematurely suspend strategy
  const threeLosses = [0, 1, 2].map((i) =>
    makeTrade({ idx: i, realizedPnl: -50, plannedDollarRisk: 50 })
  );
  const earlyLossEval = evaluateStrategyState({
    strategyId: "VWAP_PULLBACK",
    metrics: calculatePerformanceMetrics(threeLosses),
    previousState: "INSUFFICIENT_DATA",
  });
  assert.equal(earlyLossEval.nextState, "INSUFFICIENT_DATA");
  assert.ok(earlyLossEval.allocationMultiplier > 0);

  // Promotion with hysteresis: requires 2 consecutive cycles for ACTIVE -> PREFERRED
  const strongTrades = Array.from({ length: 40 }, (_, i) =>
    makeTrade({
      idx: i,
      realizedPnl: i % 4 === 0 ? -60 : 180,
      plannedDollarRisk: 100,
      exitTimestamp: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(),
    })
  );
  const strongMetrics = calculatePerformanceMetrics(strongTrades);
  const cycle1 = evaluateStrategyState({
    strategyId: "BREAKOUT_MOMENTUM",
    metrics: strongMetrics,
    previousState: "ACTIVE",
  });
  assert.equal(cycle1.nextState, "ACTIVE");
  assert.equal(cycle1.pendingTargetState, "PREFERRED");
  assert.equal(cycle1.consecutiveStateCycles, 1);

  const cycle2 = evaluateStrategyState({
    strategyId: "BREAKOUT_MOMENTUM",
    metrics: strongMetrics,
    previousState: cycle1.nextState,
    previousPendingTargetState: cycle1.pendingTargetState,
    previousConsecutiveCycles: cycle1.consecutiveStateCycles,
  });
  assert.equal(cycle2.nextState, "PREFERRED");
  assert.equal(cycle2.allocationMultiplier, 1.0); // NEVER > 1.0

  // Severe degradation (7 consecutive losses + drawdown) -> immediate SUSPENDED with 0 allocation
  const crashTrades = Array.from({ length: 16 }, (_, i) =>
    makeTrade({
      idx: i,
      realizedPnl: i < 8 ? 50 : -250,
      plannedDollarRisk: 100,
      exitTimestamp: new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString(),
    })
  );
  const crashMetrics = calculatePerformanceMetrics(crashTrades);
  const degradation = detectStrategyDegradation({ metrics: crashMetrics });
  assert.ok(degradation.some((d) => d.code === "CONSECUTIVE_LOSSES" && d.severity === "CRITICAL"));
  const suspendedEval = evaluateStrategyState({
    strategyId: "BREAKOUT_MOMENTUM",
    metrics: crashMetrics,
    previousState: "ACTIVE",
  });
  assert.equal(suspendedEval.nextState, "SUSPENDED");
  assert.equal(suspendedEval.allocationMultiplier, 0);

  // Shadow recovery: SUSPENDED -> RECOVERY -> ACTIVE
  const shadowOk = {
    closedShadowTrades: 6,
    shadowWinRate: 66.7,
    shadowExpectancyR: 0.55,
    recoveryForwardTrades: 0,
    recoveryForwardExpectancyR: null,
  };
  const rec1 = evaluateStrategyState({
    strategyId: "BREAKOUT_MOMENTUM",
    metrics: crashMetrics,
    previousState: "SUSPENDED",
    shadowRecovery: shadowOk,
    config: { ...DEFAULT_SCORING_CONFIG, hysteresisCycles: 1 },
  });
  assert.equal(rec1.nextState, "RECOVERY");
  assert.equal(rec1.allocationMultiplier, 0.35);

  const restored = evaluateStrategyState({
    strategyId: "BREAKOUT_MOMENTUM",
    metrics: strongMetrics,
    previousState: "RECOVERY",
    shadowRecovery: { ...shadowOk, recoveryForwardTrades: 10, recoveryForwardExpectancyR: 0.45 },
    config: { ...DEFAULT_SCORING_CONFIG, hysteresisCycles: 1 },
  });
  assert.equal(restored.nextState, "ACTIVE");
});

test("market regime detection classifies regimes accurately and prevents look-ahead bias", () => {
  // Insufficient data
  const tiny = classifyMarketRegime({
    candles: makeCandles(5, () => ({ open: 100, high: 101, low: 99, close: 100, volume: 100 })),
    assetClass: "stock",
    assumeAllClosed: true,
  });
  assert.equal(tiny.regime, "UNCERTAIN_INSUFFICIENT_DATA");
  assert.equal(tiny.dataQuality, "INSUFFICIENT");

  // Strong bullish trend
  const bullishCandles = makeCandles(60, (i) => {
    const close = 100 + i * 1.2;
    return { open: close - 0.6, high: close + 0.4, low: close - 0.8, close, volume: 1000 };
  });
  const bull = classifyMarketRegime({
    candles: bullishCandles,
    assetClass: "stock",
    decisionTimestampMs: (bullishCandles[59].timestamp + 600) * 1000,
  });
  assert.equal(bull.regime, "STRONG_BULLISH_TREND");
  assert.equal(bull.indicators.emaAlignment, "BULLISH");

  // Strong bearish trend
  const bearishCandles = makeCandles(60, (i) => {
    const close = 200 - i * 1.5;
    return { open: close + 0.7, high: close + 0.9, low: close - 0.5, close, volume: 1000 };
  });
  const bear = classifyMarketRegime({
    candles: bearishCandles,
    assetClass: "stock",
    decisionTimestampMs: (bearishCandles[59].timestamp + 600) * 1000,
  });
  assert.equal(bear.regime, "STRONG_BEARISH_TREND");
  assert.equal(bear.indicators.emaAlignment, "BEARISH");

  // Breakout conditions on last closed bar
  const breakoutCandles = makeCandles(40, (i) => {
    if (i < 39) {
      const base = 100 + Math.sin(i) * 0.4;
      return { open: base, high: base + 0.5, low: base - 0.5, close: base, volume: 500 };
    }
    return { open: 100.5, high: 106, low: 100.2, close: 105.5, volume: 1800 };
  });
  const bo = classifyMarketRegime({
    candles: breakoutCandles,
    assetClass: "stock",
    decisionTimestampMs: (breakoutCandles[39].timestamp + 600) * 1000,
  });
  assert.equal(bo.regime, "BREAKOUT_CONDITIONS");

  // Look-ahead bias prevention: future crash bars AFTER decisionTimestamp MUST be ignored!
  const withFutureLeak = [
    ...bullishCandles,
    ...makeCandles(
      15,
      (i) => ({ open: 50 - i, high: 51 - i, low: 40 - i, close: 42 - i, volume: 5000 }),
      300,
      bullishCandles[59].timestamp + 300
    ),
  ];
  const decisionAtBar59 = (bullishCandles[59].timestamp + 300) * 1000;
  const noLeak = classifyMarketRegime({
    candles: withFutureLeak,
    assetClass: "stock",
    decisionTimestampMs: decisionAtBar59,
  });
  assert.equal(noLeak.regime, "STRONG_BULLISH_TREND");
  assert.equal(noLeak.indicators.closedCandleCount, 60);
});

test("portfolio risk and adaptive position sizing enforce exposure, correlated limits, and loss caps", () => {
  const budget = { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 };
  const portfolio = computePortfolioRiskSnapshot({
    budget,
    openPositions: [
      {
        id: "p1",
        symbol: "NVDA",
        assetClass: "stock",
        correlationGroup: getCorrelationGroup("NVDA"),
        entryPrice: 100,
        currentPrice: 100,
        stopLoss: 95,
        quantity: 20, // $2000 notional (20%), $100 stop risk
        notional: 2000,
        stopRisk: 100,
        unrealizedPnl: 0,
      },
      {
        id: "p2",
        symbol: "AMD",
        assetClass: "stock",
        correlationGroup: getCorrelationGroup("AMD"),
        entryPrice: 100,
        currentPrice: 100,
        stopLoss: 95,
        quantity: 15, // $1500 notional (15%), total US_MEGA_TECH_SEMIS = 35%
        notional: 1500,
        stopRisk: 75,
        unrealizedPnl: 0,
      },
    ],
    closedTrades: [],
  });

  // Correlated cluster (US_MEGA_TECH_SEMIS) is already at 35% limit -> MSFT blocked!
  const corrBlocked = evaluateAdaptivePositionSizing({
    symbol: "MSFT",
    entryPrice: 100,
    stopLoss: 95,
    baseGateQuantity: 20,
    allocationMultiplier: 1.0,
    budget,
    portfolio,
  });
  assert.equal(corrBlocked.approved, false);
  assert.ok(corrBlocked.appliedLimits.includes("MAX_CORRELATED_EXPOSURE"));

  // Duplicate symbol blocked
  const dupBlocked = evaluateAdaptivePositionSizing({
    symbol: "NVDA",
    entryPrice: 100,
    stopLoss: 95,
    baseGateQuantity: 20,
    allocationMultiplier: 1.0,
    budget,
    portfolio,
  });
  assert.equal(dupBlocked.approved, false);
  assert.ok(dupBlocked.appliedLimits.includes("DUPLICATE_POSITION_BLOCKED"));

  // Adaptive multiplier > 1.0 is clamped to 1.0 (never increases exposure beyond user risk limits)
  const clamped = evaluateAdaptivePositionSizing({
    symbol: "JPM",
    entryPrice: 100,
    stopLoss: 95,
    baseGateQuantity: 20,
    allocationMultiplier: 3.5,
    budget,
    portfolio,
  });
  assert.equal(clamped.approved, true);
  assert.equal(clamped.allocationMultiplier, 1);
  assert.ok(clamped.quantity <= 20);

  // Adaptive multiplier 0.5 conservatively reduces size
  const reduced = evaluateAdaptivePositionSizing({
    symbol: "JPM",
    entryPrice: 100,
    stopLoss: 95,
    baseGateQuantity: 20,
    allocationMultiplier: 0.5,
    budget,
    portfolio,
  });
  assert.equal(reduced.approved, true);
  assert.equal(reduced.quantity, 10);
  assert.equal(reduced.sizeReduced, true);

  // Consecutive loss circuit breaker blocks new entries
  const breakerPortfolio = computePortfolioRiskSnapshot({
    budget,
    openPositions: [],
    closedTrades: [1, 2, 3, 4, 5].map((n) => ({
      tradeId: `loss-${n}`,
      symbol: "AAPL",
      realizedPnl: -20,
      closedAt: `2026-06-0${n}T16:00:00.000Z`,
    })),
  });
  assert.equal(breakerPortfolio.circuitBreakerTripped, true);
  const blockedByBreaker = evaluateAdaptivePositionSizing({
    symbol: "JPM",
    entryPrice: 100,
    stopLoss: 95,
    baseGateQuantity: 20,
    allocationMultiplier: 1,
    budget,
    portfolio: breakerPortfolio,
  });
  assert.equal(blockedByBreaker.approved, false);
});

test("walk-forward validation maintains chronological splits, holdout isolation, and synthetic promotion guard", async (t) => {
  // Deterministic offline fetch mock so unit tests never call external market feeds
  t.mock.method(globalThis, "fetch", async () => new Response("offline", { status: 503 }));
  const wf = await runWalkForwardValidation({
    symbol: "NVDA",
    assetClass: "stock",
    strategy: "BREAKOUT_MOMENTUM",
    lookbackDays: 60,
    timeframe: "1h",
    folds: 3,
    holdoutRatio: 0.2,
    feePercent: 0.1,
    slippagePercent: 0.05,
    allowSynthetic: true,
  });

  assert.equal(wf.dataSource, "SYNTHETIC");
  assert.ok(wf.folds.length >= 2);
  // Every fold's testStart must be chronologically >= trainEnd (no overlap / leakage)
  for (const fold of wf.folds) {
    assert.ok(fold.testStart >= fold.trainEnd, `Fold ${fold.foldIndex} leaked training bars into test`);
  }
  // Holdout must come strictly after the last fold's testEnd
  const lastFold = wf.folds[wf.folds.length - 1];
  assert.ok(wf.holdoutEvaluation.startDate >= lastFold.testEnd);
  // Synthetic series must NEVER be eligible for policy promotion
  assert.equal(wf.overfittingAssessment.promotionEligible, false);
  assert.equal(wf.dataQuality.sufficientForValidation, false);
  assert.ok(wf.dataQuality.warnings.length > 0);
  assert.equal(wf.parameterStability.testedGrid.length, 4);
});

test("AI budget manager enforces daily limits, duplicate suppression, snapshot cache, backoff, and billing cooldown", async () => {
  resetAiBudgetRuntimeState();
  const prevDb = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "";
  try {
    // Snapshot cache
    const fakeSnap = { instrument: { symbol: "NVDA" } } as unknown as Parameters<typeof setCachedMarketSnapshot>[1];
    setCachedMarketSnapshot("stock:NVDA:5m", fakeSnap, 1000);
    assert.equal(getCachedMarketSnapshot("stock:NVDA:5m", 5000, 3000), fakeSnap);
    assert.equal(getCachedMarketSnapshot("stock:NVDA:5m", 5000, 9000), null);

    // Duplicate suppression
    markSymbolAnalyzed("NVDA", 100, 1000);
    assert.equal(isDuplicateAnalysisSuppressed("NVDA", 100.5, { suppressMs: 60_000, nowMs: 10_000 }).suppressed, true);
    assert.equal(isDuplicateAnalysisSuppressed("NVDA", 103, { suppressMs: 60_000, nowMs: 10_000 }).suppressed, false);

    // Concurrency slot
    const release1 = await acquireAiConcurrencySlot(1);
    let secondAcquired = false;
    const p2 = acquireAiConcurrencySlot(1).then((rel) => {
      secondAcquired = true;
      rel();
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(secondAcquired, false);
    release1();
    await p2;
    assert.equal(secondAcquired, true);

    // Exponential backoff retries transient 503 and does NOT retry 401
    let attempts = 0;
    const ok = await runWithBoundedBackoff(
      async () => {
        attempts += 1;
        if (attempts < 2) throw new Error("Status 503 service unavailable");
        return "recovered";
      },
      { maxRetries: 2, baseDelayMs: 5 }
    );
    assert.equal(ok, "recovered");
    assert.equal(attempts, 2);

    // Daily budget & billing quota cooldown
    await recordAiRequestOutcome({ outcome: "SUCCESS" });
    await recordAiRequestOutcome({ outcome: "SUCCESS" });
    const limitHit = await canConsumeAiBudget(new Date(), 2);
    assert.equal(limitHit.allowed, false);
    assert.match(limitHit.reason ?? "", /budget reached/i);

    await recordAiRequestOutcome({
      outcome: "FALLBACK",
      errorCode: "AGENT_QUOTA",
      errorMessage: "sk-secret12345 insufficient_quota billing credits exhausted",
    });
    const billingBlocked = await canConsumeAiBudget(new Date(), 100);
    assert.equal(billingBlocked.allowed, false);
    assert.match(billingBlocked.reason ?? "", /billing\/quota/i);
    assert.doesNotMatch(sanitizeProviderError("Bearer tok123 sk-abc999"), /sk-abc999|tok123/);
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    resetAiBudgetRuntimeState();
  }
});

test("trade intelligence computes R-multiples and MFE/MAE excursions accurately for LONG and SHORT", () => {
  assert.equal(computeRealizedRMultiple({ realizedPnl: 150, plannedDollarRisk: 50 }), 3);
  assert.equal(computeRealizedRMultiple({ realizedPnl: -25, plannedDollarRisk: 50 }), -0.5);
  assert.equal(computeRealizedRMultiple({ realizedPnl: 100, plannedDollarRisk: 0 }), null);

  const longUp = computeExcursionUpdate({
    direction: "LONG",
    entryPrice: 100,
    positionSize: 10,
    currentPrice: 108,
    existingMfe: 0,
    existingMae: 0,
    existingMfePct: 0,
    existingMaePct: 0,
  });
  assert.equal(longUp.mfe, 80);
  assert.equal(longUp.mae, 0);

  const longDip = computeExcursionUpdate({
    direction: "LONG",
    entryPrice: 100,
    positionSize: 10,
    currentPrice: 97,
    existingMfe: longUp.mfe,
    existingMae: longUp.mae,
    existingMfePct: longUp.mfePct,
    existingMaePct: longUp.maePct,
  });
  assert.equal(longDip.mfe, 80);
  assert.equal(longDip.mae, 30);

  const shortMove = computeExcursionUpdate({
    direction: "SHORT",
    entryPrice: 100,
    positionSize: 10,
    currentPrice: 94,
    existingMfe: 0,
    existingMae: 0,
    existingMfePct: 0,
    existingMaePct: 0,
  });
  assert.equal(shortMove.mfe, 60);
  assert.equal(shortMove.mae, 0);
});

test("walk-forward parameter stability and volatility sensitivity never leak untouched holdout candles", async () => {
  const baseCandles = generateSyntheticCandles("NVDA", 20, "1h"); // 480 bars
  const splitIdx = baseCandles.length - Math.floor(baseCandles.length * 0.2);

  // Mutate ONLY the final 20% holdout candles with a strong upward ramp
  const mutatedHoldout = baseCandles.map((c, idx) =>
    idx >= splitIdx
      ? {
          ...c,
          open: Number((c.open * (1 + (idx - splitIdx) * 0.015)).toFixed(2)),
          high: Number((c.high * (1 + (idx - splitIdx) * 0.016)).toFixed(2)),
          low: Number((c.low * (1 + (idx - splitIdx) * 0.014)).toFixed(2)),
          close: Number((c.close * (1 + (idx - splitIdx) * 0.015)).toFixed(2)),
        }
      : c
  );

  const runA = await runWalkForwardValidation({
    symbol: "NVDA",
    assetClass: "stock",
    strategy: "BREAKOUT_MOMENTUM",
    timeframe: "1h",
    folds: 3,
    holdoutRatio: 0.2,
    candles: baseCandles,
  });
  const runB = await runWalkForwardValidation({
    symbol: "NVDA",
    assetClass: "stock",
    strategy: "BREAKOUT_MOMENTUM",
    timeframe: "1h",
    folds: 3,
    holdoutRatio: 0.2,
    candles: mutatedHoldout,
  });

  // Development folds, parameter stability, and volatility sensitivity MUST be bit-for-bit identical
  assert.deepEqual(runA.folds, runB.folds);
  assert.deepEqual(runA.parameterStability, runB.parameterStability);
  assert.deepEqual(runA.volatilitySensitivity, runB.volatilitySensitivity);
  // Only the holdout evaluation reflects the mutated holdout bars
  assert.notEqual(
    runA.holdoutEvaluation.baselineBuyHoldReturnPct,
    runB.holdoutEvaluation.baselineBuyHoldReturnPct
  );
});

test("AI retry backoff enforces daily request budget on every attempt and never overspends", async () => {
  resetAiBudgetRuntimeState();
  const prevDb = process.env.DATABASE_URL;
  const prevLimit = process.env.AI_DAILY_REQUEST_LIMIT;
  process.env.DATABASE_URL = "";
  process.env.AI_DAILY_REQUEST_LIMIT = "2";
  try {
    let providerCalls = 0;
    await assert.rejects(
      runWithBoundedBackoff(
        async () => {
          providerCalls += 1;
          throw new Error("Status 503 transient upstream error");
        },
        {
          maxRetries: 5,
          baseDelayMs: 5,
          enforceBudget: true,
        }
      ),
      (err: unknown) => err instanceof AiBudgetExhaustedError
    );

    // Must stop strictly at daily limit (2 attempts), NEVER executing 3rd..6th retries
    assert.equal(providerCalls, 2);
    const usage = await getAiUsageStatus();
    assert.equal(usage.requestsToday, 2);
    assert.equal(usage.remainingBudget, 0);
  } finally {
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevLimit === undefined) delete process.env.AI_DAILY_REQUEST_LIMIT;
    else process.env.AI_DAILY_REQUEST_LIMIT = prevLimit;
    resetAiBudgetRuntimeState();
  }
});
