import type { TradeIntelligenceView } from "./tradeIntelligence";
import type { TradeOrigin } from "./strategyCatalog";

export const FORWARD_TEST_ORIGINS: TradeOrigin[] = [
  "AUTONOMOUS_PAPER",
  "MANUAL_PAPER",
  "SIMULATED_BROKER",
];

/**
 * Origins used strictly for autonomous strategy optimization & state transitions.
 * Keeps manual human trades separate from autonomous strategy scoring evidence.
 */
export const AUTONOMOUS_OPTIMIZATION_ORIGINS: TradeOrigin[] = [
  "AUTONOMOUS_PAPER",
];

export const BREAKEVEN_PNL_EPSILON = 1e-6;
export const MIN_SHARPE_RETURN_PERIODS = 5;

export type StatisticalUncertainty = {
  sampleSize: number;
  reliability: "INSUFFICIENT" | "LOW" | "MODERATE" | "HIGH";
  winRateCi95: [number, number] | null; // percentage [low, high]
  expectancyStdError: number | null;
  expectancyCi95: [number, number] | null;
  notes: string[];
};

export type WindowPerformanceSummary = {
  tradeCount: number;
  winRate: number | null;
  netPnl: number;
  expectancyDollars: number | null;
  expectancyR: number | null;
  profitFactor: number | null;
};

export type RollingExpectancyPoint = {
  tradeNumber: number;
  date: string;
  symbol: string;
  rollingExpectancyDollars: number | null;
  rollingExpectancyR: number | null;
  rollingWinRate: number | null;
  cumulativePnl: number;
};

export type PerformanceMetrics = {
  totalTrades: number;
  winningTrades: number;
  losingTrades: number;
  breakevenTrades: number;
  winRate: number | null; // 0..100
  averageWin: number | null;
  averageLoss: number | null; // negative or null
  netPnl: number;
  grossProfit: number;
  grossLoss: number; // positive magnitude
  profitFactor: number | null;
  expectedValuePerTrade: number | null; // $ after costs
  expectancyR: number | null;
  averageRealizedR: number | null;
  averagePlannedRiskReward: number | null;
  maxDrawdown: number;
  maxDrawdownPct: number;
  currentDrawdown: number;
  currentDrawdownPct: number;
  maxConsecutiveWins: number;
  maxConsecutiveLosses: number;
  currentStreakType: "WIN" | "LOSS" | "BREAKEVEN" | "NONE";
  currentStreakCount: number;
  averageHoldingDurationMs: number | null;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  sharpeAssumptions: string;
  recoveryFactor: number | null;
  averageMae: number | null;
  averageMfe: number | null;
  averageMaePct: number | null;
  averageMfePct: number | null;
  totalTransactionCosts: number;
  netPnlAfterCosts: number;
  recentPerformance: WindowPerformanceSummary; // last 10 trades
  rollingPerformance: WindowPerformanceSummary; // last 20 trades
  longTermPerformance: WindowPerformanceSummary; // all trades
  periodStabilityRatio: number | null; // 0..1 comparing early half vs late half
  sampleSize: number;
  uncertainty: StatisticalUncertainty;
  rollingSeries: RollingExpectancyPoint[];
};

export type AttributionDimension =
  | "strategy"
  | "assetClass"
  | "symbol"
  | "direction"
  | "marketRegime"
  | "timeframe"
  | "confidenceRange"
  | "volumeRange"
  | "trendStrengthRange"
  | "timeOfDay"
  | "aiModel"
  | "strategyVersion";

export type AttributionSlice = {
  dimension: AttributionDimension;
  key: string;
  metrics: PerformanceMetrics;
};

