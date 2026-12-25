import { getBudget, limitedQuantity, type Budget } from "./paperBudget";
import { createHash, randomUUID } from "node:crypto";
import {
  inferOriginFromEntry,
  recordTradeEntryIntelligence,
  recordTradeExitIntelligence,
  updateTradeExcursion,
} from "./intelligence/tradeIntelligence";
import {
  evaluateAdaptivePositionSizing,
  loadTamperProofPortfolioRisk,
} from "./intelligence/portfolioRisk";
import {
  evaluateAndPersistAllStrategies,
  loadPersistedAccountConfig,
  recordDecisionAudit,
  recordPortfolioEquitySnapshot,
} from "./intelligence/persistenceRecovery";
import type { MarketRegimeClassification } from "./intelligence/marketRegime";
import { resolveStrategyId } from "./intelligence/strategyCatalog";
import { FORWARD_TEST_ORIGINS } from "./intelligence/performanceEngine";
import type {
  BrokerExitAttemptRecord,
  BrokerExitFillRecord,
  BrokerLedgerOriginalSnapshot,
  BrokerLifecycleStatus,
  BrokerPostFinalizationEvent,
  BrokerType,
} from "./brokers/types";
import type { Prisma } from "../generated/prisma/client";
import { getDb } from "./db";
import {
  normalizeTimeHorizon,
  normalizeWatchlistStatus,
  type WatchlistStatus,
} from "./watchlistFields";
import {
  evaluateTradeGate,
  type ClosedTradeForCooldown,
  type GateStatus,
  type RiskGateCheckItem,
  type TradeGateEvaluation,
} from "./tradeGatekeeper";
import { parseFirstPriceLevel } from "../utils/priceLevels";
import { calculateAuthoritativeRiskReward, type RiskRewardMetrics } from "../utils/riskReward";
import { safeParseJsonPayload } from "../utils/safePayload";
import { isCryptoInstrument, getCanonicalSymbolVariants } from "../utils/symbols";
import { tradeRiskConfig } from "./tradeRiskConfig";

export { parseFirstPriceLevel };

export type WatchlistEntry = {
  id: string;
  proofKind?: "analysis" | "demo";
  symbol: string;
  direction: string;
  suggestedAction: string;
  confidenceScore: number | null;
  startPrice: number | null;
  thesis: string;
  entryTrigger: string;
  invalidation: string;
  entryZone?: string;
  stopLossTrigger?: string;
  takeProfitTrigger?: string;
  watchConditions: string[];
  riskExplanation?: string;
  news?: Array<{
    headline?: string;
    source?: string;
    url?: string;
  }>;
  traceId?: string;
  timeHorizon: string;
  status: WatchlistStatus;
  entryPriceSource?: "explicit" | "text" | "fallback";
  // The trigger quote temporarily replaces entryPrice while awaiting review.
  plannedEntryPrice?: number | null;
  entryPrice?: number | null;
  currentPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  riskRewardRatio?: number | null;
  riskRewardMetrics?: RiskRewardMetrics | null;
  volumeConfirmation?: boolean | null;
  volumeRatio?: number | null;
  trendStrength?: number | null;
  marketCondition?: string;
  triggerType?: string;
  positionSize?: number | null;
  maxDollarRisk?: number | null;
  riskPerShare?: number | null;
  gateStatus?: GateStatus;
  gateReasons?: string[];
  gateChecklist?: RiskGateCheckItem[];
  triggerPrice?: number | null;
  triggeredAt?: string;
  triggerReason?: string;
  triggerWarning?: string;
  triggerWarningAt?: string;
  skippedTrigger?: boolean;
  researchUntil?: number;
  // Adaptive Strategy Optimization & Trade Intelligence metadata (optional for full backward compatibility)
  strategyId?: string;
  strategyVersion?: string;
  marketRegime?: string;
  optimizationScore?: number | null;
  optimizationPolicyVersion?: string;
  allocationMultiplier?: number | null;
  aiProvider?: string;
  aiModel?: string;
  tradingStyle?: string;
  thesisId?: string;
  marketDataSource?: string;
  marketDataTimestamp?: string;
  regimeDetails?: Record<string, unknown>;
  scoreBreakdown?: unknown;
  createdAt: string;
  updatedAt: string;
};

type CreateWatchlistEntryInput = Omit<
  WatchlistEntry,
  "id" | "proofKind" | "createdAt" | "updatedAt" | "entryPriceSource" | "plannedEntryPrice"
>;

export type TradeEntry = WatchlistEntry & {
  status: "Triggered";
  entryDate: string | null;
  entryPrice: number | null;
  currentPrice: number | null;
  currentProfitLoss: number | null;
  currentProfitLossPercent: number | null;
  quantity: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  fees: number | null;
  slippage: number | null;
  stopLossHit: boolean;
  stopLossHitAt?: string;
  notes: string;
  brokerProvider?: BrokerType;
  brokerOrderId?: string;
  brokerClientOrderId?: string;
  brokerSimulated?: boolean;
  brokerSubmittedAt?: string;
  brokerStatus?: BrokerLifecycleStatus;
  brokerRequestedQty?: number;
  brokerFilledQty?: number;
  brokerEntryOrderCanceled?: boolean;
  brokerEntryOrderRejected?: boolean;
  brokerRejectionReason?: string;
  brokerEntryFees?: number;
  brokerFillPrice?: number | null;
  brokerFilledAt?: string | null;
  brokerEntryEvidenceUpdatedAt?: string | null;
  brokerChildOrderIds?: string[];
  brokerUnresolvedChildOrderIds?: string[];
  brokerExitOrderId?: string;
  brokerExitClientOrderId?: string;
  brokerExitSubmittedAt?: string;
  brokerExitAttempt?: number;
  brokerExitStatus?: BrokerLifecycleStatus;
  brokerExitFilledQty?: number;
  brokerExitFillPrice?: number | null;
  brokerExitFills?: Record<string, BrokerExitFillRecord>;
  brokerExitAttempts?: Record<string, BrokerExitAttemptRecord>;
  brokerCumulativeExitQty?: number;
  brokerCumulativeExitNotional?: number;
  brokerRemainingQty?: number;
  brokerOverfillQty?: number;
  brokerPartialRealizedPnl?: number | null;
  brokerReconciliationRequired?: boolean;
  brokerReconciliationReason?: string;
  brokerCloseOutcome?: "Win" | "Loss";
  brokerCloseNotes?: string;
  brokerClosing?: boolean;
  executionMode?: "PAPER" | "LIVE";
};

export type LedgerEntry = WatchlistEntry & {
  ledgerId: string;
  recordType:
    | "Invalidated Setup"
    | "Expired Setup"
    | "Closed Trade"
    | "Canceled Order"
    | "Rejected Order";
  dateInvalidated?: string;
  invalidationReason?: string;
  expirationDate?: string;
  entryDate?: string | null;
  entryPrice?: number | null;
  quantity?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  fees?: number | null;
  slippage?: number | null;
  exitDate?: string;
  exitPrice?: number | null;
  profitLoss?: number | null;
  profitLossPercent?: number | null;
  outcome?: "Win" | "Loss";
  pnl?: number | null;
  closedAt?: string;
  lossReason?: string;
  stopLossHit?: boolean;
  timeInTrade?: string;
  notes?: string;
  brokerProvider?: BrokerType;
  brokerStatus?: BrokerLifecycleStatus;
  brokerOrderId?: string;
  brokerClientOrderId?: string;
  brokerSimulated?: boolean;
  executionMode?: "PAPER" | "LIVE";
  brokerSubmittedAt?: string;
  brokerFilledQty?: number;
  brokerFillPrice?: number | null;
  brokerFilledAt?: string | null;
  brokerEntryFees?: number;
  brokerEntryEvidenceUpdatedAt?: string | null;
  brokerEntrySupersededPrices?: number[];
  brokerRejectionReason?: string;
  brokerExitOrderId?: string;
  brokerExitFillPrice?: number | null;
  brokerExitFills?: Record<string, BrokerExitFillRecord>;
  brokerExitAttempts?: Record<string, BrokerExitAttemptRecord>;
  brokerCumulativeExitQty?: number;
  brokerCumulativeExitNotional?: number;
  brokerOverfillQty?: number;
  brokerReconciliationRequired?: boolean;
  brokerReconciliationReason?: string;
  brokerReconciliationStatus?: "RECONCILED" | "DISPUTED";
  brokerOriginalLedgerSnapshot?: BrokerLedgerOriginalSnapshot;
  brokerPostFinalizationHistory?: BrokerPostFinalizationEvent[];
  brokerAlertedDiscrepancyKeys?: string[];
};

const KIND_WATCHLIST = "WATCHLIST";
export const KIND_PAPER_TRADE = "PAPER_TRADE";
const KIND_LEDGER = "LEDGER";
const MUTABLE_WATCHLIST_STATUSES = [
  "Watching",
  "Triggered Review",
  "Pending Confirmation",
];

export class WatchlistConflictError extends Error {
  readonly code: string;
  readonly statusCode = 409;

  constructor(message: string, code = "WATCHLIST_EXECUTION_CONFLICT") {
    super(message);
    this.name = "WatchlistConflictError";
    this.code = code;
  }
}

export type GateRejection = { rejected: true; reasons: string[] };

