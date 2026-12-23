import assert from "node:assert/strict";
import test from "node:test";
import { analyzeSetup, compareSetups, deriveTradeRiskFields, getAgentModelRegistry, SetupAnalysisError } from "./setupAnalysis";

test("deriveTradeRiskFields measures directional coherence so opposing trend signals yield low trendStrength", () => {
  const opposing = deriveTradeRiskFields(
    { setup: { setupType: "BREAKOUT" } },
    [
      { type: "INTRADAY_MOMENTUM", label: "m", value: 2.0, interpretation: "" },
      { type: "EMA_ALIGNMENT", label: "e", value: -2.0, interpretation: "" },
      { type: "VWAP_POSITION", label: "v", value: 0.2, interpretation: "" },
    ]
  );
  assert.ok((opposing.trendStrength ?? 1) < 0.15, `Opposing signals should yield low coherence, got ${opposing.trendStrength}`);

  const aligned = deriveTradeRiskFields(
    { setup: { setupType: "BREAKOUT" } },
    [
      { type: "INTRADAY_MOMENTUM", label: "m", value: 2.0, interpretation: "" },
      { type: "EMA_ALIGNMENT", label: "e", value: 1.8, interpretation: "" },
      { type: "VWAP_POSITION", label: "v", value: 1.6, interpretation: "" },
    ]
  );
  assert.ok((aligned.trendStrength ?? 0) >= 0.85, `Aligned bullish signals should yield high coherence, got ${aligned.trendStrength}`);
});

test("compareSetups rejects more than 5 targets with 400", async () => {
  await assert.rejects(
    compareSetups({
      symbol: "NVDA",
      targets: Array.from({ length: 6 }, () => ({ provider: "openai", model: "gpt-4o-mini" })),
    }),
    (err: unknown) =>
      err instanceof SetupAnalysisError &&
      err.statusCode === 400 &&
      err.payload.error === "TOO_MANY_TARGETS"
  );
});

test("invalid ticker formatting stops analysis and comparison before any market request", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected market call"); });
  for (const operation of [analyzeSetup, compareSetups]) {
    await assert.rejects(operation({ symbol: "BAD!" }), (err: unknown) =>
      err instanceof SetupAnalysisError && err.statusCode === 400 && err.payload.error === "INVALID_SYMBOL");
  }
  assert.equal(network.mock.callCount(), 0);
});

test("compareSetups reports agent failure and derives fresh risk data for each successful selection", async (t) => {
  let agentAvailable = false;
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("finnhub.io/api/v1/quote")) {
      return new Response(
        JSON.stringify({ c: 120, pc: 118, o: 119, h: 122, l: 118.5, d: 2, dp: 1.69, t: Math.floor(Date.now() / 1000) }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("finnhub.io/api/v1/company-news")) {
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("query1.finance.yahoo.com")) {
      const now = Math.floor(Date.now() / 1000);
      const timestamps = Array.from({ length: 25 }, (_, i) => now - (25 - i) * 300);
      const closes = timestamps.map((_, i) => 118 + i * 0.1);
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  regularMarketPrice: 120,
                  regularMarketTime: now,
                  chartPreviousClose: 118,
                  previousClose: 118,
                },
                timestamp: timestamps,
                indicators: {
                  quote: [
                    {
                      open: closes,
                      high: closes.map((c) => c + 0.3),
                      low: closes.map((c) => c - 0.3),
                      close: closes,
                      volume: closes.map(() => 1000),
                    },
                  ],
                },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (url.includes("/analyze/compare")) {
      if (agentAvailable) assert.deepEqual(JSON.parse(String(init?.body)).targets, []);
      if (agentAvailable) return Response.json({
        consensus: { modelsCompared: 2 },
        comparisons: ["BREAKOUT", "PULLBACK"].map(setupType => ({
          success: true, thesis: { setup: { setupType } },
        })),
      });
      return new Response(JSON.stringify({ detail: "Upstream provider unavailable" }), {
        status: 502,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  await assert.rejects(
    compareSetups({
      symbol: "NVDA",
      targets: [
        { provider: "openai", model: "gpt-4o-mini" },
        { provider: "anthropic", model: "claude-haiku-4-5-20251001" },
      ],
    }),
    (err: unknown) =>
      err instanceof SetupAnalysisError &&
      err.statusCode === 502 &&
      err.payload.error === "AGENT_COMPARE_FAILED"
  );
  agentAvailable = true;
  const comparison = await compareSetups({ symbol: "NVDA" });
  const [first, second] = comparison.comparisons;
  assert.equal(first.riskFields?.triggerType, "BREAKOUT");
  assert.equal(second.riskFields?.triggerType, "PULLBACK");
  assert.ok(first.thesis?.traceId);
  assert.notEqual(first.thesis?.traceId, second.thesis?.traceId);
  assert.deepEqual(second.riskFields, deriveTradeRiskFields(second.thesis!, comparison.signalDetails!));
});

test("getAgentModelRegistry fallback exposes updated non-deprecated Anthropic and Google defaults", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = (async () => {
    throw new Error("agent offline");
  }) as typeof fetch;

  const registry = (await getAgentModelRegistry()) as {
    providers: Array<{ id: string; default_fast: string; default_deep: string }>;
  };
  const anthropic = registry.providers.find((p) => p.id === "anthropic");
  const google = registry.providers.find((p) => p.id === "google");
  assert.ok(anthropic);
  assert.ok(google);
  assert.equal(anthropic.default_fast, "claude-haiku-4-5-20251001");
  assert.equal(anthropic.default_deep, "claude-sonnet-4-5-20250929");
  assert.equal(google.default_fast, "gemini-3.5-flash-lite");
  assert.equal(google.default_deep, "gemini-3.8-flash");
});