export type PerformanceReport = {
  generatedAt: string;
  startingCapital: number;
  includedOrigins: TradeOrigin[];
  excludedCount: number;
  overall: PerformanceMetrics;
  byOrigin: Record<string, PerformanceMetrics>;
  byStrategy: Record<string, PerformanceMetrics>;
  byAssetClass: Record<string, PerformanceMetrics>;
  bySymbol: Record<string, PerformanceMetrics>;
  byDirection: Record<string, PerformanceMetrics>;
  byMarketRegime: Record<string, PerformanceMetrics>;
  byTimeframe: Record<string, PerformanceMetrics>;
  byConfidenceRange: Record<string, PerformanceMetrics>;
  byVolumeRange: Record<string, PerformanceMetrics>;
  byTrendStrengthRange: Record<string, PerformanceMetrics>;
  byTimeOfDay: Record<string, PerformanceMetrics>;
  byAiModel: Record<string, PerformanceMetrics>;
  byStrategyVersion: Record<string, PerformanceMetrics>;
  byStrategyAndRegime: Record<string, Record<string, PerformanceMetrics>>;
};

function round(value: number, decimals = 4): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Wilson score 95% confidence interval for a binomial proportion (returned as percentages).
 */
export function wilsonConfidenceInterval95(wins: number, total: number): [number, number] | null {
  if (!Number.isInteger(total) || total <= 0 || wins < 0 || wins > total) return null;
  const z = 1.96;
  const z2 = z * z;
  const p = wins / total;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const halfWidth = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return [
    round(Math.max(0, (center - halfWidth) * 100), 1),
    round(Math.min(100, (center + halfWidth) * 100), 1),
  ];
}

function computeWindowSummary(trades: TradeIntelligenceView[]): WindowPerformanceSummary {
  const valid = trades.filter((t) => isFiniteNum(t.realizedPnl));
  const n = valid.length;
  if (n === 0) {
    return {
      tradeCount: 0,
      winRate: null,
      netPnl: 0,
      expectancyDollars: null,
      expectancyR: null,
      profitFactor: null,
    };
  }

  let wins = 0;
  let losses = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let netPnl = 0;
  const rVals: number[] = [];

  for (const t of valid) {
    const pnl = t.realizedPnl!;
    netPnl += pnl;
    if (pnl > BREAKEVEN_PNL_EPSILON) {
      wins += 1;
      grossProfit += pnl;
    } else if (pnl < -BREAKEVEN_PNL_EPSILON) {
      losses += 1;
      grossLoss += Math.abs(pnl);
    }
    if (isFiniteNum(t.realizedRMultiple)) {
      rVals.push(t.realizedRMultiple);
    }
  }

  const pWin = wins / n;
  const pLoss = losses / n;
  const avgWin = wins > 0 ? grossProfit / wins : 0;
  const avgLossMag = losses > 0 ? grossLoss / losses : 0;
  const expectancyDollars = pWin * avgWin - pLoss * avgLossMag;
  const expectancyR =
    rVals.length > 0 ? rVals.reduce((s, r) => s + r, 0) / rVals.length : null;
  const profitFactor = grossLoss > 0 ? round(grossProfit / grossLoss, 2) : null;

  return {
    tradeCount: n,
    winRate: round((wins / n) * 100, 1),
    netPnl: round(netPnl, 2),
    expectancyDollars: round(expectancyDollars, 2),
    expectancyR: expectancyR !== null ? round(expectancyR, 3) : null,
    profitFactor,
  };
}

/**
 * Calculates deterministic, mathematically rigorous performance metrics for a set of
 * closed TradeIntelligenceRecords. Invalid/incomplete numeric records are skipped safely
 * without crashing or fabricating values.
 */
