import { randomUUID } from "node:crypto";
import type { AssetClass, Instrument, MarketSnapshot } from "../../types/market";
import { generateSignals } from "../../utils/signals";
import { getCanonicalSymbolVariants, resolveInstrument } from "../../utils/symbols";
import { isFreshQuote } from "../automation";
import { getDb } from "../db";
import { getMarketSnapshot } from "../marketSnapshot";
import { getBudget, type Budget } from "../paperBudget";
import { analyzeSetup, deriveTradeRiskFields, getThesisNumber, getThesisString, type SetupAnalysisResult } from "../setupAnalysis";
import { getStartupScanCandidates, normalizeConfidenceScore, watchInput } from "../startupScanner";
import { tradeRiskConfig } from "../tradeRiskConfig";
import { listTradeEntries, listWatchlistEntries, upsertWatchlistEntry, WatchlistConflictError } from "../watchlist";
import {
  acquireAiConcurrencySlot,
  AiBudgetExhaustedError,
  canConsumeAiBudget,
  getCachedMarketSnapshot,
  isDuplicateAnalysisSuppressed,
  markSymbolAnalyzed,
  recordAiRequestOutcome,
  recordResearchCycleCounters,
  runWithBoundedBackoff,
  setCachedMarketSnapshot,
} from "./aiBudgetManager";
import { classifyMarketRegime, type MarketRegimeClassification } from "./marketRegime";
import {
  evaluateAndPersistAllStrategies,
  loadPersistedStrategyProfiles,
  openShadowTradeEvaluation,
  recordDecisionAudit,
  recordOptimizationActivity,
  updateShadowTradesForSymbol,
  type PersistedStrategyProfile,
} from "./persistenceRecovery";
import { loadTamperProofPortfolioRisk, type PortfolioRiskLimits } from "./portfolioRisk";
import {
  OPTIMIZATION_POLICY_VERSION,
  resolveStrategyId,
  STRATEGY_CATALOG,
  type StrategyId,
} from "./strategyCatalog";

export type AdaptiveResearchReport = {
  cycleId: string;
  screened: number;
  analyzed: number;
  added: string[];
  rejected: number;
  shadowLogged: number;
  shadowClosed: number;
  errors: number;
  limited: boolean;
  limitReason?: string;
  regimesObserved: Record<string, string>;
};

export type ResearchDataSource = {
  snapshot: (instrument: Instrument) => Promise<MarketSnapshot>;
  analyze: (input: {
    symbol: string;
    assetClass: AssetClass;
    timeframe: string;
    preferredStrategy?: string;
    marketRegime?: string;
    strategyContext?: {
      strategyId: string;
      strategyName: string;
      state: string;
      score: number;
      marketRegime: string;
    };
  }) => Promise<SetupAnalysisResult>;
};

const defaultSource: ResearchDataSource = {
  snapshot: getMarketSnapshot,
  analyze: analyzeSetup,
};

// Track recently selected symbols to encourage universe diversity instead of repeating the same 2 tickers
const recentSelectionTimestamps = new Map<string, number>();

export function resetResearchRotationMemory(): void {
  recentSelectionTimestamps.clear();
}

/**
 * Checks whether a US equity symbol is within approximate regular market hours (Mon-Fri 13:30-20:00 UTC).
 * Cryptocurrencies trade 24/7 and always return true.
 */
export function isMarketSessionOpen(assetClass: AssetClass, now = new Date()): boolean {
  if (assetClass === "crypto") return true;
  const day = now.getUTCDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return false;
  const minutesUtc = now.getUTCHours() * 60 + now.getUTCMinutes();
  // Approximate US regular session window covering both EDT (13:30-20:00) and EST (14:30-21:00)
  return minutesUtc >= 13 * 60 + 30 && minutesUtc <= 21 * 60;
}

