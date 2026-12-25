import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middleware/asyncHandler";
import { safeInternalErrorMessage } from "../middleware/errorHandler";
import { getMarketSnapshot } from "../services/marketSnapshot";
import {
  automationStatus,
  configureAutonomousAccount,
  isPaperOnlyExecutionEnforced,
} from "../services/automationScheduler";
import { getDb } from "../services/db";
import { BacktestValidationError } from "../services/backtesting";
import { tradeRiskConfig } from "../services/tradeRiskConfig";
import { isValidTickerFormat, resolveInstrument } from "../utils/symbols";
import { formatZodError } from "../utils/validation";
import { getAiUsageStatus } from "../services/intelligence/aiBudgetManager";
import { classifyMarketRegime } from "../services/intelligence/marketRegime";
import {
  buildPerformanceReport,
  FORWARD_TEST_ORIGINS,
} from "../services/intelligence/performanceEngine";
import {
  evaluateAndPersistAllStrategies,
  listDecisionAudits,
  listOptimizationActivity,
  listPortfolioEquitySnapshots,
  loadPersistedStrategyProfiles,
  readPersistedAccountConfigWithDiagnostics,
  type DecisionOutcome,
} from "../services/intelligence/persistenceRecovery";
import {
  computePortfolioRiskSnapshot,
  DEFAULT_PORTFOLIO_RISK_LIMITS,
  loadTamperProofPortfolioRisk,
} from "../services/intelligence/portfolioRisk";
import {
  getMarketRegimeLabel,
  getStrategyLabel,
  OPTIMIZATION_POLICY_VERSION,
  STRATEGY_CATALOG,
} from "../services/intelligence/strategyCatalog";
import { listTradeIntelligenceRecords } from "../services/intelligence/tradeIntelligence";
import { runWalkForwardValidation } from "../services/intelligence/walkForwardValidation";

const router = Router();

const configBodySchema = z.object({
  startingCapital: z.number().finite().min(0.01).max(1_000_000_000),
  maxDailyLoss: z.number().finite().min(0.01).max(1_000_000_000),
  maxCumulativeLoss: z.number().finite().min(0.01).max(1_000_000_000),
  autonomousEnabled: z.boolean(),
  revision: z.string().min(1).optional(),
  riskLimits: z
    .object({
      maxRiskPerTradePct: z.number().finite().min(0.1).max(5).optional(),
      maxSimultaneousOpenPositions: z.number().int().min(1).max(25).optional(),
      maxPortfolioExposurePct: z.number().finite().min(5).max(100).optional(),
      maxSymbolExposurePct: z.number().finite().min(1).max(50).optional(),
      maxAssetClassExposurePct: z.number().finite().min(5).max(100).optional(),
      maxCorrelatedExposurePct: z.number().finite().min(5).max(80).optional(),
      maxDrawdownPct: z.number().finite().min(1).max(50).optional(),
      consecutiveLossCircuitBreaker: z.number().int().min(2).max(20).optional(),
    })
    .optional(),
});

const walkForwardBodySchema = z.object({
  symbol: z
    .string()
    .trim()
    .min(1)
    .max(24)
    .refine((v) => isValidTickerFormat(v), { message: "Invalid ticker format." }),
  assetClass: z.enum(["stock", "crypto"]).optional(),
  strategy: z.enum(["BREAKOUT_MOMENTUM", "VWAP_PULLBACK", "MEAN_REVERSION"]).optional(),
  lookbackDays: z.number().int().min(30).max(365).optional(),
  timeframe: z.enum(["1m", "5m", "15m", "1h", "1d"]).optional(),
  initialCapital: z.number().finite().min(100).max(100_000_000).optional(),
  riskPerTradePercent: z.number().finite().min(0.1).max(5).optional(),
  feePercent: z.number().finite().min(0).max(5).optional(),
  slippagePercent: z.number().finite().min(0).max(5).optional(),
  folds: z.number().int().min(2).max(6).optional(),
  holdoutRatio: z.number().finite().min(0.15).max(0.35).optional(),
  allowSynthetic: z.boolean().optional(),
});

