import { randomUUID } from "node:crypto";
import type { Prisma } from "../../generated/prisma/client";
import type { MarketSignal } from "../../utils/signals";
import { parsePriceLevels } from "../../utils/priceLevels";
import { isCryptoInstrument } from "../../utils/symbols";
import { getDb } from "../db";
import type { LedgerEntry, TradeEntry, WatchlistEntry } from "../watchlist";
import type { MarketRegimeClassification } from "./marketRegime";
import {
  OPTIMIZATION_POLICY_VERSION,
  resolveStrategyId,
  type KnownOrUnknownStrategyId,
  type MarketRegime,
  type TradeOrigin,
} from "./strategyCatalog";

export type ImmutableEntrySnapshot = {
  snapshotVersion: number;
  capturedAt: string;
  entryTrigger: string | null;
  profitTargets: number[];
  volumeRatio: number | null;
  trendStrength: number | null;
  rsi: number | null;
  emaAlignment: string | null;
  vwapDistancePct: number | null;
  volatilityPct: number | null;
  atr: number | null;
  atrPct: number | null;
  adx14: number | null;
  bidAskSpreadPct: number | null;
  newsSentiment: number | null;
  technicalIndicators: Record<string, number | string | null>;
  riskGateEvaluation: {
    status: string | null;
    reasons: string[];
    checklist: unknown[];
  } | null;
  marketRegimeDetails: {
    regime: MarketRegime;
    secondaryRegimes: MarketRegime[];
    confidence: number | null;
    dataQuality: string;
    reasons: string[];
  } | null;
  optimizationScoreBreakdown: unknown | null;
  notes: string | null;
};

export type TradeIntelligenceView = {
  id: string;
  tradeId: string;
  thesisId: string | null;
  traceId: string | null;
  symbol: string;
  assetClass: string;
  origin: TradeOrigin;
  status: "OPEN" | "CLOSED" | "CANCELED" | "INVALIDATED";
  strategyId: KnownOrUnknownStrategyId;
  strategyVersion: string;
  setupType: string | null;
  direction: "LONG" | "SHORT" | "UNKNOWN";
  tradingStyle: string | null;
  timeframe: string | null;
  marketRegime: MarketRegime;
  aiProvider: string | null;
  aiModel: string | null;
  aiConfidence: number | null;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  calculatedRiskReward: number | null;
  positionSize: number | null;
  simulatedCapitalAtEntry: number | null;
  plannedDollarRisk: number | null;
  optimizationScore: number | null;
  optimizationPolicyVersion: string | null;
  decisionTimestamp: string;
  marketDataTimestamp: string | null;
  marketDataSource: string | null;
  entrySnapshot: ImmutableEntrySnapshot;
  exitPrice: number | null;
  exitTimestamp: string | null;
  exitReason: string | null;
  realizedPnl: number | null;
  realizedReturnPct: number | null;
  realizedRMultiple: number | null;
  estimatedFees: number | null;
  estimatedSlippage: number | null;
  mfe: number | null;
  mae: number | null;
  mfePct: number | null;
  maePct: number | null;
  holdingDurationMs: number | null;
  outcome: "WIN" | "LOSS" | "BREAKEVEN" | "UNKNOWN" | null;
  isAutonomous: boolean;
  createdAt: string;
  updatedAt: string;
};

export type CaptureEntryIntelligenceInput = {
  trade: TradeEntry;
  origin: TradeOrigin;
  isAutonomous: boolean;
  thesisId?: string | null;
  strategyId?: string | null;
  strategyVersion?: string | null;
  tradingStyle?: string | null;
  timeframe?: string | null;
  aiProvider?: string | null;
  aiModel?: string | null;
  simulatedCapitalAtEntry?: number | null;
  optimizationScore?: number | null;
  optimizationPolicyVersion?: string | null;
  optimizationScoreBreakdown?: unknown;
  marketRegime?: MarketRegimeClassification | null;
  signalDetails?: MarketSignal[] | null;
  marketDataTimestamp?: Date | string | number | null;
  marketDataSource?: string | null;
  bidAskSpreadPct?: number | null;
  estimatedFees?: number | null;
  estimatedSlippage?: number | null;
};

const BREAKEVEN_EPSILON = 1e-6;