function selectBestStrategyForCandidate(
  regime: MarketRegimeClassification,
  profiles: PersistedStrategyProfile[],
  assetClass: AssetClass
): {
  profile: PersistedStrategyProfile;
  effectiveScore: number;
  regimeBonus: number;
  explorationBonus: number;
  suspended: boolean;
} {
  const candidates = profiles
    .filter((p) => STRATEGY_CATALOG[p.strategyId]?.supportedAssetClasses.includes(assetClass))
    .map((profile) => {
      const regScoreObj = profile.regimeScores?.[regime.regime];
      // Use empirical regime score ONLY when sufficient empirical sample exists (>= 3 trades)
      const hasEmpiricalRegimeEvidence = regScoreObj && regScoreObj.sampleSize >= 3;
      const regimeBonus = hasEmpiricalRegimeEvidence
        ? (regScoreObj.score - 50) * 0.25
        : STRATEGY_CATALOG[profile.strategyId].structuralRegimes.includes(regime.regime)
          ? 2.0 // Mild structural alignment tie-breaker only (never claims profitability)
          : 0;
      const explorationBonus =
        profile.state === "INSUFFICIENT_DATA" ? 3.0 : profile.state === "OBSERVATION" ? 1.5 : 0;
      const priorityAdjust =
        profile.state === "PREFERRED"
          ? 4.0
          : profile.state === "REDUCED_PRIORITY"
            ? -8.0
            : profile.state === "RECOVERY"
              ? -4.0
              : profile.state === "SUSPENDED"
                ? -100.0
                : 0;

      const effectiveScore = profile.score + regimeBonus + explorationBonus + priorityAdjust;
      return {
        profile,
        effectiveScore,
        regimeBonus,
        explorationBonus,
        suspended: profile.state === "SUSPENDED",
      };
    })
    .sort((a, b) => b.effectiveScore - a.effectiveScore);

  return candidates[0];
}