function buildWinLossHistogram(
  records: Awaited<ReturnType<typeof listTradeIntelligenceRecords>>
) {
  const closed = records.filter(
    (r) => r.status === "CLOSED" && typeof r.realizedPnl === "number" && Number.isFinite(r.realizedPnl)
  );
  const buckets = [
    { label: "< -2R", min: -Infinity, max: -2, count: 0 },
    { label: "-2R to -1R", min: -2, max: -1, count: 0 },
    { label: "-1R to 0R", min: -1, max: -1e-6, count: 0 },
    { label: "Breakeven", min: -1e-6, max: 1e-6, count: 0 },
    { label: "0R to +1R", min: 1e-6, max: 1, count: 0 },
    { label: "+1R to +2R", min: 1, max: 2, count: 0 },
    { label: "+2R+", min: 2, max: Infinity, count: 0 },
  ];

  for (const r of closed) {
    const val =
      typeof r.realizedRMultiple === "number" && Number.isFinite(r.realizedRMultiple)
        ? r.realizedRMultiple
        : r.realizedPnl! / 100;
    const match = buckets.find((b) => val > b.min && val <= b.max) ?? buckets[3];
    match.count += 1;
  }

  return buckets.map(({ label, count }) => ({ label, count }));
}

router.get(
  "/intelligence/overview",
  asyncHandler(async (_req, res) => {
    const status = automationStatus();
    const configDiag = await readPersistedAccountConfigWithDiagnostics();
    const persistedConfig = configDiag.status === "FOUND" ? configDiag.config : null;
    const configReadError = configDiag.status === "ERROR" ? configDiag.message : null;

    const effectiveBudget = persistedConfig?.budgetConfigured
      ? {
          capital: persistedConfig.startingCapital,
          dailyLoss: persistedConfig.maxDailyLoss,
          totalLoss: persistedConfig.maxCumulativeLoss,
        }
      : status.budget ?? {
          capital: tradeRiskConfig.accountBalance,
          dailyLoss: Number((tradeRiskConfig.accountBalance * 0.03).toFixed(2)),
          totalLoss: Number((tradeRiskConfig.accountBalance * 0.1).toFixed(2)),
        };

    const effectiveLimits = persistedConfig?.riskLimits ?? status.riskLimits ?? DEFAULT_PORTFOLIO_RISK_LIMITS;

    const [records, strategies, activityFeed, decisionAudits, equitySnapshots, aiBudget] =
      await Promise.all([
        process.env.DATABASE_URL
          ? listTradeIntelligenceRecords({ origins: FORWARD_TEST_ORIGINS })
          : Promise.resolve([]),
        loadPersistedStrategyProfiles(),
        listOptimizationActivity(40),
        listDecisionAudits({ limit: 40 }),
        listPortfolioEquitySnapshots(150),
        getAiUsageStatus(),
      ]);

    const portfolio = process.env.DATABASE_URL
      ? await loadTamperProofPortfolioRisk(await getDb(), effectiveBudget, effectiveLimits)
      : computePortfolioRiskSnapshot({
          budget: effectiveBudget,
          limits: effectiveLimits,
          openPositions: [],
          closedTrades: [],
        });

    const report = buildPerformanceReport(records, {
      startingCapital: effectiveBudget.capital,
      origins: FORWARD_TEST_ORIGINS,
    });

    // Build chronological equity & drawdown curve from closed forward trades (or persisted snapshots)
    let runningEquity = effectiveBudget.capital;
    let peakEquity = effectiveBudget.capital;
    const closedForward = records
      .filter((r) => r.status === "CLOSED" && typeof r.realizedPnl === "number")
      .sort(
        (a, b) =>
          (Date.parse(a.exitTimestamp ?? a.decisionTimestamp) || 0) -
          (Date.parse(b.exitTimestamp ?? b.decisionTimestamp) || 0)
      );

    const equityCurve =
      closedForward.length > 0
        ? [
            {
              index: 0,
              date: (closedForward[0].decisionTimestamp ?? new Date().toISOString()).slice(0, 10),
              equity: Number(effectiveBudget.capital.toFixed(2)),
              cumulativeReturnPct: 0,
              drawdown: 0,
              drawdownPct: 0,
              label: "Start",
            },
            ...closedForward.map((r, idx) => {
              runningEquity += r.realizedPnl!;
              if (runningEquity > peakEquity) peakEquity = runningEquity;
              const dd = Math.max(0, peakEquity - runningEquity);
              const ddPct = peakEquity > 0 ? (dd / peakEquity) * 100 : 0;
              return {
                index: idx + 1,
                date: (r.exitTimestamp ?? r.decisionTimestamp).slice(0, 10),
                equity: Number(runningEquity.toFixed(2)),
                cumulativeReturnPct: Number(
                  (((runningEquity - effectiveBudget.capital) / effectiveBudget.capital) * 100).toFixed(2)
                ),
                drawdown: Number(dd.toFixed(2)),
                drawdownPct: Number(ddPct.toFixed(2)),
                label: r.symbol,
              };
            }),
          ]
        : equitySnapshots.map((s, idx) => ({
            index: idx,
            date: s.timestamp.slice(0, 10),
            equity: Number(s.equity.toFixed(2)),
            cumulativeReturnPct: Number(
              (((s.equity - s.startingCapital) / s.startingCapital) * 100).toFixed(2)
            ),
            drawdown: Number(s.drawdown.toFixed(2)),
            drawdownPct: Number(s.drawdownPct.toFixed(2)),
            label: "Snapshot",
          }));

    // Derive Market Regime Panel from latest research report + recent decision audits
    const recentRegimeAudit = decisionAudits.find(
      (d) => d.marketRegime && d.marketRegime !== "UNCERTAIN_INSUFFICIENT_DATA"
    );
    const observedRegimes = status.report?.regimesObserved ?? {};
    const primaryRegime =
      recentRegimeAudit?.marketRegime ??
      Object.values(observedRegimes)[0] ??
      "UNCERTAIN_INSUFFICIENT_DATA";

    const compatibleStrategies = strategies
      .filter((s) => {
        if (s.state === "SUSPENDED") return false;
        const reg = s.regimeScores?.[primaryRegime];
        if (reg && reg.sampleSize >= 3) return reg.score >= 50;
        return STRATEGY_CATALOG[s.strategyId]?.structuralRegimes.includes(primaryRegime as never);
      })
      .map((s) => ({
        strategyId: s.strategyId,
        name: s.name,
        state: s.state,
        score: s.score,
        empiricalEvidence: Boolean(s.regimeScores?.[primaryRegime]?.sampleSize >= 3),
        regimeSampleSize: s.regimeScores?.[primaryRegime]?.sampleSize ?? 0,
      }));

    const avoidedStrategies = strategies
      .filter((s) => {
        if (s.state === "SUSPENDED") return true;
        const reg = s.regimeScores?.[primaryRegime];
        return Boolean(reg && reg.sampleSize >= 3 && reg.score < 45);
      })
      .map((s) => ({
        strategyId: s.strategyId,
        name: s.name,
        state: s.state,
        score: s.score,
        reason:
          s.state === "SUSPENDED"
            ? s.degradationReason ?? "Suspended due to forward performance degradation"
            : `Underperformed historically in ${getMarketRegimeLabel(primaryRegime)}`,
      }));

    const performanceByRegime = Object.entries(report.byMarketRegime).map(([regime, m]) => ({
      regime,
      label: getMarketRegimeLabel(regime),
      trades: m.totalTrades,
      winRate: m.winRate,
      netPnl: m.netPnl,
      expectancyDollars: m.expectedValuePerTrade,
      profitFactor: m.profitFactor,
    }));

    const performanceByAssetClass = Object.entries(report.byAssetClass).map(([assetClass, m]) => ({
      assetClass,
      label: assetClass === "crypto" ? "Cryptocurrency" : assetClass === "stock" ? "US Equities" : assetClass,
      trades: m.totalTrades,
      winRate: m.winRate,
      netPnl: m.netPnl,
      expectancyDollars: m.expectedValuePerTrade,
      profitFactor: m.profitFactor,
    }));

    const strategyComparison = strategies.map((s) => ({
      strategyId: s.strategyId,
      name: s.name,
      state: s.state,
      score: s.score,
      allocationPct: Math.round(s.allocationMultiplier * 100),
      sampleSize: s.sampleSize,
      winRate: s.metrics.winRate,
      expectancyDollars: s.metrics.expectedValuePerTrade,
      expectancyR: s.metrics.expectancyR,
      profitFactor: s.metrics.profitFactor,
      netPnl: s.metrics.netPnl,
      maxDrawdownPct: s.metrics.maxDrawdownPct,
      confidence: s.metrics.uncertainty.reliability,
      degradationReason: s.degradationReason,
      scoreBreakdown: s.scoreBreakdown,
      recoveryStats: s.recoveryStats,
    }));

    return res.set("Cache-Control", "no-store").json({
      generatedAt: new Date().toISOString(),
      policyVersion: OPTIMIZATION_POLICY_VERSION,
      safety: {
        liveTradingDisabled: true,
        paperOnlyEnforced: isPaperOnlyExecutionEnforced(),
        emergencyStop:
          status.emergencyStop ||
          persistedConfig?.emergencyStop === true ||
          status.recoveryFailed ||
          Boolean(configReadError),
        requiresReArm:
          status.requiresReArm ||
          persistedConfig?.requiresReArm === true ||
          status.recoveryFailed ||
          status.reconciliationRequired,
        recoveryFailed: status.recoveryFailed || Boolean(configReadError),
        recoveryError: status.recoveryError ?? configReadError,
        reconciliationRequired: status.reconciliationRequired,
        reconciliationReason: status.reconciliationReason,
        emergencyStopPersistencePending: status.emergencyStopPersistencePending,
        emergencyStopPersistenceError: status.emergencyStopPersistenceError,
        emergencyStopLocalLatchActive: status.emergencyStopLocalLatchActive,
        emergencyStopDurabilityError: status.emergencyStopDurabilityError,
      },
      accountConfig: persistedConfig?.budgetConfigured
        ? {
            budgetConfigured: true,
            startingCapital: persistedConfig.startingCapital,
            maxDailyLoss: persistedConfig.maxDailyLoss,
            maxCumulativeLoss: persistedConfig.maxCumulativeLoss,
            autonomousEnabled: persistedConfig.autonomousEnabled,
            mode: status.mode,
            emergencyStop: status.emergencyStop || persistedConfig.emergencyStop,
            requiresReArm: status.requiresReArm || persistedConfig.requiresReArm,
            lastReconciledAt: persistedConfig.lastReconciledAt,
            riskLimits: persistedConfig.riskLimits,
          }
        : {
            budgetConfigured: Boolean(status.budget),
            startingCapital: effectiveBudget.capital,
            maxDailyLoss: effectiveBudget.dailyLoss,
            maxCumulativeLoss: effectiveBudget.totalLoss,
            autonomousEnabled: status.mode === "automatic",
            mode: status.mode,
            emergencyStop: status.emergencyStop || persistedConfig?.emergencyStop === true,
            requiresReArm: status.requiresReArm || persistedConfig?.requiresReArm === true,
            lastReconciledAt: status.reconciledAt ?? persistedConfig?.lastReconciledAt ?? null,
            riskLimits: effectiveLimits,
          },
      portfolio,
      overallMetrics: report.overall,
      strategies: strategyComparison,
      attribution: {
        byOrigin: report.byOrigin,
        byStrategy: report.byStrategy,
        byAssetClass: report.byAssetClass,
        byMarketRegime: report.byMarketRegime,
        byDirection: report.byDirection,
        byTimeframe: report.byTimeframe,
        byConfidenceRange: report.byConfidenceRange,
        byVolumeRange: report.byVolumeRange,
        byTrendStrengthRange: report.byTrendStrengthRange,
        byTimeOfDay: report.byTimeOfDay,
        byAiModel: report.byAiModel,
        byStrategyVersion: report.byStrategyVersion,
      },
      marketRegimePanel: {
        currentRegime: primaryRegime,
        currentRegimeLabel: getMarketRegimeLabel(primaryRegime),
        confidence:
          recentRegimeAudit && typeof recentRegimeAudit.details?.confidence === "number"
            ? recentRegimeAudit.details.confidence
            : null,
        dataQuality:
          primaryRegime === "UNCERTAIN_INSUFFICIENT_DATA" ? "INSUFFICIENT" : "MODERATE",
        observedBySymbol: observedRegimes,
        compatibleStrategies,
        avoidedStrategies,
      },
      charts: {
        equityCurve,
        rollingExpectancy: report.overall.rollingSeries,
        strategyComparison: strategyComparison.map((s) => ({
          strategyId: s.strategyId,
          name: s.name,
          score: s.score,
          netPnl: s.netPnl,
          winRate: s.winRate ?? 0,
          sampleSize: s.sampleSize,
        })),
        winLossDistribution: buildWinLossHistogram(records),
        performanceByRegime,
        performanceByAssetClass,
      },
      activityFeed,
      decisionAudits,
      aiBudget,
    });
  })
);