export async function listWatchlistEntries(): Promise<WatchlistEntry[]> {
  const db = await getDb();
  const rows = await db.tradeLifecycleEntry.findMany({
    where: {
      kind: KIND_WATCHLIST,
      status: {
        in: ["Watching", "Triggered Review", "Pending Confirmation"],
      },
    },
    orderBy: {
      updatedAt: "desc",
    },
  });

  const entries: WatchlistEntry[] = [];
  for (const row of rows) {
    const parsed = safeParseJsonPayload<WatchlistEntry>("TradeLifecycleEntry", row.id, row.payloadJson, "WATCHLIST");
    if (!parsed) continue;
    entries.push({ ...normalizeStoredEntry(parsed), updatedAt: row.updatedAt.toISOString() });
  }

  return dedupeActiveWatchlist(entries);
}

export async function getWatchlistEntry(id: string): Promise<WatchlistEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });

  if (!row || row.kind !== KIND_WATCHLIST) return null;

  const parsed = safeParseJsonPayload<WatchlistEntry>("TradeLifecycleEntry", id, row.payloadJson, "WATCHLIST");
  return parsed ? { ...normalizeStoredEntry(parsed), updatedAt: row.updatedAt.toISOString() } : null;
}

// Rollbacks restore the old payload, but advance the database version.
export function watchlistRowEntry(row: { id: string; payloadJson: string; updatedAt: Date }): WatchlistEntry {
  return { ...normalizeStoredEntry(requirePayload<WatchlistEntry>(row, "WATCHLIST")), updatedAt: row.updatedAt.toISOString() };
}

export async function listTradeEntries(paperOnly = false): Promise<TradeEntry[]> {
  const db = await getDb();
  const rows = await db.tradeLifecycleEntry.findMany({
    where: {
      kind: KIND_PAPER_TRADE,
      status: { in: ["Triggered", "Closing"] },
    },
    orderBy: {
      updatedAt: "desc",
    },
  });

  const entries: TradeEntry[] = [];
  for (const row of rows) {
    const parsed = safeParseJsonPayload<TradeEntry>("TradeLifecycleEntry", row.id, row.payloadJson, "PAPER_TRADE");
    if (!parsed || (paperOnly && (hasBrokerMetadata(parsed) || parsed.proofKind || row.id.startsWith("proof-")))) continue;
    entries.push({
      ...normalizeTradeEntry(parsed),
      brokerClosing: row.status === "Closing",
    });
  }

  return entries;
}

export async function listLedgerEntries(): Promise<LedgerEntry[]> {
  const db = await getDb();
  const rows = await db.tradeLifecycleEntry.findMany({
    where: {
      kind: KIND_LEDGER,
    },
    orderBy: {
      updatedAt: "desc",
    },
  });

  const entries: LedgerEntry[] = [];
  for (const row of rows) {
    const parsed = safeParseJsonPayload<LedgerEntry>("TradeLifecycleEntry", row.id, row.payloadJson, "LEDGER");
    if (!parsed) continue;
    entries.push(normalizeLedgerEntry(parsed));
  }

  return entries;
}

export async function listRecentClosedTradesForSymbol(
  symbol: string,
  now = new Date(),
  transaction?: Prisma.TransactionClient
): Promise<ClosedTradeForCooldown[]> {
  const cooldownMs = tradeRiskConfig.cooldownHoursAfterLoss * 60 * 60 * 1000;
  if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) {
    return [];
  }

  const variants = getCanonicalSymbolVariants(symbol);
  if (variants.length === 0) {
    return [];
  }

  // Add a small clock-skew buffer so boundary timestamps are evaluated in JS.
  const cutoff = new Date(now.getTime() - cooldownMs - 5 * 60_000);
  const db = transaction ?? await getDb();
  const [rows, durableIntelRows] = await Promise.all([
    db.tradeLifecycleEntry.findMany({
      where: {
        kind: KIND_LEDGER,
        symbol: { in: variants, mode: "insensitive" },
        updatedAt: { gte: cutoff },
      },
      orderBy: {
        updatedAt: "desc",
      },
    }),
    db.tradeIntelligenceRecord
      .findMany({
        where: {
          status: "CLOSED",
          origin: { in: FORWARD_TEST_ORIGINS },
          symbol: { in: variants, mode: "insensitive" },
          OR: [{ exitTimestamp: { gte: cutoff } }, { updatedAt: { gte: cutoff } }],
        },
        orderBy: { exitTimestamp: "desc" },
        select: {
          tradeId: true,
          symbol: true,
          outcome: true,
          exitTimestamp: true,
          updatedAt: true,
        },
      })
      .catch(() => []),
  ]);

  const seenTradeIds = new Set<string>();
  const entries: ClosedTradeForCooldown[] = [];
  for (const row of rows) {
    const parsed = safeParseJsonPayload<LedgerEntry>("TradeLifecycleEntry", row.id, row.payloadJson, "LEDGER");
    if (!parsed) continue;
    seenTradeIds.add(row.id);
    entries.push(normalizeLedgerEntry(parsed));
  }

  // Tamper-proof cooldown: include durable TradeIntelligenceRecord closures even if the
  // displayed Trust Ledger entry was deleted or cleared.
  for (const rec of durableIntelRows) {
    if (seenTradeIds.has(rec.tradeId)) continue;
    if (rec.outcome !== "WIN" && rec.outcome !== "LOSS") continue;
    seenTradeIds.add(rec.tradeId);
    entries.push({
      symbol: rec.symbol,
      outcome: rec.outcome === "LOSS" ? "Loss" : "Win",
      closedAt: (rec.exitTimestamp ?? rec.updatedAt).toISOString(),
      updatedAt: rec.updatedAt.toISOString(),
    });
  }

  return entries;
}

// The token stays with the caller. The public ID survives kind changes, so a
// lost HTTP response never requires guessing ownership from a ticker or trace.
export function proofEntryId(token: string): string {
  return "proof-" + createHash("sha256").update(token).digest("hex");
}

// Inspect the raw stored keys before normalization. Even false (a real order
// rather than a simulation) or zero filled units can be broker evidence.
export function hasBrokerMetadata(entry: WatchlistEntry): boolean {
  return Object.keys(entry).some(key =>
    key.startsWith("broker") || key === "executionMode" || key === "pendingOrderParams"
  );
}

export async function deleteProofEntry(token: string) {
  const db = await getDb();
  const id = proofEntryId(token);
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });
  if (!row) return null;
  const { kind, status, updatedAt, payloadJson } = row;
  if (kind !== KIND_WATCHLIST && kind !== KIND_PAPER_TRADE && kind !== KIND_LEDGER) {
    throw new WatchlistConflictError("Unknown proof record type.");
  }
  const entry = requirePayload<WatchlistEntry | LedgerEntry>(row, kind);
  const allowed = kind === KIND_WATCHLIST
    ? MUTABLE_WATCHLIST_STATUSES.includes(status) && (entry.proofKind === "demo" || entry.proofKind === "analysis")
    : entry.proofKind === "analysis" && status === "Triggered" &&
      (kind === KIND_PAPER_TRADE || ("recordType" in entry && entry.recordType === "Closed Trade"));
  if (!allowed || hasBrokerMetadata(entry)) {
    throw new WatchlistConflictError("Cleanup requires an owned, non-broker proof record.");
  }
  // Compare the exact version validated above, including during a kind change.
  const removed = await db.tradeLifecycleEntry.deleteMany({
    where: { id, kind, status, updatedAt, payloadJson },
  });
  if (!removed.count) throw new WatchlistConflictError("Proof record changed during cleanup. Retry cleanup.");
  return kind;
}

