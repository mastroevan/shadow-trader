import { createHash, randomUUID } from "node:crypto";
import { AlpacaBrokerConnector } from "./alpaca";
import { CoinbaseBrokerConnector } from "./coinbase";
import {
  BrokerRejectionError,
  isSimulatedOrderId,
  isTerminalCanceledStatus,
  isTerminalRejectedStatus,
  type BrokerAccount,
  type BrokerChildOrder,
  type BrokerClosePositionOptions,
  type BrokerConnector,
  type BrokerExecutionMode,
  type BrokerExitAttemptRecord,
  type BrokerExitFillRecord,
  type BrokerLedgerOriginalSnapshot,
  type BrokerLifecycleStatus,
  type BrokerOrderRequest,
  type BrokerOrderResponse,
  type BrokerOrderSide,
  type BrokerPosition,
  type BrokerPostFinalizationEvent,
  type BrokerPostFinalizationOrderChange,
  type BrokerType,
} from "./types";
import {
  buildLossReason,
  calculatePaperTradeProfit,
  cancelUnfilledBrokerOrder,
  closeTradeEntry,
  watchlistRowEntry,
  requirePayload,
  KIND_PAPER_TRADE,
  listRecentClosedTradesForSymbol,
  WatchlistConflictError,
  withBrokerRiskReward,
  withPaperTradeProfit,
  type LedgerEntry,
  type TradeEntry,
  type WatchlistEntry,
} from "../watchlist";
import { evaluateTradeGate, parseDirection } from "../tradeGatekeeper";
import { getDb } from "../db";
import { resolveInstrument } from "../../utils/symbols";
import {
  alertBrokerOrderWithoutPersistence,
  alertBrokerReconciliationRequired,
  hasBrokerPersistenceAlertDestination,
} from "./persistenceAlert";

const KIND_WATCHLIST = "WATCHLIST";
const KIND_LEDGER = "LEDGER";
const ACTIVE_WATCHLIST_STATUSES = ["Watching", "Triggered Review", "Pending Confirmation"];
const QTY_EPSILON = 1e-8;
const OVERFILL_TOLERANCE = 1e-7;
const PRICE_EPSILON = 1e-6;

class SimulatedBrokerConnector implements BrokerConnector {
  getBrokerType(): BrokerType {
    return "SIMULATED";
  }

  getExecutionMode(): BrokerExecutionMode {
    return "PAPER";
  }

  isConfigured(): boolean {
    return false;
  }

  isSimulated(): boolean {
    return true;
  }

  async getAccount(): Promise<BrokerAccount> {
    return {
      broker: "SIMULATED",
      accountId: "sim-paper-01",
      status: "SIMULATED",
      currency: "USD",
      cash: 25000,
      portfolioValue: 25000,
      buyingPower: 25000,
      isLive: false,
      isConfigured: false,
      isSimulated: true,
    };
  }

  async getPositions(): Promise<BrokerPosition[]> {
    return [];
  }

  async submitOrder(request: BrokerOrderRequest): Promise<BrokerOrderResponse> {
    if (request.executionMode === "LIVE") {
      throw new BrokerRejectionError(
        "Execution mode mismatch: LIVE orders cannot be routed to the SIMULATED connector.",
        "EXECUTION_MODE_MISMATCH"
      );
    }
    const nowIso = new Date().toISOString();
    const orderId = `sim-${randomUUID().slice(0, 8)}`;
    return {
      broker: "SIMULATED",
      orderId,
      clientOrderId: request.clientOrderId || `cl-${orderId}`,
      symbol: request.symbol.trim().toUpperCase(),
      side: request.side,
      qty: request.qty,
      filledQty: request.qty,
      status: "FILLED",
      isCanceled: false,
      isRejected: false,
      fillPrice: request.limitPrice ?? null,
      submittedAt: nowIso,
      filledAt: nowIso,
      executionMode: "PAPER",
      simulated: true,
      raw: { simulated: true },
    };
  }

  async getOrder(orderId: string): Promise<BrokerOrderResponse | null> {
    return {
      broker: "SIMULATED",
      orderId,
      symbol: "SIMULATED",
      side: "BUY",
      qty: 1,
      filledQty: 1,
      status: "FILLED",
      isCanceled: false,
      isRejected: false,
      fillPrice: null,
      submittedAt: new Date().toISOString(),
      filledAt: new Date().toISOString(),
      executionMode: "PAPER",
      simulated: true,
    };
  }

  async cancelOrder(): Promise<boolean> {
    return true;
  }

  async closePosition(
    symbol: string,
    side: BrokerOrderSide,
    qty: number,
    referencePrice?: number,
    options?: BrokerClosePositionOptions
  ): Promise<BrokerOrderResponse | null> {
    if (options?.executionMode === "LIVE") {
      throw new BrokerRejectionError(
        "Execution mode mismatch: LIVE close orders cannot be routed to the SIMULATED connector.",
        "EXECUTION_MODE_MISMATCH"
      );
    }
    const nowIso = new Date().toISOString();
    return {
      broker: "SIMULATED",
      orderId: `sim-exit-${randomUUID().slice(0, 8)}`,
      clientOrderId: options?.clientOrderId,
      symbol: symbol.trim().toUpperCase(),
      side: side === "BUY" ? "SELL" : "BUY",
      qty,
      filledQty: qty,
      status: "FILLED",
      isCanceled: false,
      isRejected: false,
      fillPrice: referencePrice ?? null,
      submittedAt: nowIso,
      filledAt: nowIso,
      executionMode: "PAPER",
      simulated: true,
    };
  }
}

const alpacaConnector = new AlpacaBrokerConnector();
const coinbaseConnector = new CoinbaseBrokerConnector();
const simulatedConnector = new SimulatedBrokerConnector();

export function getBrokerConnector(brokerType: BrokerType): BrokerConnector {
  if (brokerType === "COINBASE") return coinbaseConnector;
  if (brokerType === "SIMULATED") return simulatedConnector;
  if (brokerType === "ALPACA") return alpacaConnector;
  throw new BrokerRejectionError(
    `Unsupported broker '${String(brokerType)}'. Expected ALPACA, COINBASE, or SIMULATED.`,
    "INVALID_BROKER"
  );
}

export function selectBrokerForSymbol(symbol: string): BrokerConnector {
  const clean = symbol.trim().toUpperCase();
  // Hyphenated single-letter equity share classes (BRK-B, BF-B) stay on Alpaca.
  if (/^[A-Z]{1,5}-[A-Z]$/.test(clean)) {
    return alpacaConnector;
  }
  const instrument = resolveInstrument({ symbol: clean });
  return instrument.assetClass === "crypto" ? coinbaseConnector : alpacaConnector;
}

export async function getBrokerStatus(): Promise<{
  alpaca: BrokerAccount;
  coinbase: BrokerAccount;
  defaultEquitiesBroker: BrokerType;
  defaultCryptoBroker: BrokerType;
  anyConfigured: boolean;
}> {
  const [alpacaAccount, coinbaseAccount] = await Promise.all([
    alpacaConnector.getAccount(),
    coinbaseConnector.getAccount(),
  ]);

  return {
    alpaca: alpacaAccount,
    coinbase: coinbaseAccount,
    defaultEquitiesBroker: "ALPACA",
    defaultCryptoBroker: "COINBASE",
    anyConfigured: alpacaAccount.isConfigured || coinbaseAccount.isConfigured,
  };
}

export type ExecuteBrokerTradeOptions = {
  // Required by HTTP callers. Internal service calls may supply their own options.
  confirmationId?: string;
  broker?: BrokerType;
  executionMode?: BrokerExecutionMode;
  quantity?: number;
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  notes?: string;
};

type PendingBrokerClaimMetadata = {
  brokerProvider?: BrokerType;
  brokerClientOrderId?: string;
  executionMode?: BrokerExecutionMode;
  brokerSimulated?: boolean;
  brokerSubmittedAt?: string;
  pendingOrderParams?: {
    quantity: number;
    entryPrice: number;
    stopLoss: number | null;
    takeProfit: number | null;
    notes?: string;
    previousStatus: WatchlistEntry["status"];
    previousPayloadJson: string;
  };
};

type ExecutionClaim = {
  entryId: string;
  previousStatus: WatchlistEntry["status"];
  previousPayloadJson: string;
  claimUpdatedAt: Date;
  clientOrderId: string;
};

type TradeProvenance = {
  id: string;
  brokerProvider?: BrokerType;
  brokerOrderId?: string;
  executionMode?: BrokerExecutionMode;
  brokerSimulated?: boolean;
};

function buildDeterministicClientOrderId(entryId: string, leg: "e" | `x${number}`): string {
  const cleanId = entryId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 32) || "trade";
  return `st-${cleanId}-${leg}`.slice(0, 48);
}

function isOrderEntryCanceled(order: BrokerOrderResponse): boolean {
  return (
    order.status === "CANCELED" ||
    order.isCanceled === true ||
    isTerminalCanceledStatus(order.rawStatus)
  );
}

function isOrderEntryRejected(order: BrokerOrderResponse): boolean {
  return (
    order.status === "REJECTED" ||
    order.isRejected === true ||
    isTerminalRejectedStatus(order.rawStatus)
  );
}

function extractRejectionReason(order: BrokerOrderResponse): string | undefined {
  if (typeof order.rejectionReason === "string" && order.rejectionReason.trim()) {
    return order.rejectionReason.trim();
  }
  if (isOrderEntryRejected(order)) {
    return String(order.rawStatus || order.status || "REJECTED");
  }
  return undefined;
}

function lifecycleStatus(order: BrokerOrderResponse): BrokerLifecycleStatus {
  if (isOrderEntryRejected(order) && order.filledQty <= 0) {
    return "REJECTED";
  }
  if (isOrderEntryCanceled(order) && order.filledQty <= 0) {
    return "CANCELED";
  }
  if (
    order.filledQty > 0 &&
    (order.status === "PARTIALLY_FILLED" ||
      (order.qty > 0 && order.filledQty + QTY_EPSILON < order.qty))
  ) {
    return "PARTIALLY_FILLED";
  }
  if (order.status === "FILLED" && order.filledQty > 0) return "FILLED";
  return "SUBMITTED";
}

function isOrderTerminated(order: BrokerOrderResponse): boolean {
  return isOrderEntryCanceled(order) || isOrderEntryRejected(order);
}

function isChildLegTerminal(leg: BrokerChildOrder): boolean {
  return (
    leg.status === "FILLED" ||
    leg.status === "CANCELED" ||
    leg.status === "REJECTED" ||
    leg.isCanceled === true ||
    leg.isRejected === true ||
    isTerminalCanceledStatus(leg.rawStatus) ||
    isTerminalRejectedStatus(leg.rawStatus)
  );
}

function extractOpenChildOrderIds(order: BrokerOrderResponse): string[] {
  const openIds = new Set<string>();
  if (Array.isArray(order.legs)) {
    for (const leg of order.legs) {
      if (leg.orderId && !isChildLegTerminal(leg)) {
        openIds.add(leg.orderId);
      }
    }
  }
  if (order.attachedOrderId) {
    const attachedInLegs = Array.isArray(order.legs)
      ? order.legs.find((leg) => leg.orderId === order.attachedOrderId)
      : undefined;
    if (!attachedInLegs) {
      openIds.add(order.attachedOrderId);
    }
  }
  return Array.from(openIds);
}

function mapChildRoleToExitSource(
  role?: BrokerChildOrder["role"]
): BrokerExitFillRecord["source"] {
  if (role === "stop_loss") return "stop_loss";
  if (role === "take_profit") return "take_profit";
  return "protective";
}

function normalizeExitFillsMap(
  raw?: Record<string, BrokerExitFillRecord>
): Record<string, BrokerExitFillRecord> {
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, BrokerExitFillRecord> = {};
  for (const [key, rec] of Object.entries(raw)) {
    if (!rec || typeof rec !== "object" || !rec.orderId) continue;
    const filledQty = Number(rec.filledQty);
    if (!Number.isFinite(filledQty) || filledQty <= 0) continue;
    result[key] = {
      orderId: rec.orderId,
      source: rec.source ?? "manual",
      filledQty,
      avgFillPrice:
        typeof rec.avgFillPrice === "number" && Number.isFinite(rec.avgFillPrice) && rec.avgFillPrice > 0
          ? rec.avgFillPrice
          : null,
      fees:
        typeof rec.fees === "number" && Number.isFinite(rec.fees) && rec.fees >= 0
          ? rec.fees
          : undefined,
      status: rec.status ?? "PARTIALLY_FILLED",
      isTerminal: rec.isTerminal === true,
      filledAt: rec.filledAt ?? null,
      ...(rec.evidenceUpdatedAt !== undefined ? { evidenceUpdatedAt: rec.evidenceUpdatedAt } : {}),
      ...(Array.isArray(rec.supersededPrices) && rec.supersededPrices.length > 0
        ? {
            supersededPrices: rec.supersededPrices.filter(
              (p): p is number => typeof p === "number" && Number.isFinite(p) && p > 0
            ),
          }
        : {}),
    };
  }
  return result;
}

function normalizeExitAttemptsMap(
  raw?: Record<string, BrokerExitAttemptRecord>
): Record<string, BrokerExitAttemptRecord> {
  if (!raw || typeof raw !== "object") return {};
  const result: Record<string, BrokerExitAttemptRecord> = {};
  for (const [key, rec] of Object.entries(raw)) {
    if (!rec || typeof rec !== "object" || !rec.clientOrderId) continue;
    const filledQty = Number(rec.filledQty);
    result[key] = {
      clientOrderId: rec.clientOrderId,
      ...(rec.orderId ? { orderId: rec.orderId } : {}),
      status: rec.status ?? "SUBMITTED",
      filledQty: Number.isFinite(filledQty) && filledQty >= 0 ? filledQty : 0,
      isTerminal: rec.isTerminal === true,
      updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
    };
  }
  return result;
}

type UpsertExitAttemptResult = {
  attempts: Record<string, BrokerExitAttemptRecord>;
  contradictionReason?: string;
};

function upsertExitAttemptRecord(
  attempts: Record<string, BrokerExitAttemptRecord>,
  record: {
    clientOrderId?: string;
    orderId?: string;
    status: BrokerLifecycleStatus;
    filledQty: number;
    isTerminal: boolean;
    updatedAt: string;
  }
): UpsertExitAttemptResult {
  if (!record.clientOrderId) return { attempts };
  const incomingQty = Number.isFinite(record.filledQty) && record.filledQty > 0 ? record.filledQty : 0;
  const existing = attempts[record.clientOrderId];

  if (!existing) {
    return {
      attempts: {
        ...attempts,
        [record.clientOrderId]: {
          clientOrderId: record.clientOrderId,
          ...(record.orderId ? { orderId: record.orderId } : {}),
          status: record.status,
          filledQty: incomingQty,
          isTerminal: record.isTerminal,
          updatedAt: record.updatedAt,
        },
      },
    };
  }

  let contradictionReason: string | undefined;
  const label = record.orderId || existing.orderId || record.clientOrderId;
  if (existing.isTerminal && incomingQty > existing.filledQty + QTY_EPSILON) {
    contradictionReason = `Contradictory terminal fill quantity for exit order ${label}: previously confirmed terminal ${existing.filledQty}, broker later reported ${incomingQty}.`;
  } else if (record.isTerminal && incomingQty < existing.filledQty - QTY_EPSILON) {
    contradictionReason = `Contradictory terminal fill quantity for exit order ${label}: previously confirmed ${existing.filledQty}, broker later reported terminal ${incomingQty}.`;
  }

  return {
    attempts: {
      ...attempts,
      [record.clientOrderId]: {
        clientOrderId: record.clientOrderId,
        orderId: record.orderId ?? existing.orderId,
        status: existing.isTerminal && !record.isTerminal ? existing.status : record.status,
        filledQty: Math.max(existing.filledQty, incomingQty),
        isTerminal: existing.isTerminal || record.isTerminal,
        updatedAt: record.updatedAt,
      },
    },
    ...(contradictionReason ? { contradictionReason } : {}),
  };
}

type UpsertExitFillResult = {
  fills: Record<string, BrokerExitFillRecord>;
  contradictionReason?: string;
  staleNeedsRefetch?: boolean;
};

type PostFinalizationPriceOptions = {
  allowAuthoritativePriceCorrection?: boolean;
  ledgerDriftedDuringFetch?: boolean;
  source?: "delayed_close_response" | "ledger_sync";
  revalidatedWithBroker?: boolean;
};

