import assert from "node:assert/strict";
import test from "node:test";
import { closedCandles, generateSignals } from "./signals";
import type { Instrument, MarketCandle, MarketQuote } from "../types/market";

const instrument: Instrument = {
  assetClass: "crypto",
  symbol: "BTC-USD",
  displaySymbol: "BTC/USD",
  baseAsset: "BTC",
  quoteAsset: "USD",
  exchange: "coinbase",
  timeframe: "5m",
};

const candles: MarketCandle[] = Array.from({ length: 24 }, (_, index) => {
  const open = 100 + index;
  const close = open + 0.5;

  return {
    timestamp: 1_700_000_000 + index * 300,
    open,
    high: close + 0.4,
    low: open - 0.4,
    close,
    volume: index === 23 ? 500 : 100,
  };
});

const quote: MarketQuote = {
  source: "coinbase-exchange",
  symbol: "BTC-USD",
  assetClass: "crypto",
  price: candles[candles.length - 1].close,
  high: 124,
  low: 99,
  open: 100,
  previousClose: 99,
  timestamp: candles[candles.length - 1].timestamp,
  bid: 123.49,
  ask: 123.51,
  volume: 500,
  currency: "USD",
  raw: {},
};

test("generateSignals returns intraday setup indicators", () => {
  const signals = generateSignals({
    instrument,
    quote,
    candles,
  });
  const signalTypes = signals.map((signal) => signal.type);

  assert(signalTypes.includes("INTRADAY_MOMENTUM"));
  assert(signalTypes.includes("VWAP_POSITION"));
  assert(signalTypes.includes("EMA_ALIGNMENT"));
  assert(signalTypes.includes("RSI_14"));
  assert(signalTypes.includes("VOLUME_SPIKE"));
  assert(signalTypes.includes("RANGE_BREAKOUT"));
  assert(signalTypes.includes("SPREAD_LIQUIDITY"));
  assert(signalTypes.includes("QUOTE_HEALTH"));
  assert(!signalTypes.includes("SMA_TREND" as never));
  assert(!signalTypes.includes("PRICE_CHANGE" as never));
});

test("volume spike ignores the still-forming bar and measures the last closed bar", () => {
  const lastClosed = candles[candles.length - 1];
  // A bar that opened 10s ago with almost no volume yet.
  const forming: MarketCandle = { ...lastClosed, timestamp: lastClosed.timestamp + 300, volume: 3 };
  const now = (forming.timestamp + 10) * 1000;

  const signals = generateSignals({ instrument, quote, candles: [...candles, forming], now });
  const volume = signals.find((signal) => signal.type === "VOLUME_SPIKE");

  // Last closed bar has 500 vs a 100 baseline, so the spike is still detected.
  assert.equal(volume?.value, 5);
});

test("closedCandles keeps the last bar once its period has elapsed", () => {
  const last = candles[candles.length - 1];
  assert.equal(closedCandles(candles, (last.timestamp + 299) * 1000).length, candles.length - 1);
  assert.equal(closedCandles(candles, (last.timestamp + 300) * 1000).length, candles.length);
});

test("closedCandles also drops Yahoo's trailing live price point and the forming bar behind it", () => {
  const last = candles[candles.length - 1];
  const formingBar: MarketCandle = { ...last, timestamp: last.timestamp + 300, volume: 40 };
  // Live tick stamped at "now", 182s into the forming bar, with no volume.
  const liveTick: MarketCandle = { ...last, timestamp: last.timestamp + 482, volume: 0 };
  const now = (liveTick.timestamp + 1) * 1000;

  const closed = closedCandles([...candles, formingBar, liveTick], now);
  assert.equal(closed.length, candles.length);
  assert.equal(closed[closed.length - 1].timestamp, last.timestamp);
});

test("generateSignals includes SMA_20 when technicals are provided, returns RSI 50 on flat bars, and flags stale quotes", () => {
  const flatCandles: MarketCandle[] = Array.from({ length: 20 }, (_, i) => ({
    timestamp: 1_700_000_000 + i * 300,
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volume: 100,
  }));
  const staleNow = (flatCandles[flatCandles.length - 1].timestamp + 3600) * 1000;
  const signals = generateSignals({
    instrument,
    quote: { ...quote, price: 100, timestamp: flatCandles[flatCandles.length - 1].timestamp },
    candles: flatCandles,
    technicals: { sma20: 95, closeCount: 20, source: "coinbase-exchange" },
    now: staleNow,
  });

  const sma = signals.find((s) => s.type === "SMA_20");
  assert.ok(sma, "SMA_20 signal must be emitted when technicals.sma20 is present");
  assert.equal(sma.value, Number((((100 - 95) / 95) * 100).toFixed(2)));

  const rsi = signals.find((s) => s.type === "RSI_14");
  assert.equal(rsi?.value, 50, "Flat bars must produce neutral RSI 50 instead of 100");

  const health = signals.find((s) => s.type === "QUOTE_HEALTH");
  assert.equal(health?.value, "stale_or_missing", "1-hour old crypto quote must be flagged stale");
});