export async function upsertWatchlistEntry(
  input: CreateWatchlistEntryInput,
  proof?: { token: string; kind: "analysis" | "demo" },
  research?: { active: () => boolean; expected?: string }
): Promise<{ entry: WatchlistEntry; created: boolean }> {
  const db = await getDb();
  const normalizedSymbol = input.symbol.toUpperCase();
  const [executing, existing, ledgerEntries] = await Promise.all([
    db.tradeLifecycleEntry.findFirst({
      where: {
        kind: KIND_WATCHLIST,
        symbol: normalizedSymbol,
        status: "Executing",
      },
    }),
    db.tradeLifecycleEntry.findFirst({
      where: {
        kind: KIND_WATCHLIST,
        symbol: normalizedSymbol,
        status: { in: MUTABLE_WATCHLIST_STATUSES },
      },
      orderBy: { updatedAt: "desc" },
    }),
    listRecentClosedTradesForSymbol(normalizedSymbol),
  ]);

  if (executing) {
    throw new WatchlistConflictError(
      `Cannot update or rescan ${normalizedSymbol} while a broker execution is in progress or pending reconciliation.`
    );
  }

  const created = !existing;
  const existingEntry = existing ? normalizeStoredEntry(requirePayload<WatchlistEntry>(existing, "WATCHLIST")) : null;
  if ((proof && existing) || existingEntry?.proofKind) {
    throw new WatchlistConflictError("Proof runs need a separate watchlist entry. Existing setup preserved.", "PROOF_SYMBOL_CONFLICT");
  }

  if (research && (existing?.updatedAt.toISOString() !== research.expected ||
      (existingEntry && (existingEntry.status !== "Watching" || existingEntry.skippedTrigger ||
        hasBrokerMetadata(existingEntry) || (!existingEntry.researchUntil && existingEntry.gateStatus !== "REJECTED"))))) {
    throw new WatchlistConflictError("Setup protected from research updates.");
  }
  const parsedEntry = parseFirstPriceLevel(input.entryZone) ?? parseFirstPriceLevel(input.entryTrigger);
  const entryPrice = input.entryPrice ?? parsedEntry ?? input.startPrice ?? null;
  const entryPriceSource = input.entryPrice != null ? "explicit" : parsedEntry != null ? "text" : "fallback";
  const stopLoss =
    input.stopLoss ??
    parseFirstPriceLevel(input.stopLossTrigger) ??
    existingEntry?.stopLoss ??
    null;
  const takeProfit =
    input.takeProfit ??
    parseFirstPriceLevel(input.takeProfitTrigger) ??
    existingEntry?.takeProfit ??
    null;

  const gate = evaluateTradeGate({
    symbol: normalizedSymbol,
    direction: input.direction,
    entryPrice,
    stopLoss,
    takeProfit,
    confidenceScore: input.confidenceScore,
    volumeConfirmation: input.volumeConfirmation,
    volumeRatio: input.volumeRatio,
    trendStrength: input.trendStrength,
    closedTrades: ledgerEntries,
  });

  if (research && (!research.active() || !gate.approved)) throw new WatchlistConflictError("Research gate rejected.");
  const nowDate = existing
    ? new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1))
    : new Date();
  const now = nowDate.toISOString();

  const savedEntry: WatchlistEntry = existingEntry
    ? {
        ...existingEntry,
        ...input,
        symbol: existingEntry.symbol,
        id: existingEntry.id,
        traceId: input.traceId ?? existingEntry.traceId,
        entryPrice,
        entryPriceSource,
        plannedEntryPrice: input.entryPrice ?? null,
        stopLoss,
        takeProfit,
        riskRewardRatio: gate.calculated.riskRewardMetrics?.status === "VALID" ? gate.calculated.riskRewardRatio : null,
        riskRewardMetrics: gate.calculated.riskRewardMetrics ?? null,
        positionSize: gate.calculated.positionSize,
        maxDollarRisk: gate.calculated.maxDollarRisk,
        riskPerShare: gate.calculated.riskPerShare,
        gateStatus: gate.approved ? "APPROVED" : "REJECTED",
        gateReasons: gate.reasons,
        gateChecklist: gate.checklist,
        triggerPrice: null,
        triggeredAt: undefined,
        triggerReason: undefined,
        skippedTrigger: undefined,
        researchUntil: input.researchUntil,
        triggerWarning: undefined,
        triggerWarningAt: undefined,
        status: "Watching",
        createdAt: existingEntry.createdAt,
        updatedAt: now,
      }
    : {
        ...input,
        symbol: normalizedSymbol,
        status: "Watching",
        id: proof ? proofEntryId(proof.token) : randomUUID(),
        proofKind: proof?.kind,
        entryPrice,
        entryPriceSource,
        plannedEntryPrice: input.entryPrice ?? null,
        stopLoss,
        takeProfit,
        riskRewardRatio: gate.calculated.riskRewardMetrics?.status === "VALID" ? gate.calculated.riskRewardRatio : null,
        riskRewardMetrics: gate.calculated.riskRewardMetrics ?? null,
        positionSize: gate.calculated.positionSize,
        maxDollarRisk: gate.calculated.maxDollarRisk,
        riskPerShare: gate.calculated.riskPerShare,
        gateStatus: gate.approved ? "APPROVED" : "REJECTED",
        gateReasons: gate.reasons,
        gateChecklist: gate.checklist,
        createdAt: now,
        updatedAt: now,
      };

  if (existing) {
    const changed = await db.tradeLifecycleEntry.updateMany({
      where: {
        id: existing.id,
        kind: KIND_WATCHLIST,
        status: { in: MUTABLE_WATCHLIST_STATUSES },
        updatedAt: existing.updatedAt,
      },
      data: lifecycleRowUpdate(KIND_WATCHLIST, savedEntry),
    });
    if (changed.count !== 1) {
      throw new WatchlistConflictError(
        `Watchlist entry for ${normalizedSymbol} changed or entered broker execution during update.`
      );
    }
  } else {
    const variants = getCanonicalSymbolVariants(normalizedSymbol).sort();
    const lockKey = "shadow-trader:watchlist:" + variants[0];
    await db.$transaction(async (tx) => {
      // Lock even an absent setup. All inserts share this lock, including UI
      // and scanner inserts. Recheck after the preceding transaction commits.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      const conflict = await tx.tradeLifecycleEntry.findFirst({
        where: {
          kind: proof || research ? { in: [KIND_WATCHLIST, KIND_PAPER_TRADE] } : KIND_WATCHLIST,
          symbol: { in: variants, mode: "insensitive" },
          ...(!proof && !research && { OR: [{ symbol: normalizedSymbol }, { id: { startsWith: "proof-" } }] }),
        },
      });
      if (conflict) {
        throw new WatchlistConflictError(
          `An active setup or trade for ${normalizedSymbol} already exists. Existing record preserved.`,
          proof ? "PROOF_SYMBOL_CONFLICT" : "WATCHLIST_EXECUTION_CONFLICT"
        );
      }
      if (research && !research.active()) throw new WatchlistConflictError("Research stopped.");
      const data = lifecycleRowInput(KIND_WATCHLIST, savedEntry);
      if (proof) {
        // Different symbols take different locks. Let the primary key arbitrate
        // simultaneous uses of the same token without updating the winning row.
        const inserted = await tx.tradeLifecycleEntry.createMany({ data: [data], skipDuplicates: true });
        if (inserted.count !== 1) {
          throw new WatchlistConflictError("Proof token is already in use.", "PROOF_TOKEN_CONFLICT");
        }
      } else {
        await tx.tradeLifecycleEntry.create({ data });
      }
    }, { isolationLevel: "ReadCommitted" });
  }

  return { entry: savedEntry, created };
}

export type PaperTradeTransitionInput = {
  entryPrice?: number | null;
  quantity?: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  fees?: number | null;
  slippage?: number | null;
  notes?: string;
};

export function validatePaperTradeTransition(
  storedEntry: WatchlistEntry,
  input: PaperTradeTransitionInput,
  closedTrades: ClosedTradeForCooldown[]
): { entry: WatchlistEntry; evaluation: TradeGateEvaluation } | GateRejection {
  const entryPrice =
    input.entryPrice ??
    storedEntry.triggerPrice ??
    storedEntry.entryPrice ??
    storedEntry.startPrice ??
    parseFirstPriceLevel(storedEntry.entryZone) ??
    parseFirstPriceLevel(storedEntry.entryTrigger);
  const stopLoss =
    input.stopLoss ??
    storedEntry.stopLoss ??
    parseFirstPriceLevel(storedEntry.stopLossTrigger);
  const takeProfit =
    input.takeProfit ??
    storedEntry.takeProfit ??
    parseFirstPriceLevel(storedEntry.takeProfitTrigger);

  const evaluation = evaluateTradeGate({
    symbol: storedEntry.symbol,
    direction: storedEntry.direction,
    entryPrice,
    stopLoss,
    takeProfit,
    confidenceScore: storedEntry.confidenceScore,
    volumeConfirmation: storedEntry.volumeConfirmation,
    volumeRatio: storedEntry.volumeRatio,
    trendStrength: storedEntry.trendStrength,
    closedTrades,
  });

  if (!evaluation.approved) {
    return { rejected: true, reasons: evaluation.reasons };
  }

  if (
    input.quantity !== undefined &&
    (!Number.isFinite(input.quantity) ||
      input.quantity <= 0 ||
      input.quantity > evaluation.calculated.positionSize)
  ) {
    return {
      rejected: true,
      reasons: [
        `Requested quantity must be greater than zero and no more than the risk-sized maximum of ${evaluation.calculated.positionSize} units.`,
      ],
    };
  }

  if (
    (input.fees !== undefined && input.fees !== null && (!Number.isFinite(input.fees) || input.fees < 0)) ||
    (input.slippage !== undefined && input.slippage !== null && (!Number.isFinite(input.slippage) || input.slippage < 0))
  ) {
    return {
      rejected: true,
      reasons: ["Fees and slippage must be non-negative numbers."],
    };
  }

  return {
    evaluation,
    entry: {
      ...storedEntry,
      entryPrice,
      stopLoss,
      takeProfit,
      riskRewardRatio: evaluation.calculated.riskRewardMetrics?.status === "VALID" ? evaluation.calculated.riskRewardRatio : null,
      riskRewardMetrics: evaluation.calculated.riskRewardMetrics ?? null,
      positionSize: evaluation.calculated.positionSize,
      maxDollarRisk: evaluation.calculated.maxDollarRisk,
      riskPerShare: evaluation.calculated.riskPerShare,
      gateStatus: "APPROVED",
      gateReasons: [],
      gateChecklist: evaluation.checklist,
    },
  };
}

