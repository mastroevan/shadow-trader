import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { createApp } from "../app";
import { errorHandler } from "../middleware/errorHandler";
import {
  closeAllMarketStreams,
  getActiveMarketStreamCount,
  startMarketSnapshotStream,
} from "./marketStream";
import { describeAgentFailure } from "./setupAnalysis";
import {
  fetchJsonWithTimeout,
  fetchTextWithTimeout,
  RequestTimeoutError,
} from "../utils/fetchWithTimeout";
import { agentThesisResponseSchema } from "../utils/validation";

async function startTestServer(app: express.Express) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test("fetchJsonWithTimeout enforces timeout through body consumption and honors caller abort", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  // 1. Slow body read should hit RequestTimeoutError
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    return {
      ok: true,
      status: 200,
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        }),
    } as unknown as Response;
  }) as typeof fetch;

  await assert.rejects(
    () => fetchJsonWithTimeout("https://example.test/slow-body", {}, 30),
    (err: unknown) => err instanceof RequestTimeoutError && /timed out/i.test(err.message)
  );

  // 2. Caller cancellation should abort cleanly without claiming timeout
  const caller = new AbortController();
  const pending = fetchTextWithTimeout(
    "https://example.test/cancel",
    { signal: caller.signal },
    5_000
  );
  setTimeout(() => caller.abort(new DOMException("Cancelled by caller", "AbortError")), 15);
  await assert.rejects(
    () => pending,
    (err: unknown) => !(err instanceof RequestTimeoutError)
  );
});