function parseTimestampMs(iso?: string | null): number | null {
  if (!iso || typeof iso !== "string") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function maxEvidenceTimestamp(
  existing?: string | null,
  incoming?: string | null
): string | null {
  const existingMs = parseTimestampMs(existing);
  const incomingMs = parseTimestampMs(incoming);
  if (incomingMs !== null && (existingMs === null || incomingMs > existingMs)) {
    return incoming ?? null;
  }
  return existing ?? incoming ?? null;
}

function appendSupersededPrice(existing: number[] | undefined, price: number): number[] {
  const list = Array.isArray(existing) ? existing.filter((p) => Number.isFinite(p) && p > 0) : [];
  if (list.some((p) => Math.abs(p - price) <= PRICE_EPSILON)) {
    return list;
  }
  return [...list, price];
}

type PriceResolution =
  | { action: "keep"; nextEvidenceUpdatedAt?: string | null }
  | {
      action: "update";
      nextPrice: number;
      nextEvidenceUpdatedAt: string | null;
      nextSupersededPrices: number[];
    }
  | { action: "stale_refetch" }
  | { action: "conflict"; reason: string };

function resolvePostFinalizationPriceUpdate(params: {
  orderLabel: string;
  existingPrice: number | null;
  incomingPrice: number | null;
  existingEvidenceTs?: string | null;
  incomingEvidenceTs?: string | null;
  existingSupersededPrices?: number[];
  existingIsTerminal: boolean;
  options?: PostFinalizationPriceOptions;
}): PriceResolution {
  const {
    orderLabel,
    existingPrice,
    incomingPrice,
    existingEvidenceTs,
    incomingEvidenceTs,
    existingSupersededPrices,
    existingIsTerminal,
    options,
  } = params;

  const existingMs = parseTimestampMs(existingEvidenceTs);
  const incomingMs = parseTimestampMs(incomingEvidenceTs);
  const newestTs = maxEvidenceTimestamp(existingEvidenceTs, incomingEvidenceTs);

  if (incomingPrice === null || !Number.isFinite(incomingPrice) || incomingPrice <= 0) {
    return { action: "keep", nextEvidenceUpdatedAt: existingEvidenceTs ?? null };
  }

  if (existingPrice === null) {
    return {
      action: "update",
      nextPrice: incomingPrice,
      nextEvidenceUpdatedAt: newestTs,
      nextSupersededPrices: existingSupersededPrices ?? [],
    };
  }

  if (Math.abs(incomingPrice - existingPrice) <= PRICE_EPSILON) {
    return { action: "keep", nextEvidenceUpdatedAt: newestTs };
  }

  // Conflicting positive price!
  if (!options?.allowAuthoritativePriceCorrection) {
    if (existingIsTerminal) {
      return {
        action: "conflict",
        reason: `Contradictory fill price for terminal ${orderLabel}: previously confirmed ${existingPrice}, broker later reported ${incomingPrice}.`,
      };
    }
    return {
      action: "update",
      nextPrice: incomingPrice,
      nextEvidenceUpdatedAt: newestTs,
      nextSupersededPrices: existingSupersededPrices ?? [],
    };
  }

  // Rule A: Authoritative broker timestamps on both records determine strict ordering.
  if (existingMs !== null && incomingMs !== null) {
    if (incomingMs < existingMs) {
      return { action: "keep", nextEvidenceUpdatedAt: existingEvidenceTs ?? null };
    }
    if (incomingMs > existingMs) {
      if (options.ledgerDriftedDuringFetch) {
        return { action: "stale_refetch" };
      }
      return {
        action: "update",
        nextPrice: incomingPrice,
        nextEvidenceUpdatedAt: incomingEvidenceTs ?? null,
        nextSupersededPrices: appendSupersededPrice(existingSupersededPrices, existingPrice),
      };
    }
  }

  // Rule B: Ledger changed during external broker retrieval -> refetch before overwriting price!
  if (options.ledgerDriftedDuringFetch) {
    return { action: "stale_refetch" };
  }

  // Rule C: Price reverts to a previously superseded price without a strictly newer broker timestamp.
  const isSuperseded = (existingSupersededPrices ?? []).some(
    (p) => Math.abs(p - incomingPrice) <= PRICE_EPSILON
  );
  if (isSuperseded) {
    if (options.source === "delayed_close_response" && !options.revalidatedWithBroker) {
      return { action: "keep", nextEvidenceUpdatedAt: existingEvidenceTs ?? null };
    }
    return {
      action: "conflict",
      reason: `Unorderable conflicting fill price for ${orderLabel}: persisted ${existingPrice}, broker reported previously superseded ${incomingPrice} without a newer authoritative timestamp.`,
    };
  }

  // Rule D: Unrevalidated delayed close response conflicting with an already-corrected price.
  if (
    options.source === "delayed_close_response" &&
    !options.revalidatedWithBroker &&
    (existingSupersededPrices?.length ?? 0) > 0
  ) {
    return {
      action: "conflict",
      reason: `Unorderable delayed fill price for ${orderLabel}: persisted ${existingPrice}, delayed close response reported ${incomingPrice} without broker confirmation.`,
    };
  }

  // Rule E: Legitimate fresh authoritative settlement-price correction.
  return {
    action: "update",
    nextPrice: incomingPrice,
    nextEvidenceUpdatedAt: newestTs,
    nextSupersededPrices: appendSupersededPrice(existingSupersededPrices, existingPrice),
  };
}

/**
 * Monotonically merges broker exit fill evidence keyed by unique orderId:
 * - Stale/out-of-order responses can NEVER reduce previously confirmed cumulative filledQty.
 * - Increasing cumulative fills without a valid updated avgFillPrice NEVER reuse an old partial average.
 * - Contradictory terminal fill regressions or unorderable/terminal price conflicts surface an explicit reconciliation alert.
 */
function upsertExitFillRecord(
  fills: Record<string, BrokerExitFillRecord>,
  record: BrokerExitFillRecord,
  options?: PostFinalizationPriceOptions
): UpsertExitFillResult {
  if (!record.orderId || !Number.isFinite(record.filledQty) || record.filledQty < 0) {
    return { fills };
  }

  const incomingQty = Math.max(0, record.filledQty);
  const existing = fills[record.orderId];

  if (incomingQty <= 0) {
    // Legitimate zero-fill order where no earlier positive fill exists.
    if (!existing) {
      return { fills };
    }
    // Previously confirmed positive fill exists, and broker now reports zero cumulative fills:
    // preserve confirmed positive fill and flag contradiction if broker reports a terminal status.
    if (record.isTerminal) {
      return {
        fills,
        contradictionReason: `Contradictory terminal fill quantity for exit order ${record.orderId}: previously confirmed ${existing.filledQty}, broker later reported terminal 0.`,
      };
    }
    return { fills };
  }

  const incomingPrice =
    record.avgFillPrice !== null &&
    Number.isFinite(record.avgFillPrice) &&
    record.avgFillPrice > 0
      ? record.avgFillPrice
      : null;
  const incomingFees =
    typeof record.fees === "number" && Number.isFinite(record.fees) && record.fees >= 0
      ? record.fees
      : undefined;

  if (!existing) {
    const initialEvidenceTs = record.evidenceUpdatedAt ?? record.filledAt ?? null;
    return {
      fills: {
        ...fills,
        [record.orderId]: {
          ...record,
          filledQty: incomingQty,
          avgFillPrice: incomingPrice,
          fees: incomingFees,
          ...(initialEvidenceTs ? { evidenceUpdatedAt: initialEvidenceTs } : {}),
        },
      },
    };
  }

  // 1. Stale or regressive cumulative fill quantity: NEVER reduce confirmed fills.
  if (incomingQty < existing.filledQty - QTY_EPSILON) {
    if (record.isTerminal) {
      return {
        fills,
        contradictionReason: `Contradictory terminal fill quantity for exit order ${record.orderId}: previously confirmed ${existing.filledQty}, broker later reported terminal ${incomingQty}.`,
      };
    }
    return { fills };
  }

  // 2. Strictly increasing cumulative fill quantity:
  // Always persist the higher positive fill evidence so exposure is never undercounted.
  // Do NOT reuse previous partial-fill avgFillPrice if incoming snapshot lacks an updated price.
  // If the order was ALREADY confirmed terminal at a lower quantity, flag an explicit contradiction.
  if (incomingQty > existing.filledQty + QTY_EPSILON) {
    const mergedFees =
      incomingFees !== undefined
        ? Math.max(existing.fees ?? 0, incomingFees)
        : existing.fees;
    const contradictionReason = existing.isTerminal
      ? `Contradictory terminal fill quantity for exit order ${record.orderId}: previously confirmed terminal ${existing.filledQty}, broker later reported ${incomingQty}.`
      : undefined;
    const mergedEvidenceTs = maxEvidenceTimestamp(
      existing.evidenceUpdatedAt ?? existing.filledAt,
      record.evidenceUpdatedAt ?? record.filledAt
    );
    return {
      fills: {
        ...fills,
        [record.orderId]: {
          ...record,
          filledQty: incomingQty,
          avgFillPrice: incomingPrice,
          fees: mergedFees,
          isTerminal: existing.isTerminal || record.isTerminal,
          filledAt: record.filledAt ?? existing.filledAt ?? null,
          ...(mergedEvidenceTs ? { evidenceUpdatedAt: mergedEvidenceTs } : {}),
        },
      },
      ...(contradictionReason ? { contradictionReason } : {}),
    };
  }

  // 3. Same cumulative fill quantity (within precision tolerance):
  // Preserve terminal states, max fees, adopt delayed fill prices, and flag contradictory terminal prices.
  const mergedFees =
    incomingFees !== undefined
      ? Math.max(existing.fees ?? 0, incomingFees)
      : existing.fees;
  const mergedTerminal = existing.isTerminal || record.isTerminal;
  const mergedStatus: BrokerLifecycleStatus =
    existing.status === "FILLED" || record.status === "FILLED"
      ? "FILLED"
      : existing.isTerminal
        ? existing.status
        : record.status;

  let mergedPrice = existing.avgFillPrice;
  let mergedEvidenceTs = existing.evidenceUpdatedAt ?? existing.filledAt ?? null;
  let mergedSupersededPrices = existing.supersededPrices;
  let contradictionReason: string | undefined;
  let staleNeedsRefetch = false;

  const priceRes = resolvePostFinalizationPriceUpdate({
    orderLabel: `exit order ${record.orderId}`,
    existingPrice: existing.avgFillPrice,
    incomingPrice,
    existingEvidenceTs: existing.evidenceUpdatedAt ?? existing.filledAt ?? null,
    incomingEvidenceTs: record.evidenceUpdatedAt ?? record.filledAt ?? null,
    existingSupersededPrices: existing.supersededPrices,
    existingIsTerminal: existing.isTerminal,
    options,
  });

  if (priceRes.action === "update") {
    mergedPrice = priceRes.nextPrice;
    mergedEvidenceTs = priceRes.nextEvidenceUpdatedAt;
    mergedSupersededPrices =
      priceRes.nextSupersededPrices.length > 0 ? priceRes.nextSupersededPrices : undefined;
  } else if (priceRes.action === "keep") {
    if (priceRes.nextEvidenceUpdatedAt !== undefined) {
      mergedEvidenceTs = priceRes.nextEvidenceUpdatedAt;
    }
  } else if (priceRes.action === "stale_refetch") {
    staleNeedsRefetch = true;
  } else if (priceRes.action === "conflict") {
    contradictionReason = priceRes.reason;
  }

  return {
    fills: {
      ...fills,
      [record.orderId]: {
        ...existing,
        source: existing.source !== "protective" ? existing.source : record.source,
        filledQty: Math.max(existing.filledQty, incomingQty),
        avgFillPrice: mergedPrice,
        fees: mergedFees,
        status: mergedStatus,
        isTerminal: mergedTerminal,
        filledAt: record.filledAt ?? existing.filledAt ?? null,
        ...(mergedEvidenceTs ? { evidenceUpdatedAt: mergedEvidenceTs } : {}),
        ...(mergedSupersededPrices && mergedSupersededPrices.length > 0
          ? { supersededPrices: mergedSupersededPrices }
          : {}),
      },
    },
    ...(contradictionReason ? { contradictionReason } : {}),
    ...(staleNeedsRefetch ? { staleNeedsRefetch: true } : {}),
  };
}

function reconcileChildLegFills(
  existingFills: Record<string, BrokerExitFillRecord>,
  legs?: BrokerChildOrder[],
  options?: PostFinalizationPriceOptions
): {
  fills: Record<string, BrokerExitFillRecord>;
  contradictions: string[];
  contradictionByOrderId: Map<string, string>;
  staleNeedsRefetch: boolean;
} {
  if (!Array.isArray(legs) || legs.length === 0) {
    return {
      fills: existingFills,
      contradictions: [],
      contradictionByOrderId: new Map(),
      staleNeedsRefetch: false,
    };
  }
  let next = existingFills;
  const contradictions: string[] = [];
  const contradictionByOrderId = new Map<string, string>();
  let staleNeedsRefetch = false;
  for (const leg of legs) {
    if (!leg.orderId || !Number.isFinite(leg.filledQty) || leg.filledQty < 0) continue;
    const terminal = isChildLegTerminal(leg);
    const status: BrokerLifecycleStatus =
      leg.status === "FILLED"
        ? "FILLED"
        : leg.status === "REJECTED" || leg.isRejected
          ? "REJECTED"
          : leg.status === "CANCELED" || leg.isCanceled
            ? leg.filledQty > 0
              ? "PARTIALLY_FILLED"
              : "CANCELED"
            : "PARTIALLY_FILLED";
    const merged = upsertExitFillRecord(
      next,
      {
        orderId: leg.orderId,
        source: mapChildRoleToExitSource(leg.role),
        filledQty: leg.filledQty,
        avgFillPrice: leg.fillPrice,
        fees: leg.fees,
        status,
        isTerminal: terminal,
        filledAt: leg.filledAt,
        evidenceUpdatedAt: leg.updatedAt ?? leg.filledAt ?? null,
      },
      options
    );
    next = merged.fills;
    if (merged.staleNeedsRefetch) {
      staleNeedsRefetch = true;
    }
    if (merged.contradictionReason) {
      contradictions.push(merged.contradictionReason);
      contradictionByOrderId.set(leg.orderId, merged.contradictionReason);
    }
  }
  return { fills: next, contradictions, contradictionByOrderId, staleNeedsRefetch };
}

type ExitAggregation = {
  exitFills: Record<string, BrokerExitFillRecord>;
  totalExitedQty: number;
  totalExitNotional: number;
  blendedExitPrice: number | null;
  remainingQty: number;
  overfillQty: number;
  isOverfilled: boolean;
  entryFees: number;
  exitFees: number;
  totalFees: number;
  partialRealizedPnl: number | null;
  hasStopLossFill: boolean;
  hasConfirmedEntryPrice: boolean;
  hasOpenOrUnresolvedProtectiveOrders: boolean;
  hasActiveOrUncertainManualExit: boolean;
  primaryExitOrderId: string | undefined;
  isFullyExited: boolean;
};

function aggregateExitFills(
  trade: TradeEntry,
  fillsInput: Record<string, BrokerExitFillRecord>,
  options?: { uncertainExitPending?: boolean }
): ExitAggregation {
  const exitFills = normalizeExitFillsMap(fillsInput);
  const records = Object.values(exitFills);
  const filledEntryQty = Math.max(0, trade.brokerFilledQty ?? 0);
  const entryFees =
    typeof trade.brokerEntryFees === "number" &&
    Number.isFinite(trade.brokerEntryFees) &&
    trade.brokerEntryFees >= 0
      ? trade.brokerEntryFees
      : 0;

  let totalExitedQty = 0;
  let totalExitNotional = 0;
  let exitFees = 0;
  let allPricesConfirmed = true;
  let hasStopLossFill = false;
  let primaryExitOrderId: string | undefined = trade.brokerExitOrderId;

  if (records.length > 0) {
    for (const rec of records) {
      totalExitedQty += rec.filledQty;
      if (rec.avgFillPrice !== null && rec.avgFillPrice > 0) {
        totalExitNotional += rec.filledQty * rec.avgFillPrice;
      } else {
        allPricesConfirmed = false;
      }
      if (typeof rec.fees === "number" && Number.isFinite(rec.fees) && rec.fees >= 0) {
        exitFees += rec.fees;
      }
      if (rec.source === "stop_loss") {
        hasStopLossFill = true;
      }
      primaryExitOrderId = rec.orderId;
    }
  } else if ((trade.brokerCumulativeExitQty ?? 0) > 0) {
    // Legacy compatibility for rows saved prior to per-order brokerExitFills tracking.
    totalExitedQty = Math.max(0, trade.brokerCumulativeExitQty ?? 0);
    totalExitNotional = Math.max(0, trade.brokerCumulativeExitNotional ?? 0);
    allPricesConfirmed = totalExitNotional > 0;
  }

  totalExitedQty = Number(totalExitedQty.toFixed(8));
  const blendedExitPrice =
    totalExitedQty > 0 && allPricesConfirmed && totalExitNotional > 0
      ? totalExitNotional / totalExitedQty
      : null;

  const overfillQty =
    filledEntryQty > 0 && totalExitedQty > filledEntryQty + OVERFILL_TOLERANCE
      ? Number((totalExitedQty - filledEntryQty).toFixed(8))
      : 0;
  const isOverfilled = overfillQty > 0;
  const remainingQty = isOverfilled
    ? 0
    : Math.max(0, Number((filledEntryQty - totalExitedQty).toFixed(8)));
  const totalFees = Number((entryFees + exitFees).toFixed(8));

  const hasConfirmedEntryPrice =
    typeof trade.brokerFillPrice === "number" &&
    Number.isFinite(trade.brokerFillPrice) &&
    trade.brokerFillPrice > 0 &&
    typeof trade.entryPrice === "number" &&
    Number.isFinite(trade.entryPrice) &&
    trade.entryPrice > 0;

  const hasOpenOrUnresolvedProtectiveOrders =
    (Array.isArray(trade.brokerChildOrderIds) && trade.brokerChildOrderIds.length > 0) ||
    (Array.isArray(trade.brokerUnresolvedChildOrderIds) &&
      trade.brokerUnresolvedChildOrderIds.length > 0);

  const activeManualExitRecord = trade.brokerExitOrderId
    ? exitFills[trade.brokerExitOrderId]
    : undefined;
  const manualExitIsTerminal =
    !trade.brokerExitOrderId ||
    trade.brokerExitStatus === "FILLED" ||
    trade.brokerExitStatus === "CANCELED" ||
    trade.brokerExitStatus === "REJECTED" ||
    activeManualExitRecord?.isTerminal === true;
  const hasNonTerminalExitAttempt = Object.values(
    normalizeExitAttemptsMap(trade.brokerExitAttempts)
  ).some((attempt) => !attempt.isTerminal);
  const hasUncertainManualExit =
    options?.uncertainExitPending === true ||
    hasNonTerminalExitAttempt ||
    (trade.brokerClosing === true &&
      !trade.brokerExitOrderId &&
      Boolean(trade.brokerExitClientOrderId));
  const hasActiveOrUncertainManualExit = !manualExitIsTerminal || hasUncertainManualExit;

  let partialRealizedPnl: number | null = null;
  if (
    totalExitedQty > 0 &&
    !isOverfilled &&
    blendedExitPrice !== null &&
    hasConfirmedEntryPrice
  ) {
    const dir = parseDirection(trade.direction) === "short" ? -1 : 1;
    const slippage = typeof trade.slippage === "number" && Number.isFinite(trade.slippage) ? trade.slippage : 0;
    partialRealizedPnl =
      (blendedExitPrice - (trade.entryPrice as number)) * totalExitedQty * dir - totalFees - slippage;
  }

  const entryClosedForAdditionalFills =
    trade.brokerStatus === "FILLED" ||
    trade.brokerEntryOrderCanceled === true ||
    trade.brokerEntryOrderRejected === true;
  const isFullyExited =
    filledEntryQty > 0 &&
    entryClosedForAdditionalFills &&
    !hasOpenOrUnresolvedProtectiveOrders &&
    !hasActiveOrUncertainManualExit &&
    !isOverfilled &&
    remainingQty <= QTY_EPSILON &&
    hasConfirmedEntryPrice &&
    blendedExitPrice !== null &&
    blendedExitPrice > 0;

  return {
    exitFills,
    totalExitedQty,
    totalExitNotional,
    blendedExitPrice,
    remainingQty,
    overfillQty,
    isOverfilled,
    entryFees,
    exitFees,
    totalFees,
    partialRealizedPnl,
    hasStopLossFill,
    hasConfirmedEntryPrice,
    hasOpenOrUnresolvedProtectiveOrders,
    hasActiveOrUncertainManualExit,
    primaryExitOrderId,
    isFullyExited,
  };
}

function determineOrderSimulatedFlag(
  order: BrokerOrderResponse,
  broker: BrokerConnector
): boolean | undefined {
  if (
    order.simulated === true ||
    isSimulatedOrderId(order.orderId) ||
    broker.getBrokerType() === "SIMULATED"
  ) {
    return true;
  }
  if (order.simulated === false || !broker.isSimulated()) {
    return false;
  }
  return undefined;
}

function isTradeSimulatedProvenance(trade: TradeProvenance): boolean {
  return (
    trade.brokerSimulated === true ||
    trade.brokerProvider === "SIMULATED" ||
    Boolean(trade.brokerOrderId && isSimulatedOrderId(trade.brokerOrderId))
  );
}

/**
 * Enforces execution mode and simulation provenance across EVERY broker lifecycle operation
 * (submission recovery, sync, cancellation, and close) BEFORE any external side effect occurs.
 */
function resolveTradeConnector(trade: TradeProvenance): {
  broker: BrokerConnector;
  isTradeSimulated: boolean;
} {
  if (!trade.brokerProvider) {
    throw new BrokerRejectionError(
      `Trade ${trade.id} is missing brokerProvider metadata.`,
      "INVALID_BROKER"
    );
  }

  const connector = getBrokerConnector(trade.brokerProvider);
  const tradeSimulated = isTradeSimulatedProvenance(trade);
  const connectorMode = connector.getExecutionMode();

  if (tradeSimulated && trade.executionMode === "LIVE") {
    throw new BrokerRejectionError(
      `Execution mode mismatch: simulated trade ${trade.brokerOrderId ?? trade.id} cannot execute in LIVE mode.`,
      "EXECUTION_MODE_MISMATCH"
    );
  }

  if (trade.executionMode && trade.executionMode !== connectorMode) {
    throw new BrokerRejectionError(
      `Execution mode mismatch: trade ${trade.brokerOrderId ?? trade.id} was opened in '${trade.executionMode}' mode, but ${connector.getBrokerType()} connector is currently in '${connectorMode}' mode.`,
      "EXECUTION_MODE_MISMATCH"
    );
  }

  if (tradeSimulated && trade.brokerProvider !== "SIMULATED" && !connector.isSimulated()) {
    throw new BrokerRejectionError(
      `Simulation provenance mismatch: simulated trade ${trade.brokerOrderId ?? trade.id} cannot run against a configured ${connector.getBrokerType()} connector.`,
      "SIMULATION_PROVENANCE_MISMATCH"
    );
  }

  if (trade.brokerSimulated === false && connector.isSimulated()) {
    throw new BrokerRejectionError(
      `Broker credentials or live mode are missing for ${connector.getBrokerType()}; refusing to simulate real broker trade ${trade.brokerOrderId ?? trade.id}.`,
      "BROKER_NOT_CONFIGURED"
    );
  }

  return { broker: connector, isTradeSimulated: tradeSimulated };
}

function buildPersistedBrokerTrade(
  previousEntry: WatchlistEntry,
  broker: BrokerConnector,
  order: BrokerOrderResponse,
  evaluation: ReturnType<typeof evaluateTradeGate> | null,
  stopLoss: number | undefined,
  takeProfit: number | undefined,
  notes: string | undefined,
  clientOrderId: string
): TradeEntry {
  const nowIso = new Date().toISOString();
  const brokerStatus = lifecycleStatus(order);
  const filledQty = Math.max(0, order.filledQty);
  const fillPrice = filledQty > 0 ? order.fillPrice : null;
  const childOrderIds = extractOpenChildOrderIds(order);
  const entryFees =
    typeof order.fees === "number" && Number.isFinite(order.fees) && order.fees >= 0
      ? order.fees
      : 0;
  const exitFillMerge = reconcileChildLegFills({}, order.legs);
  const exitFills = exitFillMerge.fills;
  const simulatedFlag = determineOrderSimulatedFlag(order, broker);
  const entryRejected = isOrderEntryRejected(order);
  const rejectionReason = extractRejectionReason(order);

  const baseTrade: TradeEntry = {
    ...previousEntry,
    status: "Triggered",
    gateStatus: "APPROVED",
    gateReasons: [],
    ...(evaluation ? { gateChecklist: evaluation.checklist } : {}),
    entryDate: filledQty > 0 ? order.filledAt : null,
    entryPrice: fillPrice,
    currentPrice: fillPrice,
    currentProfitLoss: filledQty > 0 ? 0 : null,
    currentProfitLossPercent: filledQty > 0 ? 0 : null,
    quantity: filledQty,
    stopLoss: stopLoss ?? previousEntry.stopLoss ?? null,
    takeProfit: takeProfit ?? previousEntry.takeProfit ?? null,
    fees: entryFees,
    slippage: 0,
    stopLossHit: false,
    notes:
      notes ||
      `Executed via ${broker.getBrokerType()} (${order.executionMode} - Order ID: ${order.orderId})`,
    triggeredAt: nowIso,
    triggerPrice: fillPrice,
    triggerReason: `Broker ${broker.getBrokerType()} order ${brokerStatus.toLowerCase()}`,
    updatedAt: nowIso,
    brokerProvider: broker.getBrokerType(),
    brokerOrderId: order.orderId,
    brokerClientOrderId: order.clientOrderId || clientOrderId,
    ...(simulatedFlag !== undefined ? { brokerSimulated: simulatedFlag } : {}),
    brokerSubmittedAt: order.submittedAt || nowIso,
    executionMode: order.executionMode,
    brokerStatus,
    brokerRequestedQty: order.qty,
    brokerFilledQty: filledQty,
    brokerEntryOrderCanceled: isOrderEntryCanceled(order),
    ...(entryRejected ? { brokerEntryOrderRejected: true } : {}),
    ...(rejectionReason ? { brokerRejectionReason: rejectionReason } : {}),
    brokerEntryFees: entryFees,
    brokerFilledAt: filledQty > 0 ? order.filledAt : null,
    brokerFillPrice: fillPrice,
    ...(maxEvidenceTimestamp(null, order.updatedAt ?? order.filledAt)
      ? { brokerEntryEvidenceUpdatedAt: maxEvidenceTimestamp(null, order.updatedAt ?? order.filledAt) }
      : {}),
    ...(childOrderIds.length > 0 ? { brokerChildOrderIds: childOrderIds } : {}),
    ...(Object.keys(exitFills).length > 0 ? { brokerExitFills: exitFills } : {}),
  };

  const agg = aggregateExitFills(baseTrade, exitFills);
  return withPaperTradeProfit({
    ...baseTrade,
    fees: agg.totalFees,
    stopLossHit: baseTrade.stopLossHit || agg.hasStopLossFill,
    brokerCumulativeExitQty: agg.totalExitedQty > 0 ? agg.totalExitedQty : undefined,
    brokerCumulativeExitNotional: agg.totalExitNotional > 0 ? agg.totalExitNotional : undefined,
    brokerRemainingQty: agg.remainingQty,
    ...(agg.overfillQty > 0 ? { brokerOverfillQty: agg.overfillQty } : {}),
    brokerPartialRealizedPnl: agg.partialRealizedPnl,
  });
}

function assertRequestedExecutionMode(
  requestedMode: BrokerExecutionMode,
  broker: BrokerConnector
): void {
  const connectorMode = broker.getExecutionMode();
  if (requestedMode !== connectorMode) {
    throw new BrokerRejectionError(
      `Execution mode mismatch: requested '${requestedMode}' does not match ${broker.getBrokerType()} connector mode '${connectorMode}'.`,
      "EXECUTION_MODE_MISMATCH"
    );
  }
}

async function rollbackWatchlistClaim(claim: ExecutionClaim): Promise<void> {
  const db = await getDb();
  const restoredAt = new Date(Math.max(Date.now(), claim.claimUpdatedAt.getTime() + 1));
  await db.tradeLifecycleEntry.updateMany({
    where: {
      id: claim.entryId,
      kind: KIND_WATCHLIST,
      status: "Executing",
      updatedAt: claim.claimUpdatedAt,
    },
    data: {
      status: claim.previousStatus,
      payloadJson: claim.previousPayloadJson,
      updatedAt: restoredAt,
    },
  });
}

async function rollbackClosingClaim(
  tradeId: string,
  expectedUpdatedAt: Date,
  previousPayloadJson: string
): Promise<void> {
  const db = await getDb();
  const restoredAt = new Date(Math.max(Date.now(), expectedUpdatedAt.getTime() + 1));
  await db.tradeLifecycleEntry.updateMany({
    where: {
      id: tradeId,
      kind: KIND_PAPER_TRADE,
      status: "Closing",
      updatedAt: expectedUpdatedAt,
    },
    data: {
      status: "Triggered",
      payloadJson: previousPayloadJson,
      updatedAt: restoredAt,
    },
  });
}

async function readBrokerSetup(id: string) {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });
  if (!row || row.kind !== KIND_WATCHLIST) return null;
  if (!ACTIVE_WATCHLIST_STATUSES.includes(row.status)) {
    throw new WatchlistConflictError("Broker execution is already in progress or pending reconciliation for this setup.");
  }
  return row;
}