export async function moveWatchlistEntry(
  id: string,
  status: WatchlistStatus
): Promise<{ entry: TradeEntry | LedgerEntry; previousEntry: WatchlistEntry } | GateRejection | null> {
  if (status === "Watching" || status === "Triggered Review" || status === "Pending Confirmation") return null;

  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_WATCHLIST) return null;
  if (row.status === "Executing") {
    throw new WatchlistConflictError(
      "Cannot transition a watchlist setup while a broker execution is in progress or pending reconciliation."
    );
  }

  let previousEntry = normalizeStoredEntry(requirePayload<WatchlistEntry>(row, "WATCHLIST"));
  if (status === "Triggered") {
    const ledgerEntries = await listRecentClosedTradesForSymbol(previousEntry.symbol);
    const validated = validatePaperTradeTransition(previousEntry, {}, ledgerEntries);
    if ("rejected" in validated) {
      return validated;
    }
    previousEntry = validated.entry;
  }

  const movedEntry = status === "Triggered"
    ? buildTradeEntry(previousEntry, {})
    : buildLedgerEntry(previousEntry, status);

  await db.$transaction(async (tx) => {
    const removed = await tx.tradeLifecycleEntry.deleteMany({
      where: {
        id,
        kind: KIND_WATCHLIST,
        status: { in: MUTABLE_WATCHLIST_STATUSES },
        updatedAt: row.updatedAt,
      },
    });
    if (removed.count !== 1) {
      throw new WatchlistConflictError(
        "Watchlist entry changed or entered broker execution during status transition."
      );
    }
    await tx.tradeLifecycleEntry.create({
      data: lifecycleRowInput(
        status === "Triggered" ? KIND_PAPER_TRADE : KIND_LEDGER,
        movedEntry
      ),
    });
  });

  return { entry: movedEntry, previousEntry };
}

export async function deleteWatchlistEntry(id: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.tradeLifecycleEntry.deleteMany({
    where: {
      id,
      kind: KIND_WATCHLIST,
      status: { not: "Executing" },
    },
  });

  if (result.count > 0) return true;

  const executing = await db.tradeLifecycleEntry.findFirst({
    where: {
      id,
      kind: KIND_WATCHLIST,
      status: "Executing",
    },
  });
  if (executing) {
    throw new WatchlistConflictError(
      "Cannot delete a watchlist setup while a broker execution is in progress or pending reconciliation."
    );
  }

  return false;
}

export async function deleteLedgerEntry(id: string): Promise<boolean> {
  const db = await getDb();
  return db.$transaction(async (tx) => {
    const existing = await tx.tradeLifecycleEntry.findFirst({
      where: { id, kind: KIND_LEDGER },
    });
    if (!existing) return false;

    // Preserve historical closed trade losses & cooldown evidence in immutable TradeIntelligenceRecord
    // BEFORE removing the displayed Trust Ledger row (covers legacy pre-Phase-2 rows too).
    const parsed = safeParseJsonPayload<LedgerEntry>("TradeLifecycleEntry", existing.id, existing.payloadJson, "LEDGER");
    if (
      parsed &&
      parsed.recordType === "Closed Trade" &&
      !existing.id.startsWith("proof-") &&
      !parsed.proofKind
    ) {
      await recordTradeExitIntelligence(normalizeLedgerEntry(parsed), undefined, tx);
    }

    const result = await tx.tradeLifecycleEntry.deleteMany({
      where: {
        id,
        kind: KIND_LEDGER,
      },
    });
    return result.count > 0;
  });
}

export async function clearLedgerEntries(): Promise<number> {
  const db = await getDb();
  return db.$transaction(async (tx) => {
    const rows = await tx.tradeLifecycleEntry.findMany({
      where: { kind: KIND_LEDGER },
    });
    for (const row of rows) {
      const parsed = safeParseJsonPayload<LedgerEntry>("TradeLifecycleEntry", row.id, row.payloadJson, "LEDGER");
      if (
        parsed &&
        parsed.recordType === "Closed Trade" &&
        !row.id.startsWith("proof-") &&
        !parsed.proofKind
      ) {
        await recordTradeExitIntelligence(normalizeLedgerEntry(parsed), undefined, tx);
      }
    }
    const result = await tx.tradeLifecycleEntry.deleteMany({
      where: {
        kind: KIND_LEDGER,
      },
    });
    return result.count;
  });
}

// Never create a pending-review record between approval and a simulated fill.
// The symbol lock serializes competing setups, including BTC and BTC/USD.
export async function openAutonomousPaperTrade(
  snapshot: WatchlistEntry, price: number, reason: string, canCommit: () => boolean, budget?: Budget
): Promise<TradeEntry | GateRejection | null> {
  const db = await getDb();
  const variants = getCanonicalSymbolVariants(snapshot.symbol).sort();
  const lockKey = "shadow-trader:watchlist:" + variants[0];
  return db.$transaction(async (tx) => {
    if (budget) await tx.$executeRaw`SELECT pg_advisory_xact_lock(7320326)`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    const row = await tx.tradeLifecycleEntry.findUnique({ where: { id: snapshot.id } });
    if (!row || row.kind !== KIND_WATCHLIST || row.status !== "Watching" ||
        row.updatedAt.toISOString() !== snapshot.updatedAt || row.symbol !== snapshot.symbol ||
        row.id.startsWith("proof-") || !canCommit()) return null;
    const stored = requirePayload<WatchlistEntry>(row, "WATCHLIST");
    if (stored.skippedTrigger || stored.proofKind || hasBrokerMetadata(stored) || stored.gateStatus !== "APPROVED" ||
        stored.symbol !== row.symbol || stored.suggestedAction === "AVOID" ||
        stored.triggerType === "NO_TRADE") return null;
    const duplicate = await tx.tradeLifecycleEntry.findFirst({
      where: { symbol: { in: variants, mode: "insensitive" },
        OR: [{ kind: KIND_PAPER_TRADE }, { kind: KIND_WATCHLIST, status: "Executing" }] },
      select: { id: true },
    });
    if (duplicate) return null;
    const history = await listRecentClosedTradesForSymbol(row.symbol, new Date(), tx);
    const checked = validatePaperTradeTransition(stored, { entryPrice: price }, history);
    if ("rejected" in checked) return checked;
    if (stored.researchUntil && (!budget || stored.researchUntil <= Date.now())) return null;

    // Live StrategyProfile check inside the transaction: a SUSPENDED strategy MUST NEVER open
    // a new account-level paper trade, even from a previously saved watchlist setup.
    const resolvedStrategy = resolveStrategyId({
      strategyId: stored.strategyId,
      setupType: stored.triggerType,
      triggerType: stored.triggerType,
      entryTrigger: stored.entryTrigger,
    });
    const liveProfile =
      resolvedStrategy.strategyId !== "UNKNOWN"
        ? await tx.strategyProfile
            .findUnique({ where: { strategyId: resolvedStrategy.strategyId } })
            .catch(() => null)
        : null;
    if (liveProfile && (liveProfile.state === "SUSPENDED" || liveProfile.allocationMultiplier <= 0)) {
      const reasonMsg = `Strategy ${resolvedStrategy.strategyId} is currently SUSPENDED and cannot open new positions.`;
      void recordDecisionAudit({
        tradeId: row.id,
        symbol: row.symbol,
        strategyId: resolvedStrategy.strategyId,
        strategyVersion: liveProfile.strategyVersion,
        marketRegime: stored.marketRegime ?? null,
        strategyScore: liveProfile.score,
        gatekeeperResult: "APPROVED",
        decisionOutcome: "RISK_BLOCKED",
        explanation: reasonMsg,
        failureReason: "STRATEGY_SUSPENDED",
      });
      return { rejected: true as const, reasons: [reasonMsg] };
    }

    let quantity = checked.evaluation.calculated.positionSize;
    let appliedAllocationMultiplier = 1;
    let portfolioBefore: Record<string, unknown> | null = null;
    if (budget) {
      const storedMultiplier =
        typeof stored.allocationMultiplier === "number" && Number.isFinite(stored.allocationMultiplier)
          ? Math.max(0, Math.min(1, stored.allocationMultiplier))
          : 1;
      const liveMultiplier =
        liveProfile && Number.isFinite(liveProfile.allocationMultiplier)
          ? Math.max(0, Math.min(1, liveProfile.allocationMultiplier))
          : 1;
      const allocationMultiplier = Math.min(storedMultiplier, liveMultiplier);
      appliedAllocationMultiplier = allocationMultiplier;
      const persistedConfig = await loadPersistedAccountConfig().catch(() => null);
      const portfolioRisk = await loadTamperProofPortfolioRisk(tx, budget, persistedConfig?.riskLimits);
      portfolioBefore = {
        availableCapital: portfolioRisk.availableCapital,
        dailyLossRemaining: portfolioRisk.dailyLossRemaining,
        cumulativeLossRemaining: portfolioRisk.cumulativeLossRemaining,
        openPositionCount: portfolioRisk.openPositionCount,
        totalExposurePct: portfolioRisk.totalExposurePct,
      };
      const adaptiveSizing = evaluateAdaptivePositionSizing({
        symbol: row.symbol,
        entryPrice: price,
        stopLoss: stored.stopLoss ?? NaN,
        baseGateQuantity: quantity,
        allocationMultiplier,
        budget,
        portfolio: portfolioRisk,
        limits: persistedConfig?.riskLimits,
      });
      if (!adaptiveSizing.approved) {
        return { rejected: true as const, reasons: adaptiveSizing.reasons };
      }
      // Also verify legacy remainingBudget invariant so tighter bound always wins
      const legacyQty = limitedQuantity(budget, await getBudget(tx, budget), price,
        stored.stopLoss ?? NaN, quantity, isCryptoInstrument(row.symbol));
      quantity = Math.min(adaptiveSizing.quantity, legacyQty);
      if (!(quantity > 0)) return { rejected: true as const, reasons: ["Paper account risk or capital limit reached."] };
    }
    if (!Number.isFinite(quantity) || quantity <= 0 || !canCommit()) return null;
    const trade = buildTradeEntry({
      ...checked.entry,
      ...(budget && { maxDollarRisk: Number((quantity * Math.abs(price - stored.stopLoss!)).toFixed(2)) }),
      triggeredAt: new Date().toISOString(), triggerPrice: price, triggerReason: reason,
    }, { entryPrice: price, quantity, notes: "Automatic paper entry" });
    const changed = await tx.tradeLifecycleEntry.updateMany({
      where: { id: row.id, kind: KIND_WATCHLIST, status: "Watching", updatedAt: row.updatedAt },
      data: lifecycleRowUpdate(KIND_PAPER_TRADE, trade),
    });
    if (!canCommit()) throw new WatchlistConflictError("Paper scan canceled before commit.");
    if (changed.count === 1) {
      await recordTradeEntryIntelligence({
        trade,
        origin: "AUTONOMOUS_PAPER",
        isAutonomous: true,
        thesisId: stored.thesisId ?? null,
        strategyId: stored.strategyId ?? null,
        strategyVersion: stored.strategyVersion ?? null,
        tradingStyle: stored.tradingStyle ?? null,
        timeframe: stored.timeHorizon ?? null,
        aiProvider: stored.aiProvider ?? null,
        aiModel: stored.aiModel ?? null,
        simulatedCapitalAtEntry: budget?.capital ?? null,
        optimizationScore: stored.optimizationScore ?? null,
        optimizationPolicyVersion: stored.optimizationPolicyVersion ?? null,
        optimizationScoreBreakdown: stored.scoreBreakdown ?? null,
        marketRegime: (stored.regimeDetails as MarketRegimeClassification | undefined) ?? null,
        marketDataSource: stored.marketDataSource ?? null,
        marketDataTimestamp: stored.marketDataTimestamp ?? null,
      }, tx);
      void recordDecisionAudit({
        tradeId: trade.id,
        symbol: trade.symbol,
        strategyId: stored.strategyId ?? null,
        strategyVersion: stored.strategyVersion ?? null,
        marketRegime: stored.marketRegime ?? null,
        strategyScore: stored.optimizationScore ?? null,
        gatekeeperResult: "APPROVED",
        decisionOutcome: appliedAllocationMultiplier < 1 ? "SIZE_REDUCED" : "TRADE_OPENED",
        explanation:
          `Opened autonomous paper trade for ${trade.symbol} at $${price.toFixed(2)} (qty=${quantity}, ` +
          `multiplier=${Math.round(appliedAllocationMultiplier * 100)}%). Trigger: ${reason}.`,
        executionResult: "OPENED_PAPER_TRADE",
        riskBudgetBefore: portfolioBefore,
      });
      return trade;
    }
    return null;
  });
}