test("SSE stream cleans up on early disconnect, avoids overlapping polls, and enforces concurrent limits", async (t) => {
  const prevMax = process.env.MAX_SSE_STREAMS;
  process.env.MAX_SSE_STREAMS = "1";
  t.after(() => {
    closeAllMarketStreams();
    if (prevMax === undefined) delete process.env.MAX_SSE_STREAMS;
    else process.env.MAX_SSE_STREAMS = prevMax;
  });

  let activeFetches = 0;
  let maxConcurrentFetches = 0;
  let fetchCalls = 0;
  let releaseFirstFetch!: () => void;

  const app = express();
  app.get("/stream", (req, res) => {
    void startMarketSnapshotStream({
      req,
      res,
      originalInput: "NVDA",
      instrument: {
        symbol: "NVDA",
        displaySymbol: "NVDA",
        assetClass: "stock",
        exchange: "NASDAQ",
        timeframe: "5m",
      },
      intervalMs: 25,
      heartbeatMs: 500,
      fetchSnapshot: async (_inst, signal) => {
        fetchCalls += 1;
        activeFetches += 1;
        maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
        try {
          if (fetchCalls === 1) {
            await new Promise<void>((resolve) => {
              releaseFirstFetch = resolve;
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          } else {
            await new Promise<void>((resolve) => setTimeout(resolve, 40));
          }
          return {
            instrument: {
              symbol: "NVDA",
              displaySymbol: "NVDA",
              assetClass: "stock",
              exchange: "NASDAQ",
              timeframe: "5m",
            },
            quote: {
              symbol: "NVDA",
              assetClass: "stock",
              price: 125,
              previousClose: 120,
              open: 121,
              high: 126,
              low: 119,
              timestamp: Date.now(),
              source: "finnhub",
              raw: {},
            },
            candles: [],
            news: [],
            technicals: null,
          };
        } finally {
          activeFetches -= 1;
        }
      },
      isValidQuote: (q) => q.price > 0,
      getCandleSource: () => "yahoo-chart-api",
    });
  });

  const { baseUrl, close } = await startTestServer(app);
  t.after(close);

  // Open stream 1 while initial snapshot is still pending
  const controller1 = new AbortController();
  const res1 = await fetch(`${baseUrl}/stream`, { signal: controller1.signal });
  assert.equal(res1.status, 200);
  assert.equal(getActiveMarketStreamCount(), 1);

  // Stream 2 must be rejected with 429 because MAX_SSE_STREAMS=1
  const res2 = await fetch(`${baseUrl}/stream`);
  assert.equal(res2.status, 429);
  const err2 = (await res2.json()) as { error: string };
  assert.equal(err2.error, "TOO_MANY_STREAMS");

  // Release first fetch and allow a couple sequential cycles (each takes 40ms > 25ms interval)
  releaseFirstFetch();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(maxConcurrentFetches, 1, "slow polls must never overlap");

  // Disconnect stream 1 and verify zero active streams and zero subsequent polls
  controller1.abort();
  await res1.body?.cancel().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(getActiveMarketStreamCount(), 0);
  const callsAfterDisconnect = fetchCalls;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(fetchCalls, callsAfterDisconnect, "no polling timers should remain after disconnect");
});

test("Express app enforces Zod validation, malformed JSON 400, 256KB 413, rate limiting 429, and safe production 500s", async (t) => {
  const prevApiKey = process.env.INTERNAL_API_KEY;
  const prevRateLimit = process.env.RATE_LIMIT_ENABLED;
  const prevRateMax = process.env.RATE_LIMIT_GENERAL_MAX;
  const prevNodeEnv = process.env.NODE_ENV;

  process.env.INTERNAL_API_KEY = "test-p2-key";
  process.env.RATE_LIMIT_ENABLED = "true";
  process.env.RATE_LIMIT_GENERAL_MAX = "3";

  t.after(() => {
    if (prevApiKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevApiKey;
    if (prevRateLimit === undefined) delete process.env.RATE_LIMIT_ENABLED;
    else process.env.RATE_LIMIT_ENABLED = prevRateLimit;
    if (prevRateMax === undefined) delete process.env.RATE_LIMIT_GENERAL_MAX;
    else process.env.RATE_LIMIT_GENERAL_MAX = prevRateMax;
    process.env.NODE_ENV = prevNodeEnv;
  });

  const app = createApp();
  const { baseUrl, close } = await startTestServer(app);
  t.after(close);

  const authHeaders = {
    "x-api-key": "test-p2-key",
    "Content-Type": "application/json",
  };

  // 1. Malformed JSON -> 400 INVALID_JSON
  const badJsonRes = await fetch(`${baseUrl}/api/watchlist`, {
    method: "POST",
    headers: authHeaders,
    body: "{not-valid-json",
  });
  assert.equal(badJsonRes.status, 400);
  const badJson = (await badJsonRes.json()) as { error: string };
  assert.equal(badJson.error, "INVALID_JSON");

  // 2. Oversized > 256KB payload -> 413 PAYLOAD_TOO_LARGE
  const hugeRes = await fetch(`${baseUrl}/api/watchlist`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ symbol: "NVDA", thesis: "x".repeat(300_000) }),
  });
  assert.equal(hugeRes.status, 413);
  const hugeBody = (await hugeRes.json()) as { error: string };
  assert.equal(hugeBody.error, "PAYLOAD_TOO_LARGE");

  // 3. Zod validation: confidence > 1 and javascript: news URL -> 400 VALIDATION_ERROR
  const invalidWatchlistRes = await fetch(`${baseUrl}/api/watchlist`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      symbol: "NVDA",
      confidenceScore: 1.5,
      news: [{ headline: "XSS", url: "javascript:alert(1)" }],
    }),
  });
  assert.equal(invalidWatchlistRes.status, 400);
  const invalidWatchlist = (await invalidWatchlistRes.json()) as { error: string };
  assert.equal(invalidWatchlist.error, "VALIDATION_ERROR");

  // 4. Zod validation: negative exitPrice on close route -> 400
  const invalidCloseRes = await fetch(`${baseUrl}/api/trade-list/fake-id/close`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ outcome: "Win", exitPrice: -10 }),
  });
  assert.equal(invalidCloseRes.status, 400);

  // 5. Standard rate limit headers & 429 enforcement after exceeding limit
  const r5 = await fetch(`${baseUrl}/api/trade-list/fake-id/close`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ outcome: "Win", exitPrice: -1 }),
  });
  assert.ok(r5.headers.get("ratelimit") || r5.headers.get("ratelimit-limit"));

  const r6 = await fetch(`${baseUrl}/api/trade-list/fake-id/close`, {
    method: "PATCH",
    headers: authHeaders,
    body: JSON.stringify({ outcome: "Win", exitPrice: -1 }),
  });
  assert.equal(r6.status, 429);
  const rateBody = (await r6.json()) as { error: string };
  assert.equal(rateBody.error, "RATE_LIMIT_EXCEEDED");

  // 6. Production 500 error masking
  process.env.NODE_ENV = "production";
  const errApp = express();
  errApp.get("/boom", () => {
    throw new Error("SECRET_INTERNAL_SQL_STATE_12345");
  });
  errApp.use(errorHandler);
  const errServer = await startTestServer(errApp);
  t.after(errServer.close);

  const boomRes = await fetch(`${errServer.baseUrl}/boom`);
  assert.equal(boomRes.status, 500);
  const boomText = await boomRes.text();
  assert.doesNotMatch(boomText, /SECRET_INTERNAL_SQL_STATE_12345/);
});