async function evaluateBrokerSetup(previousEntry: WatchlistEntry, options: ExecuteBrokerTradeOptions) {
  if (previousEntry.proofKind) {
    throw new WatchlistConflictError("Proof and demo setups cannot submit broker orders.", "PROOF_PAPER_ONLY");
  }
  const entryPrice =
    options.entryPrice ??
    previousEntry.entryPrice ??
    previousEntry.triggerPrice ??
    previousEntry.startPrice ??
    null;
  const stopLoss = options.stopLoss ?? previousEntry.stopLoss ?? undefined;
  const takeProfit = options.takeProfit ?? previousEntry.takeProfit ?? undefined;

  // Evaluate risk gate before executing order with broker. Closed trades are
  // included so the post-loss cooldown applies here as it does for paper trades.
  const evaluation = evaluateTradeGate({
    confidenceScore: previousEntry.confidenceScore,
    volumeConfirmation: previousEntry.volumeConfirmation,
    volumeRatio: previousEntry.volumeRatio,
    trendStrength: previousEntry.trendStrength,
    entryPrice,
    stopLoss,
    takeProfit,
    direction: previousEntry.direction,
    symbol: previousEntry.symbol,
    closedTrades: process.env.DATABASE_URL
      ? await listRecentClosedTradesForSymbol(previousEntry.symbol)
      : [],
  });

  return { entryPrice, stopLoss, takeProfit, evaluation };
}

function buildBrokerPreview(entry: WatchlistEntry, setup: Awaited<ReturnType<typeof evaluateBrokerSetup>>) {
  const connector = selectBrokerForSymbol(entry.symbol);
  if (connector.getExecutionMode() === "LIVE" && connector.isSimulated()) {
    throw new WatchlistConflictError("Live broker credentials are unavailable. Check the connector settings.");
  }
  const direction = parseDirection(entry.direction);
  const terms = {
    id: entry.id,
    version: entry.updatedAt,
    symbol: entry.symbol,
    broker: connector.getBrokerType(),
    executionMode: connector.getExecutionMode(),
    isSimulated: connector.isSimulated(),
    side: direction === "short" ? "SELL" : direction === "long" ? "BUY" : null,
    entryPrice: setup.entryPrice,
    stopLoss: setup.stopLoss,
    takeProfit: setup.takeProfit,
    riskRewardRatio: setup.evaluation.calculated.riskRewardRatio,
    maxQuantity: setup.evaluation.calculated.positionSize,
  };
  return { ...terms, confirmationId: createHash("sha256").update(JSON.stringify(terms)).digest("hex") };
}

export async function previewBrokerTrade(id: string) {
  const row = await readBrokerSetup(id);
  if (!row) return null;
  const entry = watchlistRowEntry(row);
  const setup = await evaluateBrokerSetup(entry, {});
  if (!setup.evaluation.approved) {
    return { rejected: true as const, reasons: setup.evaluation.reasons };
  }
  return buildBrokerPreview(entry, setup);
}

export async function executeBrokerTrade(
  watchlistEntryOrId: string | WatchlistEntry,
  options: ExecuteBrokerTradeOptions = {}
): Promise<
  | { entry: TradeEntry; order: BrokerOrderResponse }
  | { rejected: true; reasons: string[]; checklist?: unknown }
  | null
> {
  let previousEntry: WatchlistEntry | null = null;
  let dbRowUpdatedAt: Date | null = null;
  let dbRowStatus: string | null = null;
  let dbRowPayloadJson: string | null = null;

  if (typeof watchlistEntryOrId === "object" && watchlistEntryOrId !== null) {
    previousEntry = watchlistEntryOrId;
  } else {
    const row = await readBrokerSetup(watchlistEntryOrId);
    if (!row) return null;
    dbRowUpdatedAt = row.updatedAt;
    dbRowStatus = row.status;
    dbRowPayloadJson = row.payloadJson;
    previousEntry = watchlistRowEntry(row);
  }

  if (!previousEntry) {
    return null;
  }

  const setup = await evaluateBrokerSetup(previousEntry, options);
  const { entryPrice, stopLoss, takeProfit, evaluation } = setup;
  if (options.confirmationId !== undefined) {
    const preview = buildBrokerPreview(previousEntry, setup);
    if (!options.confirmationId || options.confirmationId !== preview.confirmationId ||
        options.executionMode !== preview.executionMode || options.quantity === undefined) {
      throw new WatchlistConflictError("Order details changed or confirmation is missing. Review the current order and confirm again.");
    }
  }

  if (!evaluation.approved) {
    return {
      rejected: true,
      reasons: evaluation.reasons,
      checklist: evaluation.checklist,
    };
  }

  const requestedQuantity = options.quantity;
  if (
    requestedQuantity !== undefined &&
    (!Number.isFinite(requestedQuantity) ||
      requestedQuantity <= 0 ||
      requestedQuantity > evaluation.calculated.positionSize)
  ) {
    return {
      rejected: true,
      reasons: [
        `Requested quantity must be greater than zero and no more than the risk-sized maximum of ${evaluation.calculated.positionSize} units.`,
      ],
      checklist: evaluation.checklist,
    };
  }

  const broker = options.broker
    ? getBrokerConnector(options.broker)
    : selectBrokerForSymbol(previousEntry.symbol);

  const requestedMode: BrokerExecutionMode = options.executionMode ?? "PAPER";
  assertRequestedExecutionMode(requestedMode, broker);

  const requiresRealBrokerGuards = !broker.isSimulated();
  if (!process.env.DATABASE_URL && requiresRealBrokerGuards) {
    throw new Error("DATABASE_URL is required before submitting broker orders.");
  }
  if (requiresRealBrokerGuards && !hasBrokerPersistenceAlertDestination()) {
    throw new Error(
      "A broker persistence alert webhook or SMS destination is required before submitting broker orders."
    );
  }

  const parsedDirection = parseDirection(previousEntry.direction);
  if (!parsedDirection) {
    return {
      rejected: true,
      reasons: ["Direction must be bullish/long or bearish/short (not neutral)"],
      checklist: evaluation.checklist,
    };
  }

  const side: BrokerOrderSide = parsedDirection === "short" ? "SELL" : "BUY";
  const qty = options.quantity ?? evaluation.calculated.positionSize;
  const referencePrice = entryPrice as number;
  const clientOrderId = buildDeterministicClientOrderId(previousEntry.id, "e");
  let submittedAtIso = new Date().toISOString();

  // Atomically claim the watchlist entry BEFORE calling the broker so concurrent
  // requests cannot submit duplicate orders or overwrite each other's records.
  let claim: ExecutionClaim | null = null;
  if (process.env.DATABASE_URL) {
    const db = await getDb();
    if (!dbRowUpdatedAt) {
      const existing = await db.tradeLifecycleEntry.findUnique({ where: { id: previousEntry.id } });
      if (existing && existing.kind === KIND_WATCHLIST) {
        if (existing.status === "Executing") {
          throw new WatchlistConflictError(
            "Broker execution is already in progress or pending reconciliation for this setup."
          );
        }
        requirePayload<WatchlistEntry>(existing, "WATCHLIST");
        dbRowUpdatedAt = existing.updatedAt;
        dbRowStatus = existing.status;
        dbRowPayloadJson = existing.payloadJson;
      }
    }

    if (dbRowUpdatedAt && dbRowStatus && dbRowPayloadJson) {
      const claimDate = new Date(Math.max(Date.now(), dbRowUpdatedAt.getTime() + 1));
      submittedAtIso = claimDate.toISOString();
      const claimPayload: WatchlistEntry & PendingBrokerClaimMetadata = {
        ...previousEntry,
        brokerProvider: broker.getBrokerType(),
        brokerClientOrderId: clientOrderId,
        executionMode: requestedMode,
        ...(broker.isSimulated() ? {} : { brokerSimulated: false }),
        brokerSubmittedAt: submittedAtIso,
        pendingOrderParams: {
          quantity: qty,
          entryPrice: referencePrice,
          stopLoss: stopLoss ?? null,
          takeProfit: takeProfit ?? null,
          notes: options.notes,
          previousStatus: previousEntry.status,
          previousPayloadJson: dbRowPayloadJson,
        },
        updatedAt: submittedAtIso,
      };
      const claimed = await db.tradeLifecycleEntry.updateMany({
        where: {
          id: previousEntry.id,
          kind: KIND_WATCHLIST,
          status: { in: ACTIVE_WATCHLIST_STATUSES },
          updatedAt: dbRowUpdatedAt,
          payloadJson: dbRowPayloadJson,
        },
        data: {
          status: "Executing",
          payloadJson: JSON.stringify(claimPayload),
          updatedAt: claimDate,
        },
      });
      if (claimed.count !== 1) {
        throw new WatchlistConflictError(
          "Broker execution is already in progress or the watchlist setup changed."
        );
      }
      claim = {
        entryId: previousEntry.id,
        previousStatus: previousEntry.status,
        previousPayloadJson: dbRowPayloadJson,
        claimUpdatedAt: claimDate,
        clientOrderId,
      };
    }
  }

  let order: BrokerOrderResponse;
  try {
    order = await broker.submitOrder({
      symbol: previousEntry.symbol,
      side,
      qty,
      type: "MARKET",
      limitPrice: referencePrice,
      stopLoss,
      takeProfit,
      executionMode: requestedMode,
      clientOrderId,
    });
  } catch (err) {
    if (err instanceof BrokerRejectionError) {
      // Confirmed broker rejection prior to order acceptance — safe to release claim.
      if (claim) {
        await rollbackWatchlistClaim(claim).catch((rollbackErr) => {
          console.error("Failed to release watchlist claim after broker rejection:", rollbackErr);
        });
      }
      throw err;
    }

    // Ambiguous failure (timeout, network error, HTTP 5xx): check once by deterministic
    // client_order_id if supported. If still unknown (including 404/absent lookup), keep the
    // DB claim locked in "Executing" so retries cannot submit a duplicate order until reconciled.
    if (broker.getOrderByClientOrderId) {
      try {
        const recovered = await broker.getOrderByClientOrderId(clientOrderId, {
          symbol: previousEntry.symbol,
          submittedAfter: submittedAtIso,
        });
        if (recovered && recovered.orderId) {
          order = recovered;
        } else {
          throw err;
        }
      } catch (lookupErr) {
        if (lookupErr === err) {
          throw new Error(
            `Broker submission status is uncertain (${err instanceof Error ? err.message : "network error"}). Reconcile via sync before retrying.`
          );
        }
        throw new Error(
          `Broker submission status is uncertain and lookup failed (${err instanceof Error ? err.message : "network error"}). Reconcile via sync before retrying.`
        );
      }
    } else {
      throw new Error(
        `Broker submission status is uncertain (${err instanceof Error ? err.message : "network error"}). Reconcile before retrying.`
      );
    }
  }

  const brokerStatus = lifecycleStatus(order);
  if (brokerStatus === "REJECTED" || brokerStatus === "CANCELED") {
    // Check whether a concurrent reconciliation already persisted positive fills for this order
    // before rolling back or discarding this terminal zero-fill response.
    if (process.env.DATABASE_URL && order.orderId) {
      const db = await getDb();
      const currentRow = await db.tradeLifecycleEntry.findUnique({ where: { id: previousEntry.id } });
      if (currentRow && currentRow.kind === KIND_PAPER_TRADE) {
        const existingTrade = requirePayload<TradeEntry>(currentRow, "PAPER_TRADE");
        if (
          existingTrade.brokerOrderId === order.orderId &&
          (existingTrade.brokerFilledQty ?? 0) > 0
        ) {
          const contradiction = `Contradictory terminal fill quantity for entry order ${order.orderId}: previously confirmed ${existingTrade.brokerFilledQty}, broker later reported terminal 0.`;
          const reason = [existingTrade.brokerReconciliationReason, contradiction]
            .filter(Boolean)
            .join(" | ");
          const flagged = await saveBrokerPayload(
            {
              ...existingTrade,
              brokerReconciliationRequired: true,
              brokerReconciliationReason: reason,
            },
            currentRow.updatedAt,
            currentRow.status
          );
          await alertBrokerReconciliationRequired({
            tradeId: previousEntry.id,
            broker: broker.getBrokerType(),
            executionMode: flagged.executionMode,
            symbol: flagged.symbol,
            reason,
            orderIds: [order.orderId],
          });
          return { entry: flagged, order };
        }
      }
    }

    if (claim) {
      await rollbackWatchlistClaim(claim).catch((rollbackErr) => {
        console.error("Failed to release watchlist claim after rejected/canceled order:", rollbackErr);
      });
    }
    const reason = extractRejectionReason(order);
    throw new BrokerRejectionError(
      `Broker did not accept order ${order.orderId} (${reason || order.status}).`,
      "BROKER_ORDER_REJECTED"
    );
  }

  const persistedTrade = buildPersistedBrokerTrade(
    previousEntry,
    broker,
    order,
    evaluation,
    stopLoss,
    takeProfit,
    options.notes,
    clientOrderId
  );

  if (process.env.DATABASE_URL) {
    let entryReconciledConcurrently: TradeEntry | null = null;
    let entryConcurrentContradiction: string | undefined;
    try {
      const db = await getDb();
      const nowDate = new Date(persistedTrade.updatedAt);
      let claimAlreadyMovedToPaperTrade = false;

      if (claim) {
        const currentRow = await db.tradeLifecycleEntry.findUnique({
          where: { id: previousEntry.id },
        });
        if (currentRow && currentRow.kind === KIND_PAPER_TRADE) {
          const existingTrade = requirePayload<TradeEntry>(currentRow, "PAPER_TRADE");
          if (existingTrade.brokerOrderId === order.orderId) {
            claimAlreadyMovedToPaperTrade = true;
            const prevQty = Math.max(0, existingTrade.brokerFilledQty ?? 0);
            const incomingQty = Math.max(0, order.filledQty);
            const prevTerminal =
              existingTrade.brokerStatus === "FILLED" ||
              existingTrade.brokerEntryOrderCanceled === true ||
              existingTrade.brokerEntryOrderRejected === true;
            const incomingPrice =
              incomingQty > 0 &&
              typeof order.fillPrice === "number" &&
              Number.isFinite(order.fillPrice) &&
              order.fillPrice > 0
                ? order.fillPrice
                : null;
            const incomingFees =
              typeof order.fees === "number" && Number.isFinite(order.fees) && order.fees >= 0
                ? order.fees
                : undefined;

            let nextQty = prevQty;
            let nextPrice = existingTrade.brokerFillPrice ?? null;
            let nextStatus = existingTrade.brokerStatus ?? brokerStatus;
            const nextFees =
              incomingFees !== undefined
                ? Math.max(existingTrade.brokerEntryFees ?? 0, incomingFees)
                : existingTrade.brokerEntryFees ?? 0;

            if (incomingQty > prevQty + QTY_EPSILON) {
              nextQty = incomingQty;
              nextPrice = incomingPrice;
              nextStatus = brokerStatus;
              if (prevTerminal) {
                entryConcurrentContradiction = `Contradictory terminal fill quantity for entry order ${order.orderId}: previously confirmed terminal ${prevQty}, broker later reported ${incomingQty}.`;
              }
            } else if (incomingQty < prevQty - QTY_EPSILON) {
              if (isOrderTerminated(order) || order.status === "FILLED") {
                entryConcurrentContradiction = `Contradictory terminal fill quantity for entry order ${order.orderId}: previously confirmed ${prevQty}, broker later reported terminal ${incomingQty}.`;
              }
            } else if (nextPrice === null && incomingPrice !== null) {
              nextPrice = incomingPrice;
            } else if (
              nextPrice !== null &&
              incomingPrice !== null &&
              Math.abs(incomingPrice - nextPrice) > PRICE_EPSILON &&
              prevTerminal
            ) {
              entryConcurrentContradiction = `Contradictory fill price for terminal entry order ${order.orderId}: previously confirmed ${nextPrice}, broker later reported ${incomingPrice}.`;
            }

            const mergedChild = reconcileChildLegFills(
              normalizeExitFillsMap(existingTrade.brokerExitFills),
              order.legs
            );
            if (mergedChild.contradictions.length > 0) {
              entryConcurrentContradiction = [
                entryConcurrentContradiction,
                ...mergedChild.contradictions,
              ]
                .filter(Boolean)
                .join(" | ");
            }
            const nextReconcileRequired =
              existingTrade.brokerReconciliationRequired === true ||
              Boolean(entryConcurrentContradiction);
            const nextReconcileReason = entryConcurrentContradiction
              ? [existingTrade.brokerReconciliationReason, entryConcurrentContradiction]
                  .filter(Boolean)
                  .join(" | ")
              : existingTrade.brokerReconciliationReason;
            const mergedBase: TradeEntry = {
              ...existingTrade,
              brokerStatus: nextStatus,
              brokerFilledQty: nextQty,
              quantity: nextQty,
              brokerFillPrice: nextPrice,
              entryPrice: nextPrice,
              currentPrice: existingTrade.currentPrice ?? nextPrice,
              brokerEntryFees: nextFees,
              brokerEntryOrderCanceled:
                Boolean(existingTrade.brokerEntryOrderCanceled) || isOrderEntryCanceled(order),
              brokerEntryOrderRejected:
                Boolean(existingTrade.brokerEntryOrderRejected) || isOrderEntryRejected(order),
              brokerExitFills:
                Object.keys(mergedChild.fills).length > 0 ? mergedChild.fills : undefined,
              ...(nextReconcileRequired ? { brokerReconciliationRequired: true } : {}),
              ...(nextReconcileReason ? { brokerReconciliationReason: nextReconcileReason } : {}),
            };
            const mergedAgg = aggregateExitFills(mergedBase, mergedChild.fills);
            entryReconciledConcurrently = await saveBrokerPayload(
              withPaperTradeProfit({
                ...mergedBase,
                fees: mergedAgg.totalFees,
                brokerCumulativeExitQty:
                  mergedAgg.totalExitedQty > 0 ? mergedAgg.totalExitedQty : undefined,
                brokerCumulativeExitNotional:
                  mergedAgg.totalExitNotional > 0 ? mergedAgg.totalExitNotional : undefined,
                brokerRemainingQty: mergedAgg.remainingQty,
                brokerOverfillQty: mergedAgg.overfillQty > 0 ? mergedAgg.overfillQty : undefined,
                brokerPartialRealizedPnl: mergedAgg.partialRealizedPnl,
              }),
              currentRow.updatedAt,
              currentRow.status
            );
          }
        }
      }

      if (!claimAlreadyMovedToPaperTrade) {
        await db.$transaction(async (tx) => {
          if (claim) {
            const removed = await tx.tradeLifecycleEntry.deleteMany({
              where: {
                id: previousEntry.id,
                kind: KIND_WATCHLIST,
                status: "Executing",
                updatedAt: claim.claimUpdatedAt,
              },
            });
            if (removed.count !== 1) {
              throw new Error("Watchlist execution claim was lost before saving broker trade.");
            }
          } else {
            await tx.tradeLifecycleEntry.deleteMany({
              where: { id: previousEntry.id, kind: KIND_WATCHLIST },
            });
          }
          await tx.tradeLifecycleEntry.create({
            data: {
              id: previousEntry.id,
              kind: KIND_PAPER_TRADE,
              symbol: previousEntry.symbol,
              status: "Triggered",
              ledgerId: null,
              payloadJson: JSON.stringify(persistedTrade),
              createdAt: new Date(previousEntry.createdAt),
              updatedAt: nowDate,
            },
          });
        });
      }
    } catch (err) {
      // The broker order already exists, so losing track of it silently is the
      // worst outcome. Surface the order id and trigger critical persistence alert.
      console.error(
        `Broker order ${order.orderId} (${broker.getBrokerType()}) was placed but could not be saved:`,
        err
      );
      await alertBrokerOrderWithoutPersistence(order);
      throw new Error(
        `Order ${order.orderId} was placed with ${broker.getBrokerType()} but could not be saved. Reconcile it in the broker dashboard.`
      );
    }

    if (entryReconciledConcurrently) {
      if (entryConcurrentContradiction) {
        await alertBrokerReconciliationRequired({
          tradeId: previousEntry.id,
          broker: broker.getBrokerType(),
          executionMode: entryReconciledConcurrently.executionMode,
          symbol: entryReconciledConcurrently.symbol,
          reason: entryConcurrentContradiction,
          orderIds: [order.orderId],
        });
      }
      return { entry: entryReconciledConcurrently, order };
    }
  }

  return { entry: persistedTrade, order };
}

