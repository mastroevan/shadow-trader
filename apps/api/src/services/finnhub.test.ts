import assert from "node:assert/strict";
import test from "node:test";
import { getFinnhubCryptoNews } from "./finnhub";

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
  assert.match(String(fetchMock.mock.calls[0].arguments[0]), /\/news\?category=crypto/);
});
