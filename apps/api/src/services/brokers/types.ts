export type BrokerType = "ALPACA" | "COINBASE" | "SIMULATED";

export type BrokerExecutionMode = "PAPER" | "LIVE";

export type BrokerOrderStatus =
  | "SUBMITTED"
  | "ACCEPTED"
  | "FILLED"
  | "PARTIALLY_FILLED"
  | "CANCELED"
  | "REJECTED";

export type BrokerLifecycleStatus =
  | "SUBMITTED"
  | "PARTIALLY_FILLED"
  | "FILLED"
  | "CANCELED"
  | "REJECTED"
  | "CLOSED";

const TERMINAL_CANCELED_STATUSES = new Set([
  "CANCELED",
  "CANCELLED",
  "EXPIRED",
  "DONE_FOR_DAY",
]);

const TERMINAL_REJECTED_STATUSES = new Set(["REJECTED", "FAILED"]);

export function isTerminalCanceledStatus(status: unknown): boolean {
  return TERMINAL_CANCELED_STATUSES.has(String(status ?? "").trim().toUpperCase());
}

export function isTerminalRejectedStatus(status: unknown): boolean {
  return TERMINAL_REJECTED_STATUSES.has(String(status ?? "").trim().toUpperCase());
}

export function normalizeBrokerOrderStatus(
  status: unknown,
  filledQty: number,
  requestedQty: number
): BrokerOrderStatus {
  if (requestedQty > 0 && filledQty >= requestedQty) return "FILLED";
  if (filledQty > 0) return "PARTIALLY_FILLED";
  if (isTerminalCanceledStatus(status)) return "CANCELED";
  if (isTerminalRejectedStatus(status)) return "REJECTED";
  return "SUBMITTED";
}

export function isSimulatedOrderId(orderId: string): boolean {
  return (
    orderId.startsWith("alpaca-sim-") ||
    orderId.startsWith("alpaca-exit-sim-") ||
    orderId.startsWith("coinbase-sim-") ||
    orderId.startsWith("coinbase-exit-sim-") ||
    orderId.startsWith("sim-")
  );
}

/**
 * Thrown when a broker definitively rejects a request prior to order acceptance
 * (e.g., validation error, mode mismatch, unsupported spot short, HTTP 400/403/422).
 * Callers can safely roll back pre-execution DB locks when catching this error.
 */
export class BrokerRejectionError extends Error {
  readonly code: string;
  readonly statusCode?: number;