export function normalizeDirection(direction?: string | null): "LONG" | "SHORT" | "UNKNOWN" {
  if (!direction) return "UNKNOWN";
  const upper = direction.trim().toUpperCase();
  if (upper.includes("BULL") || upper.includes("LONG")) return "LONG";
  if (upper.includes("BEAR") || upper.includes("SHORT")) return "SHORT";
  return "UNKNOWN";
}

export function classifyOutcome(pnl: number | null | undefined): "WIN" | "LOSS" | "BREAKEVEN" | "UNKNOWN" {
  if (typeof pnl !== "number" || !Number.isFinite(pnl)) return "UNKNOWN";
  if (Math.abs(pnl) <= BREAKEVEN_EPSILON) return "BREAKEVEN";
  return pnl > 0 ? "WIN" : "LOSS";
}

export function computeRealizedRMultiple(params: {
  realizedPnl: number | null;
  plannedDollarRisk: number | null;
  entryPrice?: number | null;
  stopLoss?: number | null;
  positionSize?: number | null;
}): number | null {
  const { realizedPnl } = params;
  if (typeof realizedPnl !== "number" || !Number.isFinite(realizedPnl)) return null;

  let riskDollars =
    typeof params.plannedDollarRisk === "number" &&
    Number.isFinite(params.plannedDollarRisk) &&
    params.plannedDollarRisk > 0
      ? params.plannedDollarRisk
      : null;

  if (
    riskDollars === null &&
    typeof params.entryPrice === "number" &&
    typeof params.stopLoss === "number" &&
    typeof params.positionSize === "number" &&
    Number.isFinite(params.entryPrice) &&
    Number.isFinite(params.stopLoss) &&
    Number.isFinite(params.positionSize) &&
    params.positionSize > 0
  ) {
    const dist = Math.abs(params.entryPrice - params.stopLoss);
    if (dist > 0) riskDollars = dist * params.positionSize;
  }

  if (riskDollars === null || riskDollars <= 0) return null;
  return Number((realizedPnl / riskDollars).toFixed(4));
}

export function computeExcursionUpdate(params: {
  direction: "LONG" | "SHORT" | "UNKNOWN";
  entryPrice: number | null;
  positionSize: number | null;
  currentPrice: number | null;
  existingMfe: number | null;
  existingMae: number | null;
  existingMfePct: number | null;
  existingMaePct: number | null;
}) {
  const { direction, entryPrice, positionSize, currentPrice } = params;
  if (
    direction === "UNKNOWN" ||
    typeof entryPrice !== "number" ||
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    typeof currentPrice !== "number" ||
    !Number.isFinite(currentPrice) ||
    currentPrice <= 0
  ) {
    return {
      mfe: params.existingMfe,
      mae: params.existingMae,
      mfePct: params.existingMfePct,
      maePct: params.existingMaePct,
    };
  }

  const mult = direction === "SHORT" ? -1 : 1;
  const qty = typeof positionSize === "number" && Number.isFinite(positionSize) && positionSize > 0 ? positionSize : 1;
  const moveDollars = (currentPrice - entryPrice) * qty * mult;
  const movePct = ((currentPrice - entryPrice) / entryPrice) * 100 * mult;

  const favorableDollars = Math.max(0, moveDollars);
  const adverseDollars = Math.max(0, -moveDollars);
  const favorablePct = Math.max(0, movePct);
  const adversePct = Math.max(0, -movePct);

  const mfe = params.existingMfe === null ? favorableDollars : Math.max(params.existingMfe, favorableDollars);
  const mae = params.existingMae === null ? adverseDollars : Math.max(params.existingMae, adverseDollars);
  const mfePct = params.existingMfePct === null ? favorablePct : Math.max(params.existingMfePct, favorablePct);
  const maePct = params.existingMaePct === null ? adversePct : Math.max(params.existingMaePct, adversePct);

  return {
    mfe: Number(mfe.toFixed(4)),
    mae: Number(mae.toFixed(4)),
    mfePct: Number(mfePct.toFixed(4)),
    maePct: Number(maePct.toFixed(4)),
  };
}