export async function runAdaptiveResearchCycle(params: {
  budget: Budget;
  active: () => boolean;
  source?: ResearchDataSource;
  researchIntervalMs?: number;
  maxAnalyzePerCycle?: number;
  enforceMarketHours?: boolean;
  skipDuplicateSuppression?: boolean;
  riskLimits?: Partial<PortfolioRiskLimits>;
  now?: Date;
}): Promise<AdaptiveResearchReport> {
  const cycleId = randomUUID();
  const source = params.source ?? defaultSource;
  const now = params.now ?? new Date();
  const researchIntervalMs = params.researchIntervalMs ?? 15 * 60_000;
  const maxAnalyze = params.maxAnalyzePerCycle ?? 2;
  const enforceMarketHours =
    params.enforceMarketHours ?? process.env.RESPECT_MARKET_HOURS === "true";

  const report: AdaptiveResearchReport = {
    cycleId,
    screened: 0,
    analyzed: 0,
    added: [],
    rejected: 0,
    shadowLogged: 0,
    shadowClosed: 0,
    errors: 0,
    limited: false,
    regimesObserved: {},
  };

  if (!params.active()) return report;

  // 1. Check tamper-proof portfolio risk capacity AND simple paper budget
  const db = await getDb();
  const [simpleCapacity, portfolioRisk] = await Promise.all([
    getBudget(db, params.budget),
    loadTamperProofPortfolioRisk(db, params.budget, params.riskLimits, now),
  ]);

  if (!(simpleCapacity.risk > 0 && simpleCapacity.cash > 0) || portfolioRisk.circuitBreakerTripped) {
    report.limited = true;
    report.limitReason =
      portfolioRisk.circuitBreakerReasons[0] ?? "Paper account risk or capital limit reached.";
    await recordOptimizationActivity({
      eventType: "RISK_LIMIT_REACHED",
      severity: "WARN",
      title: "Research paused — portfolio risk limit reached",
      detail: report.limitReason,
      metadata: {
        cycleId,
        availableCapital: portfolioRisk.availableCapital,
        dailyLossRemaining: portfolioRisk.dailyLossRemaining,
        cumulativeLossRemaining: portfolioRisk.cumulativeLossRemaining,
      },
    });
    return report;
  }

  // 2. Check AI usage tracking & budget status (do NOT abort safe deterministic screening if AI is paused!)
  const initialAiBudget = await canConsumeAiBudget(now);
  if (!initialAiBudget.allowed) {
    report.limited = true;
    report.limitReason = initialAiBudget.reason;
  }

  // 3. Load adaptive strategy profiles (cold-start safe: never deadlocks when history is empty)
  const profiles = await loadPersistedStrategyProfiles();
  const [positions, saved] = await Promise.all([listTradeEntries(), listWatchlistEntries()]);

  type RankedCandidate = {
    instrument: Instrument;
    prior: (typeof saved)[number] | undefined;
    market: MarketSnapshot;
    regime: MarketRegimeClassification;
    strategyChoice: ReturnType<typeof selectBestStrategyForCandidate>;
    volumeRatio: number;
    trendStrength: number;
    spreadPct: number | null;
    compositeRankScore: number;
  };

  const ranked: RankedCandidate[] = [];
  const universe = getStartupScanCandidates(true).slice(0, 32);

  // 4. Screen universe deterministically before spending any AI calls
  for (const candidate of universe) {
    if (!params.active()) return report;
    if (enforceMarketHours && !isMarketSessionOpen(candidate.assetClass, now)) {
      continue;
    }

    try {
      const instrument = resolveInstrument({ ...candidate, timeframe: "5m" });
      const aliases = getCanonicalSymbolVariants(instrument.symbol);
      if (positions.some((p) => aliases.includes(p.symbol))) continue;

      const prior = saved.find((e) => aliases.includes(e.symbol));
      if (
        prior &&
        (prior.status !== "Watching" ||
          prior.skippedTrigger ||
          prior.proofKind ||
          (!prior.researchUntil && prior.gateStatus !== "REJECTED"))
      ) {
        continue;
      }

      // Bounded snapshot cache (only when using default live source; injected test sources always called directly)
      const cacheKey = `${instrument.assetClass}:${instrument.symbol}:${instrument.timeframe}`;
      const market =
        source === defaultSource
          ? getCachedMarketSnapshot(cacheKey) ?? (await source.snapshot(instrument))
          : await source.snapshot(instrument);
      if (source === defaultSource) {
        setCachedMarketSnapshot(cacheKey, market);
      }

      report.screened += 1;

      // Update any open shadow trades for this symbol with fresh price
      if (Number.isFinite(market.quote.price) && market.quote.price > 0 && isFreshQuote(market.quote.timestamp)) {
        const closedNow = await updateShadowTradesForSymbol(instrument.displaySymbol, market.quote.price);
        if (closedNow > 0) {
          report.shadowClosed += closedNow;
        }
      }

      if (!market.candles.length || !isFreshQuote(market.quote.timestamp) || !(market.quote.price > 0)) {
        report.rejected += 1;
        continue;
      }

      // Evaluate spread liquidity quality when bid/ask present
      let spreadPct: number | null = null;
      if (
        typeof market.quote.bid === "number" &&
        typeof market.quote.ask === "number" &&
        market.quote.bid > 0 &&
        market.quote.ask >= market.quote.bid
      ) {
        spreadPct = ((market.quote.ask - market.quote.bid) / market.quote.price) * 100;
        const maxSpread = instrument.assetClass === "crypto" ? 0.6 : 0.5;
        if (spreadPct > maxSpread) {
          report.rejected += 1;
          await recordDecisionAudit({
            cycleId,
            symbol: instrument.displaySymbol,
            assetClass: instrument.assetClass,
            decisionOutcome: "REJECTED",
            explanation: `Rejected during deterministic pre-screen: bid/ask spread ${spreadPct.toFixed(3)}% exceeds ${maxSpread}% liquidity threshold.`,
            failureReason: "WIDE_SPREAD",
          });
          continue;
        }
      }

      const signals = generateSignals(market);
      const { volumeRatio, trendStrength } = deriveTradeRiskFields({}, signals);
      if (
        volumeRatio === null ||
        trendStrength === null ||
        volumeRatio < tradeRiskConfig.minVolumeRatio ||
        trendStrength < tradeRiskConfig.minTrendStrength
      ) {
        report.rejected += 1;
        continue;
      }

      // Classify market regime deterministically using closed candles only
      const regime = classifyMarketRegime({
        candles: market.candles,
        assetClass: instrument.assetClass,
        decisionTimestampMs: now.getTime(),
      });
      report.regimesObserved[instrument.displaySymbol] = regime.regime;

      const strategyChoice = selectBestStrategyForCandidate(regime, profiles, instrument.assetClass);
      if (!strategyChoice) {
        report.rejected += 1;
        continue;
      }

      // Diversity penalty: softly penalize symbols researched in the last 60 minutes so rotation occurs
      const lastSelectedAt = recentSelectionTimestamps.get(instrument.displaySymbol) ?? 0;
      const minutesSinceSelected = lastSelectedAt > 0 ? (now.getTime() - lastSelectedAt) / 60_000 : 999;
      const rotationPenalty = minutesSinceSelected < 60 ? 12 * (1 - minutesSinceSelected / 60) : 0;

      const signalQuality = trendStrength * Math.min(3, volumeRatio) * 10; // ~7..30
      const compositeRankScore = strategyChoice.effectiveScore + signalQuality - rotationPenalty;

      ranked.push({
        instrument,
        prior,
        market,
        regime,
        strategyChoice,
        volumeRatio,
        trendStrength,
        spreadPct,
        compositeRankScore,
      });
    } catch {
      report.errors += 1;
    }
  }

  // 5. Sort candidates & pick up to `maxAnalyze` with cross-asset balance when multiple classes qualify
  ranked.sort((a, b) => b.compositeRankScore - a.compositeRankScore);
  const selected: RankedCandidate[] = [];
  if (ranked.length > 0) {
    selected.push(ranked[0]);
    if (maxAnalyze > 1 && ranked.length > 1) {
      const firstClass = ranked[0].instrument.assetClass;
      const otherClassCandidate = ranked.find(
        (c, idx) => idx > 0 && c.instrument.assetClass !== firstClass
      );
      if (
        otherClassCandidate &&
        otherClassCandidate.compositeRankScore >= ranked[1].compositeRankScore * 0.85
      ) {
        selected.push(otherClassCandidate);
      } else {
        selected.push(ranked[1]);
      }
    }
    for (const c of ranked) {
      if (selected.length >= maxAnalyze) break;
      if (!selected.includes(c)) selected.push(c);
    }
  }

  // 6. Request AI analysis for the strongest eligible candidates under durable reservation & concurrency control.
  // If AI usage tracking is unavailable, exhausted, or in billing cooldown, deterministic screening above still
  // completed safely, while ALL paid AI provider calls are blocked fail-closed.
  if (!initialAiBudget.allowed) {
    await recordDecisionAudit({
      cycleId,
      symbol: "PORTFOLIO",
      decisionOutcome: "BUDGET_BLOCKED",
      explanation:
        initialAiBudget.reason ??
        "Daily AI request budget exhausted or usage tracking unavailable; paid AI calls paused while deterministic screening completed.",
      failureReason: initialAiBudget.code,
      riskBudgetBefore: {
        availableCapital: portfolioRisk.availableCapital,
        effectiveRiskRemaining: portfolioRisk.effectiveRiskRemaining,
      },
      details: {
        screened: report.screened,
        rankedEligible: ranked.length,
        shadowClosed: report.shadowClosed,
      },
    });
  }

  for (const item of initialAiBudget.allowed ? selected : []) {
    if (!params.active()) break;

    const sym = item.instrument.displaySymbol;

    // Duplicate analysis suppression (skipped only if caller explicitly disables for isolated unit tests)
    if (!params.skipDuplicateSuppression && source === defaultSource) {
      const dup = isDuplicateAnalysisSuppressed(sym, item.market.quote.price, { nowMs: now.getTime() });
      if (dup.suppressed) {
        report.rejected += 1;
        await recordDecisionAudit({
          cycleId,
          symbol: sym,
          assetClass: item.instrument.assetClass,
          strategyId: item.strategyChoice.profile.strategyId,
          strategyVersion: item.strategyChoice.profile.strategyVersion,
          marketRegime: item.regime.regime,
          strategyScore: item.strategyChoice.profile.score,
          decisionOutcome: "REJECTED",
          explanation: dup.reason ?? "Duplicate analysis suppressed.",
          failureReason: "DUPLICATE_ANALYSIS_SUPPRESSED",
        });
        continue;
      }
    }

    const budgetCheck = await canConsumeAiBudget(now);
    if (!budgetCheck.allowed) {
      report.limited = true;
      report.limitReason = budgetCheck.reason;
      await recordDecisionAudit({
        cycleId,
        symbol: sym,
        assetClass: item.instrument.assetClass,
        strategyId: item.strategyChoice.profile.strategyId,
        marketRegime: item.regime.regime,
        decisionOutcome: "BUDGET_BLOCKED",
        explanation: budgetCheck.reason ?? "AI request budget unavailable or exhausted.",
        failureReason: budgetCheck.code,
      });
      break;
    }

    const releaseSlot = await acquireAiConcurrencySlot();
    let providerAttempted = false;
    try {
      const preferredProfile = item.strategyChoice.profile;
      const analysis = await runWithBoundedBackoff(
        () => {
          if (!providerAttempted) {
            providerAttempted = true;
            report.analyzed += 1;
          }
          return source.analyze({
            symbol: sym,
            assetClass: item.instrument.assetClass,
            timeframe: "5m",
            preferredStrategy: preferredProfile.strategyId,
            marketRegime: item.regime.regime,
            strategyContext: {
              strategyId: preferredProfile.strategyId,
              strategyName: preferredProfile.name,
              state: preferredProfile.state,
              score: preferredProfile.score,
              marketRegime: item.regime.regime,
            },
          });
        },
        {
          active: params.active,
          maxRetries: source === defaultSource ? undefined : 0,
          enforceBudget: true,
          now,
        }
      );

      if (analysis.agentStatus === "AI_AGENT") {
        await recordAiRequestOutcome({ outcome: "SUCCESS", now, alreadyReserved: true });
        markSymbolAnalyzed(sym, analysis.quote.price, now.getTime());
      } else {
        await recordAiRequestOutcome({
          outcome: "FALLBACK",
          errorCode: analysis.agentFailure?.reason ?? "RULE_BASED_FALLBACK",
          errorMessage: analysis.agentFailure?.message ?? "Agent returned rule-based fallback.",
          now,
          alreadyReserved: true,
        });
      }

      const confidence = normalizeConfidenceScore(getThesisNumber(analysis.thesis, "confidenceScore"));
      const metrics = analysis.riskRewardMetrics;
      const valid = () =>
        params.active() &&
        Number.isFinite(analysis.quote.price) &&
        analysis.quote.price > 0 &&
        isFreshQuote(analysis.quote.timestamp);

      if (
        !valid() ||
        analysis.meta.symbol !== sym ||
        analysis.agentStatus !== "AI_AGENT" ||
        confidence === null ||
        confidence > 1 ||
        !analysis.riskFields.triggerType ||
        analysis.riskFields.triggerType.toUpperCase() === "NO_TRADE" ||
        metrics.status !== "VALID" ||
        !metrics.entryPrice ||
        metrics.entrySource === "quote" ||
        !metrics.stopLoss ||
        !metrics.takeProfit
      ) {
        report.rejected += 1;
        await recordDecisionAudit({
          cycleId,
          symbol: sym,
          assetClass: item.instrument.assetClass,
          strategyId: item.strategyChoice.profile.strategyId,
          strategyVersion: item.strategyChoice.profile.strategyVersion,
          marketRegime: item.regime.regime,
          strategyScore: item.strategyChoice.profile.score,
          gatekeeperResult: "REJECTED",
          decisionOutcome: "REJECTED",
          explanation: `AI analysis for ${sym} did not meet strict executable setup validation (agentStatus=${analysis.agentStatus}, rrStatus=${metrics.status}).`,
          failureReason: analysis.agentStatus !== "AI_AGENT" ? "RULE_BASED_FALLBACK" : "INVALID_SETUP_GEOMETRY",
        });
        continue;
      }

      const input = watchInput(analysis, confidence);
      if (
        input.suggestedAction.trim().toUpperCase() === "AVOID" ||
        !analysis.riskFields.volumeConfirmation ||
        !Number.isFinite(analysis.riskFields.volumeRatio)
      ) {
        report.rejected += 1;
        await recordDecisionAudit({
          cycleId,
          symbol: sym,
          assetClass: item.instrument.assetClass,
          strategyId: item.strategyChoice.profile.strategyId,
          strategyVersion: item.strategyChoice.profile.strategyVersion,
          marketRegime: item.regime.regime,
          strategyScore: item.strategyChoice.profile.score,
          gatekeeperResult: "REJECTED",
          decisionOutcome: "REJECTED",
          explanation: `Setup ${sym} rejected: action=${input.suggestedAction}, volumeConfirmation=${String(analysis.riskFields.volumeConfirmation)}.`,
          failureReason: "VOLUME_OR_ACTION_REJECTED",
        });
        continue;
      }

      // Resolve actual strategy implied by AI thesis + setup type and look up its profile
      const resolvedStrat = resolveStrategyId({
        strategy: getThesisString(analysis.thesis, "strategy", ""),
        setupType: analysis.riskFields.triggerType,
        triggerType: analysis.riskFields.triggerType,
        entryTrigger: input.entryTrigger,
      });
      const finalStrategyId: StrategyId =
        resolvedStrat.strategyId !== "UNKNOWN"
          ? resolvedStrat.strategyId
          : item.strategyChoice.profile.strategyId;
      const finalProfile =
        profiles.find((p) => p.strategyId === finalStrategyId) ?? item.strategyChoice.profile;

      // Phase 9: If the resolved strategy is SUSPENDED, log an isolated shadow trade instead of queueing a real entry!
      if (finalProfile.state === "SUSPENDED") {
        const direction =
          input.direction.toUpperCase().includes("BEAR") || input.direction.toUpperCase().includes("SHORT")
            ? "SHORT"
            : "LONG";
        const shadowId = await openShadowTradeEvaluation({
          strategyId: finalProfile.strategyId,
          symbol: sym,
          assetClass: item.instrument.assetClass,
          direction,
          marketRegime: item.regime.regime,
          entryPrice: metrics.entryPrice,
          stopLoss: metrics.stopLoss,
          takeProfit: metrics.takeProfit,
          metadata: { cycleId, score: finalProfile.score, confidence },
        });
        report.shadowLogged += 1;
        await recordDecisionAudit({
          cycleId,
          symbol: sym,
          assetClass: item.instrument.assetClass,
          strategyId: finalProfile.strategyId,
          strategyVersion: finalProfile.strategyVersion,
          marketRegime: item.regime.regime,
          strategyScore: finalProfile.score,
          gatekeeperResult: "SKIPPED",
          decisionOutcome: "SHADOW_LOGGED",
          explanation: `Strategy ${finalProfile.name} is SUSPENDED (score ${finalProfile.score.toFixed(1)}). Logged isolated shadow trade (${shadowId ?? "n/a"}) for recovery evidence without risking account capital.`,
          executionResult: "SHADOW_ONLY",
          details: {
            scoreBreakdown: finalProfile.scoreBreakdown,
            degradationReason: finalProfile.degradationReason,
          },
        });
        continue;
      }

      const aiProvider = getThesisString(analysis.thesis, "provider", "") || undefined;
      const aiModel = getThesisString(analysis.thesis, "model", "") || undefined;
      const tradingStyle = getThesisString(analysis.thesis, "tradingStyle", "") || undefined;

      const savedResult = await upsertWatchlistEntry(
        {
          ...input,
          symbol: item.prior?.symbol ?? sym,
          entryPrice: metrics.entryPrice,
          stopLoss: metrics.stopLoss,
          takeProfit: metrics.takeProfit,
          researchUntil: now.getTime() + researchIntervalMs,
          strategyId: finalProfile.strategyId,
          strategyVersion: finalProfile.strategyVersion,
          marketRegime: item.regime.regime,
          optimizationScore: finalProfile.score,
          optimizationPolicyVersion: OPTIMIZATION_POLICY_VERSION,
          allocationMultiplier: finalProfile.allocationMultiplier,
          aiProvider,
          aiModel,
          tradingStyle,
          thesisId: analysis.thesisRecordId,
          marketDataSource: analysis.meta.quoteSource ?? item.market.quote.source,
          marketDataTimestamp: new Date(
            analysis.quote.timestamp < 1e12 ? analysis.quote.timestamp * 1000 : analysis.quote.timestamp
          ).toISOString(),
          regimeDetails: {
            regime: item.regime.regime,
            secondaryRegimes: item.regime.secondaryRegimes,
            confidence: item.regime.confidence,
            dataQuality: item.regime.dataQuality,
            reasons: item.regime.reasons,
            indicators: item.regime.indicators,
          },
          scoreBreakdown: finalProfile.scoreBreakdown,
        },
        undefined,
        { active: valid, expected: item.prior?.updatedAt }
      );

      recentSelectionTimestamps.set(sym, now.getTime());
      report.added.push(sym);

      await recordDecisionAudit({
        cycleId,
        tradeId: savedResult.entry.id,
        symbol: sym,
        assetClass: item.instrument.assetClass,
        strategyId: finalProfile.strategyId,
        strategyVersion: finalProfile.strategyVersion,
        marketRegime: item.regime.regime,
        dataFreshnessMs: Math.max(0, now.getTime() - analysis.quote.timestamp * 1000),
        strategyScore: finalProfile.score,
        gatekeeperResult: savedResult.entry.gateStatus ?? "APPROVED",
        decisionOutcome: "WATCHLIST_ADDED",
        explanation:
          `Selected ${sym} under ${item.regime.regime} regime using ${finalProfile.name} ` +
          `(state=${finalProfile.state}, score=${finalProfile.score.toFixed(1)}/100, allocation=${Math.round(finalProfile.allocationMultiplier * 100)}%). ` +
          `Passed deterministic risk gate (R:R ${metrics.ratio?.toFixed(2) ?? "N/A"}:1, confidence ${Math.round(confidence * 100)}%).`,
        executionResult: "ADDED_TO_WATCHLIST",
        riskBudgetBefore: {
          availableCapital: portfolioRisk.availableCapital,
          dailyLossRemaining: portfolioRisk.dailyLossRemaining,
          cumulativeLossRemaining: portfolioRisk.cumulativeLossRemaining,
        },
        details: {
          scoreBreakdown: finalProfile.scoreBreakdown,
          regimeReasons: item.regime.reasons,
          volumeRatio: item.volumeRatio,
          trendStrength: item.trendStrength,
          spreadPct: item.spreadPct,
        },
      });
    } catch (error) {
      if (error instanceof AiBudgetExhaustedError) {
        report.limited = true;
        report.limitReason = error.message;
        await recordDecisionAudit({
          cycleId,
          symbol: sym,
          assetClass: item.instrument.assetClass,
          strategyId: item.strategyChoice.profile.strategyId,
          marketRegime: item.regime.regime,
          decisionOutcome: "BUDGET_BLOCKED",
          explanation: error.message,
          failureReason: error.code,
        });
        break;
      }
      if (!(error instanceof WatchlistConflictError)) {
        report.errors += 1;
        await recordAiRequestOutcome({
          outcome: "ERROR",
          errorCode: "RESEARCH_ANALYZE_ERROR",
          errorMessage: error instanceof Error ? error.message : String(error),
          now,
          alreadyReserved: providerAttempted,
        });
        await recordDecisionAudit({
          cycleId,
          symbol: sym,
          assetClass: item.instrument.assetClass,
          strategyId: item.strategyChoice.profile.strategyId,
          marketRegime: item.regime.regime,
          decisionOutcome: "PROVIDER_ERROR",
          explanation: `Failed to analyze ${sym}: ${error instanceof Error ? error.message : "unknown error"}`,
          failureReason: error instanceof Error ? error.message : "unknown error",
        });
      }
    } finally {
      releaseSlot();
    }
  }

  await recordResearchCycleCounters({
    screened: report.screened,
    accepted: report.added.length,
    rejected: report.rejected,
    now,
  });

  await recordOptimizationActivity({
    eventType: "RESEARCH_CYCLE_COMPLETED",
    severity: report.errors > 0 ? "WARN" : "INFO",
    title: `Research cycle completed (${report.added.length} added, ${report.screened} screened)`,
    detail:
      `Screened ${report.screened} instruments across stocks and crypto, analyzed ${report.analyzed}, ` +
      `added ${report.added.join(", ") || "none"}, logged ${report.shadowLogged} shadow evaluations.`,
    metadata: {
      cycleId,
      screened: report.screened,
      analyzed: report.analyzed,
      added: report.added,
      rejected: report.rejected,
      shadowLogged: report.shadowLogged,
      errors: report.errors,
    },
  });

  // Immediately re-evaluate strategies whenever any shadow trade closed during this cycle
  if (report.shadowClosed > 0) {
    await evaluateAndPersistAllStrategies({ startingCapital: params.budget.capital }).catch(() => undefined);
  }

  return report;
}
