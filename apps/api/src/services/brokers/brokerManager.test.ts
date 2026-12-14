import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  getBrokerStatus,
  selectBrokerForSymbol,
  executeBrokerTrade,
  getBrokerConnector,
} from "./brokerManager";
import { AlpacaBrokerConnector, formatAlpacaPrice, normalizeAlpacaSymbol } from "./alpaca";
import { buildCoinbaseCdpJwt, CoinbaseBrokerConnector } from "./coinbase";
import { BrokerRejectionError } from "./types";

describe("Broker Connectors & Manager", () => {
  it("selects Alpaca for equities and Coinbase for crypto symbols", () => {
    const stockBroker = selectBrokerForSymbol("NVDA");
    assert.equal(stockBroker.getBrokerType(), "ALPACA");

    const spyBroker = selectBrokerForSymbol("SPY");
    assert.equal(spyBroker.getBrokerType(), "ALPACA");

    const btcBroker = selectBrokerForSymbol("BTC/USD");
    assert.equal(btcBroker.getBrokerType(), "COINBASE");

    const ethBroker = selectBrokerForSymbol("ETH-USD");
    assert.equal(ethBroker.getBrokerType(), "COINBASE");

    const solBroker = selectBrokerForSymbol("SOL");
    assert.equal(solBroker.getBrokerType(), "COINBASE");
  });

  it("returns broker status and account summaries for both brokers", async () => {
    const status = await getBrokerStatus();
    assert.equal(status.alpaca.broker, "ALPACA");
    assert.equal(status.coinbase.broker, "COINBASE");
    assert.equal(status.defaultEquitiesBroker, "ALPACA");
    assert.equal(status.defaultCryptoBroker, "COINBASE");
    assert.ok(status.alpaca.buyingPower > 0);
    assert.ok(status.coinbase.cash > 0);
  });

  it("alpaca connector submits simulated orders with bracket stops and targets", async () => {
    const alpaca = new AlpacaBrokerConnector();
    const order = await alpaca.submitOrder({
      symbol: "AAPL",
      side: "BUY",
      qty: 10,
      type: "MARKET",
      limitPrice: 220,
      stopLoss: 215,
      takeProfit: 235,
      executionMode: "PAPER",
    });

    assert.equal(order.broker, "ALPACA");
    assert.equal(order.symbol, "AAPL");
    assert.equal(order.side, "BUY");
    assert.equal(order.qty, 10);
    assert.equal(order.status, "FILLED");
    assert.ok(order.orderId.length > 0);
  });

  it("coinbase connector submits simulated crypto orders with normalized symbol", async () => {
    const coinbase = new CoinbaseBrokerConnector();
    const order = await coinbase.submitOrder({
      symbol: "BTC/USD",
      side: "BUY",
      qty: 0.25,
      type: "MARKET",
      limitPrice: 65000,
      executionMode: "PAPER",
    });

    assert.equal(order.broker, "COINBASE");
    assert.equal(order.symbol, "BTC-USD");
    assert.equal(order.side, "BUY");
    assert.equal(order.qty, 0.25);
    assert.equal(order.status, "FILLED");
  });

  it("executeBrokerTrade rejects setup if risk gate fails", async () => {
    const entry = {
      id: "mock-lowconf",
      symbol: "LOWCONF",
      direction: "BULLISH",
      suggestedAction: "WATCH",
      confidenceScore: 0.4, // below gate threshold
      startPrice: 100,
      stopLoss: 98,
      takeProfit: 106,
      riskRewardRatio: 1.0,
      thesis: "Test low confidence setup",
      entryTrigger: "Breakout",
      invalidation: "Stop",
      watchConditions: [],
      timeHorizon: "1W",
      status: "Watching" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const result = await executeBrokerTrade(entry);
    assert.ok(result);
    assert.equal("rejected" in result && result.rejected, true);
    if ("rejected" in result) {
      assert.ok(result.reasons.length > 0);
    }
  });

  it("executeBrokerTrade executes order via broker and transitions trade to Triggered", async () => {
    const entry = {
      id: "mock-nvda-1",
      symbol: "NVDA",
      direction: "BULLISH",
      suggestedAction: "ALERT",
      confidenceScore: 0.88,
      startPrice: 130,
      stopLoss: 125,
      takeProfit: 145,
      riskRewardRatio: 3.0,
      volumeConfirmation: true,
      trendStrength: 0.8,
      marketCondition: "Bullish momentum",
      triggerType: "BREAKOUT",
      thesis: "High probability breakout setup",
      entryTrigger: "Move above 130",
      invalidation: "Drop below 125",
      watchConditions: ["Volume surge"],
      timeHorizon: "1W",
      status: "Watching" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const result = await executeBrokerTrade(entry, {
      broker: "ALPACA",
      executionMode: "PAPER",
      quantity: 15,
      notes: "Phase 4 broker test execution",
    });

    assert.ok(result);
    assert.ok(!("rejected" in result));
    if (!("rejected" in result)) {
      assert.equal(result.entry.status, "Triggered");
      assert.equal(result.entry.gateStatus, "APPROVED");
      assert.equal(result.order.broker, "ALPACA");
      assert.equal(result.order.qty, 15);
      assert.ok(result.order.orderId.length > 0);
    }
  });

  it("rejects a requested quantity above the gate's calculated size before submitting", async () => {
    const entry = {
      id: "mock-oversize",
      symbol: "NVDA",
      direction: "BULLISH",
      suggestedAction: "ALERT",
      confidenceScore: 0.88,
      startPrice: 130,
      stopLoss: 125,
      takeProfit: 145,
      volumeConfirmation: true,
      trendStrength: 0.8,
      thesis: "Test setup",
      entryTrigger: "Move above 130",
      invalidation: "Drop below 125",
      watchConditions: [],
      timeHorizon: "1W",
      status: "Watching" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const result = await executeBrokerTrade(entry, { quantity: 21 });
    assert.ok(result && "rejected" in result);
    assert.match(result.reasons.join(" "), /risk-sized maximum of 20 units/);
  });

  it("requires database persistence before submitting a configured broker order", async (t) => {
    const previousUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    t.after(() => { if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl; });
    const broker = getBrokerConnector("ALPACA");
    t.mock.method(broker, "isConfigured", () => true);
    const submit = t.mock.method(broker, "submitOrder", async () => { throw new Error("should not submit"); });
    const now = new Date().toISOString();
    const entry = {
      id: "no-db-entry", symbol: "NVDA", direction: "BULLISH", suggestedAction: "WATCH",
      confidenceScore: 0.9, startPrice: 100, stopLoss: 95, takeProfit: 115,
      volumeConfirmation: true, trendStrength: 0.8, thesis: "Test", entryTrigger: "Above 100",
      invalidation: "Below 95", watchConditions: [], timeHorizon: "1W", status: "Watching" as const,
      createdAt: now, updatedAt: now,
    };
    await assert.rejects(executeBrokerTrade(entry, { broker: "ALPACA", quantity: 1 }), /DATABASE_URL is required/);
    assert.equal(submit.mock.callCount(), 0);
  });

  it("coinbase stays simulated in paper mode even when API keys are configured", async () => {
    const saved = { ...process.env };
    process.env.COINBASE_API_KEY = "configured-key";
    process.env.COINBASE_API_SECRET = "configured-secret";
    process.env.COINBASE_EXECUTION_MODE = "paper";
    // Point at an unroutable host so any real network call would fail loudly.
    process.env.COINBASE_BASE_URL = "http://127.0.0.1:9";
    try {
      const coinbase = new CoinbaseBrokerConnector();
      const order = await coinbase.submitOrder({
        symbol: "ETH/USD",
        side: "BUY",
        qty: 0.5,
        type: "MARKET",
        limitPrice: 3000,
      });

      assert.equal(order.executionMode, "PAPER");
      assert.ok(order.orderId.startsWith("coinbase-sim-"));
    } finally {
      process.env = saved;
    }
  });

  it("alpaca rounds fractional quantities down instead of up", async () => {
    const alpaca = new AlpacaBrokerConnector();
    const order = await alpaca.submitOrder({
      symbol: "AAPL",
      side: "BUY",
      qty: 10.7,
      type: "MARKET",
      limitPrice: 220,
    });

    assert.equal(order.qty, 10);
  });

  it("alpaca refuses orders sized below one whole share", async () => {
    const alpaca = new AlpacaBrokerConnector();
    await assert.rejects(
      alpaca.submitOrder({
        symbol: "AAPL",
        side: "BUY",
        qty: 0.4,
        type: "MARKET",
        limitPrice: 220,
      }),
      /at least 1 whole share/
    );
  });

  it("alpaca reports a failed live order instead of faking a fill", async () => {
    const saved = { ...process.env };
    process.env.ALPACA_API_KEY_ID = "configured-key";
    process.env.ALPACA_API_SECRET_KEY = "configured-secret";
    process.env.ALPACA_BASE_URL = "http://127.0.0.1:9";
    try {
      const alpaca = new AlpacaBrokerConnector();
      await assert.rejects(
        alpaca.submitOrder({
          symbol: "AAPL",
          side: "BUY",
          qty: 5,
          type: "MARKET",
          limitPrice: 220,
        })
      );
    } finally {
      process.env = saved;
    }
  });

  it("enforces execution mode and URL consistency on Alpaca and isolates SIMULATED connector", async () => {
    const saved = { ...process.env };
    try {
      // Paper mode must refuse live Alpaca endpoint
      process.env.ALPACA_EXECUTION_MODE = "paper";
      process.env.ALPACA_BASE_URL = "https://api.alpaca.markets";
      assert.throws(() => new AlpacaBrokerConnector(), /Refusing to use live Alpaca endpoint/);

      // Live mode must refuse paper Alpaca endpoint
      process.env.ALPACA_EXECUTION_MODE = "live";
      process.env.ALPACA_BASE_URL = "https://paper-api.alpaca.markets";
      assert.throws(() => new AlpacaBrokerConnector(), /Refusing to use paper Alpaca endpoint/);

      // Live Alpaca connector must reject PAPER and omitted executionMode requests
      process.env.ALPACA_EXECUTION_MODE = "live";
      process.env.ALPACA_BASE_URL = "http://127.0.0.1:9";
      process.env.ALPACA_API_KEY_ID = "k";
      process.env.ALPACA_API_SECRET_KEY = "s";
      const liveAlpaca = new AlpacaBrokerConnector();
      await assert.rejects(
        liveAlpaca.submitOrder({ symbol: "NVDA", side: "BUY", qty: 1, executionMode: "PAPER" }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
      );
      await assert.rejects(
        liveAlpaca.submitOrder({ symbol: "NVDA", side: "BUY", qty: 1 }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
      );

      // Paper Alpaca connector must reject LIVE requests
      process.env.ALPACA_EXECUTION_MODE = "paper";
      process.env.ALPACA_BASE_URL = "http://127.0.0.1:9";
      const paperAlpaca = new AlpacaBrokerConnector();
      await assert.rejects(
        paperAlpaca.submitOrder({ symbol: "NVDA", side: "BUY", qty: 1, executionMode: "LIVE" }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
      );

      // SIMULATED connector never routes to Alpaca and refuses LIVE mode
      const simulated = getBrokerConnector("SIMULATED");
      assert.equal(simulated.getBrokerType(), "SIMULATED");
      assert.equal(simulated.isSimulated(), true);
      await assert.rejects(
        simulated.submitOrder({ symbol: "NVDA", side: "BUY", qty: 1, executionMode: "LIVE" }),
        /EXECUTION_MODE_MISMATCH|LIVE orders cannot be routed/
      );
    } finally {
      process.env = saved;
    }
  });

  it("routes hyphenated equity share classes to Alpaca and formats symbols and prices accurately", () => {
    assert.equal(selectBrokerForSymbol("BRK-B").getBrokerType(), "ALPACA");
    assert.equal(selectBrokerForSymbol("BF-B").getBrokerType(), "ALPACA");
    assert.equal(selectBrokerForSymbol("DOGE").getBrokerType(), "COINBASE");
    assert.equal(selectBrokerForSymbol("AVAX/USD").getBrokerType(), "COINBASE");
    assert.equal(normalizeAlpacaSymbol("BRK-B"), "BRK.B");
    assert.equal(normalizeAlpacaSymbol("NVDA"), "NVDA");
    assert.equal(formatAlpacaPrice(123.456), "123.46");
    assert.equal(formatAlpacaPrice(0.45678), "0.4568");
  });

  it("alpaca sends idempotent quantity-specific close orders with client_order_id, rounded bracket prices, nested leg lookups, and no fake fallback cash", async (t) => {
    const requests: Array<{ method: string; url: string; body: string }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        requests.push({ method: req.method || "", url: req.url || "", body });
        if (req.url === "/v2/orders" && req.method === "POST") {
          const parsed = JSON.parse(body || "{}") as Record<string, unknown>;
          if (parsed.side === "sell") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              id: "alp-exit-1",
              client_order_id: parsed.client_order_id,
              symbol: parsed.symbol,
              side: "sell",
              qty: parsed.qty,
              filled_qty: parsed.qty,
              filled_avg_price: "405.00",
              status: "filled",
            }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: "alp-ord-1",
            client_order_id: parsed.client_order_id,
            symbol: "BRK.B",
            side: "buy",
            qty: "5",
            filled_qty: "5",
            filled_avg_price: "400.00",
            status: "filled",
            legs: [
              { id: "tp-1", side: "sell", qty: "5", filled_qty: "0", status: "new", type: "limit" },
              { id: "sl-1", side: "sell", qty: "5", filled_qty: "0", status: "held", type: "stop" },
            ],
          }));
          return;
        }
        if (req.url?.startsWith("/v2/orders/alp-ord-1?nested=true") && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: "alp-ord-1",
            symbol: "BRK.B",
            side: "buy",
            qty: "5",
            filled_qty: "2",
            filled_avg_price: "400.50",
            status: "canceled",
            legs: [
              { id: "sl-1", side: "sell", qty: "2", filled_qty: "2", filled_avg_price: "390.00", status: "filled", type: "stop" },
            ],
          }));
          return;
        }
        if (req.url === "/v2/orders:by_client_order_id?client_order_id=st-exit-det-1" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: "alp-exit-1",
            client_order_id: "st-exit-det-1",
            symbol: "BRK.B",
            side: "sell",
            qty: "2",
            filled_qty: "2",
            filled_avg_price: "405.00",
            status: "filled",
          }));
          return;
        }
        if (req.url === "/v2/account") {
          res.writeHead(500);
          res.end("server error");
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    server.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const saved = { ...process.env };
    process.env.ALPACA_API_KEY_ID = "test-key";
    process.env.ALPACA_API_SECRET_KEY = "test-secret";
    process.env.ALPACA_EXECUTION_MODE = "paper";
    process.env.ALPACA_BASE_URL = `http://127.0.0.1:${addr.port}`;
    try {
      const alpaca = new AlpacaBrokerConnector();
      const placed = await alpaca.submitOrder({
        symbol: "BRK-B",
        side: "BUY",
        qty: 5,
        type: "MARKET",
        stopLoss: 390.1234,
        takeProfit: 425.9876,
        clientOrderId: "st-det-1",
        executionMode: "PAPER",
      });
      assert.equal(placed.symbol, "BRK.B");
      assert.equal(placed.legs?.length, 2);
      const sentPayload = JSON.parse(requests[0].body) as Record<string, any>;
      assert.equal(sentPayload.client_order_id, "st-det-1");
      assert.equal(sentPayload.stop_loss.stop_price, "390.12");
      assert.equal(sentPayload.take_profit.limit_price, "425.99");

      const fetched = await alpaca.getOrder("alp-ord-1");
      assert.equal(fetched?.status, "PARTIALLY_FILLED");
      assert.equal(fetched?.isCanceled, true);
      assert.equal(fetched?.legs?.[0]?.role, "stop_loss");
      assert.equal(fetched?.legs?.[0]?.filledQty, 2);

      const exit = await alpaca.closePosition("BRK-B", "BUY", 2, undefined, {
        clientOrderId: "st-exit-det-1",
        executionMode: "PAPER",
      });
      assert.equal(exit?.orderId, "alp-exit-1");
      assert.equal(exit?.clientOrderId, "st-exit-det-1");
      const closeReq = requests.find((r) => r.method === "POST" && r.url === "/v2/orders" && r.body.includes("st-exit-det-1"));
      assert.ok(closeReq, "Alpaca close must send POST /v2/orders with client_order_id");
      const closePayload = JSON.parse(closeReq.body) as Record<string, unknown>;
      assert.equal(closePayload.symbol, "BRK.B");
      assert.equal(closePayload.side, "sell");
      assert.equal(closePayload.qty, "2");
      assert.equal(closePayload.client_order_id, "st-exit-det-1");

      const lookedUp = await alpaca.getOrderByClientOrderId("st-exit-det-1");
      assert.equal(lookedUp?.orderId, "alp-exit-1");

      const degraded = await alpaca.getAccount();
      assert.equal(degraded.status, "DEGRADED");
      assert.equal(degraded.cash, 0);
      assert.equal(degraded.buyingPower, 0);
      assert.equal(degraded.isSimulated, false);
    } finally {
      process.env = saved;
    }
  });

  it("coinbase signs valid ES256 CDP JWTs, never sends private key headers, blocks spot shorts, parses batch_cancel, and avoids fake balances", async (t) => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privatePem = privateKey.export({ type: "sec1", format: "pem" }).toString();
    const apiKeyName = "organizations/test-org/apiKeys/test-key";

    // Cryptographically verify JWT format and ES256 signature
    const token = buildCoinbaseCdpJwt({
      apiKey: apiKeyName,
      privateKeyPem: privatePem.replace(/\n/g, "\\n"),
      method: "POST",
      requestUrl: "https://api.coinbase.com/api/v3/brokerage/orders",
      nowSeconds: 1_700_000_000,
    });
    const parts = token.split(".");
    assert.equal(parts.length, 3);
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, string>;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    assert.equal(header.alg, "ES256");
    assert.equal(header.typ, "JWT");
    assert.equal(header.kid, apiKeyName);
    assert.equal(typeof header.nonce, "string");
    assert.equal(payload.iss, "cdp");
    assert.equal(payload.sub, apiKeyName);
    assert.equal(payload.nbf, 1_700_000_000);
    assert.equal(payload.exp, 1_700_000_120);
    assert.equal(payload.uri, "POST api.coinbase.com/api/v3/brokerage/orders");
    const verified = cryptoVerify(
      "sha256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(parts[2], "base64url")
    );
    assert.equal(verified, true);

    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const seenBodies: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        seenHeaders.push(req.headers);
        seenBodies.push(body);
        if (req.url === "/accounts") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ accounts: [{ uuid: "eth-1", currency: "ETH", available_balance: { value: "2.5" } }] }));
          return;
        }
        if (req.url === "/orders" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true, success_response: { order_id: "cb-ord-1" } }));
          return;
        }
        if (req.url === "/orders/batch_cancel" && req.method === "POST") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            results: [{ order_id: "cb-ord-1", success: false, failure_reason: "UNKNOWN_CANCEL_FAILURE_REASON" }],
          }));
          return;
        }
        if (req.url === "/orders/historical/cb-ord-1" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            order: {
              order_id: "cb-ord-1",
              product_id: "BTC-USD",
              side: "BUY",
              status: "CANCELLED",
              filled_size: "0.04",
              average_filled_price: "65000",
              order_configuration: { limit_limit_gtc: { base_size: "0.10", limit_price: "65000" } },
            },
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    server.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const saved = { ...process.env };
    process.env.COINBASE_API_KEY = apiKeyName;
    process.env.COINBASE_API_SECRET = privatePem;
    process.env.COINBASE_EXECUTION_MODE = "live";
    process.env.COINBASE_BASE_URL = `http://127.0.0.1:${addr.port}`;
    try {
      const coinbase = new CoinbaseBrokerConnector();

      // Mode mismatch: PAPER must never reach LIVE Coinbase connector
      await assert.rejects(
        coinbase.submitOrder({ symbol: "BTC/USD", side: "BUY", qty: 0.1, executionMode: "PAPER" }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
      );

      // Unsupported spot short entry must be rejected
      await assert.rejects(
        coinbase.submitOrder({ symbol: "BTC/USD", side: "SELL", qty: 0.1, executionMode: "LIVE" }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "UNSUPPORTED_SPOT_SHORT"
      );

      // One-sided protective bracket must be rejected explicitly
      await assert.rejects(
        coinbase.submitOrder({ symbol: "BTC/USD", side: "BUY", qty: 0.1, stopLoss: 60000, executionMode: "LIVE" }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "INVALID_BRACKET_CONFIG"
      );

      // Missing USD wallet must report cash 0, never fabricated $15,000
      const acct = await coinbase.getAccount();
      assert.equal(acct.cash, 0);
      assert.equal(acct.isSimulated, false);

      // Valid live BUY with protective TP/SL bracket
      const placed = await coinbase.submitOrder({
        symbol: "BTC/USD",
        side: "BUY",
        qty: 0.1,
        type: "MARKET",
        stopLoss: 62000,
        takeProfit: 71000,
        clientOrderId: "cb-det-1",
        executionMode: "LIVE",
      });
      assert.equal(placed.orderId, "cb-ord-1");
      const sentOrder = JSON.parse(seenBodies[1]) as Record<string, any>;
      assert.equal(sentOrder.attached_order_configuration.trigger_bracket_gtc.limit_price, "71000");
      assert.equal(sentOrder.attached_order_configuration.trigger_bracket_gtc.stop_trigger_price, "62000");

      // Verify Bearer JWT used and private key/legacy headers NEVER transmitted
      for (const h of seenHeaders) {
        assert.equal(h["cb-access-passphrase"], undefined);
        assert.equal(h["cb-access-key"], undefined);
        assert.ok(String(h.authorization || "").startsWith("Bearer "));
        assert.ok(!JSON.stringify(h).includes("BEGIN EC PRIVATE KEY"));
      }

      // batch_cancel with HTTP 200 but success: false must return false
      assert.equal(await coinbase.cancelOrder("cb-ord-1"), false);

      // getOrder must distinguish requested 0.10 from filled 0.04 and preserve isCanceled: true
      const historical = await coinbase.getOrder("cb-ord-1");
      assert.equal(historical?.qty, 0.1);
      assert.equal(historical?.filledQty, 0.04);
      assert.equal(historical?.status, "PARTIALLY_FILLED");
      assert.equal(historical?.isCanceled, true);
    } finally {
      process.env = saved;
    }
  });

  it("connectors reject missing credentials for real orders and block simulated-to-configured or mode-mismatched closes", async () => {
    const saved = { ...process.env };
    try {
      // Unconfigured Alpaca MUST NEVER fabricate simulated fills for real order IDs
      delete process.env.ALPACA_API_KEY_ID;
      delete process.env.ALPACA_API_SECRET_KEY;
      process.env.ALPACA_EXECUTION_MODE = "paper";
      delete process.env.ALPACA_BASE_URL;
      const unconfiguredAlpaca = new AlpacaBrokerConnector();
      await assert.rejects(
        unconfiguredAlpaca.getOrder("alp-real-123"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );
      await assert.rejects(
        unconfiguredAlpaca.cancelOrder("alp-real-123"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );
      await assert.rejects(
        unconfiguredAlpaca.getOrderByClientOrderId("st-real-1"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );
      await assert.rejects(
        unconfiguredAlpaca.closePosition("NVDA", "BUY", 5, 100, { executionMode: "PAPER", allowSimulated: false }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );

      // Configured Alpaca MUST reject simulated trade closes and LIVE/PAPER mismatches before HTTP
      process.env.ALPACA_API_KEY_ID = "k";
      process.env.ALPACA_API_SECRET_KEY = "s";
      process.env.ALPACA_EXECUTION_MODE = "live";
      process.env.ALPACA_BASE_URL = "http://127.0.0.1:9";
      const liveAlpaca = new AlpacaBrokerConnector();
      await assert.rejects(
        liveAlpaca.closePosition("NVDA", "BUY", 5, 100, { executionMode: "PAPER", allowSimulated: false }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
      );
      await assert.rejects(
        liveAlpaca.getOrder("alpaca-sim-123"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "SIMULATION_PROVENANCE_MISMATCH"
      );
      await assert.rejects(
        liveAlpaca.cancelOrder("alpaca-sim-123"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "SIMULATION_PROVENANCE_MISMATCH"
      );

      process.env.ALPACA_EXECUTION_MODE = "paper";
      const configuredPaperAlpaca = new AlpacaBrokerConnector();
      await assert.rejects(
        configuredPaperAlpaca.closePosition("NVDA", "BUY", 5, 100, { executionMode: "PAPER", allowSimulated: true }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "SIMULATION_PROVENANCE_MISMATCH"
      );
      await assert.rejects(
        configuredPaperAlpaca.closePosition("NVDA", "BUY", 5, 100, { executionMode: "LIVE", allowSimulated: false }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
      );

      // Paper/unconfigured Coinbase MUST NEVER fabricate simulated fills for real order IDs
      delete process.env.COINBASE_API_KEY;
      delete process.env.COINBASE_API_SECRET;
      process.env.COINBASE_EXECUTION_MODE = "paper";
      const paperCoinbase = new CoinbaseBrokerConnector();
      await assert.rejects(
        paperCoinbase.getOrder("cb-real-123"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );
      await assert.rejects(
        paperCoinbase.cancelOrder("cb-real-123"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );
      await assert.rejects(
        paperCoinbase.getOrderByClientOrderId("st-cb-1"),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );
      await assert.rejects(
        paperCoinbase.closePosition("BTC-USD", "BUY", 0.1, 65000, { executionMode: "PAPER", allowSimulated: false }),
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
      );
    } finally {
      process.env = saved;
    }
  });

  it("coinbase reconciles attached protective orders, parses fees, and recovers orders by client_order_id across paginated batch lookups", async (t) => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privatePem = privateKey.export({ type: "sec1", format: "pem" }).toString();
    const apiKeyName = "organizations/test-org/apiKeys/test-key";

    const server = createServer((req, res) => {
      if (req.url === "/orders/historical/cb-parent-1" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          order: {
            order_id: "cb-parent-1",
            client_order_id: "st-cb-entry-1",
            product_id: "BTC-USD",
            side: "BUY",
            status: "FILLED",
            filled_size: "0.10",
            average_filled_price: "65000",
            total_fees: "12.50",
            attached_order_id: "cb-bracket-1",
            order_configuration: { market_market_ioc: { base_size: "0.10" } },
            attached_order_configuration: {
              trigger_bracket_gtc: { limit_price: "70000", stop_trigger_price: "62000" },
            },
          },
        }));
        return;
      }
      if (req.url === "/orders/historical/cb-bracket-1" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          order: {
            order_id: "cb-bracket-1",
            originating_order_id: "cb-parent-1",
            product_id: "BTC-USD",
            side: "SELL",
            status: "CANCELLED",
            filled_size: "0.04",
            average_filled_price: "70000",
            total_fees: "5.00",
            order_configuration: {
              trigger_bracket_gtc: { base_size: "0.10", limit_price: "70000", stop_trigger_price: "62000" },
            },
          },
        }));
        return;
      }
      if (req.url?.startsWith("/orders/historical/batch") && req.method === "GET") {
        const parsedUrl = new URL(req.url, "http://127.0.0.1");
        const cursor = parsedUrl.searchParams.get("cursor");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (!cursor) {
          res.end(JSON.stringify({
            orders: [{ order_id: "other-1", client_order_id: "unrelated-order" }],
            has_next: true,
            cursor: "page-2",
          }));
          return;
        }
        res.end(JSON.stringify({
          orders: [{
            order_id: "cb-parent-1",
            client_order_id: "st-cb-entry-1",
            product_id: "BTC-USD",
            side: "BUY",
            status: "FILLED",
            filled_size: "0.10",
            average_filled_price: "65000",
            total_fees: "12.50",
            attached_order_id: "cb-bracket-1",
            order_configuration: { market_market_ioc: { base_size: "0.10" } },
          }],
          has_next: false,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1");
    t.after(() => server.close());
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    const saved = { ...process.env };
    process.env.COINBASE_API_KEY = apiKeyName;
    process.env.COINBASE_API_SECRET = privatePem;
    process.env.COINBASE_EXECUTION_MODE = "live";
    process.env.COINBASE_BASE_URL = `http://127.0.0.1:${addr.port}`;
    try {
      const coinbase = new CoinbaseBrokerConnector();
      const order = await coinbase.getOrderByClientOrderId("st-cb-entry-1", {
        symbol: "BTC/USD",
        submittedAfter: "2026-01-01T00:00:00.000Z",
      });
      assert.ok(order);
      assert.equal(order.orderId, "cb-parent-1");
      assert.equal(order.fees, 12.5);
      assert.equal(order.attachedOrderId, "cb-bracket-1");
      assert.equal(order.legs?.length, 1);
      assert.equal(order.legs?.[0]?.orderId, "cb-bracket-1");
      assert.equal(order.legs?.[0]?.filledQty, 0.04);
      assert.equal(order.legs?.[0]?.fillPrice, 70000);
      assert.equal(order.legs?.[0]?.fees, 5);
      assert.equal(order.legs?.[0]?.isCanceled, true);
      assert.equal(order.legs?.[0]?.role, "take_profit");
    } finally {
      process.env = saved;
    }
  });
});
