import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import {
  buildWatchlistPayloadFromAnalysis,
  createProofRun,
  computeFavorableMarkPrice,
  normalizeApiBaseUrl,
  requestJson,
  resolveApiKey,
  sanitizeUrlForArtifact,
} from "./proof_helpers.mjs";

test("normalizeApiBaseUrl strips trailing slashes and rejects non-HTTP protocols", () => {
  assert.equal(normalizeApiBaseUrl("http://127.0.0.1:3001///"), "http://127.0.0.1:3001");
  assert.equal(normalizeApiBaseUrl("https://api.example.com/"), "https://api.example.com");
  assert.throws(() => normalizeApiBaseUrl("ftp://example.com"), /Unsupported API_BASE_URL/);
  assert.equal(
    sanitizeUrlForArtifact("https://user:secret@api.example.com/?token=xyz"),
    "https://api.example.com"
  );
});

test("resolveApiKey prefers INTERNAL_API_KEY and falls back to SHADOW_TRADER_API_KEY", async () => {
  const internal = await resolveApiKey({
    INTERNAL_API_KEY: "primary-key",
    SHADOW_TRADER_API_KEY: "legacy-key",
  });
  assert.deepEqual(internal, { key: "primary-key", source: "env:INTERNAL_API_KEY" });

  const legacy = await resolveApiKey({
    INTERNAL_API_KEY: "   ",
    SHADOW_TRADER_API_KEY: "legacy-key",
  });
  assert.deepEqual(legacy, { key: "legacy-key", source: "env:SHADOW_TRADER_API_KEY" });
});

test("buildWatchlistPayloadFromAnalysis preserves real risk evidence without fabricating missing fields", () => {
  const partialAnalysis = {
    meta: { symbol: "NVDA" },
    quote: { price: 120 },
    traceId: "trace-123",
    riskFields: { volumeRatio: null, volumeConfirmation: null, trendStrength: null },
    thesis: {
      direction: "BEARISH",
      suggestedAction: "WATCH",
      confidenceScore: 0.82,
      thesis: "Short breakdown",
      setup: { entryZone: "$120", stopLoss: "$125", takeProfit: "$105" },
      tradePlan: { entryTrigger: "Sell below $120", invalidation: "Above $125" },
    },
    news: [
      { headline: "Valid", source: "Reuters", url: "https://example.com/a" },
      { headline: "Bad URL", source: "XSS", url: "javascript:alert(1)" },
    ],
  };

  const payload = buildWatchlistPayloadFromAnalysis(partialAnalysis, "NVDA");
  assert.equal(payload.entryPrice, 120);
  assert.equal(payload.stopLoss, 125);
  assert.equal(payload.takeProfit, 105);
  assert.equal(payload.volumeRatio, null, "must not fabricate volumeRatio");
  assert.equal(payload.volumeConfirmation, null, "must not fabricate volumeConfirmation");
  assert.equal(payload.trendStrength, null, "must not fabricate trendStrength");
  assert.equal(payload.news[0].url, "https://example.com/a");
  assert.equal(payload.news[1].url, undefined);

  // Direction-aware favorable mark price
  assert.ok(computeFavorableMarkPrice(120, "BEARISH", 105) < 120);
  assert.ok(computeFavorableMarkPrice(120, "BULLISH", 135) > 120);
});

test("requestJson bounds stalled bodies and failed creates never authorize deletion by returned ID", async (t) => {
  const deletedPaths = [];
  let token;
  const server = http.createServer((req, res) => {
    if (req.url === "/stall") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"partial":');
      return;
    }
    if (req.method === "DELETE") {
      deletedPaths.push([req.url, req.headers["x-proof-token"]]);
      res.end(JSON.stringify({ deletedKind: null }));
      return;
    }
    token = req.headers["x-proof-token"];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ entry: { id: "preexisting-id" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  await assert.rejects(
    requestJson(baseUrl, "/stall", {}, { timeoutMs: 500 }),
    /timed out after 500ms/i
  );

  const run = createProofRun(baseUrl, {}, { cleanup: true });
  await assert.rejects(run.create({ symbol: "NVDA" }), /did not confirm creation/);
  await run.cleanupAfterFailure();
  assert.ok(token);
  assert.deepEqual(deletedPaths, [["/api/proofs/current", token]]);
});

test("demo launcher ships with working help and rejects remote targets before fetching quotes", () => {
  const launcher = fileURLToPath(new URL("../demo/seed.sh", import.meta.url));
  const options = { encoding: "utf8", cwd: "/", stdio: "pipe" };
  assert.match(execFileSync("bash", [launcher, "--help"], options), /--cleanup/);
  assert.throws(() => execFileSync("bash", [launcher], {
    ...options, env: { PATH: process.env.PATH, API_URL: "https://example.invalid" },
  }), /Refusing to seed non-local/);
});

test("root and CI both include the standalone proof suite", () => {
  const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
  const { scripts } = JSON.parse(read("package.json"));
  assert.match(scripts.test, /npm run test:proofs\b/);
  assert.match(read(".github/workflows/ci.yml"), /^\s+npm run test:proofs\s*$/m);
});