async function saveBrokerPayload(
  entry: TradeEntry,
  rowUpdatedAt: Date,
  rowStatus: string,
  nextStatus = rowStatus
): Promise<TradeEntry> {
  const db = await getDb();
  const updatedAt = new Date(Math.max(Date.now(), rowUpdatedAt.getTime() + 1));
  const next: TradeEntry = {
    ...entry,
    brokerClosing: nextStatus === "Closing" ? true : undefined,
    updatedAt: updatedAt.toISOString(),
  };
  const changed = await db.tradeLifecycleEntry.updateMany({
    where: {
      id: entry.id,
      kind: KIND_PAPER_TRADE,
      status: rowStatus,
      updatedAt: rowUpdatedAt,
    },
    data: { payloadJson: JSON.stringify(next), status: nextStatus, updatedAt },
  });
  if (changed.count !== 1) {
    throw new Error("Broker trade changed during reconciliation; sync again.");
  }
  return next;
}

async function reconcileExecutingWatchlistRow(
  row: { id: string; payloadJson: string; createdAt: Date; updatedAt: Date }
): Promise<TradeEntry | WatchlistEntry | null> {
  const db = await getDb();
  const pending = requirePayload<WatchlistEntry & PendingBrokerClaimMetadata>(row, "WATCHLIST");
  const previousJson = pending.pendingOrderParams?.previousPayloadJson;
  const originalEntry = previousJson === undefined
    ? pending
    : requirePayload<WatchlistEntry>({ id: row.id, payloadJson: previousJson }, "WATCHLIST");
  if (!pending.brokerProvider || !pending.brokerClientOrderId) {
    return null;
  }

  const { broker } = resolveTradeConnector({
    id: row.id,
    brokerProvider: pending.brokerProvider,
    executionMode: pending.executionMode,
    brokerSimulated: pending.brokerSimulated,
  });

  if (!broker.getOrderByClientOrderId) {
    throw new Error(
      `Broker ${pending.brokerProvider} does not support client order lookup; reconcile ${pending.brokerClientOrderId} manually.`
    );
  }

  const order = await broker.getOrderByClientOrderId(pending.brokerClientOrderId, {
    symbol: pending.symbol,
    submittedAfter: pending.brokerSubmittedAt,
  });

  // Never assume an absent lookup response means the broker rejected or never received
  // the order (indexing lag / eventual consistency). Keep "Executing" locked until
  // authoritative broker state is confirmed.
  if (!order || !order.orderId) {
    throw new Error(
      `Broker has not confirmed entry order ${pending.brokerClientOrderId} yet; setup remains locked in Executing state pending authoritative reconciliation.`
    );
  }

  const status = lifecycleStatus(order);
  if (status === "REJECTED" || status === "CANCELED") {
    // Authoritative broker confirmation that the order never filled — safe to unlock setup.
    const restoredAt = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
    const restoredStatus = pending.pendingOrderParams?.previousStatus ?? "Watching";
    const restoredEntry: WatchlistEntry = {
      ...originalEntry,
      status: restoredStatus,
      updatedAt: restoredAt.toISOString(),
    };
    const changed = await db.tradeLifecycleEntry.updateMany({
      where: { id: row.id, kind: KIND_WATCHLIST, status: "Executing", updatedAt: row.updatedAt },
      data: {
        status: restoredStatus,
        payloadJson: JSON.stringify(restoredEntry),
        updatedAt: restoredAt,
      },
    });
    return changed.count === 1 ? restoredEntry : null;
  }

  const recoveredTrade = buildPersistedBrokerTrade(
    originalEntry,
    broker,
    order,
    null,
    pending.pendingOrderParams?.stopLoss ?? pending.stopLoss ?? undefined,
    pending.pendingOrderParams?.takeProfit ?? pending.takeProfit ?? undefined,
    pending.pendingOrderParams?.notes ??
      `Recovered broker order ${order.orderId} (${order.executionMode})`,
    pending.brokerClientOrderId
  );

  try {
    await db.$transaction(async (tx) => {
      const removed = await tx.tradeLifecycleEntry.deleteMany({
        where: { id: row.id, kind: KIND_WATCHLIST, status: "Executing", updatedAt: row.updatedAt },
      });
      if (removed.count !== 1) {
        throw new Error("Executing setup changed during reconciliation.");
      }
      await tx.tradeLifecycleEntry.create({
        data: {
          id: row.id,
          kind: KIND_PAPER_TRADE,
          symbol: pending.symbol,
          status: "Triggered",
          ledgerId: null,
          payloadJson: JSON.stringify(recoveredTrade),
          createdAt: row.createdAt,
          updatedAt: new Date(recoveredTrade.updatedAt),
        },
      });
    });
  } catch (persistErr) {
    await alertBrokerOrderWithoutPersistence(order);
    throw persistErr;
  }

  return recoveredTrade;
}

function buildFinalExitNotes(
  trade: TradeEntry,
  exitFills: Record<string, BrokerExitFillRecord>
): string | undefined {
  const protectiveParts = Object.values(exitFills)
    .filter((rec) => rec.source !== "manual")
    .map((rec) =>
      rec.source === "stop_loss"
        ? `Closed automatically by broker stop-loss order ${rec.orderId}`
        : rec.source === "take_profit"
          ? `Closed automatically by broker take-profit order ${rec.orderId}`
          : `Closed automatically by broker protective order ${rec.orderId}`
    );
  const parts = [trade.brokerCloseNotes, ...protectiveParts].filter(Boolean);
  if (parts.length === 0) return trade.notes;
  return [trade.notes, ...parts].filter(Boolean).join(" | ");
}

type PostFinalizationOrderEvidence = {
  order: BrokerOrderResponse;
  clientOrderId?: string;
  source: "manual" | "take_profit" | "stop_loss" | "protective";
};

type PostFinalizationResult = {
  ledger: LedgerEntry;
  changed: boolean;
  discrepancyReasons: string[];
  newDiscrepancyKeys: string[];
  hasNewDiscrepancy: boolean;
  staleNeedsRefetch?: boolean;
};

function approxEqualNumber(a: number | null | undefined, b: number | null | undefined, eps = 1e-8): boolean {
  if (a === undefined || a === null) return b === undefined || b === null;
  if (b === undefined || b === null) return false;
  return Math.abs(a - b) <= eps;
}

function exitFillsEqual(
  a: Record<string, BrokerExitFillRecord>,
  b: Record<string, BrokerExitFillRecord>
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (key !== keysB[i]) return false;
    const left = a[key];
    const right = b[key];
    if (
      left.source !== right.source ||
      left.status !== right.status ||
      left.isTerminal !== right.isTerminal ||
      !approxEqualNumber(left.filledQty, right.filledQty, QTY_EPSILON) ||
      !approxEqualNumber(left.avgFillPrice, right.avgFillPrice, PRICE_EPSILON) ||
      !approxEqualNumber(left.fees ?? 0, right.fees ?? 0, 1e-8)
    ) {
      return false;
    }
  }
  return true;
}

function exitFillsTimestampsEqual(
  a: Record<string, BrokerExitFillRecord>,
  b: Record<string, BrokerExitFillRecord>
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (key !== keysB[i]) return false;
    const leftMs = parseTimestampMs(a[key].evidenceUpdatedAt ?? a[key].filledAt);
    const rightMs = parseTimestampMs(b[key].evidenceUpdatedAt ?? b[key].filledAt);
    if (leftMs !== rightMs) return false;
  }
  return true;
}

function exitAttemptsEqual(
  a: Record<string, BrokerExitAttemptRecord>,
  b: Record<string, BrokerExitAttemptRecord>
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i];
    if (key !== keysB[i]) return false;
    const left = a[key];
    const right = b[key];
    if (
      left.orderId !== right.orderId ||
      left.status !== right.status ||
      left.isTerminal !== right.isTerminal ||
      !approxEqualNumber(left.filledQty, right.filledQty, QTY_EPSILON)
    ) {
      return false;
    }
  }
  return true;
}

function buildOriginalLedgerSnapshot(
  ledger: LedgerEntry,
  fills: Record<string, BrokerExitFillRecord>
): BrokerLedgerOriginalSnapshot {
  return {
    finalizedAt: ledger.closedAt ?? ledger.exitDate ?? ledger.updatedAt,
    quantity: ledger.quantity ?? null,
    entryPrice: ledger.entryPrice ?? null,
    exitPrice: ledger.exitPrice ?? null,
    fees: ledger.fees ?? 0,
    profitLoss: ledger.profitLoss ?? null,
    profitLossPercent: ledger.profitLossPercent ?? null,
    outcome: ledger.outcome,
    brokerCumulativeExitQty: ledger.brokerCumulativeExitQty,
    brokerExitFills:
      Object.keys(fills).length > 0
        ? (JSON.parse(JSON.stringify(fills)) as Record<string, BrokerExitFillRecord>)
        : undefined,
  };
}

/**
 * Durably reconciles authoritative broker evidence arriving AFTER a trade has finalized to LEDGER.
 * - Uses optimistic concurrency (`updatedAt`) with retries so concurrent post-finalization updates never lose evidence.
 * - Preserves `brokerOriginalLedgerSnapshot` and appends auditable `brokerPostFinalizationHistory` events.
 * - Applies non-conflicting late authoritative fee & fill-price corrections cleanly without false alerts.
 * - Persists contradictory fills/overfills atomically, marks `brokerReconciliationRequired: true` &
 *   `brokerReconciliationStatus: "DISPUTED"`, clears untrustworthy realized P&L/outcome, and deduplicates alerts.
 * - NEVER submits corrective broker orders or reopens `PAPER_TRADE` exposure.
 */
