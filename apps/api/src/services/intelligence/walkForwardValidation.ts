import type { MarketCandle, Timeframe } from "../../types/market";
import { isCryptoInstrument, isValidTickerFormat, resolveInstrument } from "../../utils/symbols";
import {
  BacktestValidationError,
  generateSyntheticCandles,
  normalizeCandles,
  resolveBacktestTimeframe,
  runBacktest,
  type BacktestStrategy,
} from "../backtesting";
import { getHistoricalCandlesWithMeta } from "../marketSnapshot";

export type WalkForwardRequest = {
  symbol: string;
  assetClass?: string;
  strategy?: BacktestStrategy;
  lookbackDays?: number;
  timeframe?: string;
  initialCapital?: number;
  riskPerTradePercent?: number;
  feePercent?: number;
  slippagePercent?: number;
  folds?: number;
  holdoutRatio?: number;
  allowSynthetic?: boolean;
  candles?: MarketCandle[];
};

export type WalkForwardFoldResult = {
  foldIndex: number;
  trainStart: string;
  trainEnd: string;
  testStart: string;
  testEnd: string;
  trainBars: number;
  testBars: number;
  selectedMinRiskReward: number;
  inSampleReturnPct: number;
  inSampleTrades: number;
  outOfSampleReturnPct: number;
  outOfSampleTrades: number;
  outOfSampleWinRate: number | null;
  outOfSampleProfitFactor: number | null;
  outOfSampleMaxDrawdownPct: number;
  baselineBuyHoldReturnPct: number;
};

export type ParameterStabilityPoint = {
  minRiskReward: number;
  trades: number;
  netReturnPct: number;
  profitFactor: number | null;
  maxDrawdownPct: number;
};

export type VolatilitySensitivityResult = {
  stressSlippageMultiplier: number;
  baseOosReturnPct: number;
  stressedOosReturnPct: number;
  returnImpactPct: number;
  highVolBarSharePct: number;
  resilient: boolean;
};

export type MonteCarloSummary = {
  iterations: number;
  sampleTrades: number;
  p5NetReturnPct: number;
  p50NetReturnPct: number;
  p95NetReturnPct: number;
  p95MaxDrawdownPct: number;
  probabilityOfLossPct: number;
};

export type WalkForwardValidationResult = {
  symbol: string;
  assetClass: "stock" | "crypto";
  strategy: BacktestStrategy;
  timeframe: Timeframe;
  dataSource: "MARKET" | "SYNTHETIC";
  dataProvider: string;
  dataQuality: {
    totalCandles: number;
    developmentCandles: number;
    holdoutCandles: number;
    sufficientForValidation: boolean;
    warnings: string[];
  };
  costModel: {
    feePercent: number;
    slippagePercent: number;
    executionAssumption: string;
  };
  folds: WalkForwardFoldResult[];
  inSampleAggregate: {
    averageReturnPct: number;
    totalTrades: number;
  };
  outOfSampleAggregate: {
    compoundedReturnPct: number;
    averageFoldReturnPct: number;
    totalTrades: number;
    winRate: number | null;
    profitFactor: number | null;
    expectancyDollars: number | null;
    maxDrawdownPct: number;
    baselineBuyHoldReturnPct: number;
    excessReturnVsBaselinePct: number;
  };
  holdoutEvaluation: {
    startDate: string;
    endDate: string;
    bars: number;
    selectedMinRiskReward: number;
    netReturnPct: number;
    totalTrades: number;
    winRate: number | null;
    profitFactor: number | null;
    maxDrawdownPct: number;
    baselineBuyHoldReturnPct: number;
  };
  parameterStability: {
    testedGrid: ParameterStabilityPoint[];
    stabilityScore: number; // 0..100
    assessment: "STABLE" | "MODERATE" | "FRAGILE" | "INSUFFICIENT_DATA";
  };
  volatilitySensitivity: VolatilitySensitivityResult;
  monteCarlo: MonteCarloSummary | null;
  overfittingAssessment: {
    inSampleVsOosGapPct: number;
    promotionEligible: boolean;
    verdict: "VALIDATED" | "CAUTION_OVERFIT_RISK" | "INSUFFICIENT_EVIDENCE" | "REJECTED";
    reasons: string[];
  };
};