router.get(
  "/intelligence/strategies",
  asyncHandler(async (_req, res) => {
    const [profiles, records, configDiag] = await Promise.all([
      loadPersistedStrategyProfiles(),
      process.env.DATABASE_URL
        ? listTradeIntelligenceRecords({ origins: FORWARD_TEST_ORIGINS })
        : Promise.resolve([]),
      readPersistedAccountConfigWithDiagnostics(),
    ]);
    const config = configDiag.status === "FOUND" ? configDiag.config : null;
    const report = buildPerformanceReport(records, {
      startingCapital: config?.startingCapital ?? tradeRiskConfig.accountBalance,
    });
    return res.json({
      policyVersion: OPTIMIZATION_POLICY_VERSION,
      strategies: profiles,
      report,
    });
  })
);

router.post(
  "/intelligence/evaluate",
  asyncHandler(async (_req, res) => {
    const strategies = await evaluateAndPersistAllStrategies();
    return res.json({
      evaluatedAt: new Date().toISOString(),
      policyVersion: OPTIMIZATION_POLICY_VERSION,
      strategies,
    });
  })
);

router.get(
  "/intelligence/regime",
  asyncHandler(async (req, res) => {
    const rawSymbol = String(req.query.symbol ?? "BTC/USD").trim();
    if (!isValidTickerFormat(rawSymbol)) {
      return res.status(400).json({ error: "INVALID_SYMBOL", message: "Invalid ticker format." });
    }
    const instrument = resolveInstrument({
      symbol: rawSymbol,
      assetClass: typeof req.query.assetClass === "string" ? req.query.assetClass : undefined,
      timeframe: typeof req.query.timeframe === "string" ? req.query.timeframe : "5m",
    });
    try {
      const snapshot = await getMarketSnapshot(instrument);
      const classification = classifyMarketRegime({
        candles: snapshot.candles,
        assetClass: instrument.assetClass,
      });
      return res.json({
        symbol: instrument.displaySymbol,
        classification,
        label: getMarketRegimeLabel(classification.regime),
      });
    } catch (error) {
      return res.status(502).json({
        error: "REGIME_FETCH_FAILED",
        message: safeInternalErrorMessage(error, "Could not classify market regime."),
      });
    }
  })
);