  constructor(message: string, code = "BROKER_ORDER_REJECTED", statusCode?: number) {
    super(message);
    this.name = "BrokerRejectionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type BrokerOrderSide = "BUY" | "SELL";

export type BrokerOrderType = "MARKET" | "LIMIT" | "BRACKET";

export type BrokerChildOrder = {
  orderId: string;
  side: BrokerOrderSide;
  qty: number;
  filledQty: number;
  status: BrokerOrderStatus;
  isCanceled?: boolean;
  isRejected?: boolean;
  rawStatus?: string;
  rejectionReason?: string;
  fillPrice: number | null;
  filledAt: string | null;
  updatedAt?: string | null;
  fees?: number;
  orderType?: string;
  role?: "take_profit" | "stop_loss" | "protective" | "unknown";
};

export type BrokerExitFillRecord = {
  orderId: string;
  source: "manual" | "take_profit" | "stop_loss" | "protective";
  filledQty: number;
  avgFillPrice: number | null;
  fees?: number;
  status: BrokerLifecycleStatus;
  isTerminal: boolean;
  filledAt?: string | null;
  evidenceUpdatedAt?: string | null;
  supersededPrices?: number[];
};

export type BrokerExitAttemptRecord = {
  clientOrderId: string;
  orderId?: string;
  status: BrokerLifecycleStatus;
  filledQty: number;
  isTerminal: boolean;
  updatedAt: string;
};

export type BrokerLedgerOriginalSnapshot = {
  finalizedAt: string;
  quantity: number | null;
  entryPrice: number | null;
  exitPrice: number | null;
  fees: number | null;
  profitLoss: number | null;
  profitLossPercent: number | null;
  outcome?: "Win" | "Loss";
  brokerCumulativeExitQty?: number;
  brokerExitFills?: Record<string, BrokerExitFillRecord>;
};

export type BrokerPostFinalizationOrderChange = {
  role: "entry" | "exit";
  orderId: string;
  clientOrderId?: string;
  previousFilledQty?: number;
  nextFilledQty?: number;
  previousPrice?: number | null;
  nextPrice?: number | null;
  previousFees?: number;
  nextFees?: number;
  contradictionReason?: string;
};

export type BrokerPostFinalizationEvent = {
  eventId: string;
  recordedAt: string;
  source: "delayed_close_response" | "ledger_sync";
  orderId?: string;
  clientOrderId?: string;
  affectedOrderIds?: string[];
  affectedClientOrderIds?: string[];
  orderChanges?: BrokerPostFinalizationOrderChange[];
  kind: "correction" | "discrepancy";
  summary: string;
  changes?: {
    previousEntryPrice?: number | null;
    nextEntryPrice?: number | null;
    previousExitPrice?: number | null;
    nextExitPrice?: number | null;
    previousFees?: number | null;
    nextFees?: number | null;
    previousProfitLoss?: number | null;
    nextProfitLoss?: number | null;
    previousCumulativeExitQty?: number;
    nextCumulativeExitQty?: number;
    overfillQty?: number;
  };
};

export type BrokerClientOrderLookupOptions = {
  symbol?: string;
  submittedAfter?: string;
};

export type BrokerClosePositionOptions = {
  clientOrderId?: string;
  executionMode?: BrokerExecutionMode;
  allowSimulated?: boolean;
};

export type BrokerAccount = {
  broker: BrokerType;
  accountId: string;
  status: string;
  currency: string;
  cash: number;
  portfolioValue: number;
  buyingPower: number;
  isLive: boolean;
  isConfigured: boolean;
  isSimulated?: boolean;
  error?: string;
};

export type BrokerPosition = {
  symbol: string;
  qty: number;
  entryPrice: number;
  currentPrice: number;
  unrealizedPl: number;
  unrealizedPlPercent: number;
  side: "long" | "short";
};

export type BrokerOrderRequest = {
  symbol: string;
  side: BrokerOrderSide;
  qty: number;
  type?: "MARKET" | "LIMIT";
  limitPrice?: number;
  stopLoss?: number;
  takeProfit?: number;
  timeInForce?: "gtc" | "day" | "ioc";
  executionMode?: BrokerExecutionMode;
  clientOrderId?: string;
};

export type BrokerOrderResponse = {
  broker: BrokerType;
  orderId: string;
  clientOrderId?: string;
  symbol: string;
  side: BrokerOrderSide;
  qty: number;
  filledQty: number;
  status: BrokerOrderStatus;
  isCanceled?: boolean;
  isRejected?: boolean;
  rawStatus?: string;
  rejectionReason?: string;
  fillPrice: number | null;
  fees?: number;
  submittedAt: string;
  filledAt: string | null;
  updatedAt?: string | null;
  executionMode: BrokerExecutionMode;
  simulated?: boolean;
  attachedOrderId?: string;
  legs?: BrokerChildOrder[];
  raw?: unknown;
};

export interface BrokerConnector {
  getBrokerType(): BrokerType;
  getExecutionMode(): BrokerExecutionMode;
  isConfigured(): boolean;
  isSimulated(): boolean;
  getAccount(): Promise<BrokerAccount>;
  getPositions(): Promise<BrokerPosition[]>;
  submitOrder(request: BrokerOrderRequest): Promise<BrokerOrderResponse>;
  getOrder(orderId: string): Promise<BrokerOrderResponse | null>;
  getOrderByClientOrderId?(
    clientOrderId: string,
    options?: BrokerClientOrderLookupOptions
  ): Promise<BrokerOrderResponse | null>;
  cancelOrder(orderId: string): Promise<boolean>;
  closePosition(
    symbol: string,
    side: BrokerOrderSide,
    qty: number,
    referencePrice?: number,
    options?: BrokerClosePositionOptions
  ): Promise<BrokerOrderResponse | null>;
}