export async function openPaperTradeEntry(
  id: string,
  input: PaperTradeTransitionInput
): Promise<{ entry: TradeEntry; previousEntry: WatchlistEntry } | GateRejection | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_WATCHLIST) return null;
  if (row.status === "Executing") {
    throw new WatchlistConflictError(
      "Cannot open a paper trade while a broker execution is in progress or pending reconciliation."
    );
  }

  const storedEntry = normalizeStoredEntry(requirePayload<WatchlistEntry>(row, "WATCHLIST"));
  const ledgerEntries = await listRecentClosedTradesForSymbol(storedEntry.symbol);
  const validated = validatePaperTradeTransition(storedEntry, input, ledgerEntries);
  if ("rejected" in validated) {
    return validated;
  }

  const previousEntry = validated.entry;
  const trade = buildTradeEntry(previousEntry, input);

  await db.$transaction(async (tx) => {
    const removed = await tx.tradeLifecycleEntry.deleteMany({
      where: {
        id,
        kind: KIND_WATCHLIST,
        status: { in: MUTABLE_WATCHLIST_STATUSES },
        updatedAt: row.updatedAt,
      },
    });
    if (removed.count !== 1) {
      throw new WatchlistConflictError(
        "Watchlist entry changed or entered broker execution during paper trade transition."
      );
    }
    await tx.tradeLifecycleEntry.create({ data: lifecycleRowInput(KIND_PAPER_TRADE, trade) });
    await recordTradeEntryIntelligence({
      trade,
      origin: inferOriginFromEntry(trade, false),
      isAutonomous: false,
      thesisId: previousEntry.thesisId ?? null,
      strategyId: previousEntry.strategyId ?? null,
      strategyVersion: previousEntry.strategyVersion ?? null,
      tradingStyle: previousEntry.tradingStyle ?? null,
      timeframe: previousEntry.timeHorizon ?? null,
      aiProvider: previousEntry.aiProvider ?? null,
      aiModel: previousEntry.aiModel ?? null,
      optimizationScore: previousEntry.optimizationScore ?? null,
      optimizationPolicyVersion: previousEntry.optimizationPolicyVersion ?? null,
      optimizationScoreBreakdown: previousEntry.scoreBreakdown ?? null,
      marketRegime: (previousEntry.regimeDetails as MarketRegimeClassification | undefined) ?? null,
      marketDataSource: previousEntry.marketDataSource ?? null,
      marketDataTimestamp: previousEntry.marketDataTimestamp ?? null,
      estimatedFees: trade.fees,
      estimatedSlippage: trade.slippage,
    }, tx);
  });

  return { entry: trade, previousEntry };
}

export async function markWatchlistEntryPendingConfirmation(
  id: string,
  input: {
    triggerPrice: number;
    triggerReason: string;
    expectedUpdatedAt?: string;
    approvedOnly?: boolean;
    canCommit?: () => boolean;
  }
): Promise<WatchlistEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });

  if (!row || row.kind !== KIND_WATCHLIST) return null;
  if (row.status === "Executing") {
    throw new WatchlistConflictError(
      "Cannot mark a watchlist setup pending confirmation while broker execution is pending reconciliation."
    );
  }
  if (row.status !== "Watching") return null;
  if (input.expectedUpdatedAt !== undefined && row.updatedAt.toISOString() !== input.expectedUpdatedAt) {
    throw new WatchlistConflictError("Watchlist setup changed while fetching the quote. Skipping stale trigger.");
  }

  const current = normalizeStoredEntry(requirePayload<WatchlistEntry>(row, "WATCHLIST"));
  const ledgerEntries = await listRecentClosedTradesForSymbol(current.symbol);
  const entryPrice = input.triggerPrice;
  const stopLoss = current.stopLoss ?? parseFirstPriceLevel(current.stopLossTrigger);
  const takeProfit = current.takeProfit ?? parseFirstPriceLevel(current.takeProfitTrigger);
  const gate = evaluateTradeGate({
    symbol: current.symbol,
    direction: current.direction,
    entryPrice,
    stopLoss,
    takeProfit,
    confidenceScore: current.confidenceScore,
    volumeConfirmation: current.volumeConfirmation,
    volumeRatio: current.volumeRatio,
    trendStrength: current.trendStrength,
    closedTrades: ledgerEntries,
  });
  if (input.approvedOnly && !gate.approved) return null;
  if (input.canCommit && !input.canCommit()) return null;
  const now = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)).toISOString();
  const nextEntry: WatchlistEntry = {
    ...current,
    status: "Triggered Review",
    entryPrice,
    currentPrice: entryPrice,
    stopLoss,
    takeProfit,
    riskRewardRatio: gate.calculated.riskRewardMetrics?.status === "VALID" ? gate.calculated.riskRewardRatio : null,
    riskRewardMetrics: gate.calculated.riskRewardMetrics ?? null,
    positionSize: gate.calculated.positionSize,
    maxDollarRisk: gate.calculated.maxDollarRisk,
    riskPerShare: gate.calculated.riskPerShare,
    gateStatus: gate.approved ? "APPROVED" : "REJECTED",
    gateReasons: gate.reasons,
    gateChecklist: gate.checklist,
    triggerPrice: input.triggerPrice,
    triggeredAt: now,
    triggerReason: input.triggerReason,
    updatedAt: now,
  };

  const changed = await db.tradeLifecycleEntry.updateMany({
    where: {
      id,
      kind: KIND_WATCHLIST,
      status: "Watching",
      updatedAt: row.updatedAt,
    },
    data: lifecycleRowUpdate(KIND_WATCHLIST, nextEntry),
  });
  if (changed.count !== 1) {
    throw new WatchlistConflictError(
      "Watchlist entry changed or entered broker execution before confirmation update."
    );
  }

  return nextEntry;
}

