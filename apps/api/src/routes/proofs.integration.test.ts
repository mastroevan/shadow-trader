import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { getDb } from "../services/db";
import { dbTest, isolatedDatabase, startApi } from "./routeTestFixtures";

const root = resolve(__dirname, "../../../..");
const execute = promisify(execFile);
const setup = {
  symbol: "MSFT", direction: "BULLISH", confidenceScore: 0.91, entryPrice: 99,
  startPrice: 97, stopLoss: 98, takeProfit: 104, volumeConfirmation: true,
  volumeRatio: 2, trendStrength: 0.9, thesis: "Existing user setup", entryTrigger: "Buy above $99",
};

async function fixture(t: test.TestContext) {
  await isolatedDatabase(t);
  const db = await getDb();
  const artifacts = await mkdtemp(resolve(tmpdir(), "proof-artifacts-"));
  t.after(() => rm(artifacts, { recursive: true, force: true }));
  const state = {
    fail: "", reject: false, fallback: false, loseResponse: "", gateJson: "",
    outputPath: "", cleanupRequests: 0,
  };
  const upstream: string[] = [];
  const realFetch = globalThis.fetch;
  const { baseUrl, headers } = await startApi(t, "test-proof-key", (req, res) => {
    const path = req.url || "";
    if (path === "/api/proofs/current" && req.method === "DELETE") state.cleanupRequests++;
    if (state.loseResponse && path.endsWith(state.loseResponse)) {
      // Let the real handler commit the transition, then drop its response.
      res.end = () => {
        res.destroy();
        return res;
      };
    }
    if (state.fail === "timeout" && path === "/api/proofs/trigger") {
      res.write('{"entry":');
      return true;
    }
    if (state.gateJson && path === "/api/watchlist" && req.method === "GET") {
      const end = res.end.bind(res);
      res.end = (chunk?: unknown) => {
        const { entries } = JSON.parse(String(chunk));
        const { id, symbol, status, proofKind } = entries[0];
        res.removeHeader("Content-Length");
        // Keep the actual row identity. Raw JSON also lets us test overflowing numbers.
        const row = JSON.stringify({ id, symbol, status, proofKind }).slice(0, -1);
        return end(`{"entries":[${row},${state.gateJson}}]}`);
      };
    }
    if (state.fail === "missing" && path === "/api/watchlist" && req.method === "GET") {
      res.end('{"entries":[]}');
      return true;
    }
    if (state.fail && path.startsWith(state.fail)) {
      res.writeHead(500).end('{"message":"injected failure"}');
      return true;
    }
    return false;
  });
  const previous = { FINNHUB_API_KEY: process.env.FINNHUB_API_KEY, DISCORD_WEBHOOK_URL: process.env.DISCORD_WEBHOOK_URL };
  process.env.FINNHUB_API_KEY = "fixture";
  process.env.DISCORD_WEBHOOK_URL = "https://example.invalid/notification";
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  // Mock only out-of-process upstreams. The scripts call the actual API,
  // including auth, price parsing, risk evaluation and PostgreSQL transitions.
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const now = Math.floor(Date.now() / 1000) - 600;
    const bars = Array.from({ length: 32 }, (_, i) => i);
    upstream.push(new URL(url).pathname);
    if (url.includes("api.exchange.coinbase.com")) {
      if (url.includes("/ticker")) return Response.json({
        price: "80000", bid: "79995", ask: "80005", volume: "1200", time: new Date().toISOString(),
      });
      if (url.includes("/stats")) return Response.json({
        open: "78500", high: "80400", low: "78100", last: "80000", volume: "1200",
      });
      if (url.includes("/candles")) return Response.json(bars.map(i => {
        const p = 80000 - i * 95;
        return [now - i * 300, p - 12, p + 10, p - 8, p, i < 2 ? 250 : 90];
      }));
    }
    if (url.includes("finnhub.io") && url.includes("/quote")) {
      return Response.json({ c: 108, h: 109, l: 96, o: 97, pc: 97, t: now, d: 11, dp: 11.34 });
    }
    if (url.includes("yahoo.com")) {
      const close = bars.map(i => 108 - (31 - i) * 0.09);
      return Response.json({ chart: { result: [{
        meta: { regularMarketPrice: 108 }, timestamp: bars.map(i => now - (31 - i) * 300),
        indicators: { quote: [{ close, open: close.map(v => v - 0.03), high: close.map(v => v + 0.05),
          low: close.map(v => v - 0.06), volume: bars.map(i => i >= 30 ? 250 : 90) }] },
      }], error: null } });
    }
    if (url.includes("news")) return Response.json([]);
    if (url.includes("/analyze")) {
      if (state.fallback) return new Response("{}", { status: 502 });
      const symbol = JSON.parse(String(init?.body)).symbol;
      const p = symbol.includes("BTC") ? 80000 : 108;
      const entry = "$" + p, stop = "$" + p * 0.99, target = "$" + p * 1.03;
      return Response.json({
        symbol, direction: "BULLISH", thesis: "Rising price with strong volume and momentum.",
        confidenceScore: state.reject ? 0.45 : 0.91, suggestedAction: "WATCH", timeHorizon: "1D",
        bullishFactors: ["Increasing demand", "Price above VWAP"], bearishFactors: ["Volatility", "Resistance"],
        riskExplanation: "Manage risk with stops.",
        setup: { bias: "LONG", setupType: "BREAKOUT", entryZone: entry, stopLoss: stop, takeProfit: target },
        tradePlan: { entryTrigger: "Buy above " + entry, invalidation: "Below " + stop,
          watchConditions: ["Hold above VWAP", "Volume remains elevated"] },
      });
    }
    throw new Error("Unexpected external request");
  });

  function script(which: "demo" | "stock" | "btc", ...args: string[]) {
    const demo = which === "demo";
    const file = demo ? "demo/seed.sh" : which === "btc" ? "scripts/e2e_btc_proof.mjs" : "scripts/e2e_proof.mjs";
    return execute(demo ? "bash" : process.execPath, [file, ...args], {
      cwd: root, timeout: 25000,
      env: { PATH: process.env.PATH, API_BASE_URL: baseUrl + "/", INTERNAL_API_KEY: headers["x-api-key"],
        DEMO_TIMEOUT_SECONDS: state.fail === "timeout" ? "0.7" : "5",
        PROOF_OUTPUT_PATH: state.outputPath || resolve(artifacts, which + ".json"),
        PROOF_MODE: "fixture", DEMO_PRICE_OVERRIDE: "80000" },
    });
  }
  function call(path: string, body?: object, token?: string, method = body ? "POST" : "GET") {
    return realFetch(baseUrl + "/api/" + path, {
      method, headers: { ...headers, ...(token && { "x-proof-token": token }) },
      body: body && JSON.stringify(body),
    });
  }
  const rows = () => db.tradeLifecycleEntry.findMany({ orderBy: { id: "asc" } });
  return { state, upstream, script, call, rows, artifacts };
}