async function reconcilePostFinalizationLedger(
  tradeId: string,
  source: "delayed_close_response" | "ledger_sync",
  evidence: PostFinalizationOrderEvidence[],
  entryOrder?: BrokerOrderResponse | null,
  options?: {
    requireMatchingOrderId?: string;
    requireMatchingClientOrderId?: string;
    observedLedgerUpdatedAt?: Date;
    revalidatedWithBroker?: boolean;
    maxRetries?: number;
  }
): Promise<PostFinalizationResult> {
  const db = await getDb();
  const maxRetries = options?.maxRetries ?? 6;

  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
    if (!row || row.kind !== KIND_LEDGER) {
      throw new Error("Broker close claim was lost.");
    }

    const ledgerDriftedDuringFetch =
      options?.observedLedgerUpdatedAt !== undefined &&
      row.updatedAt.getTime() !== options.observedLedgerUpdatedAt.getTime();

    const ledger = requirePayload<LedgerEntry>(row, "LEDGER");
    const initialFills = normalizeExitFillsMap(ledger.brokerExitFills);
    if (
      Object.keys(initialFills).length === 0 &&
      ledger.brokerExitOrderId &&
      (ledger.brokerCumulativeExitQty ?? ledger.quantity ?? 0) > 0
    ) {
      initialFills[ledger.brokerExitOrderId] = {
        orderId: ledger.brokerExitOrderId,
        source: "manual",
        filledQty: ledger.brokerCumulativeExitQty ?? ledger.quantity ?? 0,
        avgFillPrice: ledger.brokerExitFillPrice ?? ledger.exitPrice ?? null,
        fees: Math.max(0, (ledger.fees ?? 0) - (ledger.brokerEntryFees ?? 0)),
        status: "FILLED",
        isTerminal: true,
        filledAt: ledger.exitDate ?? ledger.closedAt ?? null,
      };
    }
    const initialAttempts = normalizeExitAttemptsMap(ledger.brokerExitAttempts);

    if (options?.requireMatchingOrderId || options?.requireMatchingClientOrderId) {
      const reqOrderId = options.requireMatchingOrderId;
      const reqClientId = options.requireMatchingClientOrderId;
      const hasMatchingOrder =
        (Boolean(reqOrderId) &&
          (ledger.brokerExitOrderId === reqOrderId ||
            Boolean(initialFills[reqOrderId!]) ||
            Object.values(initialAttempts).some((item) => item.orderId === reqOrderId))) ||
        (Boolean(reqClientId) && Boolean(initialAttempts[reqClientId!]));
      if (!hasMatchingOrder) {
        throw new Error("Broker close claim was lost.");
      }
    }

    const wasDisputed =
      ledger.brokerReconciliationRequired === true ||
      ledger.brokerReconciliationStatus === "DISPUTED";
    const originalSnapshot =
      ledger.brokerOriginalLedgerSnapshot ?? buildOriginalLedgerSnapshot(ledger, initialFills);
    const existingAlertKeys = new Set<string>(
      Array.isArray(ledger.brokerAlertedDiscrepancyKeys) ? ledger.brokerAlertedDiscrepancyKeys : []
    );
    const existingReasons = (ledger.brokerReconciliationReason ?? "")
      .split(" | ")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const r of existingReasons) {
      existingAlertKeys.add(r);
    }

    let nextFills: Record<string, BrokerExitFillRecord> = { ...initialFills };
    let nextAttempts: Record<string, BrokerExitAttemptRecord> = { ...initialAttempts };
    const discrepancyReasons: string[] = [];
    const contradictionByOrderId = new Map<string, string>();
    const clientIdByOrderId = new Map<string, string>();
    for (const att of Object.values(initialAttempts)) {
      if (att.orderId && att.clientOrderId) {
        clientIdByOrderId.set(att.orderId, att.clientOrderId);
      }
    }

    const priceOptions: PostFinalizationPriceOptions = {
      allowAuthoritativePriceCorrection: !wasDisputed,
      ledgerDriftedDuringFetch,
      source,
      revalidatedWithBroker: options?.revalidatedWithBroker,
    };

    const prevEntryQty = Math.max(0, ledger.brokerFilledQty ?? ledger.quantity ?? 0);
    const prevEntryFees =
      typeof ledger.brokerEntryFees === "number" &&
      Number.isFinite(ledger.brokerEntryFees) &&
      ledger.brokerEntryFees >= 0
        ? ledger.brokerEntryFees
        : 0;
    let nextEntryFees = prevEntryFees;
    const prevEntryPrice =
      typeof ledger.brokerFillPrice === "number" &&
      Number.isFinite(ledger.brokerFillPrice) &&
      ledger.brokerFillPrice > 0
        ? ledger.brokerFillPrice
        : typeof ledger.entryPrice === "number" &&
            Number.isFinite(ledger.entryPrice) &&
            ledger.entryPrice > 0
          ? ledger.entryPrice
          : null;
    let nextEntryPrice = prevEntryPrice;
    const prevEntryEvidenceTs = ledger.brokerEntryEvidenceUpdatedAt ?? ledger.brokerFilledAt ?? null;
    let nextEntryEvidenceTs = prevEntryEvidenceTs;
    let nextEntrySupersededPrices = Array.isArray(ledger.brokerEntrySupersededPrices)
      ? ledger.brokerEntrySupersededPrices.filter((p) => Number.isFinite(p) && p > 0)
      : [];
    let entryContradictionReason: string | undefined;
    let entryIncomingQty = prevEntryQty;
    let staleNeedsRefetch = false;

    // 1. Reconcile authoritative entry order evidence if provided (e.g. ledger_sync)
    if (entryOrder && entryOrder.orderId === ledger.brokerOrderId) {
      const incomingEntryQty = Math.max(0, entryOrder.filledQty);
      entryIncomingQty = incomingEntryQty;
      let entryQtyConflict = false;
      if (Math.abs(incomingEntryQty - prevEntryQty) > QTY_EPSILON) {
        entryQtyConflict = true;
        entryContradictionReason = `Contradictory post-finalization entry quantity for order ${entryOrder.orderId}: finalized at ${prevEntryQty}, broker later reported ${incomingEntryQty}.`;
        discrepancyReasons.push(entryContradictionReason);
      }
      if (
        typeof entryOrder.fees === "number" &&
        Number.isFinite(entryOrder.fees) &&
        entryOrder.fees > nextEntryFees + 1e-8
      ) {
        nextEntryFees = entryOrder.fees;
      }
      if (!entryQtyConflict) {
        const entryPriceRes = resolvePostFinalizationPriceUpdate({
          orderLabel: `entry order ${entryOrder.orderId}`,
          existingPrice: prevEntryPrice,
          incomingPrice:
            typeof entryOrder.fillPrice === "number" &&
            Number.isFinite(entryOrder.fillPrice) &&
            entryOrder.fillPrice > 0
              ? entryOrder.fillPrice
              : null,
          existingEvidenceTs: nextEntryEvidenceTs,
          incomingEvidenceTs: entryOrder.updatedAt ?? entryOrder.filledAt ?? null,
          existingSupersededPrices: nextEntrySupersededPrices,
          existingIsTerminal: true,
          options: priceOptions,
        });
        if (entryPriceRes.action === "update") {
          nextEntryPrice = entryPriceRes.nextPrice;
          nextEntryEvidenceTs = entryPriceRes.nextEvidenceUpdatedAt;
          nextEntrySupersededPrices = entryPriceRes.nextSupersededPrices;
        } else if (entryPriceRes.action === "keep") {
          if (entryPriceRes.nextEvidenceUpdatedAt !== undefined) {
            nextEntryEvidenceTs = entryPriceRes.nextEvidenceUpdatedAt;
          }
        } else if (entryPriceRes.action === "stale_refetch") {
          staleNeedsRefetch = true;
        } else if (entryPriceRes.action === "conflict") {
          entryContradictionReason = entryPriceRes.reason;
          discrepancyReasons.push(entryPriceRes.reason);
        }
      }
      if (Array.isArray(entryOrder.legs) && entryOrder.legs.length > 0) {
        const legMerge = reconcileChildLegFills(nextFills, entryOrder.legs, priceOptions);
        nextFills = legMerge.fills;
        if (legMerge.staleNeedsRefetch) {
          staleNeedsRefetch = true;
        }
        discrepancyReasons.push(...legMerge.contradictions);
        for (const [oid, reason] of legMerge.contradictionByOrderId.entries()) {
          contradictionByOrderId.set(oid, reason);
        }
      }
    }

    // 2. Reconcile all incoming exit order snapshots monotonically
    const nowIso = new Date().toISOString();
    for (const item of evidence) {
      const ord = item.order;
      if (!ord?.orderId) continue;
      const exitStatus = lifecycleStatus(ord);
      const exitIsTerminal = isOrderTerminated(ord) || ord.status === "FILLED";

      const fillMerge = upsertExitFillRecord(
        nextFills,
        {
          orderId: ord.orderId,
          source: item.source,
          filledQty: ord.filledQty,
          avgFillPrice: ord.fillPrice,
          fees: ord.fees,
          status: exitStatus,
          isTerminal: exitIsTerminal,
          filledAt: ord.filledAt,
          evidenceUpdatedAt: ord.updatedAt ?? ord.filledAt ?? null,
        },
        priceOptions
      );
      nextFills = fillMerge.fills;
      if (fillMerge.staleNeedsRefetch) {
        staleNeedsRefetch = true;
      }
      if (fillMerge.contradictionReason) {
        discrepancyReasons.push(fillMerge.contradictionReason);
        contradictionByOrderId.set(ord.orderId, fillMerge.contradictionReason);
      }

      const matchedClientId =
        item.clientOrderId ??
        ord.clientOrderId ??
        Object.values(nextAttempts).find((a) => a.orderId === ord.orderId)?.clientOrderId;
      if (matchedClientId) {
        clientIdByOrderId.set(ord.orderId, matchedClientId);
        const attemptMerge = upsertExitAttemptRecord(nextAttempts, {
          clientOrderId: matchedClientId,
          orderId: ord.orderId,
          status: exitStatus,
          filledQty: ord.filledQty,
          isTerminal: exitIsTerminal,
          updatedAt: nowIso,
        });
        nextAttempts = attemptMerge.attempts;
        if (attemptMerge.contradictionReason) {
          discrepancyReasons.push(attemptMerge.contradictionReason);
          if (!contradictionByOrderId.has(ord.orderId)) {
            contradictionByOrderId.set(ord.orderId, attemptMerge.contradictionReason);
          }
        }
      }
    }

    // If the ledger drifted during external broker retrieval and any fetched price conflicted
    // with the newer persisted price, abort write and signal caller to refetch fresh broker evidence!
    if (staleNeedsRefetch) {
      return {
        ledger,
        changed: false,
        discrepancyReasons: [],
        newDiscrepancyKeys: [],
        hasNewDiscrepancy: false,
        staleNeedsRefetch: true,
      };
    }

    // 3. Recompute cumulative exits, overfill, blended exit price, and total fees
    let totalExitedQty = 0;
    let totalExitNotional = 0;
    let exitFees = 0;
    let allPricesConfirmed = true;
    let hasStopLossFill = ledger.stopLossHit === true;
    const fillRecords = Object.values(nextFills);
    for (const rec of fillRecords) {
      totalExitedQty += rec.filledQty;
      if (rec.avgFillPrice !== null && rec.avgFillPrice > 0) {
        totalExitNotional += rec.filledQty * rec.avgFillPrice;
      } else {
        allPricesConfirmed = false;
      }
      if (typeof rec.fees === "number" && Number.isFinite(rec.fees) && rec.fees >= 0) {
        exitFees += rec.fees;
      }
      if (rec.source === "stop_loss") {
        hasStopLossFill = true;
      }
    }
    totalExitedQty = Number(totalExitedQty.toFixed(8));
    const blendedExitPrice =
      totalExitedQty > 0 && allPricesConfirmed && totalExitNotional > 0
        ? totalExitNotional / totalExitedQty
        : null;
    const totalFees = Number((nextEntryFees + exitFees).toFixed(8));
    const overfillQty =
      prevEntryQty > 0 && totalExitedQty > prevEntryQty + OVERFILL_TOLERANCE
        ? Number((totalExitedQty - prevEntryQty).toFixed(8))
        : 0;
    const isOverfilled = overfillQty > 0;
    if (isOverfilled) {
      discrepancyReasons.push(
        `Excessive cumulative exit fills detected: confirmed exited quantity (${totalExitedQty}) exceeds confirmed entry quantity (${prevEntryQty}) by ${overfillQty} across order(s) [${Object.keys(nextFills).join(", ")}].`
      );
    }

    const uniqueDiscrepancies = Array.from(new Set(discrepancyReasons));
    const newDiscrepancyKeys = uniqueDiscrepancies.filter((r) => !existingAlertKeys.has(r));
    const nextDisputed = wasDisputed || uniqueDiscrepancies.length > 0 || isOverfilled;

    const fillsChanged = !exitFillsEqual(initialFills, nextFills);
    const fillsTimestampChanged = !exitFillsTimestampsEqual(initialFills, nextFills);
    const attemptsChanged = !exitAttemptsEqual(initialAttempts, nextAttempts);
    const entryFeesChanged = !approxEqualNumber(prevEntryFees, nextEntryFees, 1e-8);
    const entryPriceChanged = !approxEqualNumber(prevEntryPrice, nextEntryPrice, PRICE_EPSILON);
    const entryTimestampChanged =
      parseTimestampMs(nextEntryEvidenceTs) !== parseTimestampMs(prevEntryEvidenceTs);
    const feesChanged = !approxEqualNumber(ledger.fees ?? 0, totalFees, 1e-8);
    const exitPriceChanged =
      blendedExitPrice !== null && !approxEqualNumber(ledger.exitPrice, blendedExitPrice, PRICE_EPSILON);
    const disputeStatusChanged =
      (!wasDisputed && nextDisputed) || newDiscrepancyKeys.length > 0;

    if (
      !fillsChanged &&
      !fillsTimestampChanged &&
      !attemptsChanged &&
      !entryFeesChanged &&
      !entryPriceChanged &&
      !entryTimestampChanged &&
      !feesChanged &&
      !exitPriceChanged &&
      !disputeStatusChanged
    ) {
      return {
        ledger,
        changed: false,
        discrepancyReasons: uniqueDiscrepancies,
        newDiscrepancyKeys: [],
        hasNewDiscrepancy: false,
      };
    }

    // 4. Build exact per-order attribution strictly from orders that actually changed or conflicted.
    const orderChanges: BrokerPostFinalizationOrderChange[] = [];
    if (
      entryOrder &&
      entryOrder.orderId === ledger.brokerOrderId &&
      (entryFeesChanged ||
        entryPriceChanged ||
        Math.abs(entryIncomingQty - prevEntryQty) > QTY_EPSILON ||
        Boolean(entryContradictionReason))
    ) {
      const entryClientId = entryOrder.clientOrderId ?? ledger.brokerClientOrderId;
      orderChanges.push({
        role: "entry",
        orderId: entryOrder.orderId,
        ...(entryClientId ? { clientOrderId: entryClientId } : {}),
        previousFilledQty: prevEntryQty,
        nextFilledQty: entryIncomingQty,
        previousPrice: prevEntryPrice,
        nextPrice: nextEntryPrice,
        previousFees: prevEntryFees,
        nextFees: nextEntryFees,
        ...(entryContradictionReason ? { contradictionReason: entryContradictionReason } : {}),
      });
    }

    const allExitOrderIds = new Set<string>([
      ...Object.keys(initialFills),
      ...Object.keys(nextFills),
      ...contradictionByOrderId.keys(),
    ]);
    for (const oid of allExitOrderIds) {
      const prev = initialFills[oid];
      const next = nextFills[oid];
      const contradiction = contradictionByOrderId.get(oid);
      const qtyChanged =
        !prev || !next
          ? Boolean(prev) !== Boolean(next)
          : !approxEqualNumber(prev.filledQty, next.filledQty, QTY_EPSILON);
      const priceChanged =
        Boolean(prev && next) &&
        !approxEqualNumber(prev!.avgFillPrice, next!.avgFillPrice, PRICE_EPSILON);
      const orderFeesChanged =
        Boolean(prev && next) && !approxEqualNumber(prev!.fees ?? 0, next!.fees ?? 0, 1e-8);
      if (!qtyChanged && !priceChanged && !orderFeesChanged && !contradiction) {
        continue;
      }
      const cid = clientIdByOrderId.get(oid);
      orderChanges.push({
        role: "exit",
        orderId: oid,
        ...(cid ? { clientOrderId: cid } : {}),
        previousFilledQty: prev?.filledQty ?? 0,
        nextFilledQty: next?.filledQty ?? prev?.filledQty ?? 0,
        previousPrice: prev?.avgFillPrice ?? null,
        nextPrice: next?.avgFillPrice ?? null,
        previousFees: prev?.fees ?? 0,
        nextFees: next?.fees ?? 0,
        ...(contradiction ? { contradictionReason: contradiction } : {}),
      });
    }

    const affectedOrderIds = orderChanges.map((c) => c.orderId);
    const affectedClientOrderIds = orderChanges
      .map((c) => c.clientOrderId)
      .filter((v): v is string => Boolean(v));
    const attributedOrderId = orderChanges[0]?.orderId;
    const attributedClientOrderId = orderChanges[0]?.clientOrderId;

    const mergedReasons = Array.from(new Set([...existingReasons, ...uniqueDiscrepancies]));
    const mergedAlertKeys = Array.from(new Set([...existingAlertKeys, ...newDiscrepancyKeys]));

    let nextLedger: LedgerEntry;
    const nextTimestamp = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
    const nextUpdatedAtIso = nextTimestamp.toISOString();
    const existingHistory = Array.isArray(ledger.brokerPostFinalizationHistory)
      ? ledger.brokerPostFinalizationHistory
      : [];
    const shouldRecordHistory =
      orderChanges.length > 0 ||
      fillsChanged ||
      entryFeesChanged ||
      entryPriceChanged ||
      feesChanged ||
      exitPriceChanged ||
      disputeStatusChanged;

    if (nextDisputed) {
      const summary =
        newDiscrepancyKeys.length > 0
          ? newDiscrepancyKeys.join(" | ")
          : uniqueDiscrepancies.length > 0
            ? uniqueDiscrepancies.join(" | ")
            : "Post-finalization broker evidence updated on disputed ledger record.";
      const historyEvent: BrokerPostFinalizationEvent | null = shouldRecordHistory
        ? {
            eventId: randomUUID(),
            recordedAt: nextUpdatedAtIso,
            source,
            ...(attributedOrderId ? { orderId: attributedOrderId } : {}),
            ...(attributedClientOrderId ? { clientOrderId: attributedClientOrderId } : {}),
            ...(affectedOrderIds.length > 0 ? { affectedOrderIds } : {}),
            ...(affectedClientOrderIds.length > 0 ? { affectedClientOrderIds } : {}),
            ...(orderChanges.length > 0 ? { orderChanges } : {}),
            kind: "discrepancy",
            summary,
            changes: {
              previousEntryPrice: prevEntryPrice,
              nextEntryPrice,
              previousExitPrice: ledger.exitPrice ?? null,
              nextExitPrice: blendedExitPrice ?? ledger.exitPrice ?? null,
              previousFees: ledger.fees ?? 0,
              nextFees: totalFees,
              previousProfitLoss: ledger.profitLoss ?? null,
              nextProfitLoss: null,
              previousCumulativeExitQty: ledger.brokerCumulativeExitQty ?? prevEntryQty,
              nextCumulativeExitQty: totalExitedQty,
              ...(overfillQty > 0 ? { overfillQty } : {}),
            },
          }
        : null;

      nextLedger = {
        ...ledger,
        entryPrice: nextEntryPrice,
        brokerFillPrice: nextEntryPrice,
        exitPrice: blendedExitPrice ?? ledger.exitPrice ?? null,
        brokerExitFillPrice: blendedExitPrice ?? ledger.brokerExitFillPrice ?? null,
        fees: totalFees,
        brokerEntryFees: nextEntryFees,
        ...(nextEntryEvidenceTs ? { brokerEntryEvidenceUpdatedAt: nextEntryEvidenceTs } : {}),
        ...(nextEntrySupersededPrices.length > 0
          ? { brokerEntrySupersededPrices: nextEntrySupersededPrices }
          : {}),
        profitLoss: null,
        pnl: null,
        profitLossPercent: null,
        outcome: undefined,
        lossReason: undefined,
        stopLossHit: hasStopLossFill,
        brokerExitFills: Object.keys(nextFills).length > 0 ? nextFills : undefined,
        brokerExitAttempts: Object.keys(nextAttempts).length > 0 ? nextAttempts : undefined,
        brokerCumulativeExitQty: totalExitedQty > 0 ? totalExitedQty : undefined,
        brokerCumulativeExitNotional: totalExitNotional > 0 ? totalExitNotional : undefined,
        brokerOverfillQty: overfillQty > 0 ? overfillQty : undefined,
        brokerReconciliationRequired: true,
        brokerReconciliationStatus: "DISPUTED",
        brokerReconciliationReason: mergedReasons.join(" | "),
        brokerOriginalLedgerSnapshot: originalSnapshot,
        brokerPostFinalizationHistory: historyEvent
          ? [...existingHistory, historyEvent]
          : existingHistory.length > 0
            ? existingHistory
            : undefined,
        brokerAlertedDiscrepancyKeys: mergedAlertKeys,
        updatedAt: nextUpdatedAtIso,
      };
    } else {
      const nextExitPrice = blendedExitPrice ?? ledger.exitPrice ?? null;
      const profit = calculatePaperTradeProfit(
        {
          direction: ledger.direction,
          entryPrice: nextEntryPrice,
          quantity: prevEntryQty,
          fees: totalFees,
          slippage: ledger.slippage ?? 0,
        },
        nextExitPrice
      );
      const resolvedOutcome: "Win" | "Loss" | undefined =
        profit.profitLoss !== null ? (profit.profitLoss >= 0 ? "Win" : "Loss") : ledger.outcome;
      const changeParts: string[] = [];
      if (feesChanged) {
        changeParts.push(`fees ${ledger.fees ?? 0} -> ${totalFees}`);
      }
      if (exitPriceChanged) {
        changeParts.push(`exitPrice ${ledger.exitPrice ?? "null"} -> ${nextExitPrice}`);
      }
      if (entryPriceChanged) {
        changeParts.push(`entryPrice ${prevEntryPrice ?? "null"} -> ${nextEntryPrice}`);
      }
      const historyEvent: BrokerPostFinalizationEvent | null = shouldRecordHistory
        ? {
            eventId: randomUUID(),
            recordedAt: nextUpdatedAtIso,
            source,
            ...(attributedOrderId ? { orderId: attributedOrderId } : {}),
            ...(attributedClientOrderId ? { clientOrderId: attributedClientOrderId } : {}),
            ...(affectedOrderIds.length > 0 ? { affectedOrderIds } : {}),
            ...(affectedClientOrderIds.length > 0 ? { affectedClientOrderIds } : {}),
            ...(orderChanges.length > 0 ? { orderChanges } : {}),
            kind: "correction",
            summary:
              changeParts.length > 0
                ? `Authoritative post-finalization correction: ${changeParts.join(", ")}.`
                : "Post-finalization broker fill metadata updated.",
            changes: {
              previousEntryPrice: prevEntryPrice,
              nextEntryPrice,
              previousExitPrice: ledger.exitPrice ?? null,
              nextExitPrice,
              previousFees: ledger.fees ?? 0,
              nextFees: totalFees,
              previousProfitLoss: ledger.profitLoss ?? null,
              nextProfitLoss: profit.profitLoss,
              previousCumulativeExitQty: ledger.brokerCumulativeExitQty ?? prevEntryQty,
              nextCumulativeExitQty: totalExitedQty,
            },
          }
        : null;

      nextLedger = {
        ...ledger,
        entryPrice: nextEntryPrice,
        brokerFillPrice: nextEntryPrice,
        exitPrice: nextExitPrice,
        brokerExitFillPrice: nextExitPrice,
        fees: totalFees,
        brokerEntryFees: nextEntryFees,
        ...(nextEntryEvidenceTs ? { brokerEntryEvidenceUpdatedAt: nextEntryEvidenceTs } : {}),
        ...(nextEntrySupersededPrices.length > 0
          ? { brokerEntrySupersededPrices: nextEntrySupersededPrices }
          : {}),
        profitLoss: profit.profitLoss,
        pnl: profit.profitLoss,
        profitLossPercent: profit.profitLossPercent,
        outcome: resolvedOutcome,
        lossReason:
          resolvedOutcome === "Loss"
            ? buildLossReason({ ...ledger, stopLossHit: hasStopLossFill })
            : undefined,
        stopLossHit: hasStopLossFill,
        brokerExitFills: Object.keys(nextFills).length > 0 ? nextFills : undefined,
        brokerExitAttempts: Object.keys(nextAttempts).length > 0 ? nextAttempts : undefined,
        brokerCumulativeExitQty: totalExitedQty > 0 ? totalExitedQty : undefined,
        brokerCumulativeExitNotional: totalExitNotional > 0 ? totalExitNotional : undefined,
        brokerReconciliationStatus: "RECONCILED",
        brokerOriginalLedgerSnapshot: originalSnapshot,
        brokerPostFinalizationHistory: historyEvent
          ? [...existingHistory, historyEvent]
          : existingHistory.length > 0
            ? existingHistory
            : undefined,
        updatedAt: nextUpdatedAtIso,
      };
    }

    nextLedger = withBrokerRiskReward(nextLedger);
    const updated = await db.tradeLifecycleEntry.updateMany({
      where: {
        id: tradeId,
        kind: KIND_LEDGER,
        updatedAt: row.updatedAt,
      },
      data: {
        status: nextLedger.status,
        symbol: nextLedger.symbol.toUpperCase(),
        payloadJson: JSON.stringify(nextLedger),
        updatedAt: nextTimestamp,
      },
    });

    if (updated.count === 1) {
      return {
        ledger: nextLedger,
        changed: true,
        discrepancyReasons: uniqueDiscrepancies,
        newDiscrepancyKeys,
        hasNewDiscrepancy: newDiscrepancyKeys.length > 0,
      };
    }
    // Concurrent ledger update won the race; loop to reload latest row and re-evaluate.
    // On the next iteration, `row.updatedAt !== observedLedgerUpdatedAt` will trigger
    // `staleNeedsRefetch` if any fetched price now conflicts with the newer persisted row!
  }

  throw new Error(
    `Concurrent post-finalization ledger reconciliation conflict for trade ${tradeId} persisted after retries.`
  );
}