function findSignalNum(signals: MarketSignal[] | null | undefined, type: string): number | null {
  if (!Array.isArray(signals)) return null;
  const match = signals.find((s) => s.type === type);
  return typeof match?.value === "number" && Number.isFinite(match.value) ? match.value : null;
}

function parseTimestampDate(value: Date | string | number | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d : null;
}

export function inferOriginFromEntry(
  entry: {
    id?: string;
    proofKind?: string;
    brokerOrderId?: string;
    brokerProvider?: string;
    notes?: string;
  },
  isAutonomous = false
): TradeOrigin {
  if (entry.proofKind === "demo" || entry.id?.startsWith("proof-")) return "DEMO";
  if (entry.brokerOrderId || entry.brokerProvider) return "SIMULATED_BROKER";
  if (isAutonomous) return "AUTONOMOUS_PAPER";
  if (typeof entry.notes === "string" && entry.notes.includes("Automatic paper entry")) {
    return "AUTONOMOUS_PAPER";
  }
  return "MANUAL_PAPER";
}

export function buildEntryIntelligenceData(input: CaptureEntryIntelligenceInput) {
  const { trade } = input;
  const assetClass = isCryptoInstrument(trade.symbol) ? "crypto" : "stock";
  const resolvedStrat = resolveStrategyId({
    strategyId: input.strategyId ?? (trade as Record<string, unknown>).strategyId as string | undefined,
    setupType: trade.triggerType,
    triggerType: trade.triggerType,
    entryTrigger: trade.entryTrigger,
  });
  const strategyId = resolvedStrat.strategyId;
  const strategyVersion = input.strategyVersion ?? resolvedStrat.strategyVersion;
  const direction = normalizeDirection(trade.direction);
  const now = new Date();
  const decisionTimestamp = parseTimestampDate(trade.entryDate ?? trade.triggeredAt ?? trade.createdAt) ?? now;
  const marketDataTimestamp = parseTimestampDate(input.marketDataTimestamp);

  const profitTargets = [
    ...(typeof trade.takeProfit === "number" && Number.isFinite(trade.takeProfit) ? [trade.takeProfit] : []),
    ...parsePriceLevels(trade.takeProfitTrigger),
  ].filter((v, idx, arr) => Number.isFinite(v) && v > 0 && arr.indexOf(v) === idx);

  const entryPrice = typeof trade.entryPrice === "number" && Number.isFinite(trade.entryPrice) ? trade.entryPrice : null;
  const stopLoss = typeof trade.stopLoss === "number" && Number.isFinite(trade.stopLoss) ? trade.stopLoss : null;
  const takeProfit = typeof trade.takeProfit === "number" && Number.isFinite(trade.takeProfit) ? trade.takeProfit : null;
  const positionSize = typeof trade.quantity === "number" && Number.isFinite(trade.quantity)
    ? trade.quantity
    : typeof trade.positionSize === "number" && Number.isFinite(trade.positionSize)
      ? trade.positionSize
      : null;

  let plannedDollarRisk: number | null =
    typeof trade.maxDollarRisk === "number" && Number.isFinite(trade.maxDollarRisk) && trade.maxDollarRisk > 0
      ? trade.maxDollarRisk
      : null;
  if (entryPrice !== null && stopLoss !== null && positionSize !== null && positionSize > 0) {
    const exactRisk = Math.abs(entryPrice - stopLoss) * positionSize;
    if (Number.isFinite(exactRisk) && exactRisk > 0) {
      plannedDollarRisk = Number(exactRisk.toFixed(4));
    }
  }

  const regimeObj = input.marketRegime ?? null;
  const marketRegime: MarketRegime =
    regimeObj?.regime ??
    ((trade as Record<string, unknown>).marketRegime as MarketRegime | undefined) ??
    "UNCERTAIN_INSUFFICIENT_DATA";

  const sigs = input.signalDetails ?? null;
  const technicalIndicators: Record<string, number | string | null> = {
    rsi14: regimeObj?.indicators.rsi14 ?? findSignalNum(sigs, "RSI_14"),
    ema9: regimeObj?.indicators.ema9 ?? null,
    ema20: regimeObj?.indicators.ema20 ?? null,
    ema50: regimeObj?.indicators.ema50 ?? null,
    emaSlopePct: regimeObj?.indicators.emaSlopePct ?? null,
    vwap: regimeObj?.indicators.vwap ?? null,
    vwapDistancePct: regimeObj?.indicators.vwapDistancePct ?? findSignalNum(sigs, "VWAP_POSITION"),
    atr: regimeObj?.indicators.atr ?? null,
    atrPct: regimeObj?.indicators.atrPercent ?? null,
    adx14: regimeObj?.indicators.adx14 ?? null,
    realizedVolatilityPct: regimeObj?.indicators.realizedVolatilityPct ?? null,
    relativeVolume: regimeObj?.indicators.relativeVolume ?? trade.volumeRatio ?? findSignalNum(sigs, "VOLUME_SPIKE"),
    rangeExpansionRatio: regimeObj?.indicators.rangeExpansionRatio ?? null,
    zScore20: regimeObj?.indicators.zScore20 ?? null,
    sma20DistancePct: findSignalNum(sigs, "SMA_20"),
    intradayMomentumPct: findSignalNum(sigs, "INTRADAY_MOMENTUM"),
  };

  const entrySnapshot: ImmutableEntrySnapshot = {
    snapshotVersion: 1,
    capturedAt: decisionTimestamp.toISOString(),
    entryTrigger: trade.entryTrigger || null,
    profitTargets,
    volumeRatio: trade.volumeRatio ?? regimeObj?.indicators.relativeVolume ?? findSignalNum(sigs, "VOLUME_SPIKE"),
    trendStrength: trade.trendStrength ?? regimeObj?.indicators.trendStrength ?? null,
    rsi: regimeObj?.indicators.rsi14 ?? findSignalNum(sigs, "RSI_14"),
    emaAlignment: regimeObj?.indicators.emaAlignment ?? null,
    vwapDistancePct: regimeObj?.indicators.vwapDistancePct ?? findSignalNum(sigs, "VWAP_POSITION"),
    volatilityPct: regimeObj?.indicators.realizedVolatilityPct ?? regimeObj?.indicators.atrPercent ?? null,
    atr: regimeObj?.indicators.atr ?? null,
    atrPct: regimeObj?.indicators.atrPercent ?? null,
    adx14: regimeObj?.indicators.adx14 ?? null,
    bidAskSpreadPct: input.bidAskSpreadPct ?? findSignalNum(sigs, "SPREAD_LIQUIDITY"),
    newsSentiment: findSignalNum(sigs, "NEWS_SENTIMENT"),
    technicalIndicators,
    riskGateEvaluation: {
      status: trade.gateStatus ?? null,
      reasons: Array.isArray(trade.gateReasons) ? [...trade.gateReasons] : [],
      checklist: Array.isArray(trade.gateChecklist) ? [...trade.gateChecklist] : [],
    },
    marketRegimeDetails: regimeObj
      ? {
          regime: regimeObj.regime,
          secondaryRegimes: [...regimeObj.secondaryRegimes],
          confidence: regimeObj.confidence,
          dataQuality: regimeObj.dataQuality,
          reasons: [...regimeObj.reasons],
        }
      : null,
    optimizationScoreBreakdown: input.optimizationScoreBreakdown ?? null,
    notes: trade.notes || null,
  };

  return {
    id: `ti-${trade.id}`,
    tradeId: trade.id,
    thesisId: input.thesisId ?? null,
    traceId: trade.traceId ?? null,
    symbol: trade.symbol.toUpperCase(),
    assetClass,
    origin: input.origin,
    status: "OPEN" as const,
    strategyId,
    strategyVersion,
    setupType: trade.triggerType ?? null,
    direction,
    tradingStyle: input.tradingStyle ?? null,
    timeframe: input.timeframe ?? trade.timeHorizon ?? null,
    marketRegime,
    aiProvider: input.aiProvider ?? null,
    aiModel: input.aiModel ?? null,
    aiConfidence: typeof trade.confidenceScore === "number" && Number.isFinite(trade.confidenceScore) ? trade.confidenceScore : null,
    entryPrice,
    stopLoss,
    takeProfit,
    calculatedRiskReward:
      typeof trade.riskRewardRatio === "number" && Number.isFinite(trade.riskRewardRatio)
        ? trade.riskRewardRatio
        : null,
    positionSize,
    simulatedCapitalAtEntry:
      typeof input.simulatedCapitalAtEntry === "number" && Number.isFinite(input.simulatedCapitalAtEntry)
        ? input.simulatedCapitalAtEntry
        : null,
    plannedDollarRisk,
    optimizationScore:
      typeof input.optimizationScore === "number" && Number.isFinite(input.optimizationScore)
        ? input.optimizationScore
        : null,
    optimizationPolicyVersion: input.optimizationPolicyVersion ?? OPTIMIZATION_POLICY_VERSION,
    decisionTimestamp,
    marketDataTimestamp,
    marketDataSource: input.marketDataSource ?? null,
    entrySnapshotJson: JSON.stringify(entrySnapshot),
    exitPrice: null,
    exitTimestamp: null,
    exitReason: null,
    realizedPnl: null,
    realizedReturnPct: null,
    realizedRMultiple: null,
    estimatedFees: input.estimatedFees ?? trade.fees ?? 0,
    estimatedSlippage: input.estimatedSlippage ?? trade.slippage ?? 0,
    mfe: 0,
    mae: 0,
    mfePct: 0,
    maePct: 0,
    holdingDurationMs: null,
    outcome: null,
    isAutonomous: input.isAutonomous,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Records an immutable entry-time TradeIntelligenceRecord. If a record for the tradeId
 * already exists, it is NEVER overwritten (preserving entry-time snapshot immutability).
 */
export async function recordTradeEntryIntelligence(
  input: CaptureEntryIntelligenceInput,
  tx?: Prisma.TransactionClient
): Promise<void> {
  const db = tx ?? (await getDb());
  const data = buildEntryIntelligenceData(input);
  await db.tradeIntelligenceRecord.createMany({
    data: [data],
    skipDuplicates: true,
  });
}

/**
 * Updates MFE/MAE excursions for an open trade without ever mutating `entrySnapshotJson`.
 */
export async function updateTradeExcursion(
  tradeId: string,
  currentPrice: number,
  tx?: Prisma.TransactionClient
): Promise<void> {
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return;
  const db = tx ?? (await getDb());
  const existing = await db.tradeIntelligenceRecord.findUnique({ where: { tradeId } });
  if (!existing || existing.status !== "OPEN") return;

  const updated = computeExcursionUpdate({
    direction: normalizeDirection(existing.direction),
    entryPrice: existing.entryPrice,
    positionSize: existing.positionSize,
    currentPrice,
    existingMfe: existing.mfe,
    existingMae: existing.mae,
    existingMfePct: existing.mfePct,
    existingMaePct: existing.maePct,
  });

  await db.tradeIntelligenceRecord.update({
    where: { tradeId },
    data: {
      mfe: updated.mfe,
      mae: updated.mae,
      mfePct: updated.mfePct,
      maePct: updated.maePct,
      updatedAt: new Date(),
    },
  });
}

/**
 * Finalizes exit outcome on an existing TradeIntelligenceRecord (or creates one marked with
 * explicit unknown/unavailable entry snapshot metadata for legacy trades opened before Phase 2).
 * NEVER mutates `entrySnapshotJson` on an existing record.
 */
export async function recordTradeExitIntelligence(
  ledgerEntry: LedgerEntry,
  options?: { exitReason?: string | null },
  tx?: Prisma.TransactionClient
): Promise<void> {
  const db = tx ?? (await getDb());
  const existing = await db.tradeIntelligenceRecord.findUnique({ where: { tradeId: ledgerEntry.id } });
  const exitTs = parseTimestampDate(ledgerEntry.closedAt ?? ledgerEntry.exitDate ?? ledgerEntry.updatedAt) ?? new Date();
  const exitPrice =
    typeof ledgerEntry.exitPrice === "number" && Number.isFinite(ledgerEntry.exitPrice)
      ? ledgerEntry.exitPrice
      : null;
  const realizedPnl =
    typeof ledgerEntry.profitLoss === "number" && Number.isFinite(ledgerEntry.profitLoss)
      ? ledgerEntry.profitLoss
      : typeof ledgerEntry.pnl === "number" && Number.isFinite(ledgerEntry.pnl)
        ? ledgerEntry.pnl
        : null;
  const realizedReturnPct =
    typeof ledgerEntry.profitLossPercent === "number" && Number.isFinite(ledgerEntry.profitLossPercent)
      ? Number((ledgerEntry.profitLossPercent * 100).toFixed(4))
      : null;
  const outcome = classifyOutcome(realizedPnl);
  const exitReason =
    options?.exitReason ??
    (ledgerEntry.stopLossHit
      ? "STOP_LOSS"
      : ledgerEntry.notes?.toLowerCase().includes("target")
        ? "TAKE_PROFIT"
        : ledgerEntry.notes?.toLowerCase().includes("manual")
          ? "MANUAL_CLOSE"
          : "CLOSED");

  if (existing) {
    const decisionMs = existing.decisionTimestamp.getTime();
    const holdingDurationMs =
      Number.isFinite(decisionMs) && exitTs.getTime() >= decisionMs
        ? exitTs.getTime() - decisionMs
        : null;
    const realizedRMultiple = computeRealizedRMultiple({
      realizedPnl,
      plannedDollarRisk: existing.plannedDollarRisk,
      entryPrice: existing.entryPrice,
      stopLoss: existing.stopLoss,
      positionSize: existing.positionSize,
    });
    const excursion =
      exitPrice !== null
        ? computeExcursionUpdate({
            direction: normalizeDirection(existing.direction),
            entryPrice: existing.entryPrice,
            positionSize: existing.positionSize,
            currentPrice: exitPrice,
            existingMfe: existing.mfe,
            existingMae: existing.mae,
            existingMfePct: existing.mfePct,
            existingMaePct: existing.maePct,
          })
        : {
            mfe: existing.mfe,
            mae: existing.mae,
            mfePct: existing.mfePct,
            maePct: existing.maePct,
          };

    await db.tradeIntelligenceRecord.update({
      where: { tradeId: ledgerEntry.id },
      data: {
        status: "CLOSED",
        exitPrice,
        exitTimestamp: exitTs,
        exitReason,
        realizedPnl,
        realizedReturnPct,
        realizedRMultiple,
        estimatedFees: ledgerEntry.fees ?? existing.estimatedFees ?? 0,
        estimatedSlippage: ledgerEntry.slippage ?? existing.estimatedSlippage ?? 0,
        mfe: excursion.mfe,
        mae: excursion.mae,
        mfePct: excursion.mfePct,
        maePct: excursion.maePct,
        holdingDurationMs,
        outcome,
        updatedAt: new Date(),
      },
    });
    return;
  }

  // Legacy trade without pre-existing TradeIntelligenceRecord:
  // Record ONLY fields explicitly present on the ledger record; never fabricate missing entry inputs.
  const entryTs = parseTimestampDate(ledgerEntry.entryDate ?? ledgerEntry.createdAt) ?? exitTs;
  const holdingDurationMs =
    exitTs.getTime() >= entryTs.getTime() ? exitTs.getTime() - entryTs.getTime() : null;
  const origin = inferOriginFromEntry(ledgerEntry, false);
  const resolvedStrat = resolveStrategyId({
    setupType: ledgerEntry.triggerType,
    triggerType: ledgerEntry.triggerType,
    entryTrigger: ledgerEntry.entryTrigger,
  });
  const entryPrice = typeof ledgerEntry.entryPrice === "number" && Number.isFinite(ledgerEntry.entryPrice) ? ledgerEntry.entryPrice : null;
  const stopLoss = typeof ledgerEntry.stopLoss === "number" && Number.isFinite(ledgerEntry.stopLoss) ? ledgerEntry.stopLoss : null;
  const positionSize = typeof ledgerEntry.quantity === "number" && Number.isFinite(ledgerEntry.quantity) ? ledgerEntry.quantity : null;
  const plannedDollarRisk =
    entryPrice !== null && stopLoss !== null && positionSize !== null && positionSize > 0
      ? Number((Math.abs(entryPrice - stopLoss) * positionSize).toFixed(4))
      : null;

  const legacySnapshot: ImmutableEntrySnapshot = {
    snapshotVersion: 1,
    capturedAt: entryTs.toISOString(),
    entryTrigger: ledgerEntry.entryTrigger || null,
    profitTargets:
      typeof ledgerEntry.takeProfit === "number" && Number.isFinite(ledgerEntry.takeProfit)
        ? [ledgerEntry.takeProfit]
        : [],
    volumeRatio: ledgerEntry.volumeRatio ?? null,
    trendStrength: ledgerEntry.trendStrength ?? null,
    rsi: null,
    emaAlignment: null,
    vwapDistancePct: null,
    volatilityPct: null,
    atr: null,
    atrPct: null,
    adx14: null,
    bidAskSpreadPct: null,
    newsSentiment: null,
    technicalIndicators: {},
    riskGateEvaluation: ledgerEntry.gateStatus
      ? {
          status: ledgerEntry.gateStatus,
          reasons: ledgerEntry.gateReasons ?? [],
          checklist: ledgerEntry.gateChecklist ?? [],
        }
      : null,
    marketRegimeDetails: null,
    optimizationScoreBreakdown: null,
    notes: "Legacy record closed without pre-existing entry snapshot; missing indicators left explicitly null.",
  };

  await db.tradeIntelligenceRecord.createMany({
    data: [
      {
        id: `ti-${ledgerEntry.id || randomUUID()}`,
        tradeId: ledgerEntry.id,
        thesisId: null,
        traceId: ledgerEntry.traceId ?? null,
        symbol: ledgerEntry.symbol.toUpperCase(),
        assetClass: isCryptoInstrument(ledgerEntry.symbol) ? "crypto" : "stock",
        origin,
        status: "CLOSED",
        strategyId: resolvedStrat.strategyId,
        strategyVersion: resolvedStrat.strategyVersion,
        setupType: ledgerEntry.triggerType ?? null,
        direction: normalizeDirection(ledgerEntry.direction),
        tradingStyle: null,
        timeframe: ledgerEntry.timeHorizon ?? null,
        marketRegime: "UNCERTAIN_INSUFFICIENT_DATA",
        aiProvider: null,
        aiModel: null,
        aiConfidence: typeof ledgerEntry.confidenceScore === "number" ? ledgerEntry.confidenceScore : null,
        entryPrice,
        stopLoss,
        takeProfit: typeof ledgerEntry.takeProfit === "number" ? ledgerEntry.takeProfit : null,
        calculatedRiskReward: typeof ledgerEntry.riskRewardRatio === "number" ? ledgerEntry.riskRewardRatio : null,
        positionSize,
        simulatedCapitalAtEntry: null,
        plannedDollarRisk,
        optimizationScore: null,
        optimizationPolicyVersion: null,
        decisionTimestamp: entryTs,
        marketDataTimestamp: null,
        marketDataSource: null,
        entrySnapshotJson: JSON.stringify(legacySnapshot),
        exitPrice,
        exitTimestamp: exitTs,
        exitReason,
        realizedPnl,
        realizedReturnPct,
        realizedRMultiple: computeRealizedRMultiple({
          realizedPnl,
          plannedDollarRisk,
          entryPrice,
          stopLoss,
          positionSize,
        }),
        estimatedFees: ledgerEntry.fees ?? 0,
        estimatedSlippage: ledgerEntry.slippage ?? 0,
        mfe: null,
        mae: null,
        mfePct: null,
        maePct: null,
        holdingDurationMs,
        outcome,
        isAutonomous: origin === "AUTONOMOUS_PAPER",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
    skipDuplicates: true,
  });
}

export function parseTradeIntelligenceRow(row: {
  id: string;
  tradeId: string;
  thesisId: string | null;
  traceId: string | null;
  symbol: string;
  assetClass: string;
  origin: string;
  status: string;
  strategyId: string;
  strategyVersion: string;
  setupType: string | null;
  direction: string;
  tradingStyle: string | null;
  timeframe: string | null;
  marketRegime: string;
  aiProvider: string | null;
  aiModel: string | null;
  aiConfidence: number | null;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  calculatedRiskReward: number | null;
  positionSize: number | null;
  simulatedCapitalAtEntry: number | null;
  plannedDollarRisk: number | null;
  optimizationScore: number | null;
  optimizationPolicyVersion: string | null;
  decisionTimestamp: Date;
  marketDataTimestamp: Date | null;
  marketDataSource: string | null;
  entrySnapshotJson: string;
  exitPrice: number | null;
  exitTimestamp: Date | null;
  exitReason: string | null;
  realizedPnl: number | null;
  realizedReturnPct: number | null;
  realizedRMultiple: number | null;
  estimatedFees: number | null;
  estimatedSlippage: number | null;
  mfe: number | null;
  mae: number | null;
  mfePct: number | null;
  maePct: number | null;
  holdingDurationMs: number | null;
  outcome: string | null;
  isAutonomous: boolean;
  createdAt: Date;
  updatedAt: Date;
}): TradeIntelligenceView {
  let entrySnapshot: ImmutableEntrySnapshot;
  try {
    entrySnapshot = JSON.parse(row.entrySnapshotJson) as ImmutableEntrySnapshot;
  } catch {
    entrySnapshot = {
      snapshotVersion: 1,
      capturedAt: row.decisionTimestamp.toISOString(),
      entryTrigger: null,
      profitTargets: [],
      volumeRatio: null,
      trendStrength: null,
      rsi: null,
      emaAlignment: null,
      vwapDistancePct: null,
      volatilityPct: null,
      atr: null,
      atrPct: null,
      adx14: null,
      bidAskSpreadPct: null,
      newsSentiment: null,
      technicalIndicators: {},
      riskGateEvaluation: null,
      marketRegimeDetails: null,
      optimizationScoreBreakdown: null,
      notes: "Corrupted entry snapshot payload",
    };
  }

  return {
    id: row.id,
    tradeId: row.tradeId,
    thesisId: row.thesisId,
    traceId: row.traceId,
    symbol: row.symbol,
    assetClass: row.assetClass,
    origin: row.origin as TradeOrigin,
    status: row.status as TradeIntelligenceView["status"],
    strategyId: row.strategyId as KnownOrUnknownStrategyId,
    strategyVersion: row.strategyVersion,
    setupType: row.setupType,
    direction: normalizeDirection(row.direction),
    tradingStyle: row.tradingStyle,
    timeframe: row.timeframe,
    marketRegime: row.marketRegime as MarketRegime,
    aiProvider: row.aiProvider,
    aiModel: row.aiModel,
    aiConfidence: row.aiConfidence,
    entryPrice: row.entryPrice,
    stopLoss: row.stopLoss,
    takeProfit: row.takeProfit,
    calculatedRiskReward: row.calculatedRiskReward,
    positionSize: row.positionSize,
    simulatedCapitalAtEntry: row.simulatedCapitalAtEntry,
    plannedDollarRisk: row.plannedDollarRisk,
    optimizationScore: row.optimizationScore,
    optimizationPolicyVersion: row.optimizationPolicyVersion,
    decisionTimestamp: row.decisionTimestamp.toISOString(),
    marketDataTimestamp: row.marketDataTimestamp?.toISOString() ?? null,
    marketDataSource: row.marketDataSource,
    entrySnapshot,
    exitPrice: row.exitPrice,
    exitTimestamp: row.exitTimestamp?.toISOString() ?? null,
    exitReason: row.exitReason,
    realizedPnl: row.realizedPnl,
    realizedReturnPct: row.realizedReturnPct,
    realizedRMultiple: row.realizedRMultiple,
    estimatedFees: row.estimatedFees,
    estimatedSlippage: row.estimatedSlippage,
    mfe: row.mfe,
    mae: row.mae,
    mfePct: row.mfePct,
    maePct: row.maePct,
    holdingDurationMs: row.holdingDurationMs,
    outcome: (row.outcome as TradeIntelligenceView["outcome"]) ?? null,
    isAutonomous: row.isAutonomous,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listTradeIntelligenceRecords(options?: {
  origins?: TradeOrigin[];
  status?: "OPEN" | "CLOSED";
  strategyId?: string;
  limit?: number;
}): Promise<TradeIntelligenceView[]> {
  const db = await getDb();
  const rows = await db.tradeIntelligenceRecord.findMany({
    where: {
      ...(options?.origins ? { origin: { in: options.origins } } : {}),
      ...(options?.status ? { status: options.status } : {}),
      ...(options?.strategyId ? { strategyId: options.strategyId } : {}),
    },
    orderBy: { decisionTimestamp: "asc" },
    ...(options?.limit ? { take: options.limit } : {}),
  });
  return rows.map(parseTradeIntelligenceRow);
}
