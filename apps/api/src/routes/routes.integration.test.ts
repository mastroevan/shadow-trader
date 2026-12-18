import assert from "node:assert/strict";
import test from "node:test";
import { dbTest, isolatedDatabase, startApi } from "./routeTestFixtures";

function buildCandlesJson(basePrice: number, count = 30) {
  const nowSec = Math.floor(Date.now() / 1000) - 600;
  // Coinbase format: [time, low, high, open, close, volume] descending
  const candles: number[][] = [];
  for (let i = 0; i < count; i += 1) {
    const idxFromOldest = count - 1 - i;
    const close = Number((basePrice - (count - 1 - idxFromOldest) * 15).toFixed(2));
    const open = Number((close - 8).toFixed(2));
    const low = Number((open - 5).toFixed(2));
    const high = Number((close + 10).toFixed(2));
    const volume = i === 0 ? 180 : 90; // Strong volume on latest closed candle
    candles.push([nowSec - i * 300, low, high, open, close, volume]);
  }
  return candles;
}

test("API routes enforce authentication, expose /health and /api/observability/health", async (t) => {
  const realFetch = globalThis.fetch;
  const { baseUrl } = await startApi(t, "secret-p3-key");

  // Unauthenticated /health succeeds
  const healthRes = await realFetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as { status: string };
  assert.equal(health.status, "ok");

  // Unauthenticated /api/* is rejected with 401
  const noKeyRes = await realFetch(`${baseUrl}/api/brokers/status`);
  assert.equal(noKeyRes.status, 401);

  const wrongKeyRes = await realFetch(`${baseUrl}/api/brokers/status`, {
    headers: { "x-api-key": "wrong-key" },
  });
  assert.equal(wrongKeyRes.status, 401);

  // Both x-api-key and Bearer token succeed
  const xKeyRes = await realFetch(`${baseUrl}/api/brokers/status`, {
    headers: { "x-api-key": "secret-p3-key" },
  });
  assert.equal(xKeyRes.status, 200);
  const statusData = (await xKeyRes.json()) as {
    alpaca: { broker: string; isSimulated?: boolean };
    coinbase: { broker: string; isSimulated?: boolean };
  };
  assert.equal(statusData.alpaca.broker, "ALPACA");
  assert.equal(statusData.coinbase.broker, "COINBASE");

  const bearerRes = await realFetch(`${baseUrl}/api/brokers/status`, {
    headers: { Authorization: "Bearer secret-p3-key" },
  });
  assert.equal(bearerRes.status, 200);

  // Observability readiness reports 503 when DATABASE_URL is unconfigured even if agent is reachable
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(baseUrl)) return realFetch(input as Parameters<typeof fetch>[0], init);
    if (url.endsWith("/health")) {
      return new Response(JSON.stringify({ status: "ok", provider: "openai", mode: "fast" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`Unexpected external call: ${url}`);
  });

  const obsNoDb = await realFetch(`${baseUrl}/api/observability/health`, {
    headers: { "x-api-key": "secret-p3-key" },
  });
  assert.equal(obsNoDb.status, 503);
  const obsNoDbBody = (await obsNoDb.json()) as {
    status: string;
    database: { reachable: boolean; reason?: string };
    agent: { reachable: boolean };
    storage: { malformedPayloadCount: number };
  };
  assert.equal(obsNoDbBody.status, "degraded");
  assert.equal(obsNoDbBody.database.reachable, false);
  assert.equal(obsNoDbBody.agent.reachable, true);
  assert.equal(typeof obsNoDbBody.storage.malformedPayloadCount, "number");
  assert.equal("healthUrl" in (obsNoDbBody.agent as Record<string, unknown>), false);
});