test("BTC demo cannot trigger other setups, notify, or close an unrelated simulated broker trade", dbTest, async t => {
  const { call, upstream, rows, script } = await fixture(t);
  const created = await call("watchlist", setup);
  assert.equal(created.status, 201);
  const { entry } = await created.json() as { entry: { id: string } };
  const preview = await (await call("watchlist/" + entry.id + "/broker-preview")).json() as {
    isSimulated: boolean; executionMode: string; confirmationId: string;
  };
  assert.equal(preview.isSimulated, true);
  assert.equal(preview.executionMode, "PAPER");
  const opened = await call("watchlist/" + entry.id + "/broker-execute", {
    confirmationId: preview.confirmationId, executionMode: "PAPER", quantity: 1,
  });
  assert.equal(opened.status, 201);
  assert.equal((await call("watchlist", { ...setup, symbol: "NVDA" })).status, 201);
  const before = await rows();
  upstream.length = 0;
  assert.match((await script("demo", "--cleanup")).stdout, /APPROVED/);
  assert.deepEqual(await rows(), before);
  assert.ok(upstream.length && upstream.every(path => path.includes("/products/BTC-USD/")), upstream.join(", "));
});

test("all three commands refuse pre-existing setups without changing their payload or version", dbTest, async t => {
  const { call, rows, script } = await fixture(t);
  for (const symbol of ["NVDA", "BTC/USD"]) {
    assert.equal((await call("watchlist", { ...setup, symbol })).status, 201);
  }
  const before = await rows();
  for (const command of ["stock", "btc", "demo"] as const) {
    await assert.rejects(script(command, "--cleanup"), /PROOF_SYMBOL_CONFLICT/);
    assert.deepEqual(await rows(), before);
  }
});

