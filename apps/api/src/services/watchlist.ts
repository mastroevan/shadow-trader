import { randomUUID } from "node:crypto";
import type { BrokerLifecycleStatus, BrokerType } from "./brokers/types";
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

export type WatchlistEntry = {
  id: string;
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
  entryPrice?: number | null;
  currentPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  riskRewardRatio?: number | null;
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
  createdAt: string;
  updatedAt: string;
};

type CreateWatchlistEntryInput = Omit<
  WatchlistEntry,
  "id" | "createdAt" | "updatedAt"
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
  brokerStatus?: BrokerLifecycleStatus;
  brokerRequestedQty?: number;
  brokerFilledQty?: number;
  brokerEntryOrderCanceled?: boolean;
  brokerFillPrice?: number | null;
  brokerFilledAt?: string | null;
  brokerExitOrderId?: string;
  brokerExitStatus?: BrokerLifecycleStatus;
  brokerExitFilledQty?: number;
  brokerExitFillPrice?: number | null;
  brokerCloseOutcome?: "Win" | "Loss";
  brokerCloseNotes?: string;
  brokerClosing?: boolean;
  executionMode?: "PAPER" | "LIVE";
};

export type LedgerEntry = WatchlistEntry & {
  ledgerId: string;
  recordType: "Invalidated Setup" | "Expired Setup" | "Closed Trade" | "Canceled Order";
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
  brokerStatus?: BrokerLifecycleStatus;
  brokerExitOrderId?: string;
  brokerExitFillPrice?: number | null;
};

const KIND_WATCHLIST = "WATCHLIST";
export const KIND_PAPER_TRADE = "PAPER_TRADE";
const KIND_LEDGER = "LEDGER";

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

  return dedupeActiveWatchlist(rows.map((row) => normalizeStoredEntry(parsePayload<WatchlistEntry>(row.payloadJson))));
}

export async function getWatchlistEntry(id: string): Promise<WatchlistEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });

  if (!row || row.kind !== KIND_WATCHLIST) return null;

  return normalizeStoredEntry(parsePayload<WatchlistEntry>(row.payloadJson));
}

export async function listTradeEntries(): Promise<TradeEntry[]> {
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

  return rows.map((row) => ({
    ...normalizeTradeEntry(parsePayload<TradeEntry>(row.payloadJson)),
    brokerClosing: row.status === "Closing",
  }));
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

  return rows.map((row) => normalizeLedgerEntry(parsePayload<LedgerEntry>(row.payloadJson)));
}

export async function upsertWatchlistEntry(
  input: CreateWatchlistEntryInput
): Promise<{ entry: WatchlistEntry; created: boolean }> {
  const db = await getDb();
  const now = new Date().toISOString();
  const normalizedSymbol = input.symbol.toUpperCase();
  const [existing, ledgerEntries] = await Promise.all([
    db.tradeLifecycleEntry.findFirst({
      where: {
        kind: KIND_WATCHLIST,
        symbol: normalizedSymbol,
        status: "Watching",
      },
    }),
    listLedgerEntries(),
  ]);
  const created = !existing;
  const existingEntry = existing ? normalizeStoredEntry(parsePayload<WatchlistEntry>(existing.payloadJson)) : null;

  const entryPrice =
    input.entryPrice ??
    existingEntry?.entryPrice ??
    parseFirstPriceLevel(input.entryZone) ??
    parseFirstPriceLevel(input.entryTrigger) ??
    input.startPrice ??
    null;
  const stopLoss =
    input.stopLoss ??
    existingEntry?.stopLoss ??
    parseFirstPriceLevel(input.stopLossTrigger);
  const takeProfit =
    input.takeProfit ??
    existingEntry?.takeProfit ??
    parseFirstPriceLevel(input.takeProfitTrigger);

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

  const savedEntry: WatchlistEntry = existingEntry
    ? {
        ...existingEntry,
        ...input,
        symbol: existingEntry.symbol,
        id: existingEntry.id,
        traceId: existingEntry.traceId ?? input.traceId,
        entryPrice,
        stopLoss,
        takeProfit,
        riskRewardRatio: gate.calculated.riskRewardRatio,
        positionSize: gate.calculated.positionSize,
        maxDollarRisk: gate.calculated.maxDollarRisk,
        riskPerShare: gate.calculated.riskPerShare,
        gateStatus: gate.approved ? "APPROVED" : "REJECTED",
        gateReasons: gate.reasons,
        gateChecklist: gate.checklist,
        status: "Watching",
        createdAt: existingEntry.createdAt,
        updatedAt: now,
      }
    : {
        ...input,
        symbol: normalizedSymbol,
        status: "Watching",
        id: randomUUID(),
        entryPrice,
        stopLoss,
        takeProfit,
        riskRewardRatio: gate.calculated.riskRewardRatio,
        positionSize: gate.calculated.positionSize,
        maxDollarRisk: gate.calculated.maxDollarRisk,
        riskPerShare: gate.calculated.riskPerShare,
        gateStatus: gate.approved ? "APPROVED" : "REJECTED",
        gateReasons: gate.reasons,
        gateChecklist: gate.checklist,
        createdAt: now,
        updatedAt: now,
      };

  await db.tradeLifecycleEntry.upsert({
    where: { id: savedEntry.id },
    create: lifecycleRowInput(KIND_WATCHLIST, savedEntry),
    update: lifecycleRowUpdate(KIND_WATCHLIST, savedEntry),
  });

  return { entry: savedEntry, created };
}

