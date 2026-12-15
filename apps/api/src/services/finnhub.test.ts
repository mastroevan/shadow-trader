import assert from "node:assert/strict";
import test from "node:test";
import { getFinnhubCryptoNews, getFinnhubQuote, getYahooIntradayCandles, getYahooRange } from "./finnhub";
import { getMarketSnapshot } from "./marketSnapshot";
import { resolveInstrument } from "../utils/symbols";

test("crypto news includes recent asset-specific headlines and excludes unrelated stories", async (t) => {
  const priorKey = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = "test-key";
  t.after(() => { if (priorKey === undefined) delete process.env.FINNHUB_API_KEY; else process.env.FINNHUB_API_KEY = priorKey; });
  const now = Math.floor(Date.now() / 1000);
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify([
    { headline: "Bitcoin network update", summary: "BTC activity rises", source: "Example", url: "https://example.com/btc", datetime: now },
    { headline: "Ethereum network update", summary: "ETH activity rises", source: "Example", url: "https://example.com/eth", datetime: now },
    { headline: "Old Bitcoin update", summary: "", source: "Example", url: "https://example.com/old", datetime: now - 8 * 86400 },
  ]), { status: 200 }));

  const items = await getFinnhubCryptoNews("BTC");
  assert.equal(items.length, 1);
  assert.equal(items[0].headline, "Bitcoin network update");
  const calledUrl = String(fetchMock.mock.calls[0].arguments[0]);
  const calledInit = fetchMock.mock.calls[0].arguments[1] as RequestInit | undefined;
  assert.match(calledUrl, /\/news\?category=crypto/);
  assert.ok(!calledUrl.includes("token="), "Finnhub key must be sent in header, not query URL");
  assert.equal((calledInit?.headers as Record<string, string>)?.["X-Finnhub-Token"], "test-key");
});

test("Yahoo range maps 1d->3mo, 1h->1mo, 15m/5m->5d, 1m->1d and Finnhub c<=0 falls back to Yahoo with real previousClose", async (t) => {
  assert.equal(getYahooRange("1d"), "3mo");
  assert.equal(getYahooRange("1h"), "1mo");
  assert.equal(getYahooRange("15m"), "5d");
  assert.equal(getYahooRange("5m"), "5d");
  assert.equal(getYahooRange("1m"), "1d");

  const priorKey = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = "test-key";
  t.after(() => { if (priorKey === undefined) delete process.env.FINNHUB_API_KEY; else process.env.FINNHUB_API_KEY = priorKey; });

  const requestedUrls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.includes("finnhub.io/api/v1/quote")) {
      return new Response(JSON.stringify({ c: 0, pc: 0, t: 0 }), { status: 200 });
    }
    if (url.includes("query1.finance.yahoo.com")) {
      return new Response(
        JSON.stringify({
          chart: {
            result: [
              {
                meta: {
                  regularMarketPrice: 410,
                  regularMarketTime: Math.floor(Date.now() / 1000),
                  chartPreviousClose: 390,
                  previousClose: 405,
                },
                timestamp: [1_700_000_000, 1_700_086_400],
                indicators: {
                  quote: [{ open: [400, 406], high: [406, 412], low: [399, 405], close: [405, 410], volume: [1000, 1200] }],
                },
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    return new Response("not found", { status: 404 });
  });

  const quote = await getFinnhubQuote("BRK-B");
  assert.equal(quote.source, "yahoo-chart-api");
  assert.equal(quote.price, 410);
  assert.equal(quote.previousClose, 405, "Must prefer meta.previousClose over 5-day chartPreviousClose");

  const dailyCandles = await getYahooIntradayCandles("BRK-B", "1d");
  assert.equal(dailyCandles.length, 2);
  assert.ok(requestedUrls.some((u) => u.includes("range=3mo&interval=1d")));
});

test("crypto getMarketSnapshot deduplicates Coinbase daily candles to 1 call and preserves sub-$1 SMA20 precision", async (t) => {
  const priorKey = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = "";
  t.after(() => { if (priorKey === undefined) delete process.env.FINNHUB_API_KEY; else process.env.FINNHUB_API_KEY = priorKey; });

  let dailyCandleCalls = 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const dailyRows = Array.from({ length: 20 }, (_, i) => [
    nowSec - i * 86400,
    0.0041,
    0.0045,
    0.0042,
    0.004321,
    500000,
  ]);

  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("granularity=86400")) {
      dailyCandleCalls += 1;
      return new Response(JSON.stringify(dailyRows), { status: 200 });
    }
    if (url.includes("/ticker")) {
      return new Response(
        JSON.stringify({ price: "0.004321", bid: "", ask: "0.00433", volume: "1000000", time: "invalid-date" }),
        { status: 200 }
      );
    }
    if (url.includes("/stats")) {
      return new Response(JSON.stringify({ open: "0.0042", high: "0.0045", low: "0.0041", last: "0.004321" }), {
        status: 200,
      });
    }
    return new Response("[]", { status: 200 });
  });

  const instrument = resolveInstrument({ symbol: "DOGE/USD", timeframe: "1d" });
  const snapshot = await getMarketSnapshot(instrument);
  assert.equal(dailyCandleCalls, 1, "Crypto snapshot on 1d must fetch daily candles exactly once (not 3 times)");
  assert.equal(snapshot.quote.bid, null, "Empty string bid must become null, not 0");
  assert.equal(snapshot.quote.timestamp, nowSec, "Invalid ticker.time must fall back to latest candle timestamp");
  assert.equal(snapshot.technicals?.sma20, 0.004321, "Sub-$1 SMA20 must preserve precision instead of rounding to 0");
});