export async function evaluateWatchlistRiskGate(
  id: string
): Promise<{ entry: WatchlistEntry; evaluation: TradeGateEvaluation } | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });

  if (!row || row.kind !== KIND_WATCHLIST) return null;
  if (row.status === "Executing") {
    throw new WatchlistConflictError(
      "Cannot re-evaluate risk gate while a broker execution is in progress or pending reconciliation."
    );
  }

  const current = normalizeStoredEntry(requirePayload<WatchlistEntry>(row, "WATCHLIST"));
  const ledgerEntries = await listRecentClosedTradesForSymbol(current.symbol);
  const entryPrice =
    current.entryPrice ??
    current.startPrice ??
    parseFirstPriceLevel(current.entryZone) ??
    parseFirstPriceLevel(current.entryTrigger);
  const stopLoss = current.stopLoss ?? parseFirstPriceLevel(current.stopLossTrigger);
  const takeProfit = current.takeProfit ?? parseFirstPriceLevel(current.takeProfitTrigger);

  const evaluation = evaluateTradeGate({
    symbol: current.symbol,
    direction: current.direction,
    entryPrice,
    stopLoss,
    takeProfit,
    confidenceScore: current.confidenceScore,
    volumeConfirmation: current.volumeConfirmation,
    volumeRatio: current.volumeRatio,
    trendStrength: current.trendStrength,
    closedTrades: ledgerEntries,
  });

  const now = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)).toISOString();
  const nextEntry: WatchlistEntry = {
    ...current,
    entryPrice,
    stopLoss,
    takeProfit,
    riskRewardRatio: evaluation.calculated.riskRewardMetrics?.status === "VALID" ? evaluation.calculated.riskRewardRatio : null,
    riskRewardMetrics: evaluation.calculated.riskRewardMetrics ?? null,
    positionSize: evaluation.calculated.positionSize,
    maxDollarRisk: evaluation.calculated.maxDollarRisk,
    riskPerShare: evaluation.calculated.riskPerShare,
    gateStatus: evaluation.approved ? "APPROVED" : "REJECTED",
    gateReasons: evaluation.reasons,
    gateChecklist: evaluation.checklist,
    updatedAt: now,
  };

  const changed = await db.tradeLifecycleEntry.updateMany({
    where: {
      id,
      kind: KIND_WATCHLIST,
      status: { in: MUTABLE_WATCHLIST_STATUSES },
      updatedAt: row.updatedAt,
    },
    data: lifecycleRowUpdate(KIND_WATCHLIST, nextEntry),
  });
  if (changed.count !== 1) {
    throw new WatchlistConflictError(
      "Watchlist entry changed or entered broker execution during risk gate evaluation."
    );
  }

  return { entry: nextEntry, evaluation };
}

export async function skipPendingWatchlistConfirmation(id: string): Promise<WatchlistEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_WATCHLIST) return null;
  if (row.status === "Executing") {
    throw new WatchlistConflictError(
      "Cannot skip confirmation while a broker execution is in progress or pending reconciliation."
    );
  }
  if (row.status !== "Triggered Review" && row.status !== "Pending Confirmation") return null;

  const current = normalizeStoredEntry(requirePayload<WatchlistEntry>(row, "WATCHLIST"));
  const restoredEntryPrice = current.plannedEntryPrice ?? null;
  const restoredMetrics = calculateAuthoritativeRiskReward({
    direction: current.direction,
    entryPrice: restoredEntryPrice ?? current.startPrice,
    entrySource: restoredEntryPrice !== null ? "explicit" : "quote",
    stopLoss: current.stopLoss ?? parseFirstPriceLevel(current.stopLossTrigger),
    takeProfit: current.takeProfit ?? parseFirstPriceLevel(current.takeProfitTrigger),
  });
  const now = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)).toISOString();
  const nextEntry: WatchlistEntry = {
    ...current,
    status: "Watching",
    skippedTrigger: true,
    entryPrice: restoredEntryPrice,
    currentPrice: null,
    riskRewardRatio: restoredMetrics.status === "VALID" ? restoredMetrics.ratio : null,
    riskRewardMetrics: restoredMetrics,
    positionSize: null,
    gateStatus: undefined,
    gateReasons: [],
    gateChecklist: undefined,
    triggerPrice: null,
    triggeredAt: undefined,
    triggerReason: undefined,
    triggerWarning: undefined,
    triggerWarningAt: undefined,
    updatedAt: now,
  };

  const changed = await db.tradeLifecycleEntry.updateMany({
    where: {
      id,
      kind: KIND_WATCHLIST,
      status: { in: ["Triggered Review", "Pending Confirmation"] },
      updatedAt: row.updatedAt,
    },
    data: lifecycleRowUpdate(KIND_WATCHLIST, nextEntry),
  });
  if (changed.count !== 1) {
    throw new WatchlistConflictError(
      "Watchlist entry changed or entered broker execution before confirmation skip."
    );
  }

  return nextEntry;
}

type PaperScanGuard = { version: string; active: () => boolean };

function canApplyPaperScan(guard: PaperScanGuard, entry: TradeEntry, updatedAt: Date) {
  return guard.active() && guard.version === updatedAt.toISOString() &&
    !hasBrokerMetadata(entry) && !entry.proofKind && !entry.id.startsWith("proof-");
}

export async function updatePaperTradeEntry(
  id: string,
  input: {
    currentPrice?: number | null;
    notes?: string;
    stopLoss?: number | null;
    takeProfit?: number | null;
  },
  guard?: PaperScanGuard
): Promise<TradeEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_PAPER_TRADE || row.status === "Closing") return null;

  const stored = requirePayload<TradeEntry>(row, "PAPER_TRADE");
  if (guard && !canApplyPaperScan(guard, stored, row.updatedAt)) return null;
  const current = normalizeTradeEntry(stored);
  const nextPrice = input.currentPrice ?? current.currentPrice ?? current.entryPrice;
  const nextStopLoss = input.stopLoss !== undefined ? input.stopLoss : current.stopLoss;
  const nextTakeProfit = input.takeProfit !== undefined ? input.takeProfit : current.takeProfit;
  const stopLossUpdated = input.stopLoss !== undefined;
  const stopLossHitNow = isStopLossHit({ ...current, stopLoss: nextStopLoss }, nextPrice);
  const resolvedStopLossHit = stopLossUpdated
    ? stopLossHitNow
    : current.stopLossHit || stopLossHitNow;
  const now = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1)).toISOString();
  const recalculatedMetrics = calculateAuthoritativeRiskReward({
    direction: current.direction,
    entryPrice: current.entryPrice,
    entrySource: "explicit",
    stopLoss: nextStopLoss,
    takeProfit: nextTakeProfit,
  });
  const nextTrade = withPaperTradeProfit({
    ...current,
    currentPrice: nextPrice,
    notes: input.notes ?? current.notes,
    stopLoss: nextStopLoss,
    takeProfit: nextTakeProfit,
    riskRewardRatio: recalculatedMetrics.status === "VALID" ? recalculatedMetrics.ratio : null,
    riskRewardMetrics: recalculatedMetrics,
    stopLossHit: resolvedStopLossHit,
    stopLossHitAt: resolvedStopLossHit ? (current.stopLossHitAt ?? now) : undefined,
    updatedAt: now,
  });

  const changed = await db.tradeLifecycleEntry.updateMany({
    where: { id, kind: KIND_PAPER_TRADE, status: "Triggered", updatedAt: row.updatedAt },
    data: lifecycleRowUpdate(KIND_PAPER_TRADE, nextTrade),
  });
  if (changed.count !== 1) return null;

  if (typeof nextPrice === "number" && Number.isFinite(nextPrice) && nextPrice > 0) {
    await updateTradeExcursion(id, nextPrice).catch(() => undefined);
  }

  return nextTrade;
}

