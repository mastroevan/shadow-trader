import { createPrivateKey, randomBytes, randomUUID, sign as cryptoSign } from "node:crypto";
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

type CoinbaseRawAccount = {
  uuid?: string;
  currency?: string;
  available_balance?: { value?: string };
};

type CoinbaseOrderConfiguration = {
  market_market_ioc?: { base_size?: string; quote_size?: string };
  limit_limit_gtc?: { base_size?: string; limit_price?: string };
  limit_limit_gtd?: { base_size?: string; limit_price?: string };
  limit_limit_fok?: { base_size?: string; limit_price?: string };
  stop_limit_stop_limit_gtc?: { base_size?: string; limit_price?: string; stop_price?: string };
  stop_limit_stop_limit_gtd?: { base_size?: string; limit_price?: string; stop_price?: string };
  trigger_bracket_gtc?: { base_size?: string; limit_price?: string; stop_trigger_price?: string };
};

type CoinbaseRawOrder = {
  order_id?: string;
  client_order_id?: string;
  product_id?: string;
  side?: string;
  status?: string;
  filled_size?: string;
  average_filled_price?: string;
  total_fees?: string;
  created_time?: string;
  last_fill_time?: string | null;
  attached_order_id?: string;
  originating_order_id?: string;
  order_configuration?: CoinbaseOrderConfiguration;
  attached_order_configuration?: CoinbaseOrderConfiguration;
};

type CoinbaseCreateOrderResponse = {
  success?: boolean;
  order_id?: string;
  success_response?: {
    order_id?: string;
    product_id?: string;
    side?: string;
    client_order_id?: string;
    attached_order_id?: string;
  };
  failure_response?: Record<string, unknown>;
  error_response?: Record<string, unknown>;
};

type CoinbaseHistoricalBatchResponse = {
  orders?: CoinbaseRawOrder[];
  has_next?: boolean;
  cursor?: string;
};

type CoinbaseBatchCancelResponse = {
  results?: Array<{
    success?: boolean;
    failure_reason?: string;
    order_id?: string;
  }>;
};

