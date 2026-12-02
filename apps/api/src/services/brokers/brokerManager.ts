import { AlpacaBrokerConnector } from "./alpaca";
import { CoinbaseBrokerConnector } from "./coinbase";
import type {
  BrokerAccount,
  BrokerConnector,
  BrokerExecutionMode,
  BrokerOrderResponse,
  BrokerPosition,
  BrokerType,
  BrokerLifecycleStatus,
} from "./types";
import {
  cancelUnfilledBrokerOrder,
  closeTradeEntry,
  getWatchlistEntry,
  KIND_PAPER_TRADE,
  listLedgerEntries,
  type LedgerEntry,
  type TradeEntry,
  type WatchlistEntry,
} from "../watchlist";
import { evaluateTradeGate } from "../tradeGatekeeper";
import { getDb } from "../db";
import { alertBrokerOrderWithoutPersistence, hasBrokerPersistenceAlertDestination } from "./persistenceAlert";

const alpacaConnector = new AlpacaBrokerConnector();
const coinbaseConnector = new CoinbaseBrokerConnector();

export function getBrokerConnector(brokerType: BrokerType): BrokerConnector {
  if (brokerType === "COINBASE") return coinbaseConnector;
  return alpacaConnector;
}

export function selectBrokerForSymbol(symbol: string): BrokerConnector {
  const clean = symbol.trim().toUpperCase();
  const isCrypto =
    clean.includes("/") ||
    clean.includes("-") ||
    ["BTC", "ETH", "SOL", "DOGE", "XRP", "ADA", "AVAX"].some(
      (coin) => clean === coin || clean.startsWith(`${coin}/`) || clean.startsWith(`${coin}-`)
    );

  return isCrypto ? coinbaseConnector : alpacaConnector;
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
  broker?: BrokerType;
  executionMode?: BrokerExecutionMode;
  quantity?: number;
  entryPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  notes?: string;
};

export async function executeBrokerTrade(
  watchlistEntryOrId: string | WatchlistEntry,
  options: ExecuteBrokerTradeOptions = {}
): Promise<
  | { entry: TradeEntry; order: BrokerOrderResponse }
  | { rejected: true; reasons: string[]; checklist?: unknown }
  | null