router.get(
  "/intelligence/decisions",
  asyncHandler(async (req, res) => {
    const symbol = typeof req.query.symbol === "string" && req.query.symbol.trim() ? req.query.symbol.trim() : undefined;
    const tradeId = typeof req.query.tradeId === "string" && req.query.tradeId.trim() ? req.query.tradeId.trim() : undefined;
    const outcome = typeof req.query.outcome === "string" && req.query.outcome.trim()
      ? (req.query.outcome.trim().toUpperCase() as DecisionOutcome)
      : undefined;
    const limit = Math.min(250, Math.max(1, Number(req.query.limit) || 50));
    const decisions = await listDecisionAudits({ symbol, tradeId, outcome, limit });
    return res.json({ decisions });
  })
);

router.get(
  "/intelligence/activity",
  asyncHandler(async (req, res) => {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const events = await listOptimizationActivity(limit);
    return res.json({ events });
  })
);

router.get(
  "/intelligence/config",
  asyncHandler(async (_req, res) => {
    const configDiag = await readPersistedAccountConfigWithDiagnostics();
    if (configDiag.status === "ERROR") {
      return res.status(503).set("Cache-Control", "no-store").json({
        error: "CONFIG_READ_FAILED",
        code: configDiag.errorCode,
        message: configDiag.message,
        config: null,
        status: automationStatus(),
        liveTradingDisabled: true,
      });
    }
    return res.set("Cache-Control", "no-store").json({
      config: configDiag.status === "FOUND" ? configDiag.config : null,
      status: automationStatus(),
      liveTradingDisabled: true,
    });
  })
);

router.post(
  "/intelligence/config",
  asyncHandler(async (req, res) => {
    if (!process.env.INTERNAL_API_KEY?.trim() && !process.env.SHADOW_TRADER_API_KEY?.trim()) {
      return res.status(503).json({
        error: "API_KEY_REQUIRED",
        message: "API key is required to update autonomous config.",
        status: automationStatus(),
      });
    }
    const parsed = configBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }
    const result = await configureAutonomousAccount(parsed.data);
    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        message: result.message,
        status: result.status,
      });
    }
    return res.json(result);
  })
);

router.post(
  "/backtest/walk-forward",
  asyncHandler(async (req, res) => {
    const parsed = walkForwardBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }
    try {
      const result = await runWalkForwardValidation(parsed.data);
      return res.json(result);
    } catch (error) {
      if (error instanceof BacktestValidationError) {
        return res.status(error.statusCode).json(error.payload);
      }
      console.error("Walk-forward validation failed:", error);
      return res.status(500).json({
        error: "WALK_FORWARD_FAILED",
        message: safeInternalErrorMessage(error, "Walk-forward validation failed."),
      });
    }
  })
);

export { getStrategyLabel };
export default router;
