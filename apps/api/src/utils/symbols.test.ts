import assert from "node:assert/strict";
import test from "node:test";
import { isCryptoInstrument, isValidTickerFormat, resolveInstrument } from "./symbols";

test("resolveInstrument keeps equity symbols as stock instruments by default", () => {
  assert.deepEqual(resolveInstrument({ symbol: "nvidia" }), {
    assetClass: "stock",
    symbol: "NVDA",
    displaySymbol: "NVDA",
    exchange: undefined,
    timeframe: "5m",
  });
});

test("resolveInstrument keeps hyphenated equities like BRK-B and BF-B as stocks", () => {
  const brk = resolveInstrument({ symbol: "BRK-B" });
  assert.equal(brk.assetClass, "stock");
  assert.equal(brk.symbol, "BRK-B");
  assert.equal(isCryptoInstrument("BRK-B"), false);
  assert.equal(isCryptoInstrument("BF-B"), false);
  assert.equal(isCryptoInstrument("BTC-USD"), true);
  assert.equal(isValidTickerFormat("BRK-B"), true);
  assert.equal(isValidTickerFormat("NVDA../bad"), false);
  for (const symbol of ["BAD!", "A..B", "A//B", "BRK-", "N VDA"]) {
    assert.throws(() => resolveInstrument({ symbol }), /Invalid ticker/);
  }
});

test("resolveInstrument detects common crypto assets", () => {
  assert.deepEqual(resolveInstrument({ symbol: "btc" }), {
    assetClass: "crypto",
    symbol: "BTC-USD",
    displaySymbol: "BTC/USD",
    baseAsset: "BTC",
    quoteAsset: "USD",
    exchange: "coinbase",
    timeframe: "5m",
  });
});

test("resolveInstrument parses crypto pairs", () => {
  assert.deepEqual(resolveInstrument({ symbol: "eth/usdt", timeframe: "15m" }), {
    assetClass: "crypto",
    symbol: "ETH-USDT",
    displaySymbol: "ETH/USDT",
    baseAsset: "ETH",
    quoteAsset: "USDT",
    exchange: "coinbase",
    timeframe: "15m",
  });
});

test("resolveInstrument honors explicit crypto asset class", () => {
  assert.deepEqual(resolveInstrument({ symbol: "sol", assetClass: "crypto", exchange: "coinbase" }), {
    assetClass: "crypto",
    symbol: "SOL-USD",
    displaySymbol: "SOL/USD",
    baseAsset: "SOL",
    quoteAsset: "USD",
    exchange: "coinbase",
    timeframe: "5m",
  });
});