> {
  const previousEntry =
    typeof watchlistEntryOrId === "object" && watchlistEntryOrId !== null
      ? watchlistEntryOrId
      : await getWatchlistEntry(watchlistEntryOrId);

  if (!previousEntry) {
    return null;
  }

  const entryPrice = options.entryPrice ?? previousEntry.startPrice ?? null;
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
    closedTrades: process.env.DATABASE_URL ? await listLedgerEntries() : [],
  });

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
      reasons: [`Requested quantity must be greater than zero and no more than the risk-sized maximum of ${evaluation.calculated.positionSize} units.`],
      checklist: evaluation.checklist,
    };
  }

  // Select broker connector
  const broker = options.broker
    ? getBrokerConnector(options.broker)
    : selectBrokerForSymbol(previousEntry.symbol);

  if (!process.env.DATABASE_URL && broker.isConfigured()) {
    throw new Error("DATABASE_URL is required before submitting broker orders.");
  }
  if (broker.isConfigured() && !hasBrokerPersistenceAlertDestination()) {
    throw new Error("A broker persistence alert webhook or SMS destination is required before submitting broker orders.");
  }

  const direction = (previousEntry.direction ?? "").toUpperCase();
  const side = direction.includes("BEAR") || direction.includes("SHORT") ? "SELL" : "BUY";
  const qty = options.quantity ?? evaluation.calculated.positionSize;
  // The gate rejects setups without a positive entry price, so this is set here.
  const referencePrice = entryPrice as number;

  // Submit order to broker. limitPrice is the reference price used for
  // simulated fills; live market orders ignore it.
  const order = await broker.submitOrder({
    symbol: previousEntry.symbol,
    side,
    qty,
    type: "MARKET",
    limitPrice: referencePrice,
    stopLoss,
    takeProfit,
    executionMode: options.executionMode || "PAPER",
  });

  const nowIso = new Date().toISOString();
  const brokerStatus = lifecycleStatus(order);
  if (order.status === "REJECTED" || brokerStatus === "CANCELED") {
    throw new Error(`Broker did not accept order ${order.orderId} (${order.status}).`);
  }
  const filledQty = Math.max(0, order.filledQty);
  const fillPrice = filledQty > 0 ? order.fillPrice : null;

  // Build trade entry with broker tracking metadata
  const trade: TradeEntry = {
    ...previousEntry,
    status: "Triggered",
    gateStatus: "APPROVED",
    gateReasons: [],
    gateChecklist: evaluation.checklist,
    entryDate: filledQty > 0 ? order.filledAt : null,
    entryPrice: fillPrice,
    currentPrice: fillPrice,
    currentProfitLoss: filledQty > 0 ? 0 : null,
    currentProfitLossPercent: filledQty > 0 ? 0 : null,
    quantity: filledQty,
    stopLoss: stopLoss ?? null,
    takeProfit: takeProfit ?? null,
    fees: 0,
    slippage: 0,
    stopLossHit: false,
    notes: options.notes || `Executed via ${broker.getBrokerType()} (${order.executionMode} - Order ID: ${order.orderId})`,
    triggeredAt: nowIso,
    triggerPrice: fillPrice,
    triggerReason: `Broker ${broker.getBrokerType()} order ${brokerStatus.toLowerCase()}`,
    updatedAt: nowIso,
  };

  // Add broker-specific properties to the persisted JSON payload
  const extendedTradePayload = {
    ...trade,
    brokerProvider: broker.getBrokerType(),
    brokerOrderId: order.orderId,
    executionMode: order.executionMode,
    brokerStatus,
    brokerRequestedQty: order.qty,
    brokerFilledQty: filledQty,
    brokerFilledAt: filledQty > 0 ? order.filledAt : null,
    brokerFillPrice: fillPrice,
  };

  if (process.env.DATABASE_URL) {
    try {
      const db = await getDb();
      await db.$transaction([
        db.tradeLifecycleEntry.delete({
          where: { id: previousEntry.id },
        }),
        db.tradeLifecycleEntry.create({
          data: {
            id: previousEntry.id,
            kind: KIND_PAPER_TRADE,
            symbol: previousEntry.symbol,
            status: "Triggered",
            ledgerId: null,
            payloadJson: JSON.stringify(extendedTradePayload),
            createdAt: new Date(previousEntry.createdAt),
            updatedAt: new Date(nowIso),
          },
        }),
      ]);
    } catch (err) {
      // The broker order already exists, so losing track of it silently is the
      // worst outcome. Surface the order id so it can be reconciled by hand.
      console.error(
        `Broker order ${order.orderId} (${broker.getBrokerType()}) was placed but could not be saved:`,
        err
      );
      await alertBrokerOrderWithoutPersistence(order);
      throw new Error(
        `Order ${order.orderId} was placed with ${broker.getBrokerType()} but could not be saved. Reconcile it in the broker dashboard.`
      );
    }
  }

  return { entry: extendedTradePayload as unknown as TradeEntry, order };
}

function lifecycleStatus(order: BrokerOrderResponse): BrokerLifecycleStatus {
  if (order.status === "CANCELED" && order.filledQty <= 0) return "CANCELED";
  if (order.filledQty > 0 && (order.status === "PARTIALLY_FILLED" || order.filledQty < order.qty)) return "PARTIALLY_FILLED";
  if (order.status === "FILLED" && order.filledQty > 0) return "FILLED";
  return "SUBMITTED";
}

function isSimulatedOrder(orderId: string) {
  return orderId.startsWith("alpaca-sim-") || orderId.startsWith("coinbase-sim-") ||
    orderId.startsWith("alpaca-exit-sim-") || orderId.startsWith("coinbase-exit-sim-");
}