test("concurrent proof aliases have one owner, reject rescans and cannot enter broker execution", dbTest, async t => {
  const { call, rows, upstream } = await fixture(t);
  const tokens = [randomUUID(), randomUUID()];
  const attempts = await Promise.all(["BTC-USD", "BTC/USD"].map((symbol, i) =>
    call("proofs/demo", { ...setup, symbol }, tokens[i])));
  assert.deepEqual(attempts.map(r => r.status).sort(), [201, 409]);
  const winner = attempts.findIndex(r => r.status === 201);
  const [row] = await rows();
  assert.equal((await call("watchlist", { ...setup, symbol: row.symbol })).status, 409);
  assert.equal((await call("watchlist/" + row.id + "/broker-preview")).status, 409);
  const execution = await call("watchlist/" + row.id + "/broker-execute", { executionMode: "PAPER", quantity: 1 });
  assert.equal(execution.status, 409);
  assert.match(await execution.text(), /PROOF_PAPER_ONLY/);
  assert.equal((await call("proofs/current", undefined, undefined, "DELETE")).status, 400);
  assert.equal((await call("proofs/trigger", {}, tokens[1 - winner])).status, 409);
  assert.equal((await call("proofs/current", undefined, tokens[1 - winner], "DELETE")).status, 200);
  assert.equal((await call("automation/run", {})).status, 200);
  assert.deepEqual(upstream, []);
  assert.deepEqual(await rows(), [row]);
  assert.equal((await call("proofs/current", undefined, tokens[winner], "DELETE")).status, 200);
  assert.deepEqual(await rows(), []);
});

test("cleanup refuses a demo adopted as a paper trade, even with the original token", dbTest, async t => {
  const { call, rows } = await fixture(t);
  const token = randomUUID();
  assert.equal((await call("proofs/demo", setup, token)).status, 201);
  const [row] = await rows();
  const open = await call("watchlist/" + row.id + "/paper-trade", { quantity: 1 });
  assert.equal(open.status, 201);
  const before = await rows();
  assert.equal((await call("proofs/current", undefined, token, "DELETE")).status, 409);
  assert.deepEqual(await rows(), before);
});

test("proof cleanup fails closed on broker evidence or a pending execution", dbTest, async t => {
  const { call, rows } = await fixture(t);
  const token = randomUUID();
  assert.equal((await call("proofs/watchlist", setup, token)).status, 201);
  const [row] = await rows();
  const db = await getDb();
  for (const data of [
    { status: "Executing" },
    { status: "Watching", payloadJson: JSON.stringify({ ...JSON.parse(row.payloadJson), brokerOrderId: "simulated" }) },
  ]) {
    await db.tradeLifecycleEntry.update({ where: { id: row.id }, data });
    const before = await rows();
    assert.equal((await call("proofs/current", undefined, token, "DELETE")).status, 409);
    assert.deepEqual(await rows(), before);
  }
});

test("BTC cleanup follows the owned ID through paper mark, close and ledger verification failures", dbTest, async t => {
  const { state, rows, script } = await fixture(t);
  for (const path of ["/api/paper-trades/", "/api/trade-list/", "/api/trust-ledger"]) {
    state.fail = path;
    await assert.rejects(script("btc", "--cleanup", "--require-approved"), /injected failure/);
    assert.deepEqual(await rows(), [], path);
  }
});