export async function closeTradeEntry(
  id: string,
  outcome: "Win" | "Loss",
  input: { exitPrice?: number | null; notes?: string; stopLossHit?: boolean },
  guard?: PaperScanGuard
): Promise<LedgerEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_PAPER_TRADE) return null;

  const stored = requirePayload<TradeEntry>(row, "PAPER_TRADE");
  if (guard && (row.status !== "Triggered" || !canApplyPaperScan(guard, stored, row.updatedAt))) return null;
  const trade = normalizeTradeEntry(stored);
  const isBrokerBacked = Boolean(trade.brokerOrderId || trade.brokerProvider);
  if (isBrokerBacked) {
    if (trade.brokerReconciliationRequired) {
      throw new Error(
        `Broker trade requires manual reconciliation before ledger closure (${trade.brokerReconciliationReason || "unresolved discrepancy"}).`
      );
    }
    if (
      (Array.isArray(trade.brokerChildOrderIds) && trade.brokerChildOrderIds.length > 0) ||
      (Array.isArray(trade.brokerUnresolvedChildOrderIds) &&
        trade.brokerUnresolvedChildOrderIds.length > 0)
    ) {
      throw new Error(
        "Active or unresolved protective broker orders must reach terminal confirmation before ledger closure."
      );
    }
    if (trade.brokerClosing && !trade.brokerExitOrderId && trade.brokerExitClientOrderId) {
      throw new Error(
        "Ambiguous broker exit submission must be reconciled before ledger closure."
      );
    }
    if (trade.brokerStatus !== "CLOSED") {
      throw new Error("Broker exit must be confirmed before moving the trade to the ledger.");
    }
    if (
      typeof trade.brokerFillPrice !== "number" ||
      !Number.isFinite(trade.brokerFillPrice) ||
      trade.brokerFillPrice <= 0 ||
      typeof trade.entryPrice !== "number" ||
      !Number.isFinite(trade.entryPrice) ||
      trade.entryPrice <= 0
    ) {
      throw new Error(
        "Authoritative broker entry fill price is required before finalizing ledger entry."
      );
    }
    if (
      typeof input.exitPrice !== "number" ||
      !Number.isFinite(input.exitPrice) ||
      input.exitPrice <= 0 ||
      typeof trade.brokerExitFillPrice !== "number" ||
      !Number.isFinite(trade.brokerExitFillPrice) ||
      trade.brokerExitFillPrice <= 0
    ) {
      throw new Error(
        "Authoritative broker exit fill price is required before finalizing ledger entry."
      );
    }
  }

  const exitPrice = isBrokerBacked ? (input.exitPrice as number) : (input.exitPrice ?? trade.currentPrice ?? null);
  const profit = calculatePaperTradeProfit(trade, exitPrice);
  const resolvedOutcome: "Win" | "Loss" =
    profit.profitLoss !== null ? (profit.profitLoss >= 0 ? "Win" : "Loss") : outcome;
  const resolvedStopLossHit = input.stopLossHit ?? trade.stopLossHit;
  const closedAt = new Date().toISOString();
  const originalLedgerSnapshot: BrokerLedgerOriginalSnapshot | undefined = isBrokerBacked
    ? {
        finalizedAt: closedAt,
        quantity: trade.quantity ?? null,
        entryPrice: trade.entryPrice ?? null,
        exitPrice,
        fees: trade.fees ?? 0,
        profitLoss: profit.profitLoss,
        profitLossPercent: profit.profitLossPercent,
        outcome: resolvedOutcome,
        brokerCumulativeExitQty: trade.brokerCumulativeExitQty,
        brokerExitFills: trade.brokerExitFills
          ? (JSON.parse(JSON.stringify(trade.brokerExitFills)) as Record<
              string,
              BrokerExitFillRecord
            >)
          : undefined,
      }
    : undefined;

  const ledgerEntry: LedgerEntry = {
    ...withBrokerRiskReward(trade),
    ledgerId: randomUUID(),
    recordType: "Closed Trade",
    exitDate: closedAt,
    closedAt,
    exitPrice,
    profitLoss: profit.profitLoss,
    pnl: profit.profitLoss,
    profitLossPercent: profit.profitLossPercent,
    outcome: resolvedOutcome,
    lossReason: resolvedOutcome === "Loss" ? buildLossReason({ ...trade, stopLossHit: resolvedStopLossHit }) : undefined,
    stopLossHit: resolvedStopLossHit,
    timeInTrade: calculateTimeInTrade(trade.entryDate, closedAt),
    notes: input.notes ?? trade.notes,
    ...(isBrokerBacked
      ? {
          brokerReconciliationStatus: "RECONCILED" as const,
          brokerOriginalLedgerSnapshot: originalLedgerSnapshot,
          ...(trade.brokerEntryEvidenceUpdatedAt ?? trade.brokerFilledAt
            ? {
                brokerEntryEvidenceUpdatedAt:
                  trade.brokerEntryEvidenceUpdatedAt ?? trade.brokerFilledAt ?? null,
              }
            : {}),
        }
      : {}),
    updatedAt: closedAt,
  };

  await db.$transaction(async (tx) => {
    if (guard && !guard.active()) throw new WatchlistConflictError("Paper scan canceled before exit.");
    const removed = await tx.tradeLifecycleEntry.deleteMany({
      where: { id, kind: KIND_PAPER_TRADE, updatedAt: row.updatedAt },
    });
    if (removed.count !== 1) throw new Error("Trade changed during ledger transition.");
    await tx.tradeLifecycleEntry.create({ data: lifecycleRowInput(KIND_LEDGER, ledgerEntry) });
    await recordTradeExitIntelligence(ledgerEntry, undefined, tx);
  });

  // Update adaptive strategy performance & equity snapshot after close (non-proof forward trades only)
  if (!ledgerEntry.proofKind && !ledgerEntry.id.startsWith("proof-")) {
    void (async () => {
      try {
        const cfg = await loadPersistedAccountConfig();
        await evaluateAndPersistAllStrategies({ startingCapital: cfg?.startingCapital ?? tradeRiskConfig.accountBalance });
        if (cfg) {
          const snap = await loadTamperProofPortfolioRisk(
            await getDb(),
            { capital: cfg.startingCapital, dailyLoss: cfg.maxDailyLoss, totalLoss: cfg.maxCumulativeLoss },
            cfg.riskLimits
          );
          await recordPortfolioEquitySnapshot(snap);
        }
      } catch {
        // Non-fatal background update
      }
    })();
  }

  return ledgerEntry;
}

export async function cancelUnfilledBrokerOrder(id: string): Promise<LedgerEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });
  if (!row || row.kind !== KIND_PAPER_TRADE) return null;
  const trade = normalizeTradeEntry(requirePayload<TradeEntry>(row, "PAPER_TRADE"));
  const isCanceledUnfilled = trade.brokerStatus === "CANCELED" && (trade.brokerFilledQty ?? 0) === 0;
  const isRejectedUnfilled = trade.brokerStatus === "REJECTED" && (trade.brokerFilledQty ?? 0) === 0;
  if (!isCanceledUnfilled && !isRejectedUnfilled) {
    throw new Error("Only a confirmed unfilled canceled or rejected order can be archived.");
  }
  const now = new Date().toISOString();
  const ledgerEntry: LedgerEntry = {
    ...trade,
    ledgerId: randomUUID(),
    recordType: isRejectedUnfilled ? "Rejected Order" : "Canceled Order",
    exitDate: now,
    closedAt: now,
    exitPrice: null,
    profitLoss: null,
    pnl: null,
    profitLossPercent: null,
    outcome: undefined,
    notes:
      isRejectedUnfilled && trade.brokerRejectionReason
        ? [trade.notes, `Broker entry order rejected: ${trade.brokerRejectionReason}`]
            .filter(Boolean)
            .join(" | ")
        : trade.notes,
    updatedAt: now,
  };
  await db.$transaction(async (tx) => {
    const removed = await tx.tradeLifecycleEntry.deleteMany({
      where: { id, kind: KIND_PAPER_TRADE, updatedAt: row.updatedAt },
    });
    if (removed.count !== 1) throw new Error("Order changed during terminal order archival.");
    await tx.tradeLifecycleEntry.create({ data: lifecycleRowInput(KIND_LEDGER, ledgerEntry) });
  });
  return ledgerEntry;
}

function buildTradeEntry(
  entry: WatchlistEntry,
  input: PaperTradeTransitionInput
): TradeEntry {
  const resolvedEntryPrice =
    input.entryPrice ?? entry.triggerPrice ?? entry.entryPrice ?? entry.startPrice;
  const resolvedQuantity = input.quantity ?? entry.positionSize ?? null;

  return withPaperTradeProfit({
    ...entry,
    status: "Triggered",
    entryDate: new Date().toISOString(),
    entryPrice: resolvedEntryPrice,
    currentPrice: resolvedEntryPrice,
    currentProfitLoss: null,
    currentProfitLossPercent: null,
    quantity: resolvedQuantity,
    stopLoss: input.stopLoss ?? entry.stopLoss ?? parseFirstPriceLevel(entry.stopLossTrigger),
    takeProfit: input.takeProfit ?? entry.takeProfit ?? parseFirstPriceLevel(entry.takeProfitTrigger),
    positionSize: resolvedQuantity,
    fees: input.fees ?? 0,
    slippage: input.slippage ?? 0,
    stopLossHit: false,
    notes: input.notes ?? "",
    updatedAt: new Date().toISOString(),
  });
}

function buildLedgerEntry(entry: WatchlistEntry, status: "Invalidated" | "Expired"): LedgerEntry {
  const now = new Date().toISOString();

  return {
    ...entry,
    status,
    ledgerId: randomUUID(),
    recordType: status === "Invalidated" ? "Invalidated Setup" : "Expired Setup",
    ...(status === "Invalidated"
      ? { dateInvalidated: now, invalidationReason: entry.invalidation }
      : { expirationDate: now }),
    updatedAt: now,
  };
}

function normalizeStoredEntry(entry: WatchlistEntry): WatchlistEntry {
  const createdAt = entry.createdAt ?? new Date().toISOString();

  return {
    ...entry,
    startPrice:
      typeof entry.startPrice === "number" && Number.isFinite(entry.startPrice)
        ? entry.startPrice
        : null,
    watchConditions: Array.isArray(entry.watchConditions)
      ? entry.watchConditions.map(String)
      : [],
    riskExplanation:
      typeof entry.riskExplanation === "string" ? entry.riskExplanation : undefined,
    entryZone: typeof entry.entryZone === "string" ? entry.entryZone : undefined,
    stopLossTrigger:
      typeof entry.stopLossTrigger === "string" ? entry.stopLossTrigger : undefined,
    takeProfitTrigger:
      typeof entry.takeProfitTrigger === "string" ? entry.takeProfitTrigger : undefined,
    entryPrice: normalizeNumber(entry.entryPrice),
    currentPrice: normalizeNumber(entry.currentPrice),
    stopLoss: normalizeNumber(entry.stopLoss),
    takeProfit: normalizeNumber(entry.takeProfit),
    riskRewardRatio: normalizeNumber(entry.riskRewardRatio),
    volumeConfirmation:
      typeof entry.volumeConfirmation === "boolean" ? entry.volumeConfirmation : null,
    volumeRatio: normalizeNumber(entry.volumeRatio),
    trendStrength: normalizeNumber(entry.trendStrength),
    marketCondition: typeof entry.marketCondition === "string" ? entry.marketCondition : undefined,
    triggerType: typeof entry.triggerType === "string" ? entry.triggerType : undefined,
    positionSize: normalizeNumber(entry.positionSize),
    maxDollarRisk: normalizeNumber(entry.maxDollarRisk),
    riskPerShare: normalizeNumber(entry.riskPerShare),
    gateStatus: entry.gateStatus === "APPROVED" || entry.gateStatus === "REJECTED" ? entry.gateStatus : undefined,
    gateReasons: Array.isArray(entry.gateReasons) ? entry.gateReasons.map(String) : [],
    gateChecklist: Array.isArray(entry.gateChecklist) ? entry.gateChecklist : undefined,
    triggerPrice:
      typeof entry.triggerPrice === "number" && Number.isFinite(entry.triggerPrice)
        ? entry.triggerPrice
        : null,
    triggeredAt: typeof entry.triggeredAt === "string" ? entry.triggeredAt : undefined,
    triggerReason: typeof entry.triggerReason === "string" ? entry.triggerReason : undefined,
    triggerWarning: typeof entry.triggerWarning === "string" ? entry.triggerWarning : undefined,
    triggerWarningAt: typeof entry.triggerWarningAt === "string" ? entry.triggerWarningAt : undefined,
    news: Array.isArray(entry.news)
      ? entry.news.map((item) => ({
          headline: typeof item?.headline === "string" ? item.headline : undefined,
          source: typeof item?.source === "string" ? item.source : undefined,
          url: typeof item?.url === "string" ? item.url : undefined,
        }))
      : [],
    timeHorizon: normalizeTimeHorizon(entry.timeHorizon),
    status: normalizeWatchlistStatus(entry.status),
    createdAt,
    updatedAt: entry.updatedAt ?? createdAt,
  };
}