async function saveBrokerPayload(entry: TradeEntry, rowUpdatedAt: Date, rowStatus: string, nextStatus = rowStatus): Promise<TradeEntry> {
  const db = await getDb();
  const updatedAt = new Date(Math.max(Date.now(), rowUpdatedAt.getTime() + 1));
  const next = { ...entry, updatedAt: updatedAt.toISOString() };
  const changed = await db.tradeLifecycleEntry.updateMany({
    where: { id: entry.id, kind: KIND_PAPER_TRADE, status: rowStatus, updatedAt: rowUpdatedAt },
    data: { payloadJson: JSON.stringify(next), status: nextStatus, updatedAt },
  });
  if (changed.count !== 1) throw new Error("Broker trade changed during reconciliation; sync again.");
  return next;
}

export async function syncBrokerTrade(tradeId: string): Promise<TradeEntry | LedgerEntry | null> {
  const db = await getDb();
  const row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
  if (!row) return null;
  if (row.kind === "LEDGER") return JSON.parse(row.payloadJson) as LedgerEntry;
  if (row.kind !== KIND_PAPER_TRADE) return null;

  let trade = JSON.parse(row.payloadJson) as TradeEntry;
  if (!trade.brokerOrderId || !trade.brokerProvider) return trade;
  const broker = getBrokerConnector(trade.brokerProvider);

  if (!isSimulatedOrder(trade.brokerOrderId)) {
    const order = await broker.getOrder(trade.brokerOrderId);
    if (!order || order.orderId !== trade.brokerOrderId) {
      throw new Error(`Could not reconcile broker entry order ${trade.brokerOrderId}.`);
    }
    const filledQty = Math.max(0, order.filledQty);
    const fillPrice = filledQty > 0 ? order.fillPrice : null;
    trade = {
      ...trade,
      brokerStatus: lifecycleStatus(order),
      brokerFilledQty: filledQty,
      brokerEntryOrderCanceled: order.status === "CANCELED",
      brokerRequestedQty: order.qty || trade.brokerRequestedQty,
      brokerFillPrice: fillPrice,
      brokerFilledAt: filledQty > 0 ? order.filledAt : null,
      quantity: filledQty,
      entryPrice: fillPrice,
      entryDate: filledQty > 0 ? order.filledAt : null,
      currentPrice: fillPrice ?? trade.currentPrice,
    };
  }

  if (trade.brokerExitOrderId) {
    if (!isSimulatedOrder(trade.brokerExitOrderId)) {
      const exit = await broker.getOrder(trade.brokerExitOrderId);
      if (!exit || exit.orderId !== trade.brokerExitOrderId) {
        throw new Error(`Could not reconcile broker exit order ${trade.brokerExitOrderId}.`);
      }
      trade = {
        ...trade,
        brokerExitStatus: lifecycleStatus(exit),
        brokerExitFilledQty: exit.filledQty,
        brokerExitFillPrice: exit.fillPrice,
      };
    }
  }

  trade = await saveBrokerPayload(trade, row.updatedAt, row.status);

  if (trade.brokerExitOrderId && trade.brokerExitStatus === "CANCELED" &&
      (trade.brokerExitFilledQty ?? 0) === 0) {
    const retryable: TradeEntry = {
      ...trade,
      brokerExitOrderId: undefined,
      brokerExitStatus: undefined,
      brokerExitFilledQty: undefined,
      brokerExitFillPrice: undefined,
      brokerCloseOutcome: undefined,
      brokerCloseNotes: undefined,
    };
    return saveBrokerPayload(retryable, new Date(trade.updatedAt), row.status, "Triggered");
  }

  if (trade.brokerExitOrderId && trade.brokerExitStatus === "FILLED" &&
      (trade.brokerExitFilledQty ?? 0) >= (trade.brokerFilledQty ?? 0) &&
      (trade.brokerExitFillPrice ?? 0) > 0 && trade.brokerCloseOutcome) {
    const closed = await saveBrokerPayload({ ...trade, brokerStatus: "CLOSED" }, new Date(trade.updatedAt), row.status);
    return closeTradeEntry(tradeId, trade.brokerCloseOutcome, {
      exitPrice: closed.brokerExitFillPrice,
      notes: closed.brokerCloseNotes,
    });
  }

  if (trade.brokerStatus === "CANCELED" && (trade.brokerFilledQty ?? 0) === 0) {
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
  const initial = JSON.parse(row.payloadJson) as TradeEntry;
  if (!initial.brokerOrderId || !initial.brokerProvider) {
    return closeTradeEntry(tradeId, outcome, input);
  }

  let trade = await syncBrokerTrade(tradeId);
  if (!trade || "recordType" in trade) return trade;
  row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
  if (!row || row.kind !== KIND_PAPER_TRADE) return null;
  const broker = getBrokerConnector(trade.brokerProvider!);

  if (trade.brokerExitOrderId) return trade;
  if (row.status === "Closing") {
    throw new Error("Broker close state is unknown; reconcile the broker order before retrying.");
  }

  if ((trade.brokerStatus === "SUBMITTED" || trade.brokerStatus === "PARTIALLY_FILLED") && !trade.brokerEntryOrderCanceled) {
    const canceled = await broker.cancelOrder(trade.brokerOrderId!);
    if (!canceled) throw new Error("Could not confirm cancellation of the open entry order.");
    trade = await syncBrokerTrade(tradeId);
    if (!trade || "recordType" in trade) return trade;
    row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
    if (!row || row.kind !== KIND_PAPER_TRADE) return null;
    if (trade.brokerStatus === "SUBMITTED" ||
        (trade.brokerStatus === "PARTIALLY_FILLED" && !trade.brokerEntryOrderCanceled)) return trade;
  }

  const filledQty = trade.brokerFilledQty ?? 0;
  if (filledQty <= 0 || !trade.entryPrice || trade.entryPrice <= 0) {
    throw new Error("Entry fill quantity and price must be reconciled before closing.");
  }

  const claimed = await db.tradeLifecycleEntry.updateMany({
    where: { id: tradeId, kind: KIND_PAPER_TRADE, status: "Triggered", updatedAt: row.updatedAt },
    data: { status: "Closing", updatedAt: new Date() },
  });
  if (claimed.count !== 1) throw new Error("Broker close is already in progress or trade changed.");

  const direction = String(trade.direction ?? "").toUpperCase();
  const side = direction.includes("BEAR") || direction.includes("SHORT") ? "SELL" : "BUY";
  const exit = await broker.closePosition(trade.symbol, side, filledQty, input.exitPrice ?? trade.currentPrice ?? undefined);
  if (!exit || !exit.orderId) {
    throw new Error("Broker did not return an exit order; reconcile the position manually.");
  }
  if (exit.status === "REJECTED" || exit.status === "CANCELED") {
    throw new Error(`Broker exit order ${exit.orderId} was ${exit.status.toLowerCase()}; position remains open.`);
  }

  row = await db.tradeLifecycleEntry.findUnique({ where: { id: tradeId } });
  if (!row || row.status !== "Closing") throw new Error("Broker close claim was lost.");
  const notes = [input.notes, "Closed with broker exit reconciliation"].filter(Boolean).join(" | ");
  trade = await saveBrokerPayload({
    ...trade,
    brokerExitOrderId: exit.orderId,
    brokerExitStatus: lifecycleStatus(exit),
    brokerExitFilledQty: exit.filledQty,
    brokerExitFillPrice: exit.fillPrice,
    brokerCloseOutcome: outcome,
    brokerCloseNotes: notes,
  }, row.updatedAt, row.status);

  if (trade.brokerExitStatus !== "FILLED" || (trade.brokerExitFilledQty ?? 0) < filledQty ||
      (trade.brokerExitFillPrice ?? 0) <= 0) return trade;
  trade = await saveBrokerPayload({ ...trade, brokerStatus: "CLOSED" }, new Date(trade.updatedAt), "Closing");
  return closeTradeEntry(tradeId, outcome, { exitPrice: trade.brokerExitFillPrice, notes });
}