export function calculatePerformanceMetrics(
  rawTrades: TradeIntelligenceView[],
  options?: { startingCapital?: number; assetClassScope?: "stock" | "crypto" | "mixed" }
): PerformanceMetrics {
  const startingCapital =
    isFiniteNum(options?.startingCapital) && options!.startingCapital! > 0
      ? options!.startingCapital!
      : 10_000;

  // Sort chronologically by exit timestamp (fallback decisionTimestamp)
  const closed = rawTrades
    .filter((t) => t.status === "CLOSED" && isFiniteNum(t.realizedPnl))
    .sort((a, b) => {
      const ta = Date.parse(a.exitTimestamp ?? a.decisionTimestamp ?? a.createdAt) || 0;
      const tb = Date.parse(b.exitTimestamp ?? b.decisionTimestamp ?? b.createdAt) || 0;
      return ta - tb;
    });

  const assetScope =
    options?.assetClassScope ??
    (closed.length > 0 && closed.every((t) => t.assetClass === "crypto")
      ? "crypto"
      : closed.length > 0 && closed.every((t) => t.assetClass === "stock")
        ? "stock"
        : "mixed");
  const annualizationPeriods = assetScope === "crypto" ? 365 : 252;
  const sharpeAssumptions = `Daily portfolio equity returns (net of fees/slippage), Rf=0, annualized by sqrt(${annualizationPeriods}), minimum ${MIN_SHARPE_RETURN_PERIODS} active return days required.`;

  if (closed.length === 0) {
    return {
      totalTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      breakevenTrades: 0,
      winRate: null,
      averageWin: null,
      averageLoss: null,
      netPnl: 0,
      grossProfit: 0,
      grossLoss: 0,
      profitFactor: null,
      expectedValuePerTrade: null,
      expectancyR: null,
      averageRealizedR: null,
      averagePlannedRiskReward: null,
      maxDrawdown: 0,
      maxDrawdownPct: 0,
      currentDrawdown: 0,
      currentDrawdownPct: 0,
      maxConsecutiveWins: 0,
      maxConsecutiveLosses: 0,
      currentStreakType: "NONE",
      currentStreakCount: 0,
      averageHoldingDurationMs: null,
      sharpeRatio: null,
      sortinoRatio: null,
      sharpeAssumptions,
      recoveryFactor: null,
      averageMae: null,
      averageMfe: null,
      averageMaePct: null,
      averageMfePct: null,
      totalTransactionCosts: 0,
      netPnlAfterCosts: 0,
      recentPerformance: computeWindowSummary([]),
      rollingPerformance: computeWindowSummary([]),
      longTermPerformance: computeWindowSummary([]),
      periodStabilityRatio: null,
      sampleSize: 0,
      uncertainty: {
        sampleSize: 0,
        reliability: "INSUFFICIENT",
        winRateCi95: null,
        expectancyStdError: null,
        expectancyCi95: null,
        notes: ["No closed forward-tested trades available yet."],
      },
      rollingSeries: [],
    };
  }

  let winningTrades = 0;
  let losingTrades = 0;
  let breakevenTrades = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let netPnl = 0;
  let totalTransactionCosts = 0;

  let maxConsecutiveWins = 0;
  let maxConsecutiveLosses = 0;
  let runWins = 0;
  let runLosses = 0;
  let currentStreakType: PerformanceMetrics["currentStreakType"] = "NONE";
  let currentStreakCount = 0;

  const realizedRs: number[] = [];
  const plannedRRs: number[] = [];
  const holdingDurations: number[] = [];
  const mfes: number[] = [];
  const maes: number[] = [];
  const mfePcts: number[] = [];
  const maePcts: number[] = [];
  const pnls: number[] = [];

  // Equity & drawdown curve starting from startingCapital
  let equity = startingCapital;
  let peakEquity = startingCapital;
  let maxDrawdown = 0;
  let maxDrawdownPct = 0;

  // Daily portfolio P&L aggregation for statistically valid Sharpe/Sortino
  const dailyPnlMap = new Map<string, number>();
  const rollingSeries: RollingExpectancyPoint[] = [];
  const rollingWindow = 20;

  for (let i = 0; i < closed.length; i++) {
    const t = closed[i];
    const pnl = t.realizedPnl!;
    pnls.push(pnl);
    netPnl += pnl;

    const fees = isFiniteNum(t.estimatedFees) && t.estimatedFees >= 0 ? t.estimatedFees : 0;
    const slippage = isFiniteNum(t.estimatedSlippage) && t.estimatedSlippage >= 0 ? t.estimatedSlippage : 0;
    totalTransactionCosts += fees + slippage;

    if (pnl > BREAKEVEN_PNL_EPSILON) {
      winningTrades += 1;
      grossProfit += pnl;
      runWins += 1;
      runLosses = 0;
      if (runWins > maxConsecutiveWins) maxConsecutiveWins = runWins;
      if (currentStreakType === "WIN") currentStreakCount += 1;
      else {
        currentStreakType = "WIN";
        currentStreakCount = 1;
      }
    } else if (pnl < -BREAKEVEN_PNL_EPSILON) {
      losingTrades += 1;
      grossLoss += Math.abs(pnl);
      runLosses += 1;
      runWins = 0;
      if (runLosses > maxConsecutiveLosses) maxConsecutiveLosses = runLosses;
      if (currentStreakType === "LOSS") currentStreakCount += 1;
      else {
        currentStreakType = "LOSS";
        currentStreakCount = 1;
      }
    } else {
      breakevenTrades += 1;
      runWins = 0;
      runLosses = 0;
      if (currentStreakType === "BREAKEVEN") currentStreakCount += 1;
      else {
        currentStreakType = "BREAKEVEN";
        currentStreakCount = 1;
      }
    }

    if (isFiniteNum(t.realizedRMultiple)) realizedRs.push(t.realizedRMultiple);
    if (isFiniteNum(t.calculatedRiskReward) && t.calculatedRiskReward > 0) {
      plannedRRs.push(t.calculatedRiskReward);
    }
    if (isFiniteNum(t.holdingDurationMs) && t.holdingDurationMs >= 0) {
      holdingDurations.push(t.holdingDurationMs);
    }
    if (isFiniteNum(t.mfe) && t.mfe >= 0) mfes.push(t.mfe);
    if (isFiniteNum(t.mae) && t.mae >= 0) maes.push(t.mae);
    if (isFiniteNum(t.mfePct) && t.mfePct >= 0) mfePcts.push(t.mfePct);
    if (isFiniteNum(t.maePct) && t.maePct >= 0) maePcts.push(t.maePct);

    equity += pnl;
    if (equity > peakEquity) peakEquity = equity;
    const dd = Math.max(0, peakEquity - equity);
    const ddPct = peakEquity > 0 ? (dd / peakEquity) * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    const exitDateIso = (t.exitTimestamp ?? t.decisionTimestamp ?? t.createdAt).slice(0, 10);
    dailyPnlMap.set(exitDateIso, (dailyPnlMap.get(exitDateIso) ?? 0) + pnl);

    // Rolling expectancy point
    const slice = closed.slice(Math.max(0, i - rollingWindow + 1), i + 1);
    const winSummary = computeWindowSummary(slice);
    rollingSeries.push({
      tradeNumber: i + 1,
      date: exitDateIso,
      symbol: t.symbol,
      rollingExpectancyDollars: winSummary.expectancyDollars,
      rollingExpectancyR: winSummary.expectancyR,
      rollingWinRate: winSummary.winRate,
      cumulativePnl: round(netPnl, 2),
    });
  }

  const totalTrades = closed.length;
  const winRate = round((winningTrades / totalTrades) * 100, 1);
  const averageWin = winningTrades > 0 ? round(grossProfit / winningTrades, 2) : null;
  const averageLoss = losingTrades > 0 ? round(-grossLoss / losingTrades, 2) : null;

  // Expectancy using exact win/loss/breakeven probabilities:
  // E[PnL] = P(win)*AvgWin + P(loss)*AvgLoss + P(breakeven)*0
  const pWin = winningTrades / totalTrades;
  const pLoss = losingTrades / totalTrades;
  const expectedValuePerTrade = round(
    pWin * (averageWin ?? 0) + pLoss * (averageLoss ?? 0),
    2
  );

  const profitFactor = grossLoss > 0 ? round(grossProfit / grossLoss, 2) : null;
  const averageRealizedR =
    realizedRs.length > 0
      ? round(realizedRs.reduce((s, r) => s + r, 0) / realizedRs.length, 3)
      : null;
  const expectancyR = averageRealizedR;
  const averagePlannedRiskReward =
    plannedRRs.length > 0
      ? round(plannedRRs.reduce((s, r) => s + r, 0) / plannedRRs.length, 2)
      : null;

  const currentDrawdown = Math.max(0, peakEquity - equity);
  const currentDrawdownPct = peakEquity > 0 ? (currentDrawdown / peakEquity) * 100 : 0;
  const recoveryFactor = maxDrawdown > 0 ? round(netPnl / maxDrawdown, 2) : null;

  // Daily portfolio returns for Sharpe & Sortino
  const sortedDays = Array.from(dailyPnlMap.keys()).sort();
  const dailyReturns: number[] = [];
  let runningDayEquity = startingCapital;
  for (const day of sortedDays) {
    const dayPnl = dailyPnlMap.get(day)!;
    if (runningDayEquity > 0) {
      dailyReturns.push(dayPnl / runningDayEquity);
    }
    runningDayEquity += dayPnl;
  }

  let sharpeRatio: number | null = null;
  let sortinoRatio: number | null = null;
  if (dailyReturns.length >= MIN_SHARPE_RETURN_PERIODS) {
    const meanDaily = dailyReturns.reduce((s, r) => s + r, 0) / dailyReturns.length;
    const variance =
      dailyReturns.reduce((s, r) => s + (r - meanDaily) ** 2, 0) / (dailyReturns.length - 1);
    const stdDev = Math.sqrt(variance);
    const annFactor = Math.sqrt(annualizationPeriods);
    if (stdDev > 1e-12) {
      sharpeRatio = round((meanDaily / stdDev) * annFactor, 2);
    }

    const downsideSqSum = dailyReturns.reduce((s, r) => s + (r < 0 ? r * r : 0), 0);
    const downsideDev = Math.sqrt(downsideSqSum / dailyReturns.length);
    if (downsideDev > 1e-12) {
      sortinoRatio = round((meanDaily / downsideDev) * annFactor, 2);
    }
  }

  // Stability across first half vs second half of history (requires >= 10 trades)
  let periodStabilityRatio: number | null = null;
  if (closed.length >= 10) {
    const mid = Math.floor(closed.length / 2);
    const early = computeWindowSummary(closed.slice(0, mid));
    const late = computeWindowSummary(closed.slice(mid));
    const e1 = early.expectancyR ?? (early.expectancyDollars !== null ? early.expectancyDollars / 100 : null);
    const e2 = late.expectancyR ?? (late.expectancyDollars !== null ? late.expectancyDollars / 100 : null);
    if (e1 !== null && e2 !== null) {
      const diff = Math.abs(e1 - e2);
      const scale = Math.max(0.5, Math.abs(e1) + Math.abs(e2));
      const signMatch = (e1 >= 0 && e2 >= 0) || (e1 < 0 && e2 < 0);
      const rawStability = Math.max(0, 1 - diff / (scale * 1.5));
      periodStabilityRatio = round(signMatch ? rawStability : rawStability * 0.5, 2);
    }
  }

  // Statistical uncertainty
  let expectancyStdError: number | null = null;
  let expectancyCi95: [number, number] | null = null;
  if (pnls.length >= 2) {
    const meanPnl = netPnl / pnls.length;
    const sampleVar =
      pnls.reduce((s, v) => s + (v - meanPnl) ** 2, 0) / (pnls.length - 1);
    const se = Math.sqrt(sampleVar / pnls.length);
    expectancyStdError = round(se, 2);
    expectancyCi95 = [round(meanPnl - 1.96 * se, 2), round(meanPnl + 1.96 * se, 2)];
  }

  const reliability: StatisticalUncertainty["reliability"] =
    totalTrades < 5
      ? "INSUFFICIENT"
      : totalTrades < 15
        ? "LOW"
        : totalTrades < 30
          ? "MODERATE"
          : "HIGH";

  const uncertaintyNotes: string[] = [];
  if (totalTrades < 5) {
    uncertaintyNotes.push(`Sample size (${totalTrades}) is below minimum threshold (5) for reliable inference.`);
  } else if (totalTrades < 30) {
    uncertaintyNotes.push(`Moderate/small sample (${totalTrades} trades); metrics carry wide confidence intervals.`);
  }
  if (dailyReturns.length < MIN_SHARPE_RETURN_PERIODS) {
    uncertaintyNotes.push(
      `Sharpe/Sortino shown as N/A until at least ${MIN_SHARPE_RETURN_PERIODS} distinct return days accumulate (currently ${dailyReturns.length}).`
    );
  }
  if (losingTrades === 0) {
    uncertaintyNotes.push("No losing trades recorded yet; Profit Factor and Sortino are N/A.");
  }

  return {
    totalTrades,
    winningTrades,
    losingTrades,
    breakevenTrades,
    winRate,
    averageWin,
    averageLoss,
    netPnl: round(netPnl, 2),
    grossProfit: round(grossProfit, 2),
    grossLoss: round(grossLoss, 2),
    profitFactor,
    expectedValuePerTrade,
    expectancyR,
    averageRealizedR,
    averagePlannedRiskReward,
    maxDrawdown: round(maxDrawdown, 2),
    maxDrawdownPct: round(maxDrawdownPct, 2),
    currentDrawdown: round(currentDrawdown, 2),
    currentDrawdownPct: round(currentDrawdownPct, 2),
    maxConsecutiveWins,
    maxConsecutiveLosses,
    currentStreakType,
    currentStreakCount,
    averageHoldingDurationMs:
      holdingDurations.length > 0
        ? Math.round(holdingDurations.reduce((s, d) => s + d, 0) / holdingDurations.length)
        : null,
    sharpeRatio,
    sortinoRatio,
    sharpeAssumptions,
    recoveryFactor,
    averageMae: maes.length > 0 ? round(maes.reduce((s, v) => s + v, 0) / maes.length, 2) : null,
    averageMfe: mfes.length > 0 ? round(mfes.reduce((s, v) => s + v, 0) / mfes.length, 2) : null,
    averageMaePct:
      maePcts.length > 0 ? round(maePcts.reduce((s, v) => s + v, 0) / maePcts.length, 2) : null,
    averageMfePct:
      mfePcts.length > 0 ? round(mfePcts.reduce((s, v) => s + v, 0) / mfePcts.length, 2) : null,
    totalTransactionCosts: round(totalTransactionCosts, 2),
    netPnlAfterCosts: round(netPnl, 2),
    recentPerformance: computeWindowSummary(closed.slice(-10)),
    rollingPerformance: computeWindowSummary(closed.slice(-20)),
    longTermPerformance: computeWindowSummary(closed),
    periodStabilityRatio,
    sampleSize: totalTrades,
    uncertainty: {
      sampleSize: totalTrades,
      reliability,
      winRateCi95: wilsonConfidenceInterval95(winningTrades, totalTrades),
      expectancyStdError,
      expectancyCi95,
      notes: uncertaintyNotes,
    },
    rollingSeries,
  };
}

