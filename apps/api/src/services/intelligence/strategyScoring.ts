import type { PerformanceMetrics } from "./performanceEngine";
import {
  OPTIMIZATION_POLICY_VERSION,
  STRATEGY_CATALOG,
  type MarketRegime,
  type StrategyId,
  type StrategyState,
} from "./strategyCatalog";

export type ScoringThresholdsConfig = {
  /** Empirical-Bayes shrinkage prior sample size k: weight = n / (n + k) */
  shrinkagePriorK: number;
  /** Minimum forward trades to leave INSUFFICIENT_DATA */
  minObservationTrades: number;
  /** Minimum forward trades to enter ACTIVE / REDUCED_PRIORITY / normal SUSPENDED */
  minActiveTrades: number;
  /** Minimum forward trades to qualify for PREFERRED */
  minPreferredTrades: number;
  /** Minimum score for PREFERRED */
  preferredMinScore: number;
  /** Minimum score for ACTIVE */
  activeMinScore: number;
  /** Score below which an ACTIVE/OBSERVATION strategy downgrades to REDUCED_PRIORITY */
  reducedPriorityScoreThreshold: number;
  /** Score below which a strategy with enough trades is SUSPENDED */
  suspendScoreThreshold: number;
  /** Max drawdown % triggering degradation/suspension */
  suspendMaxDrawdownPct: number;
  /** Consecutive losses triggering degradation/suspension */
  suspendConsecutiveLosses: number;
  /** Consecutive evaluation cycles required for non-emergency state transitions (hysteresis) */
  hysteresisCycles: number;
  /** Shadow trades required to transition SUSPENDED -> RECOVERY */
  minRecoveryShadowTrades: number;
  /** Minimum shadow win rate (%) required to transition SUSPENDED -> RECOVERY */
  minRecoveryShadowWinRate: number;
  /** Forward trades in RECOVERY required to return to ACTIVE */
  minRecoveryForwardTrades: number;
  /** Maximum backtest prior influence at cold start (0..0.25) */
  maxBacktestPriorWeight: number;
};

export const DEFAULT_SCORING_CONFIG: ScoringThresholdsConfig = {
  shrinkagePriorK: 20,
  minObservationTrades: 5,
  minActiveTrades: 15,
  minPreferredTrades: 30,
  preferredMinScore: 70,
  activeMinScore: 50,
  reducedPriorityScoreThreshold: 45,
  suspendScoreThreshold: 30,
  suspendMaxDrawdownPct: 15,
  suspendConsecutiveLosses: 6,
  hysteresisCycles: 2,
  minRecoveryShadowTrades: 5,
  minRecoveryShadowWinRate: 45,
  minRecoveryForwardTrades: 8,
  maxBacktestPriorWeight: 0.15,
};

/**
 * Documented heuristic scoring weights (sum to 1.00).
 * These are transparent, risk-adjusted engineering priors — NOT claimed to be
 * mathematically optimal in an absolute sense.
 */
export const SCORING_COMPONENT_WEIGHTS = {
  expectancy: 0.25,
  riskAdjustedReturns: 0.15,
  profitFactor: 0.15,
  drawdownControl: 0.15,
  consistencyAndStability: 0.10,
  recentVsHistorical: 0.10,
  regimeCompatibility: 0.05,
  transactionCostEfficiency: 0.05,
} as const;

export type ScoreComponentBreakdown = {
  component: keyof typeof SCORING_COMPONENT_WEIGHTS;
  label: string;
  weight: number;
  rawScore: number; // 0..100
  weightedContribution: number;
  rationale: string;
};

export type StrategyScoreBreakdown = {
  policyVersion: string;
  rawCompositeScore: number;
  shrinkageWeight: number;
  shrinkagePriorK: number;
  backtestPriorAdjustment: number;
  finalScore: number; // 0..100
  confidenceLevel: "INSUFFICIENT" | "LOW" | "MODERATE" | "HIGH";
  components: ScoreComponentBreakdown[];
  methodologyNote: string;
};

export type BacktestEvidenceSummary = {
  outOfSampleExpectancyR: number | null;
  outOfSampleProfitFactor: number | null;
  outOfSampleMaxDrawdownPct: number | null;
  outOfSampleTrades: number;
};

export type ShadowRecoveryEvidence = {
  closedShadowTrades: number;
  shadowWinRate: number | null;
  shadowExpectancyR: number | null;
  recoveryForwardTrades: number;
  recoveryForwardExpectancyR: number | null;
};