const PARAM_GRID = [1.5, 2.0, 2.5, 3.0];
const MIN_TOTAL_WF_BARS = 120;
const MIN_SEGMENT_BARS = 35;

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function isoDate(ts: number): string {
  const ms = ts < 1_000_000_000_000 ? ts * 1000 : ts;
  return new Date(ms).toISOString().slice(0, 10);
}

function computeBuyHoldReturnPct(candles: MarketCandle[]): number {
  if (candles.length < 2) return 0;
  const first = candles[0].close;
  const last = candles[candles.length - 1].close;
  if (!(first > 0) || !(last > 0)) return 0;
  return round2(((last - first) / first) * 100);
}

function createSeededRng(seedStr: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function runMonteCarloSequence(
  tradePnls: number[],
  initialCapital: number,
  seedStr: string,
  iterations = 250
): MonteCarloSummary | null {
  if (tradePnls.length < 5 || initialCapital <= 0) return null;
  const rng = createSeededRng(seedStr);
  const netReturns: number[] = [];
  const maxDrawdowns: number[] = [];
  let lossRuns = 0;

  for (let iter = 0; iter < iterations; iter++) {
    let eq = initialCapital;
    let peak = initialCapital;
    let maxDdPct = 0;
    for (let j = 0; j < tradePnls.length; j++) {
      const idx = Math.floor(rng() * tradePnls.length);
      eq += tradePnls[idx];
      if (eq > peak) peak = eq;
      const ddPct = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
      if (ddPct > maxDdPct) maxDdPct = ddPct;
    }
    const retPct = ((eq - initialCapital) / initialCapital) * 100;
    netReturns.push(retPct);
    maxDrawdowns.push(maxDdPct);
    if (retPct < 0) lossRuns += 1;
  }

  netReturns.sort((a, b) => a - b);
  maxDrawdowns.sort((a, b) => a - b);
  const pct = (arr: number[], p: number) => arr[Math.min(arr.length - 1, Math.floor(arr.length * p))];

  return {
    iterations,
    sampleTrades: tradePnls.length,
    p5NetReturnPct: round2(pct(netReturns, 0.05)),
    p50NetReturnPct: round2(pct(netReturns, 0.5)),
    p95NetReturnPct: round2(pct(netReturns, 0.95)),
    p95MaxDrawdownPct: round2(pct(maxDrawdowns, 0.95)),
    probabilityOfLossPct: round2((lossRuns / iterations) * 100),
  };
}

/**
 * Chronological Walk-Forward Validation with strict Holdout separation,
 * parameter stability sweeps, volatility/slippage stress testing, Monte Carlo
 * trade-sequence resampling, and anti-overfitting promotion guards.
 */
export async function runWalkForwardValidation(
  request: WalkForwardRequest
): Promise<WalkForwardValidationResult> {
  const rawSymbol = String(request.symbol ?? "").trim();
  if (!rawSymbol || !isValidTickerFormat(rawSymbol)) {
    throw new BacktestValidationError(400, "INVALID_SYMBOL", "A valid ticker symbol is required.");
  }

  const strategy: BacktestStrategy = request.strategy ?? "BREAKOUT_MOMENTUM";
  const lookbackDays = Math.min(365, Math.max(30, Math.round(request.lookbackDays ?? 180)));
  const initialCapital = Math.min(100_000_000, Math.max(100, request.initialCapital ?? 10_000));
  const riskPerTradePercent = Math.min(5, Math.max(0.1, request.riskPerTradePercent ?? 1.0));
  // Realistic default execution friction
  const feePercent = Math.min(5, Math.max(0, request.feePercent ?? 0.1));
  const slippagePercent = Math.min(5, Math.max(0, request.slippagePercent ?? 0.05));
  const requestedFolds = Math.min(6, Math.max(2, Math.round(request.folds ?? 3)));
  const holdoutRatio = Math.min(0.35, Math.max(0.15, request.holdoutRatio ?? 0.2));

  const instrument = resolveInstrument({
    symbol: rawSymbol,
    assetClass: request.assetClass,
    timeframe: request.timeframe,
  });
  const symbol = instrument.displaySymbol || instrument.symbol;
  const isCrypto = isCryptoInstrument(instrument);
  const timeframe = resolveBacktestTimeframe(request.timeframe, lookbackDays);

  let candles: MarketCandle[] = [];
  let dataSource: "MARKET" | "SYNTHETIC" = "MARKET";
  let dataProvider = isCrypto ? "coinbase-exchange" : "yahoo-chart-api";
  const warnings: string[] = [];

  if (Array.isArray(request.candles)) {
    candles = normalizeCandles(request.candles);
    dataProvider = "custom-candles";
  } else {
    try {
      const fetched = await getHistoricalCandlesWithMeta(instrument, lookbackDays, timeframe);
      candles = normalizeCandles(fetched.candles);
      dataProvider = fetched.provider;
    } catch (error) {
      if (!request.allowSynthetic) {
        throw new BacktestValidationError(
          422,
          "INSUFFICIENT_MARKET_DATA",
          `Could not fetch market history for walk-forward validation: ${error instanceof Error ? error.message : "feed unavailable"}`,
          { canUseSynthetic: true }
        );
      }
    }
  }

  if (candles.length < MIN_TOTAL_WF_BARS) {
    if (!request.allowSynthetic) {
      throw new BacktestValidationError(
        422,
        "INSUFFICIENT_MARKET_DATA",
        `Walk-forward validation requires at least ${MIN_TOTAL_WF_BARS} historical candles; received ${candles.length}.`,
        { receivedBars: candles.length, requiredBars: MIN_TOTAL_WF_BARS, canUseSynthetic: true }
      );
    }
    dataSource = "SYNTHETIC";
    dataProvider = "synthetic-demo";
    const synthTf: Timeframe = timeframe === "1d" ? "1h" : timeframe;
    candles = generateSyntheticCandles(symbol, Math.max(30, Math.min(lookbackDays, 60)), synthTf);
    warnings.push("Synthetic demo series used; synthetic results MUST NEVER be used to promote live/paper strategy policies.");
  }

  // Strictly separate chronological Development (train/validation) and untouched Holdout datasets
  const holdoutBarsCount = Math.max(MIN_SEGMENT_BARS, Math.floor(candles.length * holdoutRatio));
  const devBarsCount = candles.length - holdoutBarsCount;
  if (devBarsCount < MIN_SEGMENT_BARS * 2) {
    throw new BacktestValidationError(
      422,
      "INSUFFICIENT_MARKET_DATA",
      `Not enough historical candles (${candles.length}) to partition non-overlapping walk-forward and holdout windows.`
    );
  }

  const devCandles = candles.slice(0, devBarsCount);
  const holdoutCandles = candles.slice(devBarsCount);

  // Build chronological expanding/rolling walk-forward folds strictly within devCandles
  const actualFolds = Math.min(
    requestedFolds,
    Math.max(1, Math.floor((devCandles.length - MIN_SEGMENT_BARS) / MIN_SEGMENT_BARS))
  );
  const testChunkSize = Math.max(
    MIN_SEGMENT_BARS,
    Math.floor((devCandles.length - MIN_SEGMENT_BARS) / actualFolds)
  );

  const folds: WalkForwardFoldResult[] = [];
  const allOosTradePnls: number[] = [];
  let oosWins = 0;
  let oosLosses = 0;
  let oosGrossProfit = 0;
  let oosGrossLoss = 0;
  let oosMaxDdPct = 0;
  let oosCompoundedMultiplier = 1;
  let inSampleTotalTrades = 0;
  let inSampleReturnSum = 0;

  const selectedParamCounts = new Map<number, number>();

  for (let f = 0; f < actualFolds; f++) {
    const trainEndIdx = devCandles.length - (actualFolds - f) * testChunkSize;
    const testStartIdx = trainEndIdx; // strictly chronological: zero overlap with training bars
    const testEndIdx = Math.min(devCandles.length, testStartIdx + testChunkSize);

    const trainSlice = devCandles.slice(0, trainEndIdx);
    const testSlice = devCandles.slice(testStartIdx, testEndIdx);
    if (trainSlice.length < MIN_SEGMENT_BARS || testSlice.length < MIN_SEGMENT_BARS) continue;

    // 1. Optimize minRiskReward strictly on trainSlice
    let bestParam = 2.0;
    let bestTrainScore = -Infinity;
    let bestTrainReturn = 0;
    let bestTrainTrades = 0;

    for (const candidateRR of PARAM_GRID) {
      const trainRes = await runBacktest({
        symbol,
        assetClass: isCrypto ? "crypto" : "stock",
        strategy,
        timeframe,
        initialCapital,
        riskPerTradePercent,
        minRiskReward: candidateRR,
        feePercent,
        slippagePercent,
        candles: trainSlice,
      });
      // Penalize drawdown & tiny trade counts so we don't pick a lucky 1-trade outlier
      const tradeConfidence = trainRes.totalTrades / (trainRes.totalTrades + 5);
      const objective =
        (trainRes.netReturnPercent - trainRes.maxDrawdownPercent * 0.75) * tradeConfidence;
      if (objective > bestTrainScore) {
        bestTrainScore = objective;
        bestParam = candidateRR;
        bestTrainReturn = trainRes.netReturnPercent;
        bestTrainTrades = trainRes.totalTrades;
      }
    }

    selectedParamCounts.set(bestParam, (selectedParamCounts.get(bestParam) ?? 0) + 1);

    // 2. Evaluate FROZEN parameter strictly out-of-sample on testSlice
    const oosRes = await runBacktest({
      symbol,
      assetClass: isCrypto ? "crypto" : "stock",
      strategy,
      timeframe,
      initialCapital,
      riskPerTradePercent,
      minRiskReward: bestParam,
      feePercent,
      slippagePercent,
      candles: testSlice,
    });

    inSampleTotalTrades += bestTrainTrades;
    inSampleReturnSum += bestTrainReturn;
    oosCompoundedMultiplier *= 1 + oosRes.netReturnPercent / 100;
    if (oosRes.maxDrawdownPercent > oosMaxDdPct) oosMaxDdPct = oosRes.maxDrawdownPercent;

    for (const tr of oosRes.trades) {
      allOosTradePnls.push(tr.pnl);
      if (tr.pnl > 1e-6) {
        oosWins += 1;
        oosGrossProfit += tr.pnl;
      } else if (tr.pnl < -1e-6) {
        oosLosses += 1;
        oosGrossLoss += Math.abs(tr.pnl);
      }
    }

    folds.push({
      foldIndex: f + 1,
      trainStart: isoDate(trainSlice[0].timestamp),
      trainEnd: isoDate(trainSlice[trainSlice.length - 1].timestamp),
      testStart: isoDate(testSlice[0].timestamp),
      testEnd: isoDate(testSlice[testSlice.length - 1].timestamp),
      trainBars: trainSlice.length,
      testBars: testSlice.length,
      selectedMinRiskReward: bestParam,
      inSampleReturnPct: round2(bestTrainReturn),
      inSampleTrades: bestTrainTrades,
      outOfSampleReturnPct: round2(oosRes.netReturnPercent),
      outOfSampleTrades: oosRes.totalTrades,
      outOfSampleWinRate: oosRes.winRate,
      outOfSampleProfitFactor: oosRes.profitFactor,
      outOfSampleMaxDrawdownPct: oosRes.maxDrawdownPercent,
      baselineBuyHoldReturnPct: computeBuyHoldReturnPct(testSlice),
    });
  }

  // Pick modal parameter chosen across walk-forward folds for untouched holdout evaluation
  let modalParam = 2.0;
  let modalCount = -1;
  for (const [param, count] of selectedParamCounts.entries()) {
    if (count > modalCount) {
      modalCount = count;
      modalParam = param;
    }
  }

  // 3. Untouched Holdout Dataset Evaluation
  const holdoutRes = await runBacktest({
    symbol,
    assetClass: isCrypto ? "crypto" : "stock",
    strategy,
    timeframe,
    initialCapital,
    riskPerTradePercent,
    minRiskReward: modalParam,
    feePercent,
    slippagePercent,
    candles: holdoutCandles,
  });

  // 4. Parameter Stability Analysis strictly on Development OOS folds (NEVER touching holdoutCandles!)
  const devOosSpanCandles = devCandles.slice(Math.max(0, devCandles.length - testChunkSize * actualFolds));
  const testedGrid: ParameterStabilityPoint[] = [];
  for (const paramRR of PARAM_GRID) {
    const res = await runBacktest({
      symbol,
      assetClass: isCrypto ? "crypto" : "stock",
      strategy,
      timeframe,
      initialCapital,
      riskPerTradePercent,
      minRiskReward: paramRR,
      feePercent,
      slippagePercent,
      candles: devOosSpanCandles,
    });
    testedGrid.push({
      minRiskReward: paramRR,
      trades: res.totalTrades,
      netReturnPct: round2(res.netReturnPercent),
      profitFactor: res.profitFactor,
      maxDrawdownPct: res.maxDrawdownPercent,
    });
  }

  const gridReturns = testedGrid.map((g) => g.netReturnPct);
  const gridTradesTotal = testedGrid.reduce((s, g) => s + g.trades, 0);
  let stabilityScore = 0;
  let stabilityAssessment: WalkForwardValidationResult["parameterStability"]["assessment"] = "INSUFFICIENT_DATA";
  if (gridTradesTotal >= 8) {
    const avgG = gridReturns.reduce((s, v) => s + v, 0) / gridReturns.length;
    const stdG = Math.sqrt(
      gridReturns.reduce((s, v) => s + (v - avgG) ** 2, 0) / gridReturns.length
    );
    const positiveShare = testedGrid.filter((g) => g.netReturnPct >= 0).length / testedGrid.length;
    stabilityScore = round2(Math.max(0, Math.min(100, 70 * positiveShare + Math.max(0, 30 - stdG * 3))));
    stabilityAssessment =
      stabilityScore >= 70 ? "STABLE" : stabilityScore >= 45 ? "MODERATE" : "FRAGILE";
  }

  // 5. Volatility & Slippage Stress Testing strictly on Development OOS folds (holdout remains untouched!)
  const stressedSlippage = Math.min(5, Math.max(0.1, slippagePercent * 2));
  const baseSpanRes = await runBacktest({
    symbol,
    assetClass: isCrypto ? "crypto" : "stock",
    strategy,
    timeframe,
    initialCapital,
    riskPerTradePercent,
    minRiskReward: modalParam,
    feePercent,
    slippagePercent,
    candles: devOosSpanCandles,
  });
  const stressedRes = await runBacktest({
    symbol,
    assetClass: isCrypto ? "crypto" : "stock",
    strategy,
    timeframe,
    initialCapital,
    riskPerTradePercent,
    minRiskReward: modalParam,
    feePercent,
    slippagePercent: stressedSlippage,
    candles: devOosSpanCandles,
  });
  const highVolBars = devOosSpanCandles.filter(
    (c) => c.close > 0 && ((c.high - c.low) / c.close) * 100 >= (isCrypto ? 3.0 : 2.0)
  ).length;
  const highVolBarSharePct =
    devOosSpanCandles.length > 0 ? round2((highVolBars / devOosSpanCandles.length) * 100) : 0;
  const returnImpactPct = round2(stressedRes.netReturnPercent - baseSpanRes.netReturnPercent);

  const volatilitySensitivity: VolatilitySensitivityResult = {
    stressSlippageMultiplier: 2,
    baseOosReturnPct: round2(baseSpanRes.netReturnPercent),
    stressedOosReturnPct: round2(stressedRes.netReturnPercent),
    returnImpactPct,
    highVolBarSharePct,
    resilient: stressedRes.netReturnPercent >= 0 || Math.abs(returnImpactPct) <= 2.5,
  };

  // 6. Aggregate OOS metrics + Monte Carlo resampling
  const oosTotalTrades = allOosTradePnls.length;
  const oosCompoundedReturnPct = round2((oosCompoundedMultiplier - 1) * 100);
  const avgFoldReturnPct =
    folds.length > 0
      ? round2(folds.reduce((s, f) => s + f.outOfSampleReturnPct, 0) / folds.length)
      : 0;
  const avgInSampleReturnPct =
    folds.length > 0 ? round2(inSampleReturnSum / folds.length) : 0;
  const oosBaselineReturnPct = computeBuyHoldReturnPct(
    devCandles.slice(Math.max(0, devCandles.length - testChunkSize * actualFolds))
  );
  const oosWinRate = oosTotalTrades > 0 ? round2((oosWins / oosTotalTrades) * 100) : null;
  const oosProfitFactor =
    oosGrossLoss > 0 ? round2(oosGrossProfit / oosGrossLoss) : null;
  const oosExpectancyDollars =
    oosTotalTrades > 0
      ? round2(allOosTradePnls.reduce((s, v) => s + v, 0) / oosTotalTrades)
      : null;

  const monteCarlo = runMonteCarloSequence(
    allOosTradePnls,
    initialCapital,
    `${symbol}:${strategy}:${timeframe}:${oosTotalTrades}`
  );

  // 7. Overfitting & Statistical Sufficiency Verdict
  const inSampleVsOosGapPct = round2(avgInSampleReturnPct - avgFoldReturnPct);
  const reasons: string[] = [];

  if (dataSource === "SYNTHETIC") {
    reasons.push("Synthetic demo data cannot validate live or forward-tested strategy performance.");
  }
  if (oosTotalTrades < 10) {
    warnings.push(
      `Only ${oosTotalTrades} out-of-sample trades generated across ${folds.length} folds; statistical power is insufficient.`
    );
    reasons.push(`Insufficient out-of-sample trade sample (${oosTotalTrades} < 10 minimum).`);
  }
  if (inSampleVsOosGapPct > 5 && avgFoldReturnPct < 0) {
    reasons.push(
      `Significant in-sample (${avgInSampleReturnPct}%) vs out-of-sample (${avgFoldReturnPct}%) degradation suggests overfitting.`
    );
  }
  if (stabilityAssessment === "FRAGILE") {
    reasons.push(`Parameter stability is fragile (${stabilityScore}/100 across R:R grid).`);
  }
  if (holdoutRes.netReturnPercent < 0 && holdoutRes.totalTrades > 0) {
    reasons.push(`Untouched holdout return was negative (${holdoutRes.netReturnPercent}%).`);
  }
  if (oosCompoundedReturnPct <= 0 && oosTotalTrades >= 10) {
    reasons.push(`Out-of-sample compounded return was non-positive (${oosCompoundedReturnPct}%).`);
  }

  let verdict: WalkForwardValidationResult["overfittingAssessment"]["verdict"];
  if (dataSource === "SYNTHETIC" || oosTotalTrades < 10) {
    verdict = "INSUFFICIENT_EVIDENCE";
  } else if (
    oosCompoundedReturnPct > 0 &&
    holdoutRes.netReturnPercent >= 0 &&
    stabilityScore >= 50 &&
    !(inSampleVsOosGapPct > 8)
  ) {
    verdict = "VALIDATED";
    reasons.push("Passed chronological out-of-sample, holdout, and parameter stability checks.");
  } else if (inSampleVsOosGapPct > 5 || stabilityAssessment === "FRAGILE") {
    verdict = "CAUTION_OVERFIT_RISK";
  } else {
    verdict = "REJECTED";
  }

  return {
    symbol,
    assetClass: isCrypto ? "crypto" : "stock",
    strategy,
    timeframe,
    dataSource,
    dataProvider,
    dataQuality: {
      totalCandles: candles.length,
      developmentCandles: devCandles.length,
      holdoutCandles: holdoutCandles.length,
      sufficientForValidation: dataSource === "MARKET" && oosTotalTrades >= 10,
      warnings,
    },
    costModel: {
      feePercent,
      slippagePercent,
      executionAssumption:
        "Conservative bar-close signal evaluation; open observed first on subsequent bars, stop-loss filled before take-profit on ambiguous intrabar touches.",
    },
    folds,
    inSampleAggregate: {
      averageReturnPct: avgInSampleReturnPct,
      totalTrades: inSampleTotalTrades,
    },
    outOfSampleAggregate: {
      compoundedReturnPct: oosCompoundedReturnPct,
      averageFoldReturnPct: avgFoldReturnPct,
      totalTrades: oosTotalTrades,
      winRate: oosWinRate,
      profitFactor: oosProfitFactor,
      expectancyDollars: oosExpectancyDollars,
      maxDrawdownPct: round2(oosMaxDdPct),
      baselineBuyHoldReturnPct: oosBaselineReturnPct,
      excessReturnVsBaselinePct: round2(oosCompoundedReturnPct - oosBaselineReturnPct),
    },
    holdoutEvaluation: {
      startDate: isoDate(holdoutCandles[0].timestamp),
      endDate: isoDate(holdoutCandles[holdoutCandles.length - 1].timestamp),
      bars: holdoutCandles.length,
      selectedMinRiskReward: modalParam,
      netReturnPct: round2(holdoutRes.netReturnPercent),
      totalTrades: holdoutRes.totalTrades,
      winRate: holdoutRes.winRate,
      profitFactor: holdoutRes.profitFactor,
      maxDrawdownPct: holdoutRes.maxDrawdownPercent,
      baselineBuyHoldReturnPct: computeBuyHoldReturnPct(holdoutCandles),
    },
    parameterStability: {
      testedGrid,
      stabilityScore,
      assessment: stabilityAssessment,
    },
    volatilitySensitivity,
    monteCarlo,
    overfittingAssessment: {
      inSampleVsOosGapPct,
      promotionEligible: verdict === "VALIDATED",
      verdict,
      reasons,
    },
  };
}
