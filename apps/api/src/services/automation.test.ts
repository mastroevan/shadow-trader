import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateEntryTrigger,
  evaluateExitTrigger,
  isPullbackSetup,
  parsePriceLevels,
  selectEntryLevel,
  sendTriggerNotification,
} from "./automation";
import { getConfidenceThreshold, parseMixedTickerList } from "./startupScanner";
import type { TradeEntry, WatchlistEntry } from "./watchlist";

function baseWatchlistEntry(overrides: Partial<WatchlistEntry> = {}): WatchlistEntry {
  return {
    id: "entry-1",
    symbol: "NVDA",
    direction: "LONG",
    suggestedAction: "BUY",
    confidenceScore: 0.8,
    startPrice: 100,
    thesis: "test thesis",
    entryTrigger: "",
    invalidation: "",
    watchConditions: [],
    timeHorizon: "Day Trade",
    status: "Watching",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function baseTrade(overrides: Partial<TradeEntry> = {}): TradeEntry {
  return {
    ...baseWatchlistEntry(),
    status: "Triggered",
    entryDate: "2026-01-01T00:00:00.000Z",
    entryPrice: 100,
    currentPrice: 100,
    currentProfitLoss: null,
    currentProfitLossPercent: null,
    quantity: 10,
    stopLoss: 95,
    takeProfit: 112,
    fees: 0,
    slippage: 0,
    stopLossHit: false,
    notes: "",
    ...overrides,
  };
}

test("parsePriceLevels extracts plain numbers and skips percent/R/x-suffixed ones", () => {
  assert.deepEqual(
    parsePriceLevels("Entry $100, stop $95, risk 2%, target 3R, size 2x"),
    [100, 95]
  );
});

test("parsePriceLevels returns an empty array for missing input", () => {
  assert.deepEqual(parsePriceLevels(undefined), []);
});

test("evaluateEntryTrigger fires a long setup once price crosses an explicit entry level", () => {
  const entry = baseWatchlistEntry({ direction: "LONG", entryTrigger: "Buy above $105" });

  assert.equal(evaluateEntryTrigger(entry, 104).triggered, false);
  const result = evaluateEntryTrigger(entry, 105);
  assert.equal(result.triggered, true);
  assert.match(result.reason, /crossed entry level/);
});

test("evaluateEntryTrigger fires a short setup once price drops to an explicit entry level", () => {
  const entry = baseWatchlistEntry({ direction: "SHORT", entryTrigger: "Sell below $95" });

  assert.equal(evaluateEntryTrigger(entry, 96).triggered, false);
  assert.equal(evaluateEntryTrigger(entry, 95).triggered, true);
});

test("evaluateEntryTrigger falls back to a percent move from start price when no explicit level is given", () => {
  const entry = baseWatchlistEntry({ direction: "LONG", entryTrigger: "", startPrice: 100 });

  assert.equal(evaluateEntryTrigger(entry, 100.5).triggered, false);
  assert.equal(evaluateEntryTrigger(entry, 101).triggered, true);
});

test("evaluateEntryTrigger never fires without an entry level or a positive start price", () => {
  const entry = baseWatchlistEntry({ entryTrigger: "", startPrice: null });

  assert.equal(evaluateEntryTrigger(entry, 500).triggered, false);
});

test("evaluateExitTrigger closes a long trade as a win at target", () => {
  const trade = baseTrade({ direction: "LONG", takeProfit: 112, stopLoss: 95 });
  const result = evaluateExitTrigger(trade, 112);

  assert.equal(result.triggered, true);
  assert.equal(result.outcome, "Win");
});

test("evaluateExitTrigger closes a long trade as a loss at stop", () => {
  const trade = baseTrade({ direction: "LONG", takeProfit: 112, stopLoss: 95 });
  const result = evaluateExitTrigger(trade, 95);

  assert.equal(result.triggered, true);
  assert.equal(result.outcome, "Loss");
});

test("evaluateExitTrigger inverts target/stop comparisons for short trades", () => {
  const trade = baseTrade({ direction: "SHORT", takeProfit: 90, stopLoss: 105 });

  assert.equal(evaluateExitTrigger(trade, 90).outcome, "Win");
  assert.equal(evaluateExitTrigger(trade, 105).outcome, "Loss");
});

test("evaluateExitTrigger does not trigger between stop and target", () => {
  const trade = baseTrade({ direction: "LONG", takeProfit: 112, stopLoss: 95 });

  assert.equal(evaluateExitTrigger(trade, 104).triggered, false);
});

test("selectEntryLevel picks the parsed level closest to the start price on the correct side", () => {
  const entry = baseWatchlistEntry({
    direction: "LONG",
    startPrice: 100,
    entryTrigger: "Buy above $102 or $110",
  });

  assert.equal(selectEntryLevel(entry, "long"), 102);
});

test("selectEntryLevel ignores levels on the wrong side of the start price", () => {
  const entry = baseWatchlistEntry({
    direction: "LONG",
    startPrice: 100,
    entryTrigger: "Buy above $90",
  });

  assert.equal(selectEntryLevel(entry, "long"), null);
});

test("selectEntryLevel falls back to the first parsed level when there is no start price", () => {
  const entry = baseWatchlistEntry({
    startPrice: null,
    entryTrigger: "Buy above $102",
  });

  assert.equal(selectEntryLevel(entry, "long"), 102);
});

test("selectEntryLevel returns null when nothing parses", () => {
  const entry = baseWatchlistEntry({ entryTrigger: "", entryZone: undefined });

  assert.equal(selectEntryLevel(entry, "long"), null);
});

test("parsePriceLevels prioritizes dollar-prefixed prices and ignores EMA/SMA/RSI/timeframes", () => {
  assert.deepEqual(
    parsePriceLevels("Hold above EMA 20 on 5m chart near $148.50 with RSI 14 > 50"),
    [148.5]
  );
  assert.deepEqual(
    parsePriceLevels("Pullback to 20-day SMA on 15m chart at 142.25"),
    [142.25]
  );
  assert.deepEqual(parsePriceLevels("EMA 20 and RSI 14 on 5m only"), []);
});

test("evaluateEntryTrigger supports LONG and SHORT pullback setups", () => {
  const longPullback = baseWatchlistEntry({
    direction: "LONG",
    startPrice: 100,
    triggerType: "PULLBACK",
    entryTrigger: "Buy pullback to $95",
  });
  assert.equal(isPullbackSetup(longPullback), true);
  assert.equal(selectEntryLevel(longPullback, "long"), 95);
  assert.equal(evaluateEntryTrigger(longPullback, 96).triggered, false);
  const longTriggered = evaluateEntryTrigger(longPullback, 95);
  assert.equal(longTriggered.triggered, true);
  assert.match(longTriggered.reason, /pullback entry level/);

  const shortBounce = baseWatchlistEntry({
    direction: "SHORT",
    startPrice: 100,
    entryTrigger: "Short rally into resistance at $105",
  });
  assert.equal(isPullbackSetup(shortBounce), true);
  assert.equal(selectEntryLevel(shortBounce, "short"), 105);
  assert.equal(evaluateEntryTrigger(shortBounce, 104).triggered, false);
  assert.equal(evaluateEntryTrigger(shortBounce, 105).triggered, true);
});

test("evaluateExitTrigger closes profitable trailing stops as Win", () => {
  const longTrailing = baseTrade({
    direction: "LONG",
    entryPrice: 100,
    stopLoss: 105,
    takeProfit: 120,
    quantity: 10,
    fees: 0,
    slippage: 0,
  });
  const longResult = evaluateExitTrigger(longTrailing, 105);
  assert.equal(longResult.triggered, true);
  assert.equal(longResult.outcome, "Win");

  const shortTrailing = baseTrade({
    direction: "SHORT",
    entryPrice: 100,
    stopLoss: 94,
    takeProfit: 85,
    quantity: 10,
    fees: 0,
    slippage: 0,
  });
  const shortResult = evaluateExitTrigger(shortTrailing, 94);
  assert.equal(shortResult.triggered, true);
  assert.equal(shortResult.outcome, "Win");
});

test("sendTriggerNotification retries transient Discord failures and falls back to Twilio SMS", async () => {
  const originalFetch = globalThis.fetch;
  const savedEnv = {
    DISCORD_WEBHOOK_URL: process.env.DISCORD_WEBHOOK_URL,
    TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN,
    TWILIO_FROM_NUMBER: process.env.TWILIO_FROM_NUMBER,
    TWILIO_TO_NUMBER: process.env.TWILIO_TO_NUMBER,
  };

  process.env.DISCORD_WEBHOOK_URL = "https://discord.example.test/webhook";
  process.env.TWILIO_ACCOUNT_SID = "AC_TEST";
  process.env.TWILIO_AUTH_TOKEN = "TOKEN_TEST";
  process.env.TWILIO_FROM_NUMBER = "+15550001111";
  process.env.TWILIO_TO_NUMBER = "+15550002222";

  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("discord.example.test")) {
      return new Response("upstream error", { status: 502 });
    }
    return new Response(JSON.stringify({ sid: "SM123" }), { status: 201 });
  }) as typeof fetch;

  try {
    const result = await sendTriggerNotification(
      baseWatchlistEntry({ symbol: "NVDA" }),
      { entryPrice: 120, stop: 115, target: 135 },
      { timeoutMs: 200, retryDelayMs: 0 }
    );
    assert.equal(result.delivered, true);
    assert.equal(result.channel, "twilio");
    assert.equal(calls.filter((u) => u.includes("discord.example.test")).length, 2);
    assert.equal(calls.filter((u) => u.includes("api.twilio.com")).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("startupScanner preserves BRK-B/BF-B as stocks and defaults empty confidence threshold to 0.75", () => {
  const parsed = parseMixedTickerList("BRK-B, BF-B, BTC-USD, SOL/USD");
  assert.deepEqual(parsed, [
    { symbol: "BRK-B", assetClass: "stock" },
    { symbol: "BF-B", assetClass: "stock" },
    { symbol: "BTC-USD", assetClass: "crypto" },
    { symbol: "SOL/USD", assetClass: "crypto" },
  ]);

  const saved = process.env.STARTUP_SCAN_MIN_CONFIDENCE;
  try {
    process.env.STARTUP_SCAN_MIN_CONFIDENCE = "";
    assert.equal(getConfidenceThreshold(), 0.75);
    process.env.STARTUP_SCAN_MIN_CONFIDENCE = "   ";
    assert.equal(getConfidenceThreshold(), 0.75);
    process.env.STARTUP_SCAN_MIN_CONFIDENCE = "80";
    assert.equal(getConfidenceThreshold(), 0.8);
  } finally {
    if (saved === undefined) delete process.env.STARTUP_SCAN_MIN_CONFIDENCE;
    else process.env.STARTUP_SCAN_MIN_CONFIDENCE = saved;
  }
});

test("pullbacks use explicit entry prices before text and reverse the percentage fallback", () => {
  for (const [direction, entryPrice, hit, miss] of [["LONG", 95, 94, 102], ["SHORT", 105, 106, 98]] as const) {
    const setup = baseWatchlistEntry({ direction, triggerType: "PULLBACK", entryPrice, entryTrigger: "Wait for support" });
    assert.equal(evaluateEntryTrigger(setup, hit).triggered, true);
    assert.equal(evaluateEntryTrigger(setup, miss).triggered, false);
    assert.equal(selectEntryLevel({ ...setup, entryTrigger: "Around $99" }, direction === "LONG" ? "long" : "short"), entryPrice);
    const fallback = { ...setup, entryPrice: 100, entryPriceSource: "fallback" as const };
    assert.equal(evaluateEntryTrigger(fallback, 100).triggered, false);
    assert.equal(evaluateEntryTrigger(fallback, hit).triggered, true);
    assert.equal(evaluateEntryTrigger(fallback, miss).triggered, false);
  }
});
