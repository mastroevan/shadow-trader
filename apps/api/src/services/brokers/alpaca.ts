import { randomUUID } from "node:crypto";
import { fetchTextWithTimeout } from "../../utils/fetchWithTimeout";
import {
  BrokerRejectionError,
  isSimulatedOrderId,
  isTerminalCanceledStatus,
  isTerminalRejectedStatus,
  normalizeBrokerOrderStatus,
  type BrokerAccount,
  type BrokerChildOrder,
  type BrokerClientOrderLookupOptions,
  type BrokerClosePositionOptions,
  type BrokerConnector,
  type BrokerExecutionMode,
  type BrokerOrderRequest,
  type BrokerOrderResponse,
  type BrokerOrderSide,
  type BrokerPosition,
  type BrokerType,
} from "./types";

const ALPACA_PAPER_HOST = "paper-api.alpaca.markets";
const ALPACA_LIVE_HOST = "api.alpaca.markets";

type AlpacaRawOrder = {
  id?: string;
  client_order_id?: string;
  symbol?: string;
  side?: string;
  qty?: string;
  filled_qty?: string;
  status?: string;
  filled_avg_price?: string | null;
  submitted_at?: string;
  filled_at?: string | null;
  type?: string;
  order_type?: string;
  order_class?: string;
  legs?: AlpacaRawOrder[] | null;
};

type AlpacaRawAccount = {
  id?: string;
  account_number?: string;
  status?: string;
  currency?: string;
  cash?: string;
  portfolio_value?: string;
  buying_power?: string;
};

type AlpacaRawPosition = {
  symbol?: string;
  qty?: string;
  avg_entry_price?: string;
  current_price?: string;
  unrealized_pl?: string;
  unrealized_plpc?: string;
  side?: string;
};

function parseAlpacaExecutionMode(raw: string | undefined): boolean {
  const normalized = (raw || "paper").trim().toLowerCase();
  if (normalized === "paper") return false;
  if (normalized === "live") return true;
  throw new BrokerRejectionError(
    `Unsupported ALPACA_EXECUTION_MODE '${raw}'. Expected 'paper' or 'live'.`,
    "INVALID_EXECUTION_MODE"
  );
}

function validateAlpacaBaseUrl(baseUrl: string, isLive: boolean): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new BrokerRejectionError(
      `Invalid ALPACA_BASE_URL '${baseUrl}'.`,
      "INVALID_BROKER_CONFIG"
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!isLive && host === ALPACA_LIVE_HOST) {
    throw new BrokerRejectionError(
      "Refusing to use live Alpaca endpoint (api.alpaca.markets) while ALPACA_EXECUTION_MODE is paper.",
      "EXECUTION_MODE_URL_MISMATCH"
    );
  }
  if (isLive && host === ALPACA_PAPER_HOST) {
    throw new BrokerRejectionError(
      "Refusing to use paper Alpaca endpoint (paper-api.alpaca.markets) while ALPACA_EXECUTION_MODE is live.",
      "EXECUTION_MODE_URL_MISMATCH"
    );
  }
  return trimmed;
}

export function normalizeAlpacaSymbol(symbol: string): string {
  const clean = symbol.trim().toUpperCase();
  if (clean.includes("/")) {
    return clean.split("/")[0];
  }
  // Preserve equity share classes like BRK-B -> BRK.B; strip only quote pairs like BTC-USD.
  const hyphenParts = clean.split("-");
  if (hyphenParts.length === 2) {
    const [base, suffix] = hyphenParts;
    if (["USD", "USDT", "USDC", "EUR", "GBP"].includes(suffix)) {
      return base;
    }
    if (/^[A-Z]$/.test(suffix)) {
      return `${base}.${suffix}`;
    }
  }
  return clean;
}

export function formatAlpacaPrice(price: number): string {
  if (!Number.isFinite(price) || price <= 0) {
    throw new BrokerRejectionError(
      `Alpaca price must be a positive finite number (received ${price}).`,
      "INVALID_ORDER_PRICE"
    );
  }
  return price >= 1 ? price.toFixed(2) : price.toFixed(4);
}