async function syncPostFinalizationLedger(
  tradeId: string,
  initialRow: { id: string; payloadJson: string; updatedAt: Date }
): Promise<LedgerEntry> {
  const db = await getDb();
  const MAX_REFETCH_CYCLES = 4;
  let currentRow = initialRow;

  for (let cycle = 0; cycle < MAX_REFETCH_CYCLES; cycle += 1) {
    const observedLedgerUpdatedAt = currentRow.updatedAt;
    const ledger = requirePayload<LedgerEntry>(currentRow, "LEDGER");
    if (ledger.recordType !== "Closed Trade" || !ledger.brokerOrderId || !ledger.brokerProvider) {
      return ledger;
    }

    // Always enforce execution mode & simulation provenance before any external broker call.
    const { broker, isTradeSimulated } = resolveTradeConnector(ledger);
    if (isTradeSimulated) {
      return ledger;
    }

    let entryOrder: BrokerOrderResponse | null = null;
    if (!isSimulatedOrderId(ledger.brokerOrderId)) {
      const fetchedEntry = await broker.getOrder(ledger.brokerOrderId);
      if (fetchedEntry && fetchedEntry.orderId === ledger.brokerOrderId) {
        entryOrder = fetchedEntry;
      }
    }

    const knownFills = normalizeExitFillsMap(ledger.brokerExitFills);
    const knownAttempts = normalizeExitAttemptsMap(ledger.brokerExitAttempts);
    const orderIdToClientId = new Map<string, string>();
    for (const att of Object.values(knownAttempts)) {
      if (att.orderId) {
        orderIdToClientId.set(att.orderId, att.clientOrderId);
      }
    }

    const exitOrderIds = new Set<string>();
    for (const oid of Object.keys(knownFills)) {
      if (oid && !isSimulatedOrderId(oid)) exitOrderIds.add(oid);
    }
    if (ledger.brokerExitOrderId && !isSimulatedOrderId(ledger.brokerExitOrderId)) {
      exitOrderIds.add(ledger.brokerExitOrderId);
    }
    for (const att of Object.values(knownAttempts)) {
      if (att.orderId && !isSimulatedOrderId(att.orderId)) {
        exitOrderIds.add(att.orderId);
      }
    }

    const evidence: PostFinalizationOrderEvidence[] = [];
    const fetchedOrderIds = new Set<string>();
    const fetchedClientIds = new Set<string>();

    for (const oid of exitOrderIds) {
      const ord = await broker.getOrder(oid);
      if (ord && ord.orderId === oid) {
        const clientOrderId = ord.clientOrderId ?? orderIdToClientId.get(oid);
        fetchedOrderIds.add(oid);
        if (clientOrderId) fetchedClientIds.add(clientOrderId);
        evidence.push({
          order: ord,
          clientOrderId,
          source: knownFills[oid]?.source ?? "manual",
        });
      }
    }

    if (typeof broker.getOrderByClientOrderId === "function") {
      for (const att of Object.values(knownAttempts)) {
        if (fetchedClientIds.has(att.clientOrderId)) continue;
        if (att.orderId && fetchedOrderIds.has(att.orderId)) continue;
        const ord = await broker.getOrderByClientOrderId(att.clientOrderId, {
          symbol: ledger.symbol,
          submittedAfter: ledger.brokerSubmittedAt,
        });
        if (ord && ord.orderId && !fetchedOrderIds.has(ord.orderId)) {
          fetchedOrderIds.add(ord.orderId);
          fetchedClientIds.add(att.clientOrderId);
          evidence.push({
            order: ord,
            clientOrderId: att.clientOrderId,
            source: knownFills[ord.orderId]?.source ?? "manual",
          });
        }
      }
    }

    if (!entryOrder && evidence.length === 0) {
      return ledger;
    }

    let result: PostFinalizationResult;
    try {
      result = await reconcilePostFinalizationLedger(tradeId, "ledger_sync", evidence, entryOrder, {
        observedLedgerUpdatedAt,
      });
    } catch (persistErr) {
      const alertOrder = evidence[0]?.order ?? entryOrder;
      console.error(
        `Post-finalization broker evidence for trade ${tradeId} (${broker.getBrokerType()}) could not be saved:`,
        persistErr
      );
      if (alertOrder) {
        await alertBrokerOrderWithoutPersistence(alertOrder);
      }
      throw new Error(
        `Post-finalization broker evidence for trade ${tradeId} could not be saved. Reconcile it in the broker dashboard.`
      );
    }

    if (result.staleNeedsRefetch) {
      const latestRow = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
      if (!latestRow || latestRow.kind !== KIND_LEDGER) {
        return result.ledger;
      }
      currentRow = latestRow;
      continue;
    }

    if (result.hasNewDiscrepancy) {
      await alertBrokerReconciliationRequired({
        tradeId,
        broker: broker.getBrokerType(),
        executionMode: ledger.executionMode,
        symbol: result.ledger.symbol,
        reason: `Post-finalization broker discrepancy: ${result.newDiscrepancyKeys.join(" | ")}`,
        orderIds: [
          result.ledger.brokerOrderId,
          ...Object.keys(result.ledger.brokerExitFills ?? {}),
        ].filter(Boolean) as string[],
      });
    }

    return result.ledger;
  }

  // If repeated concurrent ledger mutations prevented clean non-drifting convergence,
  // return the latest persisted ledger row rather than overwriting with stale snapshots.
  const latestRow = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
  return requirePayload<LedgerEntry>(latestRow?.kind === KIND_LEDGER ? latestRow : currentRow, "LEDGER");
}

export async function syncBrokerTrade(
  tradeId: string
): Promise<TradeEntry | LedgerEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
  if (!row) return null;
  if (row.kind === KIND_LEDGER) {
    return syncPostFinalizationLedger(tradeId, row);
  }
  if (row.kind === KIND_WATCHLIST && row.status === "Executing") {
    const recovered = await reconcileExecutingWatchlistRow(row);
    if (!recovered || recovered.status !== "Triggered") return null;
    return recovered as TradeEntry;
  }
  if (row.kind !== KIND_PAPER_TRADE) return null;

  let trade = requirePayload<TradeEntry>(row, "PAPER_TRADE");
  if (!trade.brokerOrderId || !trade.brokerProvider) return trade;

  const { broker, isTradeSimulated } = resolveTradeConnector(trade);
  const wasReconciliationRequired = trade.brokerReconciliationRequired === true;
  let exitFills = normalizeExitFillsMap(trade.brokerExitFills);
  let exitAttempts = normalizeExitAttemptsMap(trade.brokerExitAttempts);
  const contradictionReasons: string[] = [];

  if (!isTradeSimulated) {
    const order = await broker.getOrder(trade.brokerOrderId);
    if (!order || order.orderId !== trade.brokerOrderId) {
      throw new Error(`Could not reconcile broker entry order ${trade.brokerOrderId}.`);
    }

    // 1. Monotonic entry fill reconciliation (never regress confirmed entry fills,
    // never reuse stale partial-fill average price when cumulative filledQty grows).
    const prevEntryQty = Math.max(0, trade.brokerFilledQty ?? 0);
    const incomingEntryQty = Math.max(0, order.filledQty);
    const incomingEntryPrice =
      incomingEntryQty > 0 &&
      typeof order.fillPrice === "number" &&
      Number.isFinite(order.fillPrice) &&
      order.fillPrice > 0
        ? order.fillPrice
        : null;
    const incomingEntryFees =
      typeof order.fees === "number" && Number.isFinite(order.fees) && order.fees >= 0
        ? order.fees
        : undefined;
    const prevEntryPrice =
      typeof trade.brokerFillPrice === "number" &&
      Number.isFinite(trade.brokerFillPrice) &&
      trade.brokerFillPrice > 0
        ? trade.brokerFillPrice
        : null;
    const incomingEntryStatus = lifecycleStatus(order);
    const incomingEntryTerminal =
      incomingEntryStatus === "FILLED" ||
      isOrderEntryCanceled(order) ||
      isOrderEntryRejected(order);
    const prevEntryTerminal =
      trade.brokerStatus === "FILLED" ||
      trade.brokerEntryOrderCanceled === true ||
      trade.brokerEntryOrderRejected === true;

    let resolvedEntryQty = prevEntryQty;
    let resolvedEntryPrice = prevEntryPrice;
    let resolvedEntryFees = trade.brokerEntryFees ?? 0;
    let resolvedEntryStatus: BrokerLifecycleStatus = trade.brokerStatus ?? incomingEntryStatus;
    let resolvedEntryCanceled = Boolean(trade.brokerEntryOrderCanceled);
    let resolvedEntryRejected = Boolean(trade.brokerEntryOrderRejected);
    let resolvedEntryFilledAt = trade.brokerFilledAt ?? null;
    let resolvedRejectionReason = trade.brokerRejectionReason;

    if (incomingEntryQty < prevEntryQty - QTY_EPSILON) {
      // Stale or regressive broker snapshot: preserve all confirmed entry state.
      if (incomingEntryTerminal) {
        contradictionReasons.push(
          `Contradictory terminal fill quantity for entry order ${order.orderId}: previously confirmed ${prevEntryQty}, broker later reported terminal ${incomingEntryQty}.`
        );
      }
    } else if (incomingEntryQty > prevEntryQty + QTY_EPSILON) {
      // Strictly increasing cumulative entry fills: require updated avg fill price (never reuse old partial average).
      // If the entry order was ALREADY confirmed terminal at a lower quantity, flag an explicit contradiction.
      if (prevEntryTerminal) {
        contradictionReasons.push(
          `Contradictory terminal fill quantity for entry order ${order.orderId}: previously confirmed terminal ${prevEntryQty}, broker later reported ${incomingEntryQty}.`
        );
      }
      resolvedEntryQty = incomingEntryQty;
      resolvedEntryPrice = incomingEntryPrice;
      resolvedEntryFees =
        incomingEntryFees !== undefined
          ? Math.max(resolvedEntryFees, incomingEntryFees)
          : resolvedEntryFees;
      resolvedEntryStatus =
        trade.brokerStatus === "FILLED" && incomingEntryStatus !== "FILLED"
          ? "FILLED"
          : incomingEntryStatus;
      resolvedEntryCanceled = resolvedEntryCanceled || isOrderEntryCanceled(order);
      resolvedEntryRejected = resolvedEntryRejected || isOrderEntryRejected(order);
      resolvedEntryFilledAt = order.filledAt ?? resolvedEntryFilledAt;
      resolvedRejectionReason = extractRejectionReason(order) ?? resolvedRejectionReason;
    } else {
      // Same cumulative entry fill quantity: preserve terminal states and adopt delayed fill price.
      resolvedEntryQty = Math.max(prevEntryQty, incomingEntryQty);
      resolvedEntryFees =
        incomingEntryFees !== undefined
          ? Math.max(resolvedEntryFees, incomingEntryFees)
          : resolvedEntryFees;
      if (prevEntryPrice === null && incomingEntryPrice !== null) {
        resolvedEntryPrice = incomingEntryPrice;
      } else if (
        prevEntryPrice !== null &&
        incomingEntryPrice !== null &&
        Math.abs(incomingEntryPrice - prevEntryPrice) > PRICE_EPSILON
      ) {
        if (prevEntryTerminal) {
          contradictionReasons.push(
            `Contradictory fill price for terminal entry order ${order.orderId}: previously confirmed ${prevEntryPrice}, broker later reported ${incomingEntryPrice}.`
          );
        } else {
          resolvedEntryPrice = incomingEntryPrice;
        }
      }
      resolvedEntryCanceled = resolvedEntryCanceled || isOrderEntryCanceled(order);
      resolvedEntryRejected = resolvedEntryRejected || isOrderEntryRejected(order);
      resolvedRejectionReason = extractRejectionReason(order) ?? resolvedRejectionReason;
      resolvedEntryFilledAt =
        resolvedEntryQty > 0 ? (order.filledAt ?? resolvedEntryFilledAt) : null;
      if (trade.brokerStatus === "FILLED") {
        resolvedEntryStatus = "FILLED";
      } else if (resolvedEntryQty <= 0 && resolvedEntryRejected) {
        resolvedEntryStatus = "REJECTED";
      } else if (resolvedEntryQty <= 0 && resolvedEntryCanceled) {
        resolvedEntryStatus = "CANCELED";
      } else {
        resolvedEntryStatus = incomingEntryStatus;
      }
    }

    // 2. Authoritative protective child-order reconciliation:
    // Preserve previously known protective order IDs until authoritative terminal confirmation.
    // Never clear protective tracking when a broker snapshot omits or empties the legs array.
    const previouslyKnownChildIds = Array.isArray(trade.brokerChildOrderIds)
      ? trade.brokerChildOrderIds.filter(Boolean)
      : [];
    const legsById = new Map<string, BrokerChildOrder>();
    if (Array.isArray(order.legs)) {
      for (const leg of order.legs) {
        if (leg?.orderId) {
          legsById.set(leg.orderId, leg);
        }
      }
    }
    const childMerge = reconcileChildLegFills(exitFills, order.legs);
    exitFills = childMerge.fills;
    contradictionReasons.push(...childMerge.contradictions);

    const allProtectiveIds = new Set<string>([
      ...previouslyKnownChildIds,
      ...legsById.keys(),
      ...(order.attachedOrderId ? [order.attachedOrderId] : []),
    ]);

    const stillOpenChildIds: string[] = [];
    const unresolvedChildIds: string[] = [];

    for (const childId of allProtectiveIds) {
      const leg = legsById.get(childId);
      if (leg) {
        if (!isChildLegTerminal(leg)) {
          stillOpenChildIds.push(childId);
        }
        continue;
      }

      // Protective order omitted from parent snapshot -> perform individual order lookup.
      if (isSimulatedOrderId(childId)) {
        continue;
      }
      try {
        const childOrder = await broker.getOrder(childId);
        if (childOrder && childOrder.orderId === childId) {
          const childTerminal = isOrderTerminated(childOrder) || childOrder.status === "FILLED";
          const childStatus = lifecycleStatus(childOrder);
          const merged = upsertExitFillRecord(exitFills, {
            orderId: childOrder.orderId,
            source: "protective",
            filledQty: childOrder.filledQty,
            avgFillPrice: childOrder.fillPrice,
            fees: childOrder.fees,
            status: childStatus,
            isTerminal: childTerminal,
            filledAt: childOrder.filledAt,
            evidenceUpdatedAt: childOrder.updatedAt ?? childOrder.filledAt ?? null,
          });
          exitFills = merged.fills;
          if (merged.contradictionReason) {
            contradictionReasons.push(merged.contradictionReason);
          }
          if (!childTerminal) {
            stillOpenChildIds.push(childId);
          }
        } else {
          // Broker did not confirm terminal status for this protective order -> keep guarded!
          stillOpenChildIds.push(childId);
          unresolvedChildIds.push(childId);
        }
      } catch {
        stillOpenChildIds.push(childId);
        unresolvedChildIds.push(childId);
      }
    }

    trade = {
      ...trade,
      brokerStatus: resolvedEntryStatus,
      brokerFilledQty: resolvedEntryQty,
      brokerEntryOrderCanceled: resolvedEntryCanceled,
      ...(resolvedEntryRejected ? { brokerEntryOrderRejected: true } : {}),
      ...(resolvedRejectionReason ? { brokerRejectionReason: resolvedRejectionReason } : {}),
      brokerEntryFees: resolvedEntryFees,
      brokerRequestedQty: order.qty || trade.brokerRequestedQty,
      brokerFillPrice: resolvedEntryPrice,
      brokerFilledAt: resolvedEntryQty > 0 ? resolvedEntryFilledAt : null,
      ...(maxEvidenceTimestamp(
        trade.brokerEntryEvidenceUpdatedAt ?? trade.brokerFilledAt,
        order.updatedAt ?? order.filledAt
      )
        ? {
            brokerEntryEvidenceUpdatedAt: maxEvidenceTimestamp(
              trade.brokerEntryEvidenceUpdatedAt ?? trade.brokerFilledAt,
              order.updatedAt ?? order.filledAt
            ),
          }
        : {}),
      brokerChildOrderIds: stillOpenChildIds.length > 0 ? stillOpenChildIds : undefined,
      brokerUnresolvedChildOrderIds:
        unresolvedChildIds.length > 0 ? unresolvedChildIds : undefined,
      quantity: resolvedEntryQty,
      entryPrice: resolvedEntryPrice,
      entryDate: resolvedEntryQty > 0 ? resolvedEntryFilledAt : null,
      // Preserve live marked-to-market currentPrice if already tracked; fall back to confirmed fillPrice only.
      currentPrice: trade.currentPrice ?? resolvedEntryPrice,
    };
  }

  // Recover a stuck "Closing" trade that has no brokerExitOrderId by checking deterministic clientOrderId.
  // NEVER release "Closing" when the broker returns null (absent lookup); only authoritative
  // broker confirmation (rejected/canceled with 0 fills) may unlock "Closing".
  let uncertainExitPending = false;
  let exitTerminated = false;
  let lastExitOrderForAlert: BrokerOrderResponse | null = null;
  let exitAlreadyReconciledThisSync = false;

  if (row.status === "Closing" && !trade.brokerExitOrderId && trade.brokerExitClientOrderId) {
    if (broker.getOrderByClientOrderId) {
      const recoveredExit = await broker.getOrderByClientOrderId(trade.brokerExitClientOrderId, {
        symbol: trade.symbol,
        submittedAfter: trade.brokerExitSubmittedAt,
      });
      if (recoveredExit && recoveredExit.orderId) {
        exitAlreadyReconciledThisSync = true;
        lastExitOrderForAlert = recoveredExit;
        exitTerminated = isOrderTerminated(recoveredExit);
        const exitStatus = lifecycleStatus(recoveredExit);
        const exitIsTerminal = exitTerminated || recoveredExit.status === "FILLED";
        const merged = upsertExitFillRecord(exitFills, {
          orderId: recoveredExit.orderId,
          source: "manual",
          filledQty: recoveredExit.filledQty,
          avgFillPrice: recoveredExit.fillPrice,
          fees: recoveredExit.fees,
          status: exitStatus,
          isTerminal: exitIsTerminal,
          filledAt: recoveredExit.filledAt,
          evidenceUpdatedAt: recoveredExit.updatedAt ?? recoveredExit.filledAt ?? null,
        });
        exitFills = merged.fills;
        if (merged.contradictionReason) {
          contradictionReasons.push(merged.contradictionReason);
        }
        const attemptMerge = upsertExitAttemptRecord(exitAttempts, {
          clientOrderId: trade.brokerExitClientOrderId || recoveredExit.clientOrderId,
          orderId: recoveredExit.orderId,
          status: exitStatus,
          filledQty: recoveredExit.filledQty,
          isTerminal: exitIsTerminal,
          updatedAt: new Date().toISOString(),
        });
        exitAttempts = attemptMerge.attempts;
        if (attemptMerge.contradictionReason) {
          contradictionReasons.push(attemptMerge.contradictionReason);
        }
        const rec = exitFills[recoveredExit.orderId];
        trade = {
          ...trade,
          brokerExitOrderId: recoveredExit.orderId,
          brokerExitStatus: rec?.isTerminal ? rec.status : exitStatus,
          brokerExitFilledQty: rec ? rec.filledQty : Math.max(0, recoveredExit.filledQty),
          brokerExitFillPrice: rec ? rec.avgFillPrice : recoveredExit.fillPrice,
        };
      } else {
        uncertainExitPending = true;
      }
    } else {
      uncertainExitPending = true;
    }
  }

  if (
    !exitAlreadyReconciledThisSync &&
    trade.brokerExitOrderId &&
    !isSimulatedOrderId(trade.brokerExitOrderId)
  ) {
    const exit = await broker.getOrder(trade.brokerExitOrderId);
    if (!exit || exit.orderId !== trade.brokerExitOrderId) {
      throw new Error(`Could not reconcile broker exit order ${trade.brokerExitOrderId}.`);
    }
    lastExitOrderForAlert = exit;
    exitTerminated = isOrderTerminated(exit);
    const exitStatus = lifecycleStatus(exit);
    const exitIsTerminal = exitTerminated || exit.status === "FILLED";
    const merged = upsertExitFillRecord(exitFills, {
      orderId: exit.orderId,
      source: "manual",
      filledQty: exit.filledQty,
      avgFillPrice: exit.fillPrice,
      fees: exit.fees,
      status: exitStatus,
      isTerminal: exitIsTerminal,
      filledAt: exit.filledAt,
      evidenceUpdatedAt: exit.updatedAt ?? exit.filledAt ?? null,
    });
    exitFills = merged.fills;
    if (merged.contradictionReason) {
      contradictionReasons.push(merged.contradictionReason);
    }
    const matchedClientOrderId =
      trade.brokerExitClientOrderId ||
      exit.clientOrderId ||
      Object.values(exitAttempts).find((a) => a.orderId === exit.orderId)?.clientOrderId;
    const attemptMerge = upsertExitAttemptRecord(exitAttempts, {
      clientOrderId: matchedClientOrderId,
      orderId: exit.orderId,
      status: exitStatus,
      filledQty: exit.filledQty,
      isTerminal: exitIsTerminal,
      updatedAt: new Date().toISOString(),
    });
    exitAttempts = attemptMerge.attempts;
    if (attemptMerge.contradictionReason) {
      contradictionReasons.push(attemptMerge.contradictionReason);
    }
    const rec = exitFills[exit.orderId];
    trade = {
      ...trade,
      brokerExitStatus: rec?.isTerminal ? rec.status : exitStatus,
      brokerExitFilledQty: rec ? rec.filledQty : Math.max(0, exit.filledQty),
      brokerExitFillPrice: rec ? rec.avgFillPrice : exit.fillPrice,
    };
  }

  const agg = aggregateExitFills(
    {
      ...trade,
      brokerExitAttempts: Object.keys(exitAttempts).length > 0 ? exitAttempts : undefined,
    },
    exitFills,
    { uncertainExitPending }
  );
  if (agg.isOverfilled) {
    const orderIds = Object.keys(agg.exitFills);
    contradictionReasons.push(
      `Excessive cumulative exit fills detected: confirmed exited quantity (${agg.totalExitedQty}) exceeds confirmed entry quantity (${trade.brokerFilledQty ?? 0}) by ${agg.overfillQty} across order(s) [${orderIds.join(", ")}].`
    );
  }

  const reconciliationRequired =
    wasReconciliationRequired || contradictionReasons.length > 0 || agg.isOverfilled;
  const reconciliationReason =
    contradictionReasons.length > 0
      ? [trade.brokerReconciliationReason, ...contradictionReasons].filter(Boolean).join(" | ")
      : trade.brokerReconciliationReason;

  trade = withPaperTradeProfit({
    ...trade,
    fees: agg.totalFees,
    stopLossHit: trade.stopLossHit || agg.hasStopLossFill,
    brokerExitFills: Object.keys(agg.exitFills).length > 0 ? agg.exitFills : undefined,
    brokerExitAttempts: Object.keys(exitAttempts).length > 0 ? exitAttempts : undefined,
    brokerCumulativeExitQty: agg.totalExitedQty > 0 ? agg.totalExitedQty : undefined,
    brokerCumulativeExitNotional: agg.totalExitNotional > 0 ? agg.totalExitNotional : undefined,
    brokerRemainingQty: agg.remainingQty,
    brokerOverfillQty: agg.overfillQty > 0 ? agg.overfillQty : undefined,
    brokerPartialRealizedPnl: agg.partialRealizedPnl,
    ...(reconciliationRequired ? { brokerReconciliationRequired: true } : {}),
    ...(reconciliationReason ? { brokerReconciliationReason: reconciliationReason } : {}),
  });

  trade = await saveBrokerPayload(trade, row.updatedAt, row.status);
  const currentUpdatedAt = new Date(trade.updatedAt);

  if (reconciliationRequired && !wasReconciliationRequired) {
    await alertBrokerReconciliationRequired({
      tradeId,
      broker: broker.getBrokerType(),
      executionMode: trade.executionMode,
      symbol: trade.symbol,
      reason: reconciliationReason || "Broker execution discrepancy detected.",
      orderIds: [trade.brokerOrderId, ...Object.keys(agg.exitFills)].filter(Boolean) as string[],
    });
  }

  if (reconciliationRequired) {
    return trade;
  }

  // Full exit reconciled across ALL exit sources (protective child orders + manual closes)
  // with authoritative entry & exit fill prices, zero active/unresolved sibling or manual
  // exit orders, and no overfill -> finalize to ledger.
  if (agg.isFullyExited && agg.blendedExitPrice !== null) {
    const finalExitOrderId = agg.primaryExitOrderId ?? trade.brokerExitOrderId;
    const notes = buildFinalExitNotes(trade, agg.exitFills);
    const fallbackOutcome: "Win" | "Loss" = agg.hasStopLossFill
      ? "Loss"
      : trade.brokerCloseOutcome ?? "Win";

    try {
      const closed = await saveBrokerPayload(
        {
          ...trade,
          brokerStatus: "CLOSED",
          brokerExitOrderId: finalExitOrderId,
          brokerExitStatus: "FILLED",
          brokerExitFilledQty: agg.totalExitedQty,
          brokerExitFillPrice: agg.blendedExitPrice,
          brokerCumulativeExitQty: agg.totalExitedQty,
          brokerCumulativeExitNotional: agg.totalExitNotional,
          brokerRemainingQty: 0,
          fees: agg.totalFees,
          stopLossHit: trade.stopLossHit || agg.hasStopLossFill,
        },
        currentUpdatedAt,
        row.status
      );
      return await closeTradeEntry(tradeId, fallbackOutcome, {
        exitPrice: agg.blendedExitPrice,
        notes,
        stopLossHit: closed.stopLossHit,
      });
    } catch (persistErr) {
      if (lastExitOrderForAlert) {
        await alertBrokerOrderWithoutPersistence(lastExitOrderForAlert);
      }
      throw persistErr;
    }
  }

  // If an ambiguous exit lookup returned nothing, stay locked in "Closing" so no duplicate exit can be sent.
  if (uncertainExitPending) {
    return trade;
  }

  // Active manual exit order terminated (canceled/rejected) while remaining exposure > 0:
  // confirmed partial fills are already preserved in brokerExitFills by orderId, so clear
  // only the active exit tracking fields and unlock "Closing" -> "Triggered".
  if (
    trade.brokerExitOrderId &&
    (exitTerminated || trade.brokerExitStatus === "CANCELED" || trade.brokerExitStatus === "REJECTED") &&
    agg.remainingQty > QTY_EPSILON
  ) {
    const retryable: TradeEntry = {
      ...trade,
      brokerExitOrderId: undefined,
      brokerExitClientOrderId: undefined,
      brokerExitSubmittedAt: undefined,
      brokerExitStatus: undefined,
      brokerExitFilledQty: undefined,
      brokerExitFillPrice: undefined,
      brokerCloseOutcome: undefined,
      brokerCloseNotes: undefined,
      brokerClosing: undefined,
    };
    return saveBrokerPayload(retryable, currentUpdatedAt, row.status, "Triggered");
  }

  if (
    (trade.brokerStatus === "CANCELED" || trade.brokerStatus === "REJECTED") &&
    (trade.brokerFilledQty ?? 0) === 0 &&
    !agg.hasOpenOrUnresolvedProtectiveOrders &&
    !agg.hasActiveOrUncertainManualExit
  ) {
    return cancelUnfilledBrokerOrder(tradeId);
  }

  return trade;
}