function normalizeTradeEntry(entry: TradeEntry): TradeEntry {
  const normalized = normalizeStoredEntry(entry);
  const isBrokerBacked = Boolean(entry.brokerOrderId || entry.brokerProvider);
  const trade = {
    ...entry,
    ...normalized,
    status: "Triggered" as const,
    entryDate: isBrokerBacked
      ? (entry.entryDate ?? null)
      : (entry.entryDate ?? normalized.updatedAt),
    entryPrice: isBrokerBacked
      ? (typeof entry.entryPrice === "number" && Number.isFinite(entry.entryPrice) && entry.entryPrice > 0
          ? entry.entryPrice
          : null)
      : (typeof entry.entryPrice === "number" ? entry.entryPrice : normalized.startPrice),
    currentPrice: isBrokerBacked
      ? (typeof entry.currentPrice === "number" && Number.isFinite(entry.currentPrice) && entry.currentPrice > 0
          ? entry.currentPrice
          : null)
      : (typeof entry.currentPrice === "number" ? entry.currentPrice : normalized.startPrice),
    quantity: isBrokerBacked
      ? (typeof entry.quantity === "number" && Number.isFinite(entry.quantity) ? entry.quantity : 0)
      : (typeof entry.quantity === "number" ? entry.quantity : 1),
    stopLoss: typeof entry.stopLoss === "number" ? entry.stopLoss : normalized.stopLoss ?? null,
    takeProfit: typeof entry.takeProfit === "number" ? entry.takeProfit : normalized.takeProfit ?? null,
    fees: typeof entry.fees === "number" ? entry.fees : 0,
    slippage: typeof entry.slippage === "number" ? entry.slippage : 0,
    positionSize: typeof entry.positionSize === "number" ? entry.positionSize : entry.quantity ?? normalized.positionSize ?? null,
    stopLossHit: entry.stopLossHit === true,
    stopLossHitAt: typeof entry.stopLossHitAt === "string" ? entry.stopLossHitAt : undefined,
    notes: entry.notes ?? "",
  };

  return withPaperTradeProfit(trade);
}

function normalizeLedgerEntry(entry: LedgerEntry): LedgerEntry {
  return withBrokerRiskReward({
    ...entry,
    ...normalizeStoredEntry(entry),
    ledgerId: entry.ledgerId ?? randomUUID(),
  });
}

export function dedupeActiveWatchlist(entries: WatchlistEntry[]) {
  const seen = new Set<string>();
  const deduped: WatchlistEntry[] = [];

  for (const entry of entries) {
    const symbol = entry.symbol.toUpperCase();
    if ((entry.status !== "Watching" && entry.status !== "Triggered Review" && entry.status !== "Pending Confirmation") || seen.has(symbol)) continue;
    seen.add(symbol);
    deduped.push({ ...entry, symbol });
  }

  return deduped;
}

function lifecycleRowInput(kind: string, entry: WatchlistEntry | TradeEntry | LedgerEntry) {
  return {
    id: entry.id,
    kind,
    symbol: entry.symbol.toUpperCase(),
    status: entry.status,
    ledgerId: "ledgerId" in entry ? entry.ledgerId : null,
    payloadJson: JSON.stringify(entry),
    createdAt: new Date(entry.createdAt),
    updatedAt: new Date(entry.updatedAt),
  };
}

function lifecycleRowUpdate(kind: string, entry: WatchlistEntry | TradeEntry | LedgerEntry) {
  return {
    kind,
    symbol: entry.symbol.toUpperCase(),
    status: entry.status,
    ledgerId: "ledgerId" in entry ? entry.ledgerId : null,
    payloadJson: JSON.stringify(entry),
    updatedAt: new Date(entry.updatedAt),
  };
}

// Listings can skip a corrupt row. Mutations must stop before changing it.
export function requirePayload<T extends WatchlistEntry>(
  row: { id: string; payloadJson: string },
  kind: "WATCHLIST" | "PAPER_TRADE" | "LEDGER"
): T {
  const entry = safeParseJsonPayload<T>("TradeLifecycleEntry", row.id, row.payloadJson, kind);
  if (!entry) {
    throw new WatchlistConflictError("Stored trade data requires review.", "INVALID_STORED_TRADE");
  }
  return entry;
}

function normalizeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// The pre-order gate checklist is historical. Current metrics follow the broker fill.
export function withBrokerRiskReward<T extends TradeEntry | LedgerEntry>(trade: T): T {
  if (!trade.brokerOrderId && !trade.brokerProvider) return trade;
  const metrics = calculateAuthoritativeRiskReward({
    direction: trade.direction,
    entryPrice: trade.entryPrice,
    entrySource: "explicit",
    stopLoss: trade.stopLoss,
    takeProfit: trade.takeProfit,
    aiEstimate: trade.riskRewardMetrics?.aiEstimate,
  });
  return {
    ...trade,
    riskRewardMetrics: metrics,
    riskRewardRatio: metrics.status === "VALID" ? metrics.ratio : null,
  };
}

export function withPaperTradeProfit<T extends TradeEntry>(trade: T): T {
  const profit = calculatePaperTradeProfit(trade, trade.currentPrice);

  return {
    ...withBrokerRiskReward(trade),
    currentProfitLoss: profit.profitLoss,
    currentProfitLossPercent: profit.profitLossPercent,
  };
}

export function calculatePaperTradeProfit(
  trade: {
    direction?: string;
    entryPrice?: number | null;
    quantity?: number | null;
    fees?: number | null;
    slippage?: number | null;
  },
  price?: number | null
) {
  const entryPrice = trade.entryPrice;

  if (typeof price !== "number" || typeof entryPrice !== "number") {
    return {
      profitLoss: null,
      profitLossPercent: null,
    };
  }

  const quantity = typeof trade.quantity === "number" ? trade.quantity : 1;
  const fees = typeof trade.fees === "number" ? trade.fees : 0;
  const slippage = typeof trade.slippage === "number" ? trade.slippage : 0;
  const normalizedDirection = trade.direction?.toUpperCase() ?? "";
  const directionMultiplier =
    normalizedDirection.includes("BEAR") || normalizedDirection.includes("SHORT")
      ? -1
      : 1;
  const grossProfitLoss = (price - entryPrice) * quantity * directionMultiplier;
  const profitLoss = grossProfitLoss - fees - slippage;
  const basis = entryPrice * quantity;

  return {
    profitLoss,
    profitLossPercent: basis !== 0 ? profitLoss / basis : null,
  };
}

export function isStopLossHit(trade: TradeEntry, price?: number | null) {
  if (typeof price !== "number" || typeof trade.stopLoss !== "number") return false;

  const normalizedDirection = trade.direction?.toUpperCase() ?? "";
  const isShort = normalizedDirection.includes("BEAR") || normalizedDirection.includes("SHORT");

  return isShort ? price >= trade.stopLoss : price <= trade.stopLoss;
}

export function buildLossReason(trade: {
  riskRewardRatio?: number | null;
  volumeConfirmation?: boolean | null;
  confidenceScore?: number | null;
  stopLossHit?: boolean;
}) {
  if (typeof trade.riskRewardRatio === "number" && trade.riskRewardRatio < 2) {
    return "Poor risk/reward setup";
  }

  if (trade.volumeConfirmation === false) {
    return "Weak or missing volume confirmation";
  }

  if (typeof trade.confidenceScore === "number" && trade.confidenceScore < 0.75) {
    return "Confidence score was below preferred threshold";
  }

  if (trade.stopLossHit) {
    return "Stop loss was hit";
  }

  return "Trade moved against thesis";
}

export function calculateTimeInTrade(entryDate?: string | null, closedAt?: string) {
  if (!entryDate || !closedAt) return undefined;

  const start = new Date(entryDate).getTime();
  const end = new Date(closedAt).getTime();

  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;

  const totalMinutes = Math.round((end - start) / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;

  return `${hours}h ${minutes}m`;
}