function mapAlpacaLeg(leg: AlpacaRawOrder): BrokerChildOrder {
  const qty = parseFloat(leg.qty || "0") || 0;
  const filledQty = parseFloat(leg.filled_qty || "0") || 0;
  const orderType = (leg.type || leg.order_type || "").toLowerCase();
  const role: BrokerChildOrder["role"] = orderType.includes("stop")
    ? "stop_loss"
    : orderType === "limit"
      ? "take_profit"
      : "unknown";
  const status = normalizeBrokerOrderStatus(leg.status, filledQty, qty);
  return {
    orderId: leg.id || "",
    side: (leg.side || "SELL").toUpperCase() as BrokerOrderSide,
    qty,
    filledQty,
    status,
    isCanceled: isTerminalCanceledStatus(leg.status),
    isRejected: isTerminalRejectedStatus(leg.status),
    rawStatus: leg.status,
    fillPrice: leg.filled_avg_price ? parseFloat(leg.filled_avg_price) : null,
    filledAt: leg.filled_at || null,
    updatedAt: (leg as { updated_at?: string | null }).updated_at || null,
    orderType: orderType || undefined,
    role,
  };
}

export class AlpacaBrokerConnector implements BrokerConnector {
  private apiKey: string;
  private secretKey: string;
  private baseUrl: string;
  private isLive: boolean;

  constructor() {
    this.apiKey = (process.env.ALPACA_API_KEY_ID || "").trim();
    this.secretKey = (process.env.ALPACA_API_SECRET_KEY || "").trim();
    this.isLive = parseAlpacaExecutionMode(process.env.ALPACA_EXECUTION_MODE);
    const defaultUrl = this.isLive
      ? `https://${ALPACA_LIVE_HOST}`
      : `https://${ALPACA_PAPER_HOST}`;
    this.baseUrl = validateAlpacaBaseUrl(
      process.env.ALPACA_BASE_URL || defaultUrl,
      this.isLive
    );
  }

  getBrokerType(): BrokerType {
    return "ALPACA";
  }