export function bucketConfidence(confidence: number | null): string {
  if (!isFiniteNum(confidence)) return "UNKNOWN";
  if (confidence < 0.65) return "< 65%";
  if (confidence < 0.75) return "65% - 75%";
  if (confidence < 0.85) return "75% - 85%";
  return "85%+";
}

export function bucketVolumeRatio(ratio: number | null): string {
  if (!isFiniteNum(ratio)) return "UNKNOWN";
  if (ratio < 1.2) return "< 1.2x";
  if (ratio < 1.8) return "1.2x - 1.8x";
  if (ratio < 2.5) return "1.8x - 2.5x";
  return "2.5x+";
}

export function bucketTrendStrength(strength: number | null): string {
  if (!isFiniteNum(strength)) return "UNKNOWN";
  if (strength < 0.4) return "Weak (< 0.4)";
  if (strength < 0.65) return "Moderate (0.4 - 0.65)";
  if (strength < 0.85) return "Strong (0.65 - 0.85)";
  return "Very Strong (0.85+)";
}

export function bucketTimeOfDayUtc(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (!Number.isFinite(date.getTime())) return "UNKNOWN";
  const hour = date.getUTCHours();
  if (hour >= 13 && hour < 15) return "US_OPEN_13_15_UTC";
  if (hour >= 15 && hour < 19) return "US_MIDDAY_15_19_UTC";
  if (hour >= 19 && hour < 21) return "US_CLOSE_19_21_UTC";
  if (hour >= 0 && hour < 8) return "ASIA_SESSION_00_08_UTC";
  return "EUROPE_PREMARKET_UTC";
}