test("agentThesisResponseSchema and describeAgentFailure validate and classify upstream failures accurately", () => {
  const badConfidence = agentThesisResponseSchema.safeParse({
    symbol: "NVDA",
    direction: "BULLISH",
    thesis: "Strong move",
    confidenceScore: 2.5,
    suggestedAction: "WATCH",
    setup: { bias: "LONG", setupType: "BREAKOUT" },
  });
  assert.equal(badConfidence.success, false);

  assert.equal(describeAgentFailure(new RequestTimeoutError(5000)).reason, "TIMEOUT");

  const connErr = new TypeError("fetch failed") as TypeError & { cause?: { code?: string } };
  connErr.cause = { code: "ECONNREFUSED" };
  assert.equal(describeAgentFailure(connErr).reason, "AGENT_UNREACHABLE");

  assert.equal(
    describeAgentFailure(new Error("Status 401: invalid API key")).reason,
    "AGENT_CONFIG"
  );
  assert.equal(
    describeAgentFailure(new Error("Status 429: quota exceeded")).reason,
    "AGENT_QUOTA"
  );
  assert.equal(
    describeAgentFailure(new Error("Invalid thesis payload from agent: confidenceScore")).reason,
    "INVALID_AGENT_RESPONSE"
  );
});

for (const [symbol, expectedCalls] of [["BTC/USD", 1], ["NVDA", 4]] as const) {
  test(`disconnecting the real SSE route cancels all pending ${symbol} reads and prevents retries`, { timeout: 5000 }, async (t) => {
    const previous = process.env.FINNHUB_API_KEY;
    process.env.FINNHUB_API_KEY = "fixture";
    t.after(() => {
      if (previous === undefined) delete process.env.FINNHUB_API_KEY;
      else process.env.FINNHUB_API_KEY = previous;
    });
    const request = globalThis.fetch;
    const signals: AbortSignal[] = [];
    let notifyStarted!: () => void;
    let notifyStopped!: () => void;
    const started = new Promise<void>(resolve => { notifyStarted = resolve; });
    const stopped = new Promise<void>(resolve => { notifyStopped = resolve; });
    t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
      const signal = init?.signal;
      assert.ok(signal);
      signals.push(signal);
      if (signals.length === expectedCalls) notifyStarted();
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => {
            controller.error(signal.reason);
            if (signals.every(item => item.aborted)) notifyStopped();
          }, { once: true });
        },
      }));
    });
    const server = await startTestServer(createApp());
    t.after(async () => {
      closeAllMarketStreams();
      server.server.closeAllConnections();
      await server.close();
    });
    const controller = new AbortController();
    const stream = await request(server.baseUrl + "/api/market/stream?symbol=" + encodeURIComponent(symbol), {
      headers: { "x-api-key": process.env.INTERNAL_API_KEY || process.env.SHADOW_TRADER_API_KEY || "test" },
      signal: controller.signal,
    });
    assert.equal(stream.status, 200);
    await started;
    controller.abort();
    await stopped;
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(getActiveMarketStreamCount(), 0);
    assert.equal(signals.length, expectedCalls, "disconnect must not start a retry, fallback or second crypto request");
    assert.ok(signals.every(signal => signal.aborted));
  });
}

test("a response that sends headers but stalls during JSON stays under the deadline", { timeout: 5000 }, async (t) => {
  const app = express();
  let sent = false;
  app.get("/slow", (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"price":');
    sent = true;
  });
  const server = await startTestServer(app);
  t.after(async () => {
    server.server.closeAllConnections();
    await server.close();
  });
  await assert.rejects(fetchTextWithTimeout(server.baseUrl + "/slow", {}, 200), RequestTimeoutError);
  assert.ok(sent, "server must have begun sending the response");
});