test("demo cleans up after trigger and verification HTTP errors and fails if its exact entry is missing", dbTest, async t => {
  const { state, rows, script } = await fixture(t);
  for (const path of ["/api/proofs/trigger", "/api/watchlist", "missing"]) {
    state.fail = path;
    await assert.rejects(script("demo", "--cleanup"), path === "missing" ? /Could not verify triggered/ : /injected failure/);
    assert.deepEqual(await rows(), [], path);
  }
});

test("stock and BTC proofs clean up on success, gate rejection and AI fallback", dbTest, async t => {
  const { script, rows, state, artifacts } = await fixture(t);
  const stock = JSON.parse((await script("stock", "--cleanup", "--write")).stdout);
  assert.equal(stock.cleanup.watchlistDeleted, true);
  const btc = JSON.parse((await script("btc", "--cleanup", "--require-approved", "--write")).stdout);
  for (const [name, expected] of [["stock", stock], ["btc", btc]]) {
    const artifact = await readFile(resolve(artifacts, name + ".json"), "utf8");
    assert.doesNotMatch(artifact, /test-proof-key|x-proof-token/);
    assert.deepEqual(JSON.parse(artifact), expected);
  }
  assert.equal(btc.cleanup.ledgerDeleted, true);
  assert.equal(btc.paperTrade.quantity, btc.watchlist.positionSize);
  assert.equal(btc.ledger.verifiedInLedgerList, true);
  state.reject = true;
  const rejected = JSON.parse((await script("btc", "--cleanup")).stdout);
  assert.equal(rejected.watchlist.gateStatus, "REJECTED");
  assert.equal(rejected.paperTrade, null);
  assert.equal(rejected.cleanup.watchlistDeleted, true);
  state.fallback = true;
  await assert.rejects(script("stock", "--cleanup"), /RULE_BASED_FALLBACK/);
  assert.deepEqual(await rows(), []);
});

test("default demo removes failed runs and keeps a successful retry for confirmation", dbTest, async t => {
  const { state, rows, script } = await fixture(t);
  for (const fail of ["/api/proofs/trigger", "/api/watchlist", "missing", "timeout"]) {
    state.fail = fail;
    await assert.rejects(script("demo"), /injected failure|Could not verify triggered|timed out/);
    assert.deepEqual(await rows(), [], fail);
  }
  state.fail = "";
  assert.match((await script("demo")).stdout, /APPROVED/);
  assert.equal(state.cleanupRequests, 4);
  const kept = await rows();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].status, "Triggered Review");
  await assert.rejects(script("demo"), /PROOF_SYMBOL_CONFLICT/);
  assert.equal(state.cleanupRequests, 4);
  assert.deepEqual(await rows(), kept);
});

test("default BTC proof cleans up after lost create, open and close responses and allows a retry", dbTest, async t => {
  const { state, script, rows, call } = await fixture(t);
  assert.equal((await call("watchlist", setup)).status, 201);
  const before = await rows();
  for (const suffix of ["/proofs/watchlist", "/paper-trade", "/close"]) {
    state.loseResponse = suffix;
    await assert.rejects(script("btc", "--require-approved"), /fetch failed|socket|terminated/);
    assert.deepEqual(await rows(), before, suffix);
  }
  state.loseResponse = "";
  assert.equal(state.cleanupRequests, 3);
  const proof = JSON.parse((await script("btc", "--require-approved")).stdout);
  assert.equal(proof.cleanup.requested, false);
  assert.ok((await rows()).some(row => row.kind === "LEDGER" && row.id === proof.ledger.id));
});

test("failed artifact writes clean up stock and BTC proofs without --cleanup", dbTest, async t => {
  const { script, rows, state, artifacts } = await fixture(t);
  state.outputPath = artifacts; // A directory cannot be overwritten with a JSON file.
  for (const command of ["stock", "btc"] as const) {
    await assert.rejects(script(command, "--write"), /EISDIR/);
    assert.deepEqual(await rows(), []);
  }
});