function groupMetrics(
  trades: TradeIntelligenceView[],
  getKey: (t: TradeIntelligenceView) => string,
  startingCapital: number
): Record<string, PerformanceMetrics> {
  const groups = new Map<string, TradeIntelligenceView[]>();
  for (const t of trades) {
    const key = getKey(t) || "UNKNOWN";
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }
  const out: Record<string, PerformanceMetrics> = {};
  for (const [key, list] of groups.entries()) {
    out[key] = calculatePerformanceMetrics(list, { startingCapital });
  }
  return out;
}

/**
 * Generates a full multi-dimensional performance attribution report.
 * Defaults to forward-tested origins only — backtest, demo, and synthetic records are
 * strictly excluded unless explicitly specified in `origins`.
 */
export function buildPerformanceReport(
  records: TradeIntelligenceView[],
  options?: { startingCapital?: number; origins?: TradeOrigin[] }
): PerformanceReport {
  const startingCapital =
    isFiniteNum(options?.startingCapital) && options!.startingCapital! > 0
      ? options!.startingCapital!
      : 10_000;
  const includedOrigins = options?.origins ?? FORWARD_TEST_ORIGINS;
  const originSet = new Set<TradeOrigin>(includedOrigins);

  const eligible = records.filter((r) => r.status === "CLOSED" && originSet.has(r.origin));
  const excludedCount = records.length - eligible.length;

  const byStrategyAndRegime: Record<string, Record<string, PerformanceMetrics>> = {};
  const stratGroups = new Map<string, TradeIntelligenceView[]>();
  for (const r of eligible) {
    const arr = stratGroups.get(r.strategyId) ?? [];
    arr.push(r);
    stratGroups.set(r.strategyId, arr);
  }
  for (const [stratId, list] of stratGroups.entries()) {
    byStrategyAndRegime[stratId] = groupMetrics(list, (t) => t.marketRegime || "UNCERTAIN_INSUFFICIENT_DATA", startingCapital);
  }

  return {
    generatedAt: new Date().toISOString(),
    startingCapital,
    includedOrigins,
    excludedCount,
    overall: calculatePerformanceMetrics(eligible, { startingCapital }),
    byOrigin: groupMetrics(eligible, (t) => t.origin || "UNKNOWN", startingCapital),
    byStrategy: groupMetrics(eligible, (t) => t.strategyId || "UNKNOWN", startingCapital),
    byAssetClass: groupMetrics(eligible, (t) => t.assetClass || "unknown", startingCapital),
    bySymbol: groupMetrics(eligible, (t) => t.symbol || "UNKNOWN", startingCapital),
    byDirection: groupMetrics(eligible, (t) => t.direction || "UNKNOWN", startingCapital),
    byMarketRegime: groupMetrics(eligible, (t) => t.marketRegime || "UNCERTAIN_INSUFFICIENT_DATA", startingCapital),
    byTimeframe: groupMetrics(eligible, (t) => t.timeframe || "UNKNOWN", startingCapital),
    byConfidenceRange: groupMetrics(eligible, (t) => bucketConfidence(t.aiConfidence), startingCapital),
    byVolumeRange: groupMetrics(eligible, (t) => bucketVolumeRatio(t.entrySnapshot?.volumeRatio ?? null), startingCapital),
    byTrendStrengthRange: groupMetrics(eligible, (t) => bucketTrendStrength(t.entrySnapshot?.trendStrength ?? null), startingCapital),
    byTimeOfDay: groupMetrics(eligible, (t) => bucketTimeOfDayUtc(t.decisionTimestamp), startingCapital),
    byAiModel: groupMetrics(
      eligible,
      (t) => (t.aiProvider && t.aiModel ? `${t.aiProvider}/${t.aiModel}` : t.aiModel || "UNKNOWN"),
      startingCapital
    ),
    byStrategyVersion: groupMetrics(
      eligible,
      (t) => `${t.strategyId || "UNKNOWN"}@${t.strategyVersion || "unknown"}`,
      startingCapital
    ),
    byStrategyAndRegime,
  };
}