export type PaperTradeTransitionInput = {
  entryPrice?: number | null;
  quantity?: number | null;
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
    input.quantity !== null &&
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
      riskRewardRatio: evaluation.calculated.riskRewardRatio,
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

  let previousEntry = normalizeStoredEntry(parsePayload<WatchlistEntry>(row.payloadJson));
  if (status === "Triggered") {
    const ledgerEntries = await listLedgerEntries();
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
      where: { id, kind: KIND_WATCHLIST, updatedAt: row.updatedAt },
    });
    if (removed.count !== 1) throw new Error("Watchlist entry changed during status transition.");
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
    },
  });

  return result.count > 0;
}

export async function deleteLedgerEntry(id: string): Promise<boolean> {
  const db = await getDb();
  const result = await db.tradeLifecycleEntry.deleteMany({
    where: {
      id,
      kind: KIND_LEDGER,
    },
  });

  return result.count > 0;
}

export async function clearLedgerEntries(): Promise<number> {
  const db = await getDb();
  const result = await db.tradeLifecycleEntry.deleteMany({
    where: {
      kind: KIND_LEDGER,
    },
  });

  return result.count;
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

  const storedEntry = normalizeStoredEntry(parsePayload<WatchlistEntry>(row.payloadJson));
  const ledgerEntries = await listLedgerEntries();
  const validated = validatePaperTradeTransition(storedEntry, input, ledgerEntries);
  if ("rejected" in validated) {
    return validated;
  }

  const previousEntry = validated.entry;
  const trade = buildTradeEntry(previousEntry, input);

  await db.$transaction(async (tx) => {
    const removed = await tx.tradeLifecycleEntry.deleteMany({
      where: { id, kind: KIND_WATCHLIST, updatedAt: row.updatedAt },
    });
    if (removed.count !== 1) throw new Error("Watchlist entry changed during paper trade transition.");
    await tx.tradeLifecycleEntry.create({ data: lifecycleRowInput(KIND_PAPER_TRADE, trade) });
  });

  return { entry: trade, previousEntry };
}