function parseCoinbaseExecutionMode(raw: string | undefined): boolean {
  const normalized = (raw || "paper").trim().toLowerCase();
  if (normalized === "paper") return false;
  if (normalized === "live") return true;
  throw new BrokerRejectionError(
    `Unsupported COINBASE_EXECUTION_MODE '${raw}'. Expected 'paper' or 'live'.`,
    "INVALID_EXECUTION_MODE"
  );
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Generates an ES256 JWT per Coinbase Advanced Trade v3 CDP API specification:
 * - Header: { alg: "ES256", typ: "JWT", kid: apiKey, nonce }
 * - Payload: { iss: "cdp", sub: apiKey, nbf, exp: nbf + 120, uri: "METHOD host/path" }
 * - Signature: ECDSA P-256 SHA-256 encoded as raw IEEE P1363 (r || s)
 */
export function buildCoinbaseCdpJwt(params: {
  apiKey: string;
  privateKeyPem: string;
  method: string;
  requestUrl: string;
  nowSeconds?: number;
}): string {
  const apiKey = params.apiKey.trim();
  const normalizedPem = params.privateKeyPem.replace(/\\n/g, "\n").trim();

  if (!apiKey || !normalizedPem) {
    throw new BrokerRejectionError(
      "Coinbase CDP API key and EC private key are required.",
      "BROKER_NOT_CONFIGURED"
    );
  }

  let keyObject;
  try {
    keyObject = createPrivateKey(normalizedPem);
  } catch {
    throw new BrokerRejectionError(
      "COINBASE_API_SECRET must be a valid PEM-encoded EC private key for CDP ES256 JWT signing.",
      "INVALID_BROKER_CREDENTIALS"
    );
  }

  if (keyObject.asymmetricKeyType !== "ec") {
    throw new BrokerRejectionError(
      "COINBASE_API_SECRET must be an EC private key (P-256) for Coinbase ES256 authentication.",
      "INVALID_BROKER_CREDENTIALS"
    );
  }

  const parsedUrl = new URL(params.requestUrl);
  const nowSec = Math.floor(params.nowSeconds ?? Date.now() / 1000);
  const header = {
    alg: "ES256",
    typ: "JWT",
    kid: apiKey,
    nonce: randomBytes(16).toString("hex"),
  };
  const payload = {
    iss: "cdp",
    sub: apiKey,
    nbf: nowSec,
    exp: nowSec + 120,
    uri: `${params.method.toUpperCase()} ${parsedUrl.host}${parsedUrl.pathname}`,
  };

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signature = cryptoSign("sha256", Buffer.from(signingInput), {
    key: keyObject,
    dsaEncoding: "ieee-p1363",
  });

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function extractRequestedBaseSize(config?: CoinbaseOrderConfiguration): number {
  if (!config) return 0;
  const raw =
    config.market_market_ioc?.base_size ??
    config.limit_limit_gtc?.base_size ??
    config.limit_limit_gtd?.base_size ??
    config.limit_limit_fok?.base_size ??
    config.stop_limit_stop_limit_gtc?.base_size ??
    config.stop_limit_stop_limit_gtd?.base_size ??
    config.trigger_bracket_gtc?.base_size;
  const parsed = raw ? parseFloat(raw) : 0;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export class CoinbaseBrokerConnector implements BrokerConnector {
  private apiKey: string;
  private apiSecret: string;
  private baseUrl: string;
  private isLive: boolean;

  constructor() {
    this.apiKey = (process.env.COINBASE_API_KEY || "").trim();
    this.apiSecret = (process.env.COINBASE_API_SECRET || "").trim();
    this.isLive = parseCoinbaseExecutionMode(process.env.COINBASE_EXECUTION_MODE);
    this.baseUrl = (
      process.env.COINBASE_BASE_URL || "https://api.coinbase.com/api/v3/brokerage"
    ).trim().replace(/\/+$/, "");
  }

  getBrokerType(): BrokerType {
    return "COINBASE";
  }

  getExecutionMode(): BrokerExecutionMode {
    return this.isLive ? "LIVE" : "PAPER";
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiSecret);
  }

  isSimulated(): boolean {
    // Coinbase Advanced Trade has no paper-trading environment, so anything
    // other than explicit live mode stays simulated.
    return !this.isConfigured() || this.getExecutionMode() !== "LIVE";
  }

  private assertExecutionModeAllowed(requestedMode?: BrokerExecutionMode): void {
    if (this.getExecutionMode() === "LIVE") {
      if (requestedMode !== "LIVE") {
        throw new BrokerRejectionError(
          `Execution mode mismatch: requested '${requestedMode ?? "PAPER"}' cannot submit to a LIVE Coinbase connector.`,
          "EXECUTION_MODE_MISMATCH"
        );
      }
      if (!this.isConfigured()) {
        throw new BrokerRejectionError(
          "Coinbase CDP API key and EC private key are required for LIVE execution mode.",
          "BROKER_NOT_CONFIGURED"
        );
      }
      return;
    }

    if (requestedMode === "LIVE") {
      throw new BrokerRejectionError(
        "Execution mode mismatch: requested 'LIVE' cannot submit while COINBASE_EXECUTION_MODE is paper.",
        "EXECUTION_MODE_MISMATCH"
      );
    }
  }

  private normalizeProductId(symbol: string): string {
    const clean = symbol.trim().toUpperCase();
    if (clean.includes("/")) {
      return clean.replace("/", "-");
    }
    if (clean.includes("-")) {
      return clean;
    }
    return `${clean}-USD`;
  }

  private getAuthHeaders(method: string, requestUrl: string): Record<string, string> {
    const token = buildCoinbaseCdpJwt({
      apiKey: this.apiKey,
      privateKeyPem: this.apiSecret,
      method,
      requestUrl,
    });
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    };
  }

  async getAccount(): Promise<BrokerAccount> {
    if (!this.isConfigured() || !this.isLive) {
      return {
        broker: "COINBASE",
        accountId: "sim-coinbase-crypto-01",
        status: "SIMULATED",
        currency: "USD",
        cash: 15000,
        portfolioValue: 15000,
        buyingPower: 15000,
        isLive: false,
        isConfigured: this.isConfigured(),
        isSimulated: true,
      };
    }

    const requestUrl = `${this.baseUrl}/accounts`;
    try {
      const { response: res, text } = await fetchTextWithTimeout(
        requestUrl,
        { headers: this.getAuthHeaders("GET", requestUrl) },
        8000
      );

      if (!res.ok) {
        throw new Error(`Coinbase accounts error: ${res.status}`);
      }

      const data = JSON.parse(text) as { accounts?: CoinbaseRawAccount[] };
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];
      const usdAcct = accounts.find(
        (account) => account.currency === "USD" || account.currency === "USDC"
      );
      const cash = usdAcct ? parseFloat(usdAcct.available_balance?.value || "0") || 0 : 0;

      return {
        broker: "COINBASE",
        accountId: usdAcct?.uuid || "coinbase-primary",
        status: "ACTIVE",
        currency: usdAcct?.currency || "USD",
        cash,
        portfolioValue: cash,
        buyingPower: cash,
        isLive: true,
        isConfigured: true,
        isSimulated: false,
      };
    } catch (err) {
      console.warn("Coinbase getAccount failed:", err);
      return {
        broker: "COINBASE",
        accountId: "coinbase-unavailable",
        status: "DEGRADED",
        currency: "USD",
        cash: 0,
        portfolioValue: 0,
        buyingPower: 0,
        isLive: true,
        isConfigured: true,
        isSimulated: false,
        error: err instanceof Error ? err.message : "Failed to load Coinbase account",
      };
    }
  }

  async getPositions(): Promise<BrokerPosition[]> {
    if (this.isSimulated()) {
      return [];
    }

    const requestUrl = `${this.baseUrl}/accounts`;
    try {
      const { response: res, text } = await fetchTextWithTimeout(
        requestUrl,
        { headers: this.getAuthHeaders("GET", requestUrl) },
        8000
      );

      if (!res.ok) return [];
      const data = JSON.parse(text) as { accounts?: CoinbaseRawAccount[] };
      const accounts = Array.isArray(data.accounts) ? data.accounts : [];

      return accounts
        .filter(
          (account) =>
            account.currency &&
            !["USD", "USDC", "USDT"].includes(account.currency) &&
            parseFloat(account.available_balance?.value || "0") > 0
        )
        .map((account) => ({
          symbol: `${account.currency}-USD`,
          qty: parseFloat(account.available_balance?.value || "0"),
          entryPrice: 0,
          currentPrice: 0,
          unrealizedPl: 0,
          unrealizedPlPercent: 0,
          side: "long" as const,
        }));
    } catch {
      return [];
    }
  }

  async submitOrder(request: BrokerOrderRequest): Promise<BrokerOrderResponse> {
    return this.submitInternalOrder(request, { allowSpotSell: false });
  }

  private async submitInternalOrder(
    request: BrokerOrderRequest,
    internalOptions: { allowSpotSell: boolean }
  ): Promise<BrokerOrderResponse> {
    this.assertExecutionModeAllowed(request.executionMode);

    const productId = this.normalizeProductId(request.symbol);
    const side = request.side.toUpperCase() as BrokerOrderSide;
    const qty = request.qty;
    const nowIso = new Date().toISOString();

    if (!Number.isFinite(qty) || qty <= 0) {
      throw new BrokerRejectionError(
        `Coinbase order quantity must be a positive number (received ${qty}).`,
        "INVALID_ORDER_QUANTITY"
      );
    }

    if (side === "SELL" && !internalOptions.allowSpotSell) {
      throw new BrokerRejectionError(
        "Coinbase Advanced Trade spot brokerage does not support opening naked SHORT positions.",
        "UNSUPPORTED_SPOT_SHORT"
      );
    }

    if (request.type === "LIMIT" && (!Number.isFinite(request.limitPrice) || (request.limitPrice ?? 0) <= 0)) {
      throw new BrokerRejectionError(
        "Coinbase LIMIT orders require a positive limitPrice.",
        "INVALID_ORDER_PRICE"
      );
    }

    const hasStop = request.stopLoss !== undefined;
    const hasTarget = request.takeProfit !== undefined;
    if (hasStop !== hasTarget) {
      throw new BrokerRejectionError(
        "Coinbase attached protective brackets require both stopLoss and takeProfit.",
        "INVALID_BRACKET_CONFIG"
      );
    }
    if (hasStop && hasTarget) {
      if (
        !Number.isFinite(request.stopLoss) ||
        !Number.isFinite(request.takeProfit) ||
        (request.stopLoss ?? 0) <= 0 ||
        (request.takeProfit ?? 0) <= 0 ||
        (request.stopLoss as number) >= (request.takeProfit as number)
      ) {
        throw new BrokerRejectionError(
          "Coinbase attached bracket requires positive stopLoss below takeProfit for long spot entries.",
          "INVALID_BRACKET_CONFIG"
        );
      }
    }

    if (this.isSimulated()) {
      const simOrderId = `coinbase-sim-${randomUUID().slice(0, 8)}`;
      return {
        broker: "COINBASE",
        orderId: simOrderId,
        clientOrderId: request.clientOrderId || `cl-${simOrderId}`,
        symbol: productId,
        side,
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
        raw: { simulated: true, simulatedCryptoFill: true },
      };
    }

    const requestUrl = `${this.baseUrl}/orders`;
    try {
      const clientOrderId = request.clientOrderId || `cb-${randomUUID()}`;
      const orderConfiguration: CoinbaseOrderConfiguration =
        request.type === "LIMIT"
          ? {
              limit_limit_gtc: {
                base_size: String(qty),
                limit_price: String(request.limitPrice),
              },
            }
          : {
              market_market_ioc: {
                base_size: String(qty),
              },
            };

      const payload: Record<string, unknown> = {
        client_order_id: clientOrderId,
        product_id: productId,
        side,
        order_configuration: orderConfiguration,
      };

      if (hasStop && hasTarget && side === "BUY") {
        payload.attached_order_configuration = {
          trigger_bracket_gtc: {
            limit_price: String(request.takeProfit),
            stop_trigger_price: String(request.stopLoss),
          },
        };
      }

      const { response: res, text } = await fetchTextWithTimeout(
        requestUrl,
        {
          method: "POST",
          headers: this.getAuthHeaders("POST", requestUrl),
          body: JSON.stringify(payload),
        },
        10000
      );

      if (!res.ok) {
        const errText = text.slice(0, 300);
        if (res.status >= 400 && res.status < 500) {
          throw new BrokerRejectionError(
            `Coinbase order rejected (${res.status}): ${errText}`,
            "BROKER_ORDER_REJECTED",
            res.status
          );
        }
        throw new Error(`Coinbase order error (${res.status}): ${errText}`);
      }

      const data = JSON.parse(text) as CoinbaseCreateOrderResponse;
      if (data.success === false || data.failure_response || data.error_response) {
        throw new BrokerRejectionError(
          `Coinbase order rejected: ${JSON.stringify(data.failure_response ?? data.error_response ?? data)}`,
          "BROKER_ORDER_REJECTED"
        );
      }

      const orderId = data.order_id || data.success_response?.order_id;
      if (!orderId) {
        throw new Error("Coinbase did not return an order ID.");
      }

      const attachedOrderId = data.success_response?.attached_order_id || undefined;
      const initialLegs: BrokerChildOrder[] | undefined = attachedOrderId
        ? [
            {
              orderId: attachedOrderId,
              side: side === "BUY" ? "SELL" : "BUY",
              qty,
              filledQty: 0,
              status: "SUBMITTED",
              isCanceled: false,
              isRejected: false,
              fillPrice: null,
              filledAt: null,
              orderType: "trigger_bracket_gtc",
              role: "protective",
            },
          ]
        : undefined;

      return {
        broker: "COINBASE",
        orderId,
        clientOrderId,
        symbol: productId,
        side,
        qty,
        filledQty: 0,
        status: "SUBMITTED",
        isCanceled: false,
        isRejected: false,
        fillPrice: null,
        submittedAt: nowIso,
        filledAt: null,
        executionMode: "LIVE",
        simulated: false,
        ...(attachedOrderId ? { attachedOrderId } : {}),
        ...(initialLegs ? { legs: initialLegs } : {}),
        raw: data,
      };
    } catch (err) {
      // Never report a simulated fill for a live order: the caller must know
      // the order did not go through (or may be in an unknown state).
      console.error("Coinbase submitOrder failed:", err);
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

    if (side === "SELL") {
      throw new BrokerRejectionError(
        "Coinbase spot brokerage does not support short positions.",
        "UNSUPPORTED_SPOT_SHORT"
      );
    }

    if (this.isSimulated()) {
      if (options?.allowSimulated === false) {
        throw new BrokerRejectionError(
          "Coinbase live credentials and live execution mode are required to close a real broker position.",
          "BROKER_NOT_CONFIGURED"
        );
      }
      const now = new Date().toISOString();
      return {
        broker: "COINBASE",
        orderId: `coinbase-exit-sim-${randomUUID()}`,
        clientOrderId: options?.clientOrderId,
        symbol: this.normalizeProductId(symbol),
        side: "SELL",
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
        "Simulation provenance mismatch: cannot submit a close order for a simulated trade through a live Coinbase connector.",
        "SIMULATION_PROVENANCE_MISMATCH"
      );
    }

    // Spot crypto has no position object to flatten; close a LONG holding with an offsetting SELL market order.
    return this.submitInternalOrder(
      {
        symbol,
        side: "SELL",
        qty,
        type: "MARKET",
        executionMode: "LIVE",
        clientOrderId: options?.clientOrderId,
      },
      { allowSpotSell: true }
    );
  }

  private mapCoinbaseRawOrder(
    order: CoinbaseRawOrder,
    fallbackOrderId: string,
    legs?: BrokerChildOrder[]
  ): BrokerOrderResponse {
    const requestedQty = extractRequestedBaseSize(order.order_configuration);
    const filledQty = parseFloat(order.filled_size || "0") || 0;
    const rawStatus = String(order.status ?? "");
    const status =
      requestedQty > 0
        ? normalizeBrokerOrderStatus(rawStatus, filledQty, requestedQty)
        : rawStatus.toUpperCase() === "FILLED" && filledQty > 0
          ? "FILLED"
          : normalizeBrokerOrderStatus(rawStatus, filledQty, 0);
    const parsedFees = order.total_fees ? parseFloat(order.total_fees) : NaN;
    const fees = Number.isFinite(parsedFees) && parsedFees >= 0 ? parsedFees : undefined;
    const fillPrice = order.average_filled_price ? parseFloat(order.average_filled_price) : null;

    return {
      broker: "COINBASE",
      orderId: order.order_id || fallbackOrderId,
      clientOrderId: order.client_order_id,
      symbol: order.product_id || "CRYPTO",
      side: ((order.side || "BUY").toUpperCase() as BrokerOrderSide),
      qty: requestedQty,
      filledQty,
      status,
      isCanceled: isTerminalCanceledStatus(rawStatus),
      isRejected: isTerminalRejectedStatus(rawStatus),
      rawStatus,
      fillPrice: fillPrice !== null && Number.isFinite(fillPrice) && fillPrice > 0 ? fillPrice : null,
      fees,
      submittedAt: order.created_time || new Date().toISOString(),
      filledAt: order.last_fill_time || null,
      executionMode: "LIVE",
      simulated: false,
      ...(order.attached_order_id ? { attachedOrderId: order.attached_order_id } : {}),
      ...(legs && legs.length > 0 ? { legs } : {}),
      raw: order,
    };
  }

  private mapAttachedOrderToChildLeg(
    attached: BrokerOrderResponse,
    parentRaw: CoinbaseRawOrder
  ): BrokerChildOrder {
    const bracketCfg =
      parentRaw.attached_order_configuration?.trigger_bracket_gtc ??
      (attached.raw as CoinbaseRawOrder | undefined)?.order_configuration?.trigger_bracket_gtc;
    const stopPrice = bracketCfg?.stop_trigger_price ? parseFloat(bracketCfg.stop_trigger_price) : NaN;
    const limitPrice = bracketCfg?.limit_price ? parseFloat(bracketCfg.limit_price) : NaN;

    let role: BrokerChildOrder["role"] = "protective";
    if (attached.filledQty > 0 && attached.fillPrice !== null) {
      if (Number.isFinite(stopPrice) && attached.fillPrice <= stopPrice) {
        role = "stop_loss";
      } else if (Number.isFinite(limitPrice) && attached.fillPrice >= limitPrice) {
        role = "take_profit";
      }
    }

    return {
      orderId: attached.orderId,
      side: attached.side,
      qty: attached.qty,
      filledQty: attached.filledQty,
      status: attached.status,
      isCanceled: attached.isCanceled,
      isRejected: attached.isRejected,
      rawStatus: attached.rawStatus,
      fillPrice: attached.fillPrice,
      filledAt: attached.filledAt,
      fees: attached.fees,
      orderType: "trigger_bracket_gtc",
      role,
    };
  }

  private async fetchHistoricalOrder(
    orderId: string,
    includeAttached: boolean
  ): Promise<BrokerOrderResponse | null> {
    const requestUrl = `${this.baseUrl}/orders/historical/${encodeURIComponent(orderId)}`;
    const { response: res, text } = await fetchTextWithTimeout(
      requestUrl,
      { headers: this.getAuthHeaders("GET", requestUrl) },
      8000
    );

    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Coinbase getOrder failed (${res.status}).`);
    }
    const data = JSON.parse(text) as { order?: CoinbaseRawOrder } & CoinbaseRawOrder;
    const order: CoinbaseRawOrder = data.order || data;

    let legs: BrokerChildOrder[] | undefined;
    if (includeAttached && order.attached_order_id && order.attached_order_id !== (order.order_id || orderId)) {
      const attached = await this.fetchHistoricalOrder(order.attached_order_id, false);
      if (!attached) {
        throw new Error(
          `Could not reconcile attached Coinbase protective order ${order.attached_order_id}.`
        );
      }
      legs = [this.mapAttachedOrderToChildLeg(attached, order)];
    }

    return this.mapCoinbaseRawOrder(order, orderId, legs);
  }

  async getOrder(orderId: string): Promise<BrokerOrderResponse | null> {
    if (isSimulatedOrderId(orderId)) {
      if (!this.isSimulated()) {
        throw new BrokerRejectionError(
          `Simulation provenance mismatch: simulated order ${orderId} cannot be reconciled against a live Coinbase connector.`,
          "SIMULATION_PROVENANCE_MISMATCH"
        );
      }
      return {
        broker: "COINBASE",
        orderId,
        symbol: "BTC-USD",
        side: "BUY",
        qty: 0.1,
        filledQty: 0.1,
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

    if (this.isSimulated()) {
      throw new BrokerRejectionError(
        `Coinbase live credentials and live execution mode are required to reconcile real broker order ${orderId}.`,
        "BROKER_NOT_CONFIGURED"
      );
    }

    return this.fetchHistoricalOrder(orderId, true);
  }

  async getOrderByClientOrderId(
    clientOrderId: string,
    options?: BrokerClientOrderLookupOptions
  ): Promise<BrokerOrderResponse | null> {
    if (this.isSimulated()) {
      throw new BrokerRejectionError(
        `Coinbase live credentials and live execution mode are required to look up client order ${clientOrderId}.`,
        "BROKER_NOT_CONFIGURED"
      );
    }

    const maxPages = 5;
    let cursor: string | undefined;

    for (let page = 0; page < maxPages; page += 1) {
      const params = new URLSearchParams({ limit: "100" });
      if (options?.symbol) {
        params.set("product_ids", this.normalizeProductId(options.symbol));
      }
      if (options?.submittedAfter) {
        params.set("start_date", options.submittedAfter);
      }
      if (cursor) {
        params.set("cursor", cursor);
      }

      const requestUrl = `${this.baseUrl}/orders/historical/batch?${params.toString()}`;
      const { response: res, text } = await fetchTextWithTimeout(
        requestUrl,
        { headers: this.getAuthHeaders("GET", requestUrl) },
        8000
      );

      if (!res.ok) {
        throw new Error(`Coinbase historical batch lookup failed (${res.status}).`);
      }

      const data = JSON.parse(text) as CoinbaseHistoricalBatchResponse;
      const orders = Array.isArray(data.orders) ? data.orders : [];
      const match = orders.find((item) => item.client_order_id === clientOrderId);
      if (match) {
        if (match.order_id && match.attached_order_id) {
          const full = await this.fetchHistoricalOrder(match.order_id, true);
          if (full) return full;
        }
        return this.mapCoinbaseRawOrder(match, match.order_id || "");
      }

      if (!data.has_next || !data.cursor) {
        return null;
      }
      cursor = data.cursor;
    }

    return null;
  }

  async cancelOrder(orderId: string): Promise<boolean> {
    if (isSimulatedOrderId(orderId)) {
      if (!this.isSimulated()) {
        throw new BrokerRejectionError(
          `Simulation provenance mismatch: simulated order ${orderId} cannot be canceled on a live Coinbase connector.`,
          "SIMULATION_PROVENANCE_MISMATCH"
        );
      }
      return true;
    }

    if (this.isSimulated()) {
      throw new BrokerRejectionError(
        `Coinbase live credentials and live execution mode are required to cancel real broker order ${orderId}.`,
        "BROKER_NOT_CONFIGURED"
      );
    }

    const requestUrl = `${this.baseUrl}/orders/batch_cancel`;
    try {
      const { response: res, text } = await fetchTextWithTimeout(
        requestUrl,
        {
          method: "POST",
          headers: this.getAuthHeaders("POST", requestUrl),
          body: JSON.stringify({ order_ids: [orderId] }),
        },
        8000
      );
      if (!res.ok) return false;
      const data = JSON.parse(text) as CoinbaseBatchCancelResponse;
      if (!Array.isArray(data.results) || data.results.length === 0) {
        return false;
      }
      const match = data.results.find((item) => item.order_id === orderId) ?? data.results[0];
      return match?.success === true;
    } catch {
      return false;
    }
  }
}