export type DegradationSignal = {
  code:
    | "DECLINING_ROLLING_EXPECTANCY"
    | "DRAWDOWN_BREACH"
    | "CONSECUTIVE_LOSSES"
    | "PROFIT_FACTOR_DETERIORATION"
    | "BACKTEST_FORWARD_DIVERGENCE"
    | "HIGH_EXECUTION_COST_DRAG"
    | "REGIME_MISMATCH";
  severity: "WARN" | "CRITICAL";
  detail: string;
};

export type StrategyEvaluationResult = {
  strategyId: StrategyId;
  strategyVersion: string;
  previousState: StrategyState;
  nextState: StrategyState;
  stateChanged: boolean;
  pendingTargetState: StrategyState | null;
  consecutiveStateCycles: number;
  score: number;
  allocationMultiplier: number; // strictly in [0, 1]
  explorationBonus: number; // bounded small ranking tie-breaker for cold-start exploration
  breakdown: StrategyScoreBreakdown;
  degradationSignals: DegradationSignal[];
  stateReason: string;
  metrics: PerformanceMetrics;
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round(v: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}

export function validateScoringConfig(config: Partial<ScoringThresholdsConfig>): ScoringThresholdsConfig {
  const merged = { ...DEFAULT_SCORING_CONFIG, ...config };
  const safe = (v: number, fallback: number, min: number, max: number) =>
    Number.isFinite(v) && v >= min && v <= max ? v : fallback;

  return {
    shrinkagePriorK: safe(merged.shrinkagePriorK, DEFAULT_SCORING_CONFIG.shrinkagePriorK, 5, 200),
    minObservationTrades: Math.round(safe(merged.minObservationTrades, DEFAULT_SCORING_CONFIG.minObservationTrades, 3, 50)),
    minActiveTrades: Math.round(safe(merged.minActiveTrades, DEFAULT_SCORING_CONFIG.minActiveTrades, 10, 100)),
    minPreferredTrades: Math.round(safe(merged.minPreferredTrades, DEFAULT_SCORING_CONFIG.minPreferredTrades, 20, 500)),
    preferredMinScore: safe(merged.preferredMinScore, DEFAULT_SCORING_CONFIG.preferredMinScore, 55, 95),
    activeMinScore: safe(merged.activeMinScore, DEFAULT_SCORING_CONFIG.activeMinScore, 40, 75),
    reducedPriorityScoreThreshold: safe(merged.reducedPriorityScoreThreshold, DEFAULT_SCORING_CONFIG.reducedPriorityScoreThreshold, 25, 60),
    suspendScoreThreshold: safe(merged.suspendScoreThreshold, DEFAULT_SCORING_CONFIG.suspendScoreThreshold, 10, 45),
    suspendMaxDrawdownPct: safe(merged.suspendMaxDrawdownPct, DEFAULT_SCORING_CONFIG.suspendMaxDrawdownPct, 5, 50),
    suspendConsecutiveLosses: Math.round(safe(merged.suspendConsecutiveLosses, DEFAULT_SCORING_CONFIG.suspendConsecutiveLosses, 3, 20)),
    hysteresisCycles: Math.round(safe(merged.hysteresisCycles, DEFAULT_SCORING_CONFIG.hysteresisCycles, 1, 10)),
    minRecoveryShadowTrades: Math.round(safe(merged.minRecoveryShadowTrades, DEFAULT_SCORING_CONFIG.minRecoveryShadowTrades, 3, 50)),
    minRecoveryShadowWinRate: safe(merged.minRecoveryShadowWinRate, DEFAULT_SCORING_CONFIG.minRecoveryShadowWinRate, 35, 80),
    minRecoveryForwardTrades: Math.round(safe(merged.minRecoveryForwardTrades, DEFAULT_SCORING_CONFIG.minRecoveryForwardTrades, 3, 50)),
    maxBacktestPriorWeight: safe(merged.maxBacktestPriorWeight, DEFAULT_SCORING_CONFIG.maxBacktestPriorWeight, 0, 0.25),
  };
}

/**
 * Computes an explainable 0..100 score for a strategy using Empirical-Bayes shrinkage
 * toward neutral (50.0) so small samples cannot outrank large consistent track records.
 */
export function calculateStrategyScore(params: {
  strategyId: StrategyId;
  metrics: PerformanceMetrics;
  regimeMetrics?: PerformanceMetrics | null;
  targetRegime?: MarketRegime | null;
  backtestEvidence?: BacktestEvidenceSummary | null;
  config?: Partial<ScoringThresholdsConfig>;
}): StrategyScoreBreakdown {
  const cfg = validateScoringConfig(params.config ?? {});
  const m = params.metrics;
  const n = m.sampleSize;

  // 1. Net historical expectancy (0..100, neutral 50 at 0R)
  let expectancyRaw = 50;
  let expectancyRationale = "No realized R-multiple or expectancy history yet (neutral 50).";
  if (m.expectancyR !== null) {
    // Map -1.0R -> 0, 0.0R -> 50, +1.0R -> 100
    expectancyRaw = clamp(50 + m.expectancyR * 50, 0, 100);
    expectancyRationale = `Net expectancy ${m.expectancyR >= 0 ? "+" : ""}${m.expectancyR.toFixed(3)}R across ${n} trades.`;
  } else if (m.expectedValuePerTrade !== null) {
    // Fallback when R-multiples are unavailable on legacy records
    expectancyRaw = clamp(50 + (m.expectedValuePerTrade / 100) * 25, 0, 100);
    expectancyRationale = `Expected value $${m.expectedValuePerTrade.toFixed(2)}/trade (R-multiple unavailable).`;
  }

  // 2. Risk-adjusted returns (Sharpe & Sortino)
  let riskAdjRaw = 50;
  let riskAdjRationale = "Sharpe/Sortino unavailable (insufficient daily return periods; neutral 50).";
  if (m.sharpeRatio !== null || m.sortinoRatio !== null) {
    const sharpeScore = m.sharpeRatio !== null ? clamp(50 + m.sharpeRatio * 20, 0, 100) : 50;
    const sortinoScore = m.sortinoRatio !== null ? clamp(50 + m.sortinoRatio * 15, 0, 100) : sharpeScore;
    riskAdjRaw = m.sharpeRatio !== null && m.sortinoRatio !== null
      ? 0.5 * sharpeScore + 0.5 * sortinoScore
      : m.sharpeRatio !== null
        ? sharpeScore
        : sortinoScore;
    riskAdjRationale = `Sharpe ${m.sharpeRatio ?? "N/A"}, Sortino ${m.sortinoRatio ?? "N/A"}.`;
  }

  // 3. Profit factor (1.0 -> 50, 2.0 -> 85, 3.0+ -> 100, 0.5 -> 20)
  let pfRaw = 50;
  let pfRationale = "Profit factor unavailable (no losing trades or no sample; neutral 50).";
  if (m.profitFactor !== null) {
    if (m.profitFactor >= 1) {
      pfRaw = clamp(50 + (m.profitFactor - 1) * 35, 50, 100);
    } else {
      pfRaw = clamp(m.profitFactor * 50, 0, 50);
    }
    pfRationale = `Profit factor ${m.profitFactor.toFixed(2)}x (gross profit $${m.grossProfit.toFixed(2)} vs gross loss $${m.grossLoss.toFixed(2)}).`;
  } else if (n > 0 && m.losingTrades === 0 && m.winningTrades > 0) {
    // Conservative cap when no losses observed yet (avoids infinite profit factor inflation)
    pfRaw = 70;
    pfRationale = `All ${m.winningTrades} trades profitable so far; conservatively capped at 70 until loss tail is observed.`;
  }

  // 4. Drawdown control (0% DD -> 90, 5% -> 70, 10% -> 50, 20%+ -> 0)
  let ddRaw = 50;
  let ddRationale = "No drawdown history yet (neutral 50).";
  if (n > 0) {
    ddRaw = clamp(90 - m.maxDrawdownPct * 4.5, 0, 95);
    if (m.currentDrawdownPct > 5) {
      ddRaw = clamp(ddRaw - (m.currentDrawdownPct - 5) * 2, 0, 95);
    }
    ddRationale = `Max drawdown ${m.maxDrawdownPct.toFixed(1)}%, current drawdown ${m.currentDrawdownPct.toFixed(1)}%.`;
  }

  // 5. Consistency & stability across historical periods
  let stabilityRaw = 50;
  let stabilityRationale = "Insufficient history for cross-period stability check (neutral 50).";
  if (m.periodStabilityRatio !== null) {
    const streakPenalty = Math.max(0, (m.maxConsecutiveLosses - 3) * 6);
    stabilityRaw = clamp(m.periodStabilityRatio * 100 - streakPenalty, 0, 100);
    stabilityRationale = `Period stability ${(m.periodStabilityRatio * 100).toFixed(0)}%, max consecutive losses ${m.maxConsecutiveLosses}.`;
  } else if (n > 0) {
    const streakPenalty = Math.max(0, (m.maxConsecutiveLosses - 3) * 8);
    stabilityRaw = clamp(55 - streakPenalty, 15, 65);
    stabilityRationale = `Preliminary consistency (n=${n}), max consecutive losses ${m.maxConsecutiveLosses}.`;
  }

  // 6. Recent vs historical performance
  let recentRaw = 50;
  let recentRationale = "Insufficient history to compare recent vs long-term performance (neutral 50).";
  if (m.recentPerformance.tradeCount >= 3 && m.longTermPerformance.tradeCount >= 5) {
    const recentE = m.recentPerformance.expectancyR ?? ((m.recentPerformance.expectancyDollars ?? 0) / 100);
    const longE = m.longTermPerformance.expectancyR ?? ((m.longTermPerformance.expectancyDollars ?? 0) / 100);
    const delta = recentE - longE;
    recentRaw = clamp(50 + recentE * 30 + delta * 25, 0, 100);
    recentRationale = `Recent ${m.recentPerformance.tradeCount}-trade expectancy ${recentE >= 0 ? "+" : ""}${recentE.toFixed(2)} vs long-term ${longE >= 0 ? "+" : ""}${longE.toFixed(2)}.`;
  }

  // 7. Empirical regime compatibility (NEVER assume profitability without regime evidence!)
  let regimeRaw = 50;
  let regimeRationale = "No empirical performance data for the current market regime yet (neutral 50).";
  if (params.regimeMetrics && params.regimeMetrics.sampleSize >= 3) {
    const rm = params.regimeMetrics;
    const regWeight = rm.sampleSize / (rm.sampleSize + 10);
    const regEdge =
      rm.expectancyR !== null
        ? clamp(50 + rm.expectancyR * 45, 0, 100)
        : clamp(50 + ((rm.expectedValuePerTrade ?? 0) / 100) * 25, 0, 100);
    regimeRaw = 50 * (1 - regWeight) + regEdge * regWeight;
    regimeRationale = `Empirical ${params.targetRegime ?? "current"} regime sample (n=${rm.sampleSize}, WR=${rm.winRate ?? "N/A"}%, ExpR=${rm.expectancyR ?? "N/A"}).`;
  } else if (params.targetRegime) {
    regimeRationale = `No sufficient forward sample in ${params.targetRegime} regime (n=${params.regimeMetrics?.sampleSize ?? 0}); held at neutral 50 (no assumed regime edge).`;
  }

  // 8. Transaction cost efficiency
  let costRaw = 50;
  let costRationale = "No transaction cost history yet (neutral 50).";
  if (n > 0) {
    const grossTurnoverEdge = m.grossProfit + m.grossLoss;
    if (grossTurnoverEdge > 0) {
      const costRatio = m.totalTransactionCosts / grossTurnoverEdge;
      costRaw = clamp(90 - costRatio * 200, 0, 95);
      costRationale = `Fees & slippage ($${m.totalTransactionCosts.toFixed(2)}) represent ${(costRatio * 100).toFixed(1)}% of gross move magnitude.`;
    } else {
      costRaw = m.totalTransactionCosts > 0 ? 35 : 50;
      costRationale = `Total transaction costs $${m.totalTransactionCosts.toFixed(2)}.`;
    }
  }

  const components: ScoreComponentBreakdown[] = [
    {
      component: "expectancy",
      label: "Net Historical Expectancy",
      weight: SCORING_COMPONENT_WEIGHTS.expectancy,
      rawScore: round(expectancyRaw, 2),
      weightedContribution: round(expectancyRaw * SCORING_COMPONENT_WEIGHTS.expectancy, 2),
      rationale: expectancyRationale,
    },
    {
      component: "riskAdjustedReturns",
      label: "Risk-Adjusted Returns (Sharpe/Sortino)",
      weight: SCORING_COMPONENT_WEIGHTS.riskAdjustedReturns,
      rawScore: round(riskAdjRaw, 2),
      weightedContribution: round(riskAdjRaw * SCORING_COMPONENT_WEIGHTS.riskAdjustedReturns, 2),
      rationale: riskAdjRationale,
    },
    {
      component: "profitFactor",
      label: "Profit Factor",
      weight: SCORING_COMPONENT_WEIGHTS.profitFactor,
      rawScore: round(pfRaw, 2),
      weightedContribution: round(pfRaw * SCORING_COMPONENT_WEIGHTS.profitFactor, 2),
      rationale: pfRationale,
    },
    {
      component: "drawdownControl",
      label: "Drawdown Control",
      weight: SCORING_COMPONENT_WEIGHTS.drawdownControl,
      rawScore: round(ddRaw, 2),
      weightedContribution: round(ddRaw * SCORING_COMPONENT_WEIGHTS.drawdownControl, 2),
      rationale: ddRationale,
    },
    {
      component: "consistencyAndStability",
      label: "Consistency & Period Stability",
      weight: SCORING_COMPONENT_WEIGHTS.consistencyAndStability,
      rawScore: round(stabilityRaw, 2),
      weightedContribution: round(stabilityRaw * SCORING_COMPONENT_WEIGHTS.consistencyAndStability, 2),
      rationale: stabilityRationale,
    },
    {
      component: "recentVsHistorical",
      label: "Recent vs Historical Trend",
      weight: SCORING_COMPONENT_WEIGHTS.recentVsHistorical,
      rawScore: round(recentRaw, 2),
      weightedContribution: round(recentRaw * SCORING_COMPONENT_WEIGHTS.recentVsHistorical, 2),
      rationale: recentRationale,
    },
    {
      component: "regimeCompatibility",
      label: "Empirical Regime Compatibility",
      weight: SCORING_COMPONENT_WEIGHTS.regimeCompatibility,
      rawScore: round(regimeRaw, 2),
      weightedContribution: round(regimeRaw * SCORING_COMPONENT_WEIGHTS.regimeCompatibility, 2),
      rationale: regimeRationale,
    },
    {
      component: "transactionCostEfficiency",
      label: "Transaction Cost Efficiency",
      weight: SCORING_COMPONENT_WEIGHTS.transactionCostEfficiency,
      rawScore: round(costRaw, 2),
      weightedContribution: round(costRaw * SCORING_COMPONENT_WEIGHTS.transactionCostEfficiency, 2),
      rationale: costRationale,
    },
  ];

  const rawCompositeScore = components.reduce((s, c) => s + c.weightedContribution, 0);

  // Empirical-Bayes shrinkage toward neutral prior (50.0)
  const shrinkageWeight = n / (n + cfg.shrinkagePriorK);
  let shrunkScore = 50 * (1 - shrinkageWeight) + rawCompositeScore * shrinkageWeight;

  // Bounded cold-start backtest prior (strictly decays to 0 as forward sample reaches 10 trades)
  let backtestPriorAdjustment = 0;
  if (
    params.backtestEvidence &&
    params.backtestEvidence.outOfSampleTrades >= 10 &&
    n < 10 &&
    cfg.maxBacktestPriorWeight > 0
  ) {
    const bt = params.backtestEvidence;
    const btSignal =
      bt.outOfSampleExpectancyR !== null
        ? clamp(50 + bt.outOfSampleExpectancyR * 30, 30, 70)
        : 50;
    const forwardDecay = (10 - n) / 10;
    const btWeight = cfg.maxBacktestPriorWeight * forwardDecay;
    backtestPriorAdjustment = (btSignal - 50) * btWeight;
    shrunkScore = clamp(shrunkScore + backtestPriorAdjustment, 0, 100);
  }

  return {
    policyVersion: OPTIMIZATION_POLICY_VERSION,
    rawCompositeScore: round(rawCompositeScore, 2),
    shrinkageWeight: round(shrinkageWeight, 4),
    shrinkagePriorK: cfg.shrinkagePriorK,
    backtestPriorAdjustment: round(backtestPriorAdjustment, 2),
    finalScore: round(clamp(shrunkScore, 0, 100), 2),
    confidenceLevel: m.uncertainty.reliability,
    components,
    methodologyNote:
      `Empirical-Bayes shrunk composite (prior=50, k=${cfg.shrinkagePriorK}, forward_n=${n}, w=${round(shrinkageWeight, 3)}). ` +
      `Heuristic risk-adjusted weights prioritize net expectancy, drawdown preservation, and cross-period stability.`,
  };
}

/**
 * Detects strategy degradation signals from forward performance, drawdown, streaks,
 * execution cost drag, and backtest-vs-forward divergence.
 */
export function detectStrategyDegradation(params: {
  metrics: PerformanceMetrics;
  backtestEvidence?: BacktestEvidenceSummary | null;
  config?: Partial<ScoringThresholdsConfig>;
}): DegradationSignal[] {
  const cfg = validateScoringConfig(params.config ?? {});
  const m = params.metrics;
  const signals: DegradationSignal[] = [];

  if (m.maxDrawdownPct >= cfg.suspendMaxDrawdownPct || m.currentDrawdownPct >= cfg.suspendMaxDrawdownPct) {
    signals.push({
      code: "DRAWDOWN_BREACH",
      severity: "CRITICAL",
      detail: `Drawdown (${m.currentDrawdownPct.toFixed(1)}% current / ${m.maxDrawdownPct.toFixed(1)}% max) breached ${cfg.suspendMaxDrawdownPct}% limit.`,
    });
  } else if (m.currentDrawdownPct >= cfg.suspendMaxDrawdownPct * 0.65) {
    signals.push({
      code: "DRAWDOWN_BREACH",
      severity: "WARN",
      detail: `Elevated current drawdown of ${m.currentDrawdownPct.toFixed(1)}%.`,
    });
  }

  if (m.currentStreakType === "LOSS" && m.currentStreakCount >= cfg.suspendConsecutiveLosses) {
    signals.push({
      code: "CONSECUTIVE_LOSSES",
      severity: "CRITICAL",
      detail: `${m.currentStreakCount} consecutive losses reached suspension threshold (${cfg.suspendConsecutiveLosses}).`,
    });
  } else if (m.currentStreakType === "LOSS" && m.currentStreakCount >= Math.max(3, cfg.suspendConsecutiveLosses - 2)) {
    signals.push({
      code: "CONSECUTIVE_LOSSES",
      severity: "WARN",
      detail: `${m.currentStreakCount} consecutive losses detected.`,
    });
  }

  if (
    m.rollingPerformance.tradeCount >= 10 &&
    ((m.rollingPerformance.expectancyR !== null && m.rollingPerformance.expectancyR < -0.15) ||
      (m.rollingPerformance.expectancyDollars !== null && m.rollingPerformance.expectancyDollars < 0))
  ) {
    const severelyNegative =
      (m.rollingPerformance.expectancyR !== null && m.rollingPerformance.expectancyR < -0.4) ||
      (m.recentPerformance.tradeCount >= 5 &&
        m.recentPerformance.expectancyR !== null &&
        m.recentPerformance.expectancyR < -0.5);
    signals.push({
      code: "DECLINING_ROLLING_EXPECTANCY",
      severity: severelyNegative ? "CRITICAL" : "WARN",
      detail: `Rolling ${m.rollingPerformance.tradeCount}-trade expectancy is negative ($${m.rollingPerformance.expectancyDollars ?? 0}/trade, ${m.rollingPerformance.expectancyR ?? "N/A"}R).`,
    });
  }

  if (m.sampleSize >= cfg.minActiveTrades && m.profitFactor !== null && m.profitFactor < 0.85) {
    signals.push({
      code: "PROFIT_FACTOR_DETERIORATION",
      severity: m.profitFactor < 0.65 ? "CRITICAL" : "WARN",
      detail: `Profit factor deteriorated to ${m.profitFactor.toFixed(2)}x across ${m.sampleSize} trades.`,
    });
  }

  if (
    params.backtestEvidence &&
    params.backtestEvidence.outOfSampleExpectancyR !== null &&
    m.sampleSize >= 10 &&
    m.expectancyR !== null &&
    params.backtestEvidence.outOfSampleExpectancyR - m.expectancyR > 0.75 &&
    m.expectancyR < 0
  ) {
    signals.push({
      code: "BACKTEST_FORWARD_DIVERGENCE",
      severity: "CRITICAL",
      detail: `Forward expectancy (${m.expectancyR.toFixed(2)}R) diverged sharply below out-of-sample backtest (${params.backtestEvidence.outOfSampleExpectancyR.toFixed(2)}R).`,
    });
  }

  const grossMove = m.grossProfit + m.grossLoss;
  if (m.sampleSize >= 5 && grossMove > 0 && m.totalTransactionCosts / grossMove > 0.25) {
    signals.push({
      code: "HIGH_EXECUTION_COST_DRAG",
      severity: "WARN",
      detail: `Execution costs ($${m.totalTransactionCosts.toFixed(2)}) exceed 25% of gross trade movement.`,
    });
  }

  return signals;
}

/**
 * Evaluates a strategy's lifecycle state, applying cold-start safety, degradation
 * detection, hysteresis protections against whipsaw, and shadow recovery rules.
 * Allocation multiplier is ALWAYS conservatively bounded in [0.0, 1.0].
 */
export function evaluateStrategyState(params: {
  strategyId: StrategyId;
  metrics: PerformanceMetrics;
  previousState?: StrategyState;
  previousPendingTargetState?: StrategyState | null;
  previousConsecutiveCycles?: number;
  regimeMetrics?: PerformanceMetrics | null;
  targetRegime?: MarketRegime | null;
  backtestEvidence?: BacktestEvidenceSummary | null;
  shadowRecovery?: ShadowRecoveryEvidence | null;
  config?: Partial<ScoringThresholdsConfig>;
}): StrategyEvaluationResult {
  const cfg = validateScoringConfig(params.config ?? {});
  const previousState: StrategyState = params.previousState ?? "INSUFFICIENT_DATA";
  const breakdown = calculateStrategyScore({
    strategyId: params.strategyId,
    metrics: params.metrics,
    regimeMetrics: params.regimeMetrics,
    targetRegime: params.targetRegime,
    backtestEvidence: params.backtestEvidence,
    config: cfg,
  });
  const degradationSignals = detectStrategyDegradation({
    metrics: params.metrics,
    backtestEvidence: params.backtestEvidence,
    config: cfg,
  });

  const m = params.metrics;
  const n = m.sampleSize;
  const score = breakdown.finalScore;
  const hasCriticalDegradation = degradationSignals.some((s) => s.severity === "CRITICAL");
  const hasSevereCapitalBreach = degradationSignals.some(
    (s) => s.code === "DRAWDOWN_BREACH" && s.severity === "CRITICAL"
  ) || degradationSignals.some(
    (s) => s.code === "CONSECUTIVE_LOSSES" && s.severity === "CRITICAL"
  );

  // Determine raw desired state before hysteresis
  let desiredState: StrategyState = previousState;
  let immediateTransition = false;
  let stateReason = "";

  if (previousState === "SUSPENDED") {
    const shadow = params.shadowRecovery;
    const shadowReady =
      shadow &&
      shadow.closedShadowTrades >= cfg.minRecoveryShadowTrades &&
      (shadow.shadowWinRate ?? 0) >= cfg.minRecoveryShadowWinRate &&
      (shadow.shadowExpectancyR ?? -1) > 0;

    if (shadowReady) {
      desiredState = "RECOVERY";
      stateReason = `Shadow recovery evidence met (${shadow.closedShadowTrades} shadow trades, WR ${shadow.shadowWinRate?.toFixed(1)}%, Exp ${shadow.shadowExpectancyR?.toFixed(2)}R).`;
    } else {
      desiredState = "SUSPENDED";
      stateReason = `Remains suspended while gathering isolated shadow evaluations (${shadow?.closedShadowTrades ?? 0}/${cfg.minRecoveryShadowTrades} closed).`;
    }
  } else if (previousState === "RECOVERY") {
    const rec = params.shadowRecovery;
    if (hasSevereCapitalBreach) {
      desiredState = "SUSPENDED";
      immediateTransition = true;
      stateReason = "Re-suspended during recovery after severe risk breach.";
    } else if (
      rec &&
      rec.recoveryForwardTrades >= cfg.minRecoveryForwardTrades &&
      (rec.recoveryForwardExpectancyR ?? -1) > 0 &&
      score >= cfg.activeMinScore
    ) {
      desiredState = "ACTIVE";
      stateReason = `Completed ${rec.recoveryForwardTrades} profitable forward recovery trades; restored to ACTIVE.`;
    } else {
      desiredState = "RECOVERY";
      stateReason = `Operating in RECOVERY at reduced size (${rec?.recoveryForwardTrades ?? 0}/${cfg.minRecoveryForwardTrades} forward trades).`;
    }
  } else if (n < cfg.minObservationTrades) {
    // Cold-start protection: NEVER prematurely suspend on a handful of trades (< 5)
    desiredState = "INSUFFICIENT_DATA";
    immediateTransition = true;
    stateReason = `Cold-start mode (${n}/${cfg.minObservationTrades} forward trades): neutral preference with conservative allocation.`;
  } else if (n < cfg.minActiveTrades) {
    // Observation window (5..14 trades): only suspend on severe capital breach
    if (hasSevereCapitalBreach) {
      desiredState = "SUSPENDED";
      immediateTransition = true;
      stateReason = `Suspended from OBSERVATION due to severe drawdown or consecutive-loss breach.`;
    } else {
      desiredState = "OBSERVATION";
      immediateTransition = previousState === "INSUFFICIENT_DATA";
      stateReason = `Accumulating forward evidence (${n}/${cfg.minActiveTrades} trades) at conservative allocation.`;
    }
  } else {
    // Mature sample (n >= minActiveTrades)
    if (hasSevereCapitalBreach || (score < cfg.suspendScoreThreshold && hasCriticalDegradation)) {
      desiredState = "SUSPENDED";
      immediateTransition = hasSevereCapitalBreach;
      stateReason = `Suspended due to performance degradation (score ${score.toFixed(1)}, ${degradationSignals.map((s) => s.code).join(", ")}).`;
    } else if (
      n >= cfg.minPreferredTrades &&
      score >= cfg.preferredMinScore &&
      (m.expectancyR === null || m.expectancyR > 0) &&
      (m.expectedValuePerTrade ?? 0) > 0 &&
      (m.profitFactor === null || m.profitFactor >= 1.25) &&
      m.maxDrawdownPct <= 12 &&
      !hasCriticalDegradation
    ) {
      desiredState = "PREFERRED";
      stateReason = `Promoted to PREFERRED (score ${score.toFixed(1)}, n=${n}, PF ${m.profitFactor ?? "N/A"}x, DD ${m.maxDrawdownPct.toFixed(1)}%).`;
    } else if (score < cfg.reducedPriorityScoreThreshold || hasCriticalDegradation) {
      desiredState = "REDUCED_PRIORITY";
      stateReason = `Reduced priority due to weak score (${score.toFixed(1)}) or degradation warning.`;
    } else if (score >= cfg.activeMinScore) {
      desiredState = "ACTIVE";
      stateReason = `Active with balanced forward performance (score ${score.toFixed(1)}, n=${n}).`;
    } else {
      // Hysteresis dead-band between reducedPriorityScoreThreshold (45) and activeMinScore (50):
      // Keep current state if ACTIVE or REDUCED_PRIORITY to prevent flip-flopping on noise.
      desiredState =
        previousState === "ACTIVE" || previousState === "REDUCED_PRIORITY"
          ? previousState
          : "ACTIVE";
      stateReason = `Within hysteresis band (${score.toFixed(1)}); retaining ${desiredState} to prevent noise whipsaw.`;
    }
  }

  // Apply hysteresis counter for non-emergency transitions
  let nextState: StrategyState = previousState;
  let pendingTargetState: StrategyState | null = null;
  let consecutiveStateCycles = 0;

  if (desiredState === previousState) {
    nextState = previousState;
    pendingTargetState = null;
    consecutiveStateCycles = 0;
  } else if (immediateTransition || cfg.hysteresisCycles <= 1) {
    nextState = desiredState;
    pendingTargetState = null;
    consecutiveStateCycles = 0;
  } else {
    const prevPending = params.previousPendingTargetState ?? null;
    const prevCycles = params.previousConsecutiveCycles ?? 0;
    const count = prevPending === desiredState ? prevCycles + 1 : 1;
    if (count >= cfg.hysteresisCycles) {
      nextState = desiredState;
      pendingTargetState = null;
      consecutiveStateCycles = 0;
    } else {
      nextState = previousState;
      pendingTargetState = desiredState;
      consecutiveStateCycles = count;
      stateReason = `Pending transition ${previousState} -> ${desiredState} (cycle ${count}/${cfg.hysteresisCycles} hysteresis guard).`;
    }
  }

  // Conservative allocation multiplier — strictly <= 1.0, never increases user risk limits
  const allocationMultiplier = computeAllocationMultiplier(nextState, score);

  // Bounded exploration bonus for cold-start / under-sampled eligible strategies
  // Ensures strategies with small sample sizes still get evaluated without overriding high-confidence winners
  const explorationBonus =
    nextState === "INSUFFICIENT_DATA"
      ? 3.0
      : nextState === "OBSERVATION"
        ? 1.5
        : 0;

  return {
    strategyId: params.strategyId,
    strategyVersion: STRATEGY_CATALOG[params.strategyId].version,
    previousState,
    nextState,
    stateChanged: nextState !== previousState,
    pendingTargetState,
    consecutiveStateCycles,
    score,
    allocationMultiplier,
    explorationBonus,
    breakdown,
    degradationSignals,
    stateReason,
    metrics: m,
  };
}

export function computeAllocationMultiplier(state: StrategyState, score: number): number {
  switch (state) {
    case "SUSPENDED":
      return 0;
    case "RECOVERY":
      return 0.35;
    case "REDUCED_PRIORITY":
      return score < 35 ? 0.35 : 0.5;
    case "INSUFFICIENT_DATA":
      return 0.6;
    case "OBSERVATION":
      return 0.75;
    case "ACTIVE":
      return 0.9;
    case "PREFERRED":
      return 1.0; // Strictly capped at 1.0 — NEVER exceeds user-defined risk limits
  }
}