export async function markWatchlistEntryPendingConfirmation(
  id: string,
  input: {
    triggerPrice: number;
    triggerReason: string;
  }
): Promise<WatchlistEntry | null> {
  const db = await getDb();
  const [row, ledgerEntries] = await Promise.all([
    db.tradeLifecycleEntry.findUnique({ where: { id } }),
    listLedgerEntries(),
  ]);

  if (!row || row.kind !== KIND_WATCHLIST || row.status !== "Watching") return null;

  const current = normalizeStoredEntry(parsePayload<WatchlistEntry>(row.payloadJson));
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
  const now = new Date().toISOString();
  const nextEntry: WatchlistEntry = {
    ...current,
    status: "Triggered Review",
    entryPrice,
    currentPrice: entryPrice,
    stopLoss,
    takeProfit,
    riskRewardRatio: gate.calculated.riskRewardRatio,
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

  await db.tradeLifecycleEntry.update({
    where: { id },
    data: lifecycleRowUpdate(KIND_WATCHLIST, nextEntry),
  });

  return nextEntry;
}

export async function evaluateWatchlistRiskGate(
  id: string
): Promise<{ entry: WatchlistEntry; evaluation: TradeGateEvaluation } | null> {
  const db = await getDb();
  const [row, ledgerEntries] = await Promise.all([
    db.tradeLifecycleEntry.findUnique({ where: { id } }),
    listLedgerEntries(),
  ]);

  if (!row || row.kind !== KIND_WATCHLIST) return null;

  const current = normalizeStoredEntry(parsePayload<WatchlistEntry>(row.payloadJson));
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

  const now = new Date().toISOString();
  const nextEntry: WatchlistEntry = {
    ...current,
    entryPrice,
    stopLoss,
    takeProfit,
    riskRewardRatio: evaluation.calculated.riskRewardRatio,
    positionSize: evaluation.calculated.positionSize,
    maxDollarRisk: evaluation.calculated.maxDollarRisk,
    riskPerShare: evaluation.calculated.riskPerShare,
    gateStatus: evaluation.approved ? "APPROVED" : "REJECTED",
    gateReasons: evaluation.reasons,
    gateChecklist: evaluation.checklist,
    updatedAt: now,
  };

  await db.tradeLifecycleEntry.update({
    where: { id },
    data: lifecycleRowUpdate(KIND_WATCHLIST, nextEntry),
  });

  return { entry: nextEntry, evaluation };
}

export async function skipPendingWatchlistConfirmation(id: string): Promise<WatchlistEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_WATCHLIST || (row.status !== "Triggered Review" && row.status !== "Pending Confirmation")) return null;

  const current = normalizeStoredEntry(parsePayload<WatchlistEntry>(row.payloadJson));
  const nextEntry: WatchlistEntry = {
    ...current,
    status: "Watching",
    entryPrice: null,
    currentPrice: null,
    positionSize: null,
    gateStatus: undefined,
    gateReasons: [],
    triggerPrice: null,
    triggeredAt: undefined,
    triggerReason: undefined,
    triggerWarning: undefined,
    triggerWarningAt: undefined,
    updatedAt: new Date().toISOString(),
  };

  await db.tradeLifecycleEntry.update({
    where: { id },
    data: lifecycleRowUpdate(KIND_WATCHLIST, nextEntry),
  });

  return nextEntry;
}

export async function updatePaperTradeEntry(
  id: string,
  input: {
    currentPrice?: number | null;
    notes?: string;
    stopLoss?: number | null;
    takeProfit?: number | null;
  }
): Promise<TradeEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_PAPER_TRADE || row.status === "Closing") return null;

  const current = normalizeTradeEntry(parsePayload<TradeEntry>(row.payloadJson));
  const nextPrice = input.currentPrice ?? current.currentPrice ?? current.entryPrice;
  const stopLossHit = isStopLossHit(current, nextPrice);
  const now = new Date().toISOString();
  const nextTrade = withPaperTradeProfit({
    ...current,
    currentPrice: nextPrice,
    notes: input.notes ?? current.notes,
    stopLoss: input.stopLoss ?? current.stopLoss,
    takeProfit: input.takeProfit ?? current.takeProfit,
    stopLossHit: current.stopLossHit || stopLossHit,
    stopLossHitAt: current.stopLossHitAt ?? (stopLossHit ? now : undefined),
    updatedAt: now,
  });

  const changed = await db.tradeLifecycleEntry.updateMany({
    where: { id, kind: KIND_PAPER_TRADE, status: "Triggered", updatedAt: row.updatedAt },
    data: lifecycleRowUpdate(KIND_PAPER_TRADE, nextTrade),
  });
  if (changed.count !== 1) return null;

  return nextTrade;
}