test("proof cleanup protects partial broker evidence in each lifecycle state", dbTest, async t => {
  const { call, rows } = await fixture(t);
  const db = await getDb();
  const token = randomUUID();
  assert.equal((await call("proofs/watchlist", setup, token)).status, 201);
  const [created] = await rows();
  const id = created.id;
  for (const kind of ["WATCHLIST", "PAPER_TRADE", "LEDGER"]) {
    if (kind === "PAPER_TRADE") {
      assert.equal((await call("watchlist/" + id + "/paper-trade", { quantity: 1 })).status, 201);
    }
    if (kind === "LEDGER") {
      const close = await call("trade-list/" + id + "/close", { outcome: "Win", exitPrice: 104 }, undefined, "PATCH");
      assert.equal(close.status, 200);
    }
    const [clean] = await rows();
    assert.equal(clean.kind, kind);
    for (const evidence of [
      { brokerClientOrderId: "entry" }, { brokerExitOrderId: "exit" }, { brokerExitClientOrderId: "client" },
      { brokerReconciliationRequired: true }, { brokerSubmittedAt: new Date().toISOString() },
      { brokerSimulated: false }, { brokerSimulated: true }, { brokerClosing: true },
      { pendingOrderParams: { quantity: 1 } }, { executionMode: "PAPER" }, { brokerFilledQty: 0 },
    ]) {
      const payloadJson = JSON.stringify({ ...JSON.parse(clean.payloadJson), ...evidence });
      const updated = await db.tradeLifecycleEntry.update({ where: { id }, data: { payloadJson } });
      const deletion = await call("proofs/current", undefined, token, "DELETE");
      assert.equal(deletion.status, 409, kind + " " + Object.keys(evidence)[0]);
      assert.deepEqual(await rows(), [updated]);
    }
    await db.tradeLifecycleEntry.update({ where: { id }, data: { payloadJson: clean.payloadJson } });
  }
  assert.equal((await call("proofs/current", undefined, token, "DELETE")).status, 200);
  assert.deepEqual(await rows(), []);
});

test("reusing a proof token for another symbol preserves the original and returns a conflict", dbTest, async t => {
  const { call, rows } = await fixture(t);
  const token = randomUUID();
  assert.equal((await call("proofs/watchlist", { ...setup, symbol: "TSLA" }, token)).status, 201);
  const before = await rows();
  const conflict = await call("proofs/demo", { ...setup, symbol: "META" }, token);
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /PROOF_TOKEN_CONFLICT/);
  assert.deepEqual(await rows(), before);
});

test("concurrent distinct symbols with one proof token have one winner", dbTest, async t => {
  const { call, rows } = await fixture(t);
  const token = randomUUID();
  const attempts = await Promise.all(["AAPL", "NVDA", "MSFT"].map(symbol =>
    call("proofs/watchlist", { ...setup, symbol }, token)));
  assert.deepEqual(attempts.map(r => r.status).sort(), [201, 409, 409]);
  assert.equal((await rows()).length, 1);
});

test("demo rejects malformed approvals and reasons but accepts a meaningful rejection", dbTest, async t => {
  const { script, rows, state } = await fixture(t);
  for (const gate of [
    '"gateStatus":"APPROVED","positionSize":"5"',
    '"gateStatus":"APPROVED","positionSize":1e999',
    '"gateStatus":"APPROVED","positionSize":true',
    '"gateStatus":"REJECTED","gateReasons":[""]',
    '"gateStatus":"REJECTED","gateReasons":["  "]',
    '"gateStatus":"REJECTED","gateReasons":["cooldown",null]',
  ]) {
    state.gateJson = gate;
    await assert.rejects(script("demo"), /Unexpected demo risk-gate result/);
    assert.deepEqual(await rows(), []);
  }
  state.gateJson = '"gateStatus":"REJECTED","gateReasons":["Cooldown active"]';
  assert.match((await script("demo", "--cleanup")).stdout, /Rejected by risk gate: Cooldown active/);
  assert.deepEqual(await rows(), []);
});