test("model registry identifies fallback on mismatched agent keys and correlates successful requests", async (t) => {
  const { baseUrl, headers } = await startApi(t);
  const realFetch = globalThis.fetch;
  const previous = process.env.AGENT_INTERNAL_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_INTERNAL_KEY;
    else process.env.AGENT_INTERNAL_KEY = previous;
  });
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const hdr = new Headers(init?.headers);
    requests.push(new URL(String(input)).pathname + ":" + hdr.get("x-request-id"));
    if (hdr.get("x-agent-key") !== "test-agent") {
      return Response.json({ detail: "Unauthorized" }, { status: 401 });
    }
    return Response.json({ providers: [{ id: "openai" }] });
  });
  for (const [key, source] of [["mismatch", "fallback"], ["test-agent", "agent"]]) {
    process.env.AGENT_INTERNAL_KEY = key;
    const res = await realFetch(baseUrl + "/api/agent/models", {
      headers: { ...headers, "x-request-id": "models-" + source },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as { source: string; providers: unknown[] };
    assert.equal(body.source, source);
    assert.ok(body.providers.length > 0);
  }
  assert.deepEqual(requests, ["/models:models-fallback", "/models:models-agent"]);
});

test("observability readiness validates PostgreSQL and agent health, fails closed on outage, and recovers", dbTest, async (t) => {
  const dbUrl = await isolatedDatabase(t);
  const realFetch = globalThis.fetch;
  const { baseUrl, headers } = await startApi(t, "secret-readiness-key");
  let agentHealthy = true;
  let mode = "fast";

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(baseUrl)) return realFetch(input as Parameters<typeof fetch>[0], init);
    if (url.endsWith("/health")) {
      if (!agentHealthy) {
        return new Response("unavailable", { status: 503 });
      }
      return Response.json({ status: "ok", provider: "openai", mode });
    }
    throw new Error(`Unexpected external call: ${url}`);
  });

  // 1. Both PostgreSQL and agent healthy -> 200
  const okRes = await realFetch(`${baseUrl}/api/observability/health`, {
    headers: { ...headers, "x-request-id": "readiness-req-1" },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-request-id"), "readiness-req-1");
  assert.match(okRes.headers.get("cache-control") ?? "", /no-store/i);
  const okBody = (await okRes.json()) as {
    status: string;
    database: { reachable: boolean };
    agent: { reachable: boolean; health?: { status: string; provider?: string; mode?: string } };
    storage: { malformedPayloadCount: number };
  };
  assert.equal(okBody.status, "ok");
  assert.equal(okBody.database.reachable, true);
  assert.equal(okBody.agent.reachable, true);
  assert.equal(okBody.agent.health?.status, "ok");
  assert.doesNotMatch(JSON.stringify(okBody), /localhost:8000|postgresql:/);

  mode = "https://private.invalid/health";
  const invalid = await realFetch(`${baseUrl}/api/observability/health`, { headers });
  assert.equal(invalid.status, 503);
  const invalidBody = await invalid.text();
  assert.match(invalidBody, /AGENT_INVALID_RESPONSE/);
  assert.doesNotMatch(invalidBody, /private\.invalid/);
  mode = "fast";

  // 2. Agent fails -> 503 degraded (liveness /health remains 200)
  agentHealthy = false;
  const agentDown = await realFetch(`${baseUrl}/api/observability/health`, { headers });
  assert.equal(agentDown.status, 503);
  const agentDownBody = (await agentDown.json()) as {
    status: string;
    database: { reachable: boolean };
    agent: { reachable: boolean; reason?: string };
  };
  assert.equal(agentDownBody.status, "degraded");
  assert.equal(agentDownBody.database.reachable, true);
  assert.equal(agentDownBody.agent.reachable, false);
  assert.equal(agentDownBody.agent.reason, "AGENT_UNHEALTHY");
  assert.equal((await realFetch(`${baseUrl}/health`)).status, 200);

  // 3. Agent recovers -> 200 ok
  agentHealthy = true;
  const recovered = await realFetch(`${baseUrl}/api/observability/health`, { headers });
  assert.equal(recovered.status, 200);

  // 4. Database unavailable -> 503 degraded, then recovery when restored
  const { disconnectDb } = await import("../services/db");
  await disconnectDb();
  process.env.DATABASE_URL = "postgresql://127.0.0.1:1/unreachable";
  const dbDown = await realFetch(`${baseUrl}/api/observability/health`, { headers });
  assert.equal(dbDown.status, 503);
  const dbDownBody = (await dbDown.json()) as {
    status: string;
    database: { reachable: boolean; reason?: string };
    agent: { reachable: boolean };
  };
  assert.equal(dbDownBody.status, "degraded");
  assert.equal(dbDownBody.database.reachable, false);
  assert.equal(dbDownBody.agent.reachable, true);
  assert.doesNotMatch(JSON.stringify(dbDownBody), /127\.0\.0\.1:1|unreachable/);

  await disconnectDb();
  process.env.DATABASE_URL = dbUrl.href;
  const dbRecovered = await realFetch(`${baseUrl}/api/observability/health`, { headers });
  assert.equal(dbRecovered.status, 200);
});