export async function closeTradeEntry(
  id: string,
  outcome: "Win" | "Loss",
  input: { exitPrice?: number | null; notes?: string }
): Promise<LedgerEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({
    where: { id },
  });

  if (!row || row.kind !== KIND_PAPER_TRADE) return null;

  const trade = normalizeTradeEntry(parsePayload<TradeEntry>(row.payloadJson));
  if (trade.brokerOrderId && trade.brokerStatus !== "CLOSED") {
    throw new Error("Broker exit must be confirmed before moving the trade to the ledger.");
  }
  const exitPrice = input.exitPrice ?? trade.currentPrice ?? null;
  const profit = calculatePaperTradeProfit(trade, exitPrice);
  const closedAt = new Date().toISOString();

  const ledgerEntry: LedgerEntry = {
    ...trade,
    ledgerId: randomUUID(),
    recordType: "Closed Trade",
    exitDate: closedAt,
    closedAt,
    exitPrice,
    profitLoss: profit.profitLoss,
    pnl: profit.profitLoss,
    profitLossPercent: profit.profitLossPercent,
    outcome,
    lossReason: outcome === "Loss" ? buildLossReason(trade) : undefined,
    stopLossHit: trade.stopLossHit,
    timeInTrade: calculateTimeInTrade(trade.entryDate, closedAt),
    notes: input.notes ?? trade.notes,
    updatedAt: closedAt,
  };

  await db.$transaction(async (tx) => {
    const removed = await tx.tradeLifecycleEntry.deleteMany({
      where: { id, kind: KIND_PAPER_TRADE, updatedAt: row.updatedAt },
    });
    if (removed.count !== 1) throw new Error("Trade changed during ledger transition.");
    await tx.tradeLifecycleEntry.create({ data: lifecycleRowInput(KIND_LEDGER, ledgerEntry) });
  });

  return ledgerEntry;
}

export async function cancelUnfilledBrokerOrder(id: string): Promise<LedgerEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });
  if (!row || row.kind !== KIND_PAPER_TRADE) return null;
  const trade = normalizeTradeEntry(parsePayload<TradeEntry>(row.payloadJson));
  if (trade.brokerStatus !== "CANCELED" || (trade.brokerFilledQty ?? 0) > 0) {
    throw new Error("Only a confirmed unfilled canceled order can be archived.");
  }
  const now = new Date().toISOString();
  const ledgerEntry: LedgerEntry = {
    ...trade,
    ledgerId: randomUUID(),
    recordType: "Canceled Order",
    exitDate: now,
    closedAt: now,
    exitPrice: null,
    profitLoss: null,
    pnl: null,
    profitLossPercent: null,
    updatedAt: now,
  };
  await db.$transaction(async (tx) => {
    const removed = await tx.tradeLifecycleEntry.deleteMany({
      where: { id, kind: KIND_PAPER_TRADE, updatedAt: row.updatedAt },
    });
    if (removed.count !== 1) throw new Error("Order changed during cancellation transition.");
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
  const trade = {
    ...normalized,
    ...entry,
    status: "Triggered" as const,
    entryDate: entry.entryDate ?? normalized.updatedAt,
    entryPrice: typeof entry.entryPrice === "number" ? entry.entryPrice : normalized.startPrice,
    currentPrice: typeof entry.currentPrice === "number" ? entry.currentPrice : normalized.startPrice,
    quantity: typeof entry.quantity === "number" ? entry.quantity : 1,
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
  return {
    ...normalizeStoredEntry(entry),
    ...entry,
    ledgerId: entry.ledgerId ?? randomUUID(),
  };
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

function parsePayload<T>(payloadJson: string): T {
  return JSON.parse(payloadJson) as T;
}

function normalizeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function withPaperTradeProfit<T extends TradeEntry>(trade: T): T {
  const profit = calculatePaperTradeProfit(trade, trade.currentPrice);

  return {
    ...trade,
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

export function buildLossReason(trade: TradeEntry) {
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

export function parseFirstPriceLevel(value?: string): number | null {
  if (!value) return null;

  const matches = value.matchAll(/\$?\b\d+(?:,\d{3})*(?:\.\d+)?\b/g);

  for (const match of matches) {
    const raw = match[0];
    const nextCharacter = value[Number(match.index) + raw.length]?.toLowerCase();

    if (nextCharacter === "%" || nextCharacter === "r" || nextCharacter === "x") {
      continue;
    }

    const parsed = Number(raw.replace(/[$,]/g, ""));

    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}