export async function closeBrokerTrade(
  tradeId: string,
  outcome: "Win" | "Loss",
  input: { exitPrice?: number | null; notes?: string } = {}
): Promise<TradeEntry | LedgerEntry | null> {
  const db = await getDb();
  let row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
  if (!row || row.kind !== KIND_PAPER_TRADE) return null;
  const initial = requirePayload<TradeEntry>(row, "PAPER_TRADE");
  if (!initial.brokerOrderId || !initial.brokerProvider) {
    return closeTradeEntry(tradeId, outcome, input);
  }

  // Enforce execution mode & simulation provenance BEFORE any external call or sync.
  resolveTradeConnector(initial);

  if (initial.brokerReconciliationRequired) {
    throw new Error(
      `Broker trade requires manual reconciliation (${initial.brokerReconciliationReason || "unresolved broker discrepancy"}); refusing to submit additional exits.`
    );
  }

  let trade = await syncBrokerTrade(tradeId);
  if (!trade || "recordType" in trade) return trade;
  row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
  if (!row || row.kind !== KIND_PAPER_TRADE) return null;

  const { broker, isTradeSimulated } = resolveTradeConnector(trade);

  if (trade.brokerReconciliationRequired) {
    throw new Error(
      `Broker trade requires manual reconciliation (${trade.brokerReconciliationReason || "unresolved broker discrepancy"}); refusing to submit additional exits.`
    );
  }

  if (trade.brokerExitOrderId) return trade;
  if (row.status === "Closing") {
    throw new Error(
      "Broker close state is unknown; reconcile the broker order via sync before retrying."
    );
  }

  // Cancel any remaining open entry order before attempting to flatten filled shares.
  if (
    (trade.brokerStatus === "SUBMITTED" || trade.brokerStatus === "PARTIALLY_FILLED") &&
    !trade.brokerEntryOrderCanceled &&
    !trade.brokerEntryOrderRejected
  ) {
    const canceled = await broker.cancelOrder(trade.brokerOrderId!);
    if (!canceled) {
      throw new Error("Could not confirm cancellation of the open entry order.");
    }
    trade = await syncBrokerTrade(tradeId);
    if (!trade || "recordType" in trade) return trade;
    row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
    if (!row || row.kind !== KIND_PAPER_TRADE) return null;
    if (trade.brokerReconciliationRequired) {
      throw new Error(
        `Broker trade requires manual reconciliation (${trade.brokerReconciliationReason || "unresolved broker discrepancy"}); refusing to submit additional exits.`
      );
    }
    if (
      trade.brokerStatus === "SUBMITTED" ||
      (trade.brokerStatus === "PARTIALLY_FILLED" &&
        !trade.brokerEntryOrderCanceled &&
        !trade.brokerEntryOrderRejected)
    ) {
      return trade;
    }
  }

  // Cancel ALL open protective child orders (Alpaca brackets / Coinbase attached brackets)
  // AND verify authoritative termination via sync before submitting a manual exit.
  // Never submit a conflicting exit while a protective order remains active or uncertain.
  if (Array.isArray(trade.brokerChildOrderIds) && trade.brokerChildOrderIds.length > 0) {
    const failedCancelIds: string[] = [];
    const cancelErrors: string[] = [];

    for (const legId of trade.brokerChildOrderIds) {
      try {
        const canceled = await broker.cancelOrder(legId);
        if (!canceled) {
          failedCancelIds.push(legId);
        }
      } catch (err) {
        failedCancelIds.push(legId);
        cancelErrors.push(err instanceof Error ? err.message : String(err));
      }
    }

    // Re-sync authoritatively even if a cancel returned false/422 — the protective leg
    // may have filled during the cancellation attempt.
    trade = await syncBrokerTrade(tradeId);
    if (!trade || "recordType" in trade) return trade;
    row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
    if (!row || row.kind !== KIND_PAPER_TRADE) return null;
    if (trade.brokerReconciliationRequired) {
      throw new Error(
        `Broker trade requires manual reconciliation (${trade.brokerReconciliationReason || "unresolved broker discrepancy"}); refusing to submit additional exits.`
      );
    }

    const stillOpenChildIds = Array.isArray(trade.brokerChildOrderIds)
      ? trade.brokerChildOrderIds
      : [];
    const unresolvedChildIds = Array.isArray(trade.brokerUnresolvedChildOrderIds)
      ? trade.brokerUnresolvedChildOrderIds
      : [];
    if (stillOpenChildIds.length > 0) {
      if (failedCancelIds.length > 0 || unresolvedChildIds.length > 0) {
        const detail = cancelErrors.length > 0 ? ` (${cancelErrors.join("; ")})` : "";
        const unresolvedNote =
          unresolvedChildIds.length > 0
            ? ` (unresolved status for [${unresolvedChildIds.join(", ")}])`
            : "";
        const prefix =
          failedCancelIds.length > 0
            ? "Could not cancel active protective broker order(s)"
            : "Could not verify cancellation of protective broker order(s)";
        throw new Error(
          `${prefix} [${stillOpenChildIds.join(", ")}]${detail}${unresolvedNote}; refusing to submit a conflicting exit.`
        );
      }
      // Broker acknowledged cancellation request, but authoritative order status is not yet terminal.
      // Return pending state without submitting a conflicting exit.
      return trade;
    }
  }

  // The row was reloaded after sync. Never use a newer row's version to write
  // a claim or finalize a close calculated from an older trade snapshot.
  if (row.updatedAt.getTime() !== new Date(trade.updatedAt).getTime()) {
    throw new Error("Broker trade changed before close; sync again.");
  }
  const preCloseAgg = aggregateExitFills(trade, normalizeExitFillsMap(trade.brokerExitFills));
  if (preCloseAgg.isOverfilled) {
    throw new Error(
      `Excessive cumulative exit fills (${preCloseAgg.totalExitedQty} vs entry ${trade.brokerFilledQty ?? 0}); manual reconciliation required before closing.`
    );
  }

  const filledQty = trade.brokerFilledQty ?? 0;
  if (filledQty <= 0) {
    throw new Error("Entry fill quantity must be reconciled before closing.");
  }

  const remainingQty = preCloseAgg.remainingQty;
  if (remainingQty <= QTY_EPSILON) {
    // All confirmed shares are already exited at the broker — NEVER submit another exit order
    // and NEVER substitute user-provided exitPrice / currentPrice / startPrice for missing fill prices.
    if (!preCloseAgg.isFullyExited || preCloseAgg.blendedExitPrice === null) {
      return trade;
    }
    const finalExitOrderId = preCloseAgg.primaryExitOrderId ?? trade.brokerExitOrderId;
    await saveBrokerPayload(
      {
        ...trade,
        brokerStatus: "CLOSED",
        brokerExitOrderId: finalExitOrderId,
        brokerExitStatus: "FILLED",
        brokerExitFilledQty: preCloseAgg.totalExitedQty,
        brokerExitFillPrice: preCloseAgg.blendedExitPrice,
        brokerRemainingQty: 0,
        fees: preCloseAgg.totalFees,
        stopLossHit: trade.stopLossHit || preCloseAgg.hasStopLossFill,
      },
      row.updatedAt,
      row.status
    );
    return closeTradeEntry(tradeId, preCloseAgg.hasStopLossFill ? "Loss" : outcome, {
      exitPrice: preCloseAgg.blendedExitPrice,
      notes: input.notes ?? buildFinalExitNotes(trade, preCloseAgg.exitFills),
      stopLossHit: trade.stopLossHit || preCloseAgg.hasStopLossFill,
    });
  }

  if (!preCloseAgg.hasConfirmedEntryPrice) {
    throw new Error("Entry fill price must be reconciled before closing.");
  }

  const nextExitAttempt = (trade.brokerExitAttempt ?? 0) + 1;
  const exitClientOrderId = buildDeterministicClientOrderId(tradeId, `x${nextExitAttempt}`);
  const claimUpdatedAt = new Date(Math.max(Date.now(), row.updatedAt.getTime() + 1));
  const claimIso = claimUpdatedAt.toISOString();
  const previousTrade = requirePayload<TradeEntry>(row, "PAPER_TRADE");
  const previousPayloadJson = row.payloadJson;
  const closeNotes = [input.notes, "Closed with broker exit reconciliation"]
    .filter(Boolean)
    .join(" | ");
  const initialExitAttempts = upsertExitAttemptRecord(
    normalizeExitAttemptsMap(trade.brokerExitAttempts),
    {
      clientOrderId: exitClientOrderId,
      status: "SUBMITTED",
      filledQty: 0,
      isTerminal: false,
      updatedAt: claimIso,
    }
  ).attempts;
  const closingClaimPayload: TradeEntry = {
    ...trade,
    brokerExitAttempt: nextExitAttempt,
    brokerExitClientOrderId: exitClientOrderId,
    brokerExitSubmittedAt: claimIso,
    brokerExitAttempts: initialExitAttempts,
    brokerCloseOutcome: outcome,
    brokerCloseNotes: closeNotes,
    brokerClosing: true,
    updatedAt: claimIso,
  };

  const claimed = await db.tradeLifecycleEntry.updateMany({
    where: { id: tradeId, kind: KIND_PAPER_TRADE, status: "Triggered", updatedAt: row.updatedAt },
    data: {
      status: "Closing",
      payloadJson: JSON.stringify(closingClaimPayload),
      updatedAt: claimUpdatedAt,
    },
  });
  if (claimed.count !== 1) {
    throw new Error("Broker close is already in progress or trade changed.");
  }

  const parsedDirection = parseDirection(trade.direction);
  const side: BrokerOrderSide = parsedDirection === "short" ? "SELL" : "BUY";

  let exit: BrokerOrderResponse | null;
  try {
    exit = await broker.closePosition(
      trade.symbol,
      side,
      remainingQty,
      input.exitPrice ?? trade.currentPrice ?? undefined,
      {
        clientOrderId: exitClientOrderId,
        executionMode: trade.executionMode,
        allowSimulated: isTradeSimulated,
      }
    );
  } catch (err) {
    if (err instanceof BrokerRejectionError) {
      // Confirmed rejection prior to order acceptance — safe to roll back "Closing".
      await rollbackClosingClaim(tradeId, claimUpdatedAt, previousPayloadJson).catch((rbErr) => {
        console.error("Failed to roll back Closing claim after broker rejection:", rbErr);
      });
      throw err;
    }

    // Ambiguous failure (timeout, network error, HTTP 5xx): attempt one deterministic
    // client_order_id lookup. If absent or lookup fails, KEEP "Closing" locked so
    // duplicate exit orders can never be submitted.
    if (broker.getOrderByClientOrderId) {
      try {
        const recovered = await broker.getOrderByClientOrderId(exitClientOrderId, {
          symbol: trade.symbol,
          submittedAfter: claimIso,
        });
        if (recovered && recovered.orderId) {
          exit = recovered;
        } else {
          throw err;
        }
      } catch (lookupErr) {
        if (lookupErr === err) {
          throw new Error(
            `Broker exit status is uncertain (${err instanceof Error ? err.message : "network error"}). Reconcile via sync before retrying.`
          );
        }
        throw new Error(
          `Broker exit status is uncertain and lookup failed (${err instanceof Error ? err.message : "network error"}). Reconcile via sync before retrying.`
        );
      }
    } else {
      throw new Error(
        `Broker exit status is uncertain (${err instanceof Error ? err.message : "network error"}). Reconcile before retrying.`
      );
    }
  }

  if (!exit || !exit.orderId) {
    // Do not blindly release "Closing" when exit outcome is uncertain; check sync once.
    const reconciled = await syncBrokerTrade(tradeId).catch(() => null);
    if (reconciled && "recordType" in reconciled) {
      return reconciled;
    }
    throw new Error(
      "Broker did not return an exit order ID; position remains locked in Closing pending reconciliation."
    );
  }

  const isTerminalZeroFillExit = isOrderTerminated(exit) && exit.filledQty <= 0;

  let updatedFills: Record<string, BrokerExitFillRecord> = {};
  let closeReconciliationRequired = false;
  let closeReconciliationReason: string | undefined;
  let emitReconciliationAlert = false;
  let legitimateZeroFillRejection = false;
  let handledOutOfBandAttempt = false;
  let alreadyFinalizedLedger: LedgerEntry | null = null;
  let postFinalizationResult: PostFinalizationResult | null = null;
  let rowStatusAfterSave = "Closing";

  try {
    row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
    if (!row) {
      throw new Error("Broker close claim was lost.");
    }

    // Handle the race where concurrent sync or another close already moved this trade to LEDGER:
    // durably reconcile and persist any late fees, authoritative fill prices, or fill contradictions/overfills.
    // Revalidate conflicting delayed close prices against the broker so stale delayed responses never
    // overwrite newer authoritative corrections.
    if (row.kind === KIND_LEDGER) {
      const ledgerSnapshot = requirePayload<LedgerEntry>(row, "LEDGER");
      const existingOrderFill = normalizeExitFillsMap(ledgerSnapshot.brokerExitFills)[exit.orderId];
      const revalidationEvidence: PostFinalizationOrderEvidence[] = [];
      let revalidatedWithBroker = false;

      if (
        !isTradeSimulated &&
        !isSimulatedOrderId(exit.orderId) &&
        existingOrderFill &&
        Math.abs(exit.filledQty - existingOrderFill.filledQty) <= QTY_EPSILON &&
        typeof exit.fillPrice === "number" &&
        Number.isFinite(exit.fillPrice) &&
        exit.fillPrice > 0 &&
        existingOrderFill.avgFillPrice !== null &&
        Math.abs(exit.fillPrice - existingOrderFill.avgFillPrice) > PRICE_EPSILON
      ) {
        const fresh = await broker.getOrder(exit.orderId).catch(() => null);
        if (fresh && fresh.orderId === exit.orderId) {
          revalidatedWithBroker = true;
          // Always reconcile ALL authoritative fields from `fresh` (filledQty, terminal status,
          // fees, timestamps, and price) through the single unified post-finalization path so
          // increased fills, overfills, or terminal regressions to zero/reduced quantities are
          // never discarded regardless of how `fresh.fillPrice` compares to persisted/delayed prices.
          const freshWithMonotonicFees: BrokerOrderResponse = {
            ...fresh,
            fees:
              typeof exit.fees === "number" && Number.isFinite(exit.fees) && exit.fees >= 0
                ? Math.max(fresh.fees ?? 0, exit.fees)
                : fresh.fees,
            clientOrderId: fresh.clientOrderId ?? exit.clientOrderId ?? exitClientOrderId,
          };
          revalidationEvidence.push({
            order: freshWithMonotonicFees,
            clientOrderId: exitClientOrderId,
            source: existingOrderFill.source ?? "manual",
          });
          // If the delayed response itself carried strictly more fills than both fresh and persisted,
          // include it too while preserving fresh's authoritative price when valid.
          if (exit.filledQty > Math.max(fresh.filledQty, existingOrderFill.filledQty) + QTY_EPSILON) {
            const freshHasValidPrice =
              typeof fresh.fillPrice === "number" &&
              Number.isFinite(fresh.fillPrice) &&
              fresh.fillPrice > 0;
            revalidationEvidence.push({
              order: {
                ...exit,
                fillPrice: freshHasValidPrice ? fresh.fillPrice : exit.fillPrice,
              },
              clientOrderId: exitClientOrderId,
              source: existingOrderFill.source ?? "manual",
            });
          }
        }
      }

      if (revalidationEvidence.length === 0) {
        revalidationEvidence.push({
          order: exit,
          clientOrderId: exitClientOrderId,
          source: existingOrderFill?.source ?? "manual",
        });
      }

      postFinalizationResult = await reconcilePostFinalizationLedger(
        tradeId,
        "delayed_close_response",
        revalidationEvidence,
        null,
        {
          requireMatchingOrderId: exit.orderId,
          requireMatchingClientOrderId: exitClientOrderId,
          revalidatedWithBroker,
        }
      );
      alreadyFinalizedLedger = postFinalizationResult.ledger;
    } else if (row.kind !== KIND_PAPER_TRADE) {
      throw new Error("Broker close claim was lost.");
    } else {
      const latestPersisted = requirePayload<TradeEntry>(row, "PAPER_TRADE");
      const persistedAttempts = normalizeExitAttemptsMap(latestPersisted.brokerExitAttempts);
      const persistedFills = normalizeExitFillsMap(latestPersisted.brokerExitFills);
      const isActiveAttempt =
        row.status === "Closing" && latestPersisted.brokerExitClientOrderId === exitClientOrderId;
      const isKnownPriorAttempt =
        Boolean(persistedAttempts[exitClientOrderId]) ||
        Boolean(persistedFills[exit.orderId]) ||
        Object.values(persistedAttempts).some((item) => item.orderId === exit.orderId);

      if (!isActiveAttempt && !isKnownPriorAttempt) {
        throw new Error(
          row.status === "Closing"
            ? "Broker close claim was superseded by another exit."
            : "Broker close claim was lost."
        );
      }

      // ALWAYS merge latest persisted fills and attempt history BEFORE evaluating zero-fill
      // rejections, rollbacks, or unlocks — regardless of whether the row is still Closing for
      // this attempt, already unlocked to Triggered, or Closing for a newer retry attempt.
      let mergedFills = normalizeExitFillsMap(closingClaimPayload.brokerExitFills);
      const closeContradictions: string[] = [];
      for (const rec of Object.values(persistedFills)) {
        const merged = upsertExitFillRecord(mergedFills, rec);
        mergedFills = merged.fills;
        if (merged.contradictionReason) closeContradictions.push(merged.contradictionReason);
      }

      const exitStatus = lifecycleStatus(exit);
      const exitIsTerminal = isOrderTerminated(exit) || exit.status === "FILLED";
      const fillMerge = upsertExitFillRecord(mergedFills, {
        orderId: exit.orderId,
        source: "manual",
        filledQty: exit.filledQty,
        avgFillPrice: exit.fillPrice,
        fees: exit.fees,
        status: exitStatus,
        isTerminal: exitIsTerminal,
        filledAt: exit.filledAt,
        evidenceUpdatedAt: exit.updatedAt ?? exit.filledAt ?? null,
      });
      updatedFills = fillMerge.fills;
      if (fillMerge.contradictionReason) {
        closeContradictions.push(fillMerge.contradictionReason);
      }

      // Merge exit attempt history to catch terminal 0 -> positive fill contradictions and
      // track matching zero-fill cancellations without false persistence alerts.
      let mergedAttempts = normalizeExitAttemptsMap(closingClaimPayload.brokerExitAttempts);
      for (const rec of Object.values(persistedAttempts)) {
        mergedAttempts = upsertExitAttemptRecord(mergedAttempts, rec).attempts;
      }
      const attemptMerge = upsertExitAttemptRecord(mergedAttempts, {
        clientOrderId: exitClientOrderId,
        orderId: exit.orderId,
        status: exitStatus,
        filledQty: exit.filledQty,
        isTerminal: exitIsTerminal,
        updatedAt: new Date().toISOString(),
      });
      mergedAttempts = attemptMerge.attempts;
      if (
        attemptMerge.contradictionReason &&
        !closeContradictions.includes(attemptMerge.contradictionReason)
      ) {
        closeContradictions.push(attemptMerge.contradictionReason);
      }

      const exitRecord = updatedFills[exit.orderId];
      // A sync can advance entry evidence while closePosition is pending. Apply the
      // response to the latest row, and only update exit details for its active claim.
      const mergedBase: TradeEntry = {
        ...latestPersisted,
        brokerExitAttempts: mergedAttempts,
      };
      if (isActiveAttempt) {
        mergedBase.brokerExitOrderId = exit.orderId;
        mergedBase.brokerExitStatus = exitRecord?.isTerminal ? exitRecord.status : exitStatus;
        mergedBase.brokerExitFilledQty = exitRecord ? exitRecord.filledQty : Math.max(0, exit.filledQty);
        mergedBase.brokerExitFillPrice = exitRecord ? exitRecord.avgFillPrice : exit.fillPrice;
      }

      const mergedAgg = aggregateExitFills(mergedBase, updatedFills);
      if (mergedAgg.isOverfilled) {
        closeContradictions.push(
          `Excessive cumulative exit fills detected: confirmed exited quantity (${mergedAgg.totalExitedQty}) exceeds confirmed entry quantity (${mergedBase.brokerFilledQty ?? 0}) by ${mergedAgg.overfillQty} across order(s) [${Object.keys(mergedAgg.exitFills).join(", ")}].`
        );
      }

      const wasAlreadyReconciliationRequired =
        latestPersisted.brokerReconciliationRequired === true;
      closeReconciliationRequired =
        wasAlreadyReconciliationRequired ||
        closeContradictions.length > 0 ||
        mergedAgg.isOverfilled;
      closeReconciliationReason =
        closeContradictions.length > 0
          ? [latestPersisted.brokerReconciliationReason, ...closeContradictions]
              .filter(Boolean)
              .join(" | ")
          : latestPersisted.brokerReconciliationReason;
      emitReconciliationAlert =
        closeReconciliationRequired &&
        (!wasAlreadyReconciliationRequired || closeContradictions.length > 0);

      if (isTerminalZeroFillExit && !exitRecord && !closeReconciliationRequired) {
        // Legitimate zero-fill cancellation/rejection with NO prior positive fills for this exit order.
        if (isActiveAttempt) {
          if (row.updatedAt.getTime() === claimUpdatedAt.getTime()) {
            const restoredWithAttempt: TradeEntry = {
              ...previousTrade,
              brokerExitAttempt: nextExitAttempt,
              brokerExitAttempts: mergedAttempts,
              brokerClosing: undefined,
            };
            await saveBrokerPayload(restoredWithAttempt, row.updatedAt, row.status, "Triggered");
          } else {
            await saveBrokerPayload(
              {
                ...latestPersisted,
                brokerExitAttempts: mergedAttempts,
                brokerExitOrderId: undefined,
                brokerExitClientOrderId: undefined,
                brokerExitSubmittedAt: undefined,
                brokerExitStatus: undefined,
                brokerExitFilledQty: undefined,
                brokerExitFillPrice: undefined,
                brokerCloseOutcome: undefined,
                brokerCloseNotes: undefined,
                brokerClosing: undefined,
              },
              row.updatedAt,
              row.status,
              "Triggered"
            );
          }
        }
        // If !isActiveAttempt (concurrent sync already unlocked a matching zero-fill cancel, or
        // a newer attempt is already running), do NOT disturb newer state and do NOT fire a false alert.
        legitimateZeroFillRejection = true;
      } else {
        rowStatusAfterSave = row.status;
        trade = await saveBrokerPayload(
          withPaperTradeProfit({
            ...mergedBase,
            fees: mergedAgg.totalFees,
            stopLossHit: mergedBase.stopLossHit || mergedAgg.hasStopLossFill,
            brokerExitFills:
              Object.keys(mergedAgg.exitFills).length > 0 ? mergedAgg.exitFills : undefined,
            brokerExitAttempts:
              Object.keys(mergedAttempts).length > 0 ? mergedAttempts : undefined,
            brokerCumulativeExitQty:
              mergedAgg.totalExitedQty > 0 ? mergedAgg.totalExitedQty : undefined,
            brokerCumulativeExitNotional:
              mergedAgg.totalExitNotional > 0 ? mergedAgg.totalExitNotional : undefined,
            brokerRemainingQty: mergedAgg.remainingQty,
            brokerOverfillQty: mergedAgg.overfillQty > 0 ? mergedAgg.overfillQty : undefined,
            brokerPartialRealizedPnl: mergedAgg.partialRealizedPnl,
            ...(closeReconciliationRequired ? { brokerReconciliationRequired: true } : {}),
            ...(closeReconciliationReason
              ? { brokerReconciliationReason: closeReconciliationReason }
              : {}),
          }),
          row.updatedAt,
          row.status
        );
        handledOutOfBandAttempt = !isActiveAttempt;
      }
    }
  } catch (persistErr) {
    console.error(
      `Broker exit order ${exit.orderId} (${broker.getBrokerType()}) was placed but could not be saved:`,
      persistErr
    );
    await alertBrokerOrderWithoutPersistence(exit);
    throw new Error(
      `Exit order ${exit.orderId} was placed with ${broker.getBrokerType()} but could not be saved. Reconcile it in the broker dashboard.`
    );
  }

  if (alreadyFinalizedLedger && postFinalizationResult) {
    if (postFinalizationResult.hasNewDiscrepancy) {
      await alertBrokerReconciliationRequired({
        tradeId,
        broker: broker.getBrokerType(),
        executionMode: trade.executionMode,
        symbol: alreadyFinalizedLedger.symbol,
        reason: `Post-finalization broker discrepancy: ${postFinalizationResult.newDiscrepancyKeys.join(" | ")}`,
        orderIds: [
          alreadyFinalizedLedger.brokerOrderId,
          ...Object.keys(alreadyFinalizedLedger.brokerExitFills ?? {}),
          exit.orderId,
        ].filter(Boolean) as string[],
      });
    }
    if (postFinalizationResult.discrepancyReasons.length > 0) {
      throw new Error(
        `Post-finalization broker discrepancy detected for order ${exit.orderId}: ${postFinalizationResult.discrepancyReasons.join(" | ")}`
      );
    }
    return alreadyFinalizedLedger;
  }

  if (legitimateZeroFillRejection) {
    throw new BrokerRejectionError(
      `Broker exit order ${exit.orderId} was ${exit.status.toLowerCase()}; position remains open.`,
      "BROKER_CLOSE_REJECTED"
    );
  }

  if (closeReconciliationRequired) {
    if (emitReconciliationAlert) {
      await alertBrokerReconciliationRequired({
        tradeId,
        broker: broker.getBrokerType(),
        executionMode: trade.executionMode,
        symbol: trade.symbol,
        reason: closeReconciliationReason || "Broker exit discrepancy detected.",
        orderIds: [trade.brokerOrderId, ...Object.keys(updatedFills)].filter(Boolean) as string[],
      });
    }
    return trade;
  }

  const finalAgg = aggregateExitFills(trade, updatedFills);

  // If this delayed response belonged to an already-unlocked or superseded attempt:
  // - If row is still Triggered and late evidence (e.g. delayed fill price) now completes
  //   a full non-contradictory exit, finalize cleanly to LEDGER.
  // - Otherwise return the persisted merged trade without disturbing a newer attempt's Closing lock.
  if (handledOutOfBandAttempt) {
    if (
      rowStatusAfterSave === "Triggered" &&
      finalAgg.isFullyExited &&
      finalAgg.blendedExitPrice !== null &&
      finalAgg.blendedExitPrice > 0
    ) {
      try {
        const finalExitOrderId = finalAgg.primaryExitOrderId ?? exit.orderId;
        trade = await saveBrokerPayload(
          {
            ...trade,
            brokerStatus: "CLOSED",
            brokerExitOrderId: finalExitOrderId,
            brokerExitStatus: "FILLED",
            brokerExitFilledQty: finalAgg.totalExitedQty,
            brokerExitFillPrice: finalAgg.blendedExitPrice,
            brokerCumulativeExitQty: finalAgg.totalExitedQty,
            brokerCumulativeExitNotional: finalAgg.totalExitNotional,
            brokerRemainingQty: 0,
            fees: finalAgg.totalFees,
            stopLossHit: trade.stopLossHit || finalAgg.hasStopLossFill,
          },
          new Date(trade.updatedAt),
          "Triggered"
        );
        return await closeTradeEntry(tradeId, finalAgg.hasStopLossFill ? "Loss" : outcome, {
          exitPrice: finalAgg.blendedExitPrice,
          notes: buildFinalExitNotes(trade, finalAgg.exitFills),
          stopLossHit: trade.stopLossHit || finalAgg.hasStopLossFill,
        });
      } catch (persistErr) {
        await alertBrokerOrderWithoutPersistence(exit);
        throw persistErr;
      }
    }
    return trade;
  }

  // If the exit order immediately terminated with a partial fill (< remainingQty),
  // confirmed fills are already stored in brokerExitFills; unlock "Closing" -> "Triggered".
  if (isOrderTerminated(exit) && finalAgg.remainingQty > QTY_EPSILON) {
    return saveBrokerPayload(
      {
        ...trade,
        brokerExitOrderId: undefined,
        brokerExitClientOrderId: undefined,
        brokerExitSubmittedAt: undefined,
        brokerExitStatus: undefined,
        brokerExitFilledQty: undefined,
        brokerExitFillPrice: undefined,
        brokerCloseOutcome: undefined,
        brokerCloseNotes: undefined,
        brokerClosing: undefined,
      },
      new Date(trade.updatedAt),
      "Closing",
      "Triggered"
    );
  }

  if (!finalAgg.isFullyExited || !finalAgg.blendedExitPrice || finalAgg.blendedExitPrice <= 0) {
    return trade;
  }

  try {
    trade = await saveBrokerPayload(
      {
        ...trade,
        brokerStatus: "CLOSED",
        brokerExitStatus: "FILLED",
        brokerExitFilledQty: finalAgg.totalExitedQty,
        brokerExitFillPrice: finalAgg.blendedExitPrice,
        brokerCumulativeExitQty: finalAgg.totalExitedQty,
        brokerCumulativeExitNotional: finalAgg.totalExitNotional,
        brokerRemainingQty: 0,
        fees: finalAgg.totalFees,
        stopLossHit: trade.stopLossHit || finalAgg.hasStopLossFill,
      },
      new Date(trade.updatedAt),
      "Closing"
    );
    return await closeTradeEntry(tradeId, finalAgg.hasStopLossFill ? "Loss" : outcome, {
      exitPrice: finalAgg.blendedExitPrice,
      notes: buildFinalExitNotes(trade, finalAgg.exitFills),
      stopLossHit: trade.stopLossHit || finalAgg.hasStopLossFill,
    });
  } catch (persistErr) {
    await alertBrokerOrderWithoutPersistence(exit);
    throw persistErr;
  }
}