  getExecutionMode(): BrokerExecutionMode {
    return this.isLive ? "LIVE" : "PAPER";
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.secretKey);
  }

  isSimulated(): boolean {
    return !this.isConfigured();
  }

  private assertExecutionModeAllowed(requestedMode?: BrokerExecutionMode): void {
    const connectorMode = this.getExecutionMode();
    if (connectorMode === "LIVE") {
      if (requestedMode !== "LIVE") {
        throw new BrokerRejectionError(
          `Execution mode mismatch: requested '${requestedMode ?? "PAPER"}' cannot submit to a LIVE Alpaca connector.`,
          "EXECUTION_MODE_MISMATCH"
        );
      }
      if (!this.isConfigured()) {
        throw new BrokerRejectionError(
          "Alpaca API keys are required for LIVE execution mode.",
          "BROKER_NOT_CONFIGURED"
        );
      }
      return;
    }

    if (requestedMode === "LIVE") {
      throw new BrokerRejectionError(
        `Execution mode mismatch: requested 'LIVE' cannot submit to a ${connectorMode} Alpaca connector.`,
        "EXECUTION_MODE_MISMATCH"
      );
    }
  }

  private getHeaders(): Record<string, string> {
    return {
      "APCA-API-KEY-ID": this.apiKey,
      "APCA-API-SECRET-KEY": this.secretKey,
      "Content-Type": "application/json",
    };
  }

  private mapAlpacaOrderResponse(
    data: AlpacaRawOrder,
    fallbackSymbol: string,
    fallbackSide: BrokerOrderSide,
    fallbackQty: number
  ): BrokerOrderResponse {
    const requestedQty = parseFloat(data.qty || "") || fallbackQty;
    const filledQty = parseFloat(data.filled_qty || "0") || 0;
    const legs = Array.isArray(data.legs)
      ? data.legs.filter((leg) => Boolean(leg?.id)).map(mapAlpacaLeg)
      : undefined;

    return {
      broker: "ALPACA",
      orderId: data.id || "",
      clientOrderId: data.client_order_id,
      symbol: data.symbol || fallbackSymbol,
      side: ((data.side || fallbackSide).toUpperCase() as BrokerOrderSide),
      qty: requestedQty,
      filledQty,
      status: normalizeBrokerOrderStatus(data.status, filledQty, requestedQty),
      isCanceled: isTerminalCanceledStatus(data.status),
      isRejected: isTerminalRejectedStatus(data.status),
      rawStatus: data.status,
      fillPrice: data.filled_avg_price ? parseFloat(data.filled_avg_price) : null,
      submittedAt: data.submitted_at || new Date().toISOString(),
      filledAt: data.filled_at || null,
      updatedAt: (data as { updated_at?: string | null }).updated_at || null,
      executionMode: this.getExecutionMode(),
      simulated: false,
      ...(legs && legs.length > 0 ? { legs } : {}),
      raw: data,
    };
  }

  async getAccount(): Promise<BrokerAccount> {
    if (!this.isConfigured()) {
      return {
        broker: "ALPACA",
        accountId: "sim-alpaca-paper-01",
        status: "SIMULATED",
        currency: "USD",
        cash: 25000,
        portfolioValue: 25000,
        buyingPower: 100000,
        isLive: false,
        isConfigured: false,
        isSimulated: true,
      };
    }

    try {
      const { response: res, text } = await fetchTextWithTimeout(
        `${this.baseUrl}/v2/account`,
        { headers: this.getHeaders() },
        8000
      );

      if (!res.ok) {
        throw new Error(`Alpaca getAccount error: ${res.status}`);
      }

      const data = JSON.parse(text) as AlpacaRawAccount;
      return {
        broker: "ALPACA",
        accountId: data.id || data.account_number || "alpaca-acct",
        status: data.status || "ACTIVE",
        currency: data.currency || "USD",
        cash: parseFloat(data.cash || "0") || 0,
        portfolioValue: parseFloat(data.portfolio_value || "0") || 0,
        buyingPower: parseFloat(data.buying_power || "0") || 0,
        isLive: this.isLive,
        isConfigured: true,
        isSimulated: false,
      };
    } catch (err) {
      console.warn("Alpaca getAccount failed:", err);
      return {
        broker: "ALPACA",
        accountId: "alpaca-unavailable",
        status: "DEGRADED",
        currency: "USD",
        cash: 0,
        portfolioValue: 0,
        buyingPower: 0,
        isLive: this.isLive,
        isConfigured: true,
        isSimulated: false,
        error: err instanceof Error ? err.message : "Failed to load Alpaca account",
      };
    }
  }

  async getPositions(): Promise<BrokerPosition[]> {
    if (!this.isConfigured()) {
      return [];
    }

    try {
      const { response: res, text } = await fetchTextWithTimeout(
        `${this.baseUrl}/v2/positions`,
        { headers: this.getHeaders() },
        8000
      );

      if (!res.ok) {
        throw new Error(`Alpaca getPositions error: ${res.status}`);
      }

      const data = JSON.parse(text) as AlpacaRawPosition[];
      return Array.isArray(data)
        ? data.map((pos) => ({
            symbol: pos.symbol || "",
            qty: parseFloat(pos.qty || "0") || 0,
            entryPrice: parseFloat(pos.avg_entry_price || "0") || 0,
            currentPrice: parseFloat(pos.current_price || "0") || 0,
            unrealizedPl: parseFloat(pos.unrealized_pl || "0") || 0,
            unrealizedPlPercent: (parseFloat(pos.unrealized_plpc || "0") || 0) * 100,
            side: ((pos.side || "long").toLowerCase() as "long" | "short"),
          }))
        : [];
    } catch (err) {
      console.warn("Alpaca getPositions failed:", err);
      return [];
    }
  }

  async submitOrder(request: BrokerOrderRequest): Promise<BrokerOrderResponse> {
    this.assertExecutionModeAllowed(request.executionMode);

    const symbol = normalizeAlpacaSymbol(request.symbol);
    const side = request.side.toLowerCase();
    // Bracket orders require whole shares. Round down so the position never
    // exceeds the risk-sized quantity, and refuse rather than force a 1-share minimum.
    const qty = Math.floor(request.qty);
    const nowIso = new Date().toISOString();

    if (!Number.isFinite(qty) || qty < 1) {
      throw new BrokerRejectionError(
        `Alpaca order quantity must be at least 1 whole share (risk-sized quantity was ${request.qty}).`,
        "INVALID_ORDER_QUANTITY"
      );
    }

    if (request.type === "LIMIT" && (!Number.isFinite(request.limitPrice) || (request.limitPrice ?? 0) <= 0)) {
      throw new BrokerRejectionError(
        "Alpaca LIMIT orders require a positive limitPrice.",
        "INVALID_ORDER_PRICE"
      );
    }

    const hasStop = request.stopLoss !== undefined;
    const hasTarget = request.takeProfit !== undefined;
    if (hasStop !== hasTarget) {
      throw new BrokerRejectionError(
        "Alpaca bracket orders require both stopLoss and takeProfit.",
        "INVALID_BRACKET_CONFIG"
      );
    }

    if (!this.isConfigured()) {
      const simOrderId = `alpaca-sim-${randomUUID().slice(0, 8)}`;
      return {
        broker: "ALPACA",
        orderId: simOrderId,
        clientOrderId: request.clientOrderId || `cl-${simOrderId}`,
        symbol,
        side: request.side,
        qty,
        filledQty: qty,
        status: "FILLED",
        isCanceled: false,
        isRejected: false,
        fillPrice: request.limitPrice || null,
        submittedAt: nowIso,
        filledAt: nowIso,
        executionMode: "PAPER",
        simulated: true,
        raw: { simulated: true, simulatedFill: true },
      };
    }

    try {
      const clientOrderId = (request.clientOrderId || `st-${randomUUID()}`).slice(0, 48);
      const payload: Record<string, unknown> = {
        client_order_id: clientOrderId,
        symbol,
        qty: String(qty),
        side,
        type: request.type === "LIMIT" ? "limit" : "market",
        time_in_force: request.timeInForce || "day",
      };

      if (request.type === "LIMIT" && request.limitPrice) {
        payload.limit_price = formatAlpacaPrice(request.limitPrice);
      }

      if (hasStop && hasTarget) {
        payload.order_class = "bracket";
        payload.stop_loss = {
          stop_price: formatAlpacaPrice(request.stopLoss!),
        };
        payload.take_profit = {
          limit_price: formatAlpacaPrice(request.takeProfit!),
        };
      }

      const { response: res, text } = await fetchTextWithTimeout(
        `${this.baseUrl}/v2/orders`,
        {
          method: "POST",
          headers: this.getHeaders(),
          body: JSON.stringify(payload),
        },
        10000
      );

      if (!res.ok) {
        const errText = text.slice(0, 300);
        if (res.status >= 400 && res.status < 500) {
          throw new BrokerRejectionError(
            `Alpaca order rejected (${res.status}): ${errText}`,
            "BROKER_ORDER_REJECTED",
            res.status
          );
        }
        throw new Error(`Alpaca order failed (${res.status}): ${errText}`);
      }

      const data = JSON.parse(text) as AlpacaRawOrder;
      if (!data.id) {
        throw new Error("Alpaca did not return an order ID.");
      }

      return this.mapAlpacaOrderResponse(data, symbol, request.side, qty);
    } catch (err) {
      // Never report a simulated fill for a broker order that failed or timed
      // out: the order may not exist, or may exist in an unknown state.
      console.error("Alpaca submitOrder failed:", err);
      throw err;
    }
  }

  async closePosition(
    symbol: string,
    side: BrokerOrderSide,
    qty: number,
    referencePrice?: number,
    options?: BrokerClosePositionOptions
  ): Promise<BrokerOrderResponse | null> {
    this.assertExecutionModeAllowed(options?.executionMode);

    if (!Number.isFinite(qty) || qty <= 0) {
      throw new BrokerRejectionError(
        `Close quantity must be a positive number (received ${qty}).`,
        "INVALID_ORDER_QUANTITY"
      );
    }

    const cleanSymbol = normalizeAlpacaSymbol(symbol);
    const closingSide: BrokerOrderSide = side === "BUY" ? "SELL" : "BUY";

    if (!this.isConfigured()) {
      if (options?.allowSimulated === false) {
        throw new BrokerRejectionError(
          "Alpaca API credentials are missing; cannot close a real broker position.",
          "BROKER_NOT_CONFIGURED"
        );
      }
      const now = new Date().toISOString();
      return {
        broker: "ALPACA",
        orderId: `alpaca-exit-sim-${randomUUID()}`,
        clientOrderId: options?.clientOrderId,
        symbol: cleanSymbol,
        side: closingSide,
        qty,
        filledQty: qty,
        status: "FILLED",
        isCanceled: false,
        isRejected: false,
        fillPrice: referencePrice ?? null,
        submittedAt: now,
        filledAt: now,
        executionMode: "PAPER",
        simulated: true,
      };
    }

    if (options?.allowSimulated === true) {
      throw new BrokerRejectionError(
        "Simulation provenance mismatch: cannot submit a close order for a simulated trade through a configured Alpaca connector.",
        "SIMULATION_PROVENANCE_MISMATCH"
      );
    }

    // Use POST /v2/orders with an offsetting market order and deterministic client_order_id.
    // Alpaca's DELETE /v2/positions/{symbol} endpoint does NOT accept client_order_id, which
    // breaks idempotent recovery after ambiguous timeouts. Submitting a counter-order closes
    // only this trade's exact quantity and supports authoritative lookup via orders:by_client_order_id.
    const clientOrderId = (options?.clientOrderId || `st-exit-${randomUUID()}`).slice(0, 48);
    const payload = {
      client_order_id: clientOrderId,
      symbol: cleanSymbol,
      qty: String(qty),
      side: closingSide.toLowerCase(),
      type: "market",
      time_in_force: "day",
    };

    const { response: res, text } = await fetchTextWithTimeout(
      `${this.baseUrl}/v2/orders`,
      {
        method: "POST",
        headers: this.getHeaders(),
        body: JSON.stringify(payload),
      },
      10000
    );

    if (!res.ok) {
      const errText = text.slice(0, 300);
      if (res.status >= 400 && res.status < 500) {
        throw new BrokerRejectionError(
          `Alpaca close order rejected (${res.status}): ${errText}`,
          "BROKER_CLOSE_REJECTED",
          res.status
        );
      }
      throw new Error(`Alpaca close order failed (${res.status}): ${errText}`);
    }

    const data = JSON.parse(text) as AlpacaRawOrder;
    if (!data.id) {
      throw new Error("Alpaca did not return an exit order ID.");
    }
    return this.mapAlpacaOrderResponse(data, cleanSymbol, closingSide, qty);
  }

  async getOrder(orderId: string): Promise<BrokerOrderResponse | null> {
    if (isSimulatedOrderId(orderId)) {
      if (this.isConfigured()) {
        throw new BrokerRejectionError(
          `Simulation provenance mismatch: simulated order ${orderId} cannot be reconciled against a configured Alpaca connector.`,
          "SIMULATION_PROVENANCE_MISMATCH"
        );
      }
      return {
        broker: "ALPACA",
        orderId,
        symbol: "EQUITY",
        side: "BUY",
        qty: 10,
        filledQty: 10,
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

    if (!this.isConfigured()) {
      throw new BrokerRejectionError(
        `Alpaca API credentials are missing; cannot reconcile real broker order ${orderId}.`,
        "BROKER_NOT_CONFIGURED"
      );
    }

    const { response: res, text } = await fetchTextWithTimeout(
      `${this.baseUrl}/v2/orders/${encodeURIComponent(orderId)}?nested=true`,
      { headers: this.getHeaders() },
      8000
    );

    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Alpaca getOrder failed (${res.status}).`);
    }
    const data = JSON.parse(text) as AlpacaRawOrder;
    return this.mapAlpacaOrderResponse(data, data.symbol || "EQUITY", "BUY", 0);
  }

  async getOrderByClientOrderId(
    clientOrderId: string,
    _options?: BrokerClientOrderLookupOptions
  ): Promise<BrokerOrderResponse | null> {
    if (!this.isConfigured()) {
      throw new BrokerRejectionError(
        `Alpaca API credentials are missing; cannot look up client order ${clientOrderId}.`,
        "BROKER_NOT_CONFIGURED"
      );
    }

    const { response: res, text } = await fetchTextWithTimeout(
      `${this.baseUrl}/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`,
      { headers: this.getHeaders() },
      8000
    );

    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Alpaca order lookup failed (${res.status}).`);
    }
    const data = JSON.parse(text) as AlpacaRawOrder;
    if (!data.id) return null;

    // Alpaca's by_client_order_id endpoint does not guarantee nested bracket legs;
    // enrich bracket orders via GET /v2/orders/{id}?nested=true when legs are absent.
    if (data.order_class === "bracket" && (!Array.isArray(data.legs) || data.legs.length === 0)) {
      const nested = await this.getOrder(data.id).catch(() => null);
      if (nested) return nested;
    }

    return this.mapAlpacaOrderResponse(data, data.symbol || "EQUITY", "BUY", 0);
  }

  async cancelOrder(orderId: string): Promise<boolean> {
    if (isSimulatedOrderId(orderId)) {
      if (this.isConfigured()) {
        throw new BrokerRejectionError(
          `Simulation provenance mismatch: simulated order ${orderId} cannot be canceled on a configured Alpaca connector.`,
          "SIMULATION_PROVENANCE_MISMATCH"
        );
      }
      return true;
    }

    if (!this.isConfigured()) {
      throw new BrokerRejectionError(
        `Alpaca API credentials are missing; cannot cancel real broker order ${orderId}.`,
        "BROKER_NOT_CONFIGURED"
      );
    }

    try {
      const { response: res } = await fetchTextWithTimeout(
        `${this.baseUrl}/v2/orders/${encodeURIComponent(orderId)}`,
        {
          method: "DELETE",
          headers: this.getHeaders(),
        },
        8000
      );
      return res.status === 204 || res.ok;
    } catch {
      return false;
    }
  }
}