test("setups routes validate inputs and handle snapshot, AI analysis, fallback, compare, and backtest", dbTest, async (t) => {
  await isolatedDatabase(t);
  const realFetch = globalThis.fetch;
  const { baseUrl, headers } = await startApi(t);
  const prevFinnhub = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = "mock-finnhub-key";
  t.after(() => {
    if (prevFinnhub === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = prevFinnhub;
  });

  let agentMode: "ai" | "fail" = "ai";
  const btcCandles = buildCandlesJson(80000, 30);

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(baseUrl)) return realFetch(input as Parameters<typeof fetch>[0], init);

    if (url.includes("api.exchange.coinbase.com/products/BTC-USD/ticker")) {
      return Response.json({
        price: "80000.00",
        bid: "79995.00",
        ask: "80005.00",
        volume: "1200",
        time: new Date().toISOString(),
      });
    }
    if (url.includes("api.exchange.coinbase.com/products/BTC-USD/stats")) {
      return Response.json({
        open: "78500.00",
        high: "80400.00",
        low: "78100.00",
        last: "80000.00",
        volume: "1200",
      });
    }
    if (url.includes("api.exchange.coinbase.com/products/BTC-USD/candles")) {
      return Response.json(btcCandles);
    }
    if (url.includes("finnhub.io/api/v1/news")) {
      return Response.json([
        {
          headline: "Bitcoin institutional demand rises",
          summary: "BTC spot inflows hit monthly high.",
          source: "Reuters",
          url: "https://example.com/btc-news",
          datetime: Math.floor(Date.now() / 1000) - 600,
        },
      ]);
    }
    if (url.includes("/compare")) {
      return Response.json({
        symbol: "BTC/USD",
        consensus: {
          symbol: "BTC/USD",
          majorityDirection: "BULLISH",
          majorityBias: "LONG",
          agreementScore: 1,
          averageConfidence: 0.84,
          modelsCompared: 2,
          divergenceDetected: false,
        },
        comparisons: [
          {
            provider: "openai",
            model: "gpt-4o-mini",
            success: true,
            thesis: {
              symbol: "BTC/USD",
              direction: "BULLISH",
              confidenceScore: 0.84,
              suggestedAction: "WATCH",
              thesis: "OpenAI bullish view",
              setup: { bias: "LONG", setupType: "BREAKOUT", entryZone: "$80000", stopLoss: "$78800", takeProfit: "$83600" },
            },
          },
          {
            provider: "anthropic",
            model: "claude-haiku-4-5-20251001",
            success: true,
            thesis: {
              symbol: "BTC/USD",
              direction: "BULLISH",
              confidenceScore: 0.84,
              suggestedAction: "WATCH",
              thesis: "Anthropic bullish view",
              setup: { bias: "LONG", setupType: "BREAKOUT", entryZone: "$80000", stopLoss: "$78800", takeProfit: "$83600" },
            },
          },
        ],
      });
    }
    if (url.includes("/analyze")) {
      if (agentMode === "fail") {
        return new Response(JSON.stringify({ detail: "Upstream provider error" }), { status: 502 });
      }
      return Response.json({
        symbol: "BTC/USD",
        direction: "BULLISH",
        thesis: "BTC/USD holds above VWAP with strong momentum and volume confirmation.",
        confidenceScore: 0.86,
        suggestedAction: "WATCH",
        timeHorizon: "1D",
        bullishFactors: ["Price above VWAP", "Rising volume ratio"],
        bearishFactors: ["Intraday resistance near 82000", "Elevated crypto volatility"],
        riskExplanation: "Use stop below 78800 to cap downside risk.",
        setup: {
          bias: "LONG",
          setupType: "BREAKOUT",
          entryZone: "$80000",
          stopLoss: "$78800",
          takeProfit: "$83600",
        },
        tradePlan: {
          entryTrigger: "Buy above $80000",
          invalidation: "Below $78800",
          watchConditions: ["Hold above VWAP", "Volume remains elevated"],
        },
      });
    }
    throw new Error(`Unexpected external fetch: ${url}`);
  });

  // 1. Validation errors on snapshot & backtest
  const badSym = await realFetch(`${baseUrl}/api/market/snapshot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ symbol: "BAD$TICKER" }),
  });
  assert.equal(badSym.status, 400);

  const badBacktest = await realFetch(`${baseUrl}/api/backtest/run`, {
    method: "POST",
    headers,
    body: JSON.stringify({ symbol: "BTC/USD", lookbackDays: 999 }),
  });
  assert.equal(badBacktest.status, 400);

  // 2. Valid crypto snapshot
  const snapRes = await realFetch(`${baseUrl}/api/market/snapshot`, {
    method: "POST",
    headers,
    body: JSON.stringify({ symbol: "BTC/USD", assetClass: "crypto", timeframe: "5m" }),
  });
  assert.equal(snapRes.status, 200);
  const snap = (await snapRes.json()) as {
    quote: { source: string; price: number };
    meta: { candleSource: string; candleCount: number };
  };
  assert.equal(snap.quote.source, "coinbase-exchange");
  assert.equal(snap.quote.price, 80000);
  assert.equal(snap.meta.candleSource, "coinbase-exchange");
  assert.ok(snap.meta.candleCount >= 10);

  // 3. AI agent analysis persists ThesisRecord retrievable via GET /api/theses/:id
  const aiRes = await realFetch(`${baseUrl}/api/setups/analyze`, {
    method: "POST",
    headers,
    body: JSON.stringify({ symbol: "BTC/USD", assetClass: "crypto", timeframe: "5m" }),
  });
  assert.equal(aiRes.status, 200);
  const ai = (await aiRes.json()) as {
    agentStatus: string;
    thesisRecordId: string;
    traceId: string;
  };
  assert.equal(ai.agentStatus, "AI_AGENT");
  assert.ok(ai.thesisRecordId);

  const thesisRes = await realFetch(`${baseUrl}/api/theses/${ai.thesisRecordId}`, { headers });
  assert.equal(thesisRes.status, 200);
  const thesisBody = (await thesisRes.json()) as { record: { id: string; traceId: string } };
  assert.equal(thesisBody.record.id, ai.thesisRecordId);
  assert.equal(thesisBody.record.traceId, ai.traceId);

  // 4. Agent failure triggers structured RULE_BASED_FALLBACK with failure classification
  agentMode = "fail";
  const fbRes = await realFetch(`${baseUrl}/api/setups/analyze`, {
    method: "POST",
    headers,
    body: JSON.stringify({ symbol: "BTC/USD", assetClass: "crypto", timeframe: "5m" }),
  });
  assert.equal(fbRes.status, 200);
  const fb = (await fbRes.json()) as {
    agentStatus: string;
    agentFailure?: { reason: string };
  };
  assert.equal(fb.agentStatus, "RULE_BASED_FALLBACK");
  assert.ok(fb.agentFailure?.reason);

  // 5. Model comparison route validates target limit (>5 -> 400) and succeeds for valid targets
  const tooManyTargets = await realFetch(`${baseUrl}/api/setups/compare`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      symbol: "BTC/USD",
      targets: Array.from({ length: 6 }, () => ({ provider: "openai" })),
    }),
  });
  assert.equal(tooManyTargets.status, 400);

  const compareRes = await realFetch(`${baseUrl}/api/setups/compare`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      symbol: "BTC/USD",
      assetClass: "crypto",
      targets: [{ provider: "openai" }, { provider: "anthropic" }],
    }),
  });
  assert.equal(compareRes.status, 200);
  const compareBody = (await compareRes.json()) as {
    consensus: { majorityDirection: string; agreementScore: number };
    comparisons: unknown[];
  };
  assert.equal(compareBody.consensus.majorityDirection, "BULLISH");
  assert.equal(compareBody.comparisons.length, 2);

  // 6. Synthetic backtest route succeeds and explicitly labels synthetic data
  const btRes = await realFetch(`${baseUrl}/api/backtest/run`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      symbol: "BTC/USD",
      assetClass: "crypto",
      strategy: "BREAKOUT_MOMENTUM",
      lookbackDays: 14,
      timeframe: "1h",
      allowSynthetic: true,
    }),
  });
  assert.equal(btRes.status, 200);
  const btBody = (await btRes.json()) as { dataSource: string; candleCount: number };
  assert.equal(btBody.dataSource, "SYNTHETIC");
  assert.ok(btBody.candleCount >= 30);
});

test("watchlist, automation, paper trade, simulated broker, and ledger HTTP routes preserve full lifecycle", dbTest, async (t) => {
  await isolatedDatabase(t);
  const realFetch = globalThis.fetch;
  const { baseUrl, headers } = await startApi(t);
  const prevFinnhub = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = "mock-finnhub-key";
  t.after(() => {
    if (prevFinnhub === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = prevFinnhub;
  });

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(baseUrl)) return realFetch(input as Parameters<typeof fetch>[0], init);
    if (url.includes("finnhub.io/api/v1/quote")) {
      return Response.json({ c: 102, h: 103, l: 99, o: 100, pc: 100, t: Math.floor(Date.now() / 1000) });
    }
    throw new Error(`Unexpected external fetch: ${url}`);
  });

  // 1. Create watchlist setup
  const createRes = await realFetch(`${baseUrl}/api/watchlist`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      symbol: "NVDA",
      direction: "BULLISH",
      suggestedAction: "WATCH",
      confidenceScore: 0.9,
      startPrice: 100,
      entryPrice: 101,
      stopLoss: 96,
      takeProfit: 116,
      volumeConfirmation: true,
      volumeRatio: 1.6,
      trendStrength: 0.85,
      triggerType: "BREAKOUT",
      thesis: "Strong breakout",
      entryTrigger: "Buy above $101",
      stopLossTrigger: "Stop at $96",
      takeProfitTrigger: "Target $116",
      invalidation: "Below $96",
      timeHorizon: "1W",
    }),
  });
  assert.equal(createRes.status, 201);
  const { entry: created } = (await createRes.json()) as {
    entry: { id: string; gateStatus: string; positionSize: number };
  };
  assert.equal(created.gateStatus, "APPROVED");
  assert.ok(created.positionSize > 0);

  // 2. Evaluate risk gate endpoint
  const evalRes = await realFetch(`${baseUrl}/api/watchlist/${created.id}/evaluate-gate`, {
    method: "POST",
    headers,
  });
  assert.equal(evalRes.status, 200);

  // 3. Automation triggers pending confirmation at $102 (> $101 breakout)
  const autoRes = await realFetch(`${baseUrl}/api/automation/run`, {
    method: "POST",
    headers,
  });
  assert.equal(autoRes.status, 200);
  const wlAfterAuto = (await (await realFetch(`${baseUrl}/api/watchlist`, { headers })).json()) as {
    entries: Array<{ id: string; status: string }>;
  };
  assert.equal(wlAfterAuto.entries.find((e) => e.id === created.id)?.status, "Triggered Review");

  // 4. Skip pending confirmation returns setup to Watching
  const skipRes = await realFetch(`${baseUrl}/api/watchlist/${created.id}/skip-confirmation`, {
    method: "POST",
    headers,
  });
  assert.equal(skipRes.status, 200);
  const { entry: skipped } = (await skipRes.json()) as { entry: { status: string; entryPrice: number } };
  assert.equal(skipped.status, "Watching");
  assert.equal(skipped.entryPrice, 101);

  // 5. Oversized paper-trade open is rejected with 422 RISK_GATE_REJECTED
  const oversized = await realFetch(`${baseUrl}/api/watchlist/${created.id}/paper-trade`, {
    method: "POST",
    headers,
    body: JSON.stringify({ quantity: created.positionSize + 100 }),
  });
  assert.equal(oversized.status, 422);

  // 6. Risk-sized paper-trade open -> update -> close -> ledger -> delete
  const openRes = await realFetch(`${baseUrl}/api/watchlist/${created.id}/paper-trade`, {
    method: "POST",
    headers,
    body: JSON.stringify({ quantity: 5, entryPrice: 101, stopLoss: 96, takeProfit: 116 }),
  });
  assert.equal(openRes.status, 201);

  const patchRes = await realFetch(`${baseUrl}/api/paper-trades/${created.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ currentPrice: 111, notes: "Marked up" }),
  });
  assert.equal(patchRes.status, 200);
  const { entry: marked } = (await patchRes.json()) as { entry: { currentProfitLoss: number } };
  assert.equal(marked.currentProfitLoss, 50);

  const closeRes = await realFetch(`${baseUrl}/api/trade-list/${created.id}/close`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ outcome: "Win", exitPrice: 111 }),
  });
  assert.equal(closeRes.status, 200);
  const { entry: ledgerEntry } = (await closeRes.json()) as {
    entry: { id: string; recordType: string; outcome: string; profitLoss: number };
  };
  assert.equal(ledgerEntry.recordType, "Closed Trade");
  assert.equal(ledgerEntry.outcome, "Win");
  assert.equal(ledgerEntry.profitLoss, 50);

  const ledgerListRes = await realFetch(`${baseUrl}/api/trust-ledger`, { headers });
  assert.equal(ledgerListRes.status, 200);
  const ledgerList = (await ledgerListRes.json()) as { entries: Array<{ id: string }> };
  assert.ok(ledgerList.entries.some((e) => e.id === ledgerEntry.id));

  const delLedgerRes = await realFetch(`${baseUrl}/api/trust-ledger/${ledgerEntry.id}`, {
    method: "DELETE",
    headers,
  });
  assert.equal(delLedgerRes.status, 204);

  // 7. Simulated broker preview -> execute -> sync -> close through HTTP routes
  const createBrokerWl = await realFetch(`${baseUrl}/api/watchlist`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      symbol: "AAPL",
      direction: "BULLISH",
      suggestedAction: "WATCH",
      confidenceScore: 0.9,
      startPrice: 200,
      entryPrice: 200,
      stopLoss: 195,
      takeProfit: 215,
      volumeConfirmation: true,
      volumeRatio: 1.5,
      trendStrength: 0.85,
      thesis: "Simulated broker lifecycle test",
      entryTrigger: "Above $200",
      stopLossTrigger: "Stop at $195",
      takeProfitTrigger: "Target $215",
      invalidation: "Below $195",
      timeHorizon: "1W",
    }),
  });
  assert.equal(createBrokerWl.status, 201);
  const { entry: aapl } = (await createBrokerWl.json()) as { entry: { id: string } };

  const prevRes = await realFetch(`${baseUrl}/api/watchlist/${aapl.id}/broker-preview`, { headers });
  assert.equal(prevRes.status, 200);
  const preview = (await prevRes.json()) as {
    confirmationId: string;
    executionMode: "PAPER" | "LIVE";
    maxQuantity: number;
    isSimulated: boolean;
  };
  assert.equal(preview.isSimulated, true);
  assert.ok(preview.confirmationId);

  const execRes = await realFetch(`${baseUrl}/api/watchlist/${aapl.id}/broker-execute`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      confirmationId: preview.confirmationId,
      executionMode: preview.executionMode,
      quantity: Math.min(2, preview.maxQuantity),
    }),
  });
  assert.equal(execRes.status, 201);

  const syncRes = await realFetch(`${baseUrl}/api/trade-list/${aapl.id}/broker-sync`, {
    method: "POST",
    headers,
  });
  assert.equal(syncRes.status, 200);

  const brokerCloseRes = await realFetch(`${baseUrl}/api/trade-list/${aapl.id}/broker-close`, {
    method: "POST",
    headers,
    body: JSON.stringify({ outcome: "Win", exitPrice: 210 }),
  });
  assert.equal(brokerCloseRes.status, 200);
  const closedBroker = (await brokerCloseRes.json()) as { entry: { recordType: string } };
  assert.equal(closedBroker.entry.recordType, "Closed Trade");
});
