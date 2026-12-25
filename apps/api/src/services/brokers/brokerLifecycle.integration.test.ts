import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import brokersRouter from "../../routes/brokers";
import watchlistRouter from "../../routes/watchlist";
import { getDb } from "../db";
import { closeBrokerTrade, executeBrokerTrade, getBrokerConnector, syncBrokerTrade } from "./brokerManager";
import type { AlpacaBrokerConnector } from "./alpaca";
import type { CoinbaseBrokerConnector } from "./coinbase";
import { BrokerRejectionError, type BrokerOrderRequest, type BrokerOrderResponse } from "./types";
import {
  closeTradeEntry,
  deleteWatchlistEntry,
  evaluateWatchlistRiskGate,
  markWatchlistEntryPendingConfirmation,
  moveWatchlistEntry,
  openPaperTradeEntry,
  skipPendingWatchlistConfirmation,
  upsertWatchlistEntry,
  WatchlistConflictError,
  type LedgerEntry,
  type TradeEntry,
  type WatchlistEntry,
} from "../watchlist";
import { runTriggerAutomation } from "../automation";

test.afterEach(async () => {
  if (!process.env.TEST_DATABASE_URL || !process.env.DATABASE_URL) return;
  try {
    await (await getDb()).tradeIntelligenceRecord.deleteMany({});
  } catch {
    // Ignore if DB was not initialized by this test
  }
});

function order(id: string, status: BrokerOrderResponse["status"], filledQty: number, fillPrice: number | null): BrokerOrderResponse {
  return {
    broker: "ALPACA", orderId: id, symbol: "NVDA", side: "BUY", qty: 10,
    filledQty, status, fillPrice, submittedAt: "2026-01-01T00:00:00.000Z",
    filledAt: filledQty ? "2026-01-01T00:01:00.000Z" : null,
    executionMode: "PAPER",
  };
}

async function seedWatchlist(id: string, symbol = "NVDA") {
  const db = await getDb();
  const now = new Date();
  const entry: WatchlistEntry = {
    id, symbol, direction: "BULLISH", suggestedAction: "WATCH", confidenceScore: 0.9,
    startPrice: 100, entryPrice: 100, stopLoss: 95, takeProfit: 115,
    volumeConfirmation: true, trendStrength: 0.8, thesis: "Integration test",
    entryTrigger: "Above 100", invalidation: "Below 95", watchConditions: [],
    timeHorizon: "1W", status: "Watching", gateStatus: "APPROVED",
    createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  await db.tradeLifecycleEntry.create({
    data: { id, kind: "WATCHLIST", symbol, status: "Watching", payloadJson: JSON.stringify(entry), createdAt: now, updatedAt: now },
  });
}

test("invalid quantities cannot silently open a full-sized trade through either HTTP route", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const submit = t.mock.method(getBrokerConnector("ALPACA"), "submitOrder", async () => {
    throw new Error("Unexpected broker submission");
  });
  const app = express();
  app.use(express.json(), watchlistRouter, brokersRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  let confirmation = {};
  const post = (route: string, quantity: unknown) =>
    fetch(`http://127.0.0.1:${address.port}/watchlist/${id}/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity, ...confirmation }),
    });
  const rows = (await getDb()).tradeLifecycleEntry;
  try {
    await seedWatchlist(id);
    const preview = await fetch(`http://127.0.0.1:${address.port}/watchlist/${id}/broker-preview`);
    assert.equal(preview.status, 200);
    const { confirmationId, executionMode } = await preview.json() as { confirmationId: string; executionMode: string };
    confirmation = { confirmationId, executionMode };
    for (const route of ["paper-trade", "broker-execute"]) {
      for (const quantity of ["abc", "", " ", null, false, [], {}, "Infinity", "1e999", "0x10"]) {
        const response = await post(route, quantity);
        assert.equal(response.status, 400, `${route}: ${JSON.stringify(quantity)}`);
        assert.equal((await response.json() as { error: string }).error, "INVALID_QUANTITY");
      }
      for (const quantity of [0, -1, 21]) {
        const response = await post(route, quantity);
        assert.equal(response.status, 422);
        assert.equal((await response.json() as { error: string }).error, "RISK_GATE_REJECTED");
      }
    }
    assert.equal(submit.mock.callCount(), 0);
    assert.equal((await rows.findUnique({ where: { id } }))?.kind, "WATCHLIST");
    const valid = await post("paper-trade", "2");
    assert.equal(valid.status, 201);
    const body = await valid.json() as { entry: { quantity: number } };
    assert.equal(body.entry.quantity, 2);
  } finally {
    await rows.deleteMany({ where: { id } });
  }
});

test("immediate broker fill replaces the setup risk/reward with the actual entry", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  t.mock.method(getBrokerConnector("ALPACA"), "submitOrder", async () =>
    order("entry-" + id, "FILLED", 10, 105));
  try {
    await seedWatchlist(id);
    const placed = await executeBrokerTrade(id, { quantity: 10 });
    assert.ok(placed && "order" in placed);
    assert.equal(placed.entry.riskRewardRatio, 1);
    assert.equal(placed.entry.riskRewardMetrics?.entryPrice, 105);
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("broker entry, partial fill, final fill, and exit reconcile before ledger movement", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const exitOrderId = `exit-${id}`;
  const broker = getBrokerConnector("ALPACA");
  let entry = order(entryOrderId, "SUBMITTED", 0, null);
  let exit = order(exitOrderId, "SUBMITTED", 0, null);
  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (orderId: string) => orderId === entryOrderId ? entry : exit);
  const close = t.mock.method(broker, "closePosition", async () => exit);
  t.mock.method(broker, "cancelOrder", async () => true);
  try {
    await seedWatchlist(id);
    const placed = await executeBrokerTrade(id, { quantity: 10 });
    assert.ok(placed && "order" in placed);
    assert.equal(placed.entry.brokerStatus, "SUBMITTED");
    assert.equal(placed.entry.quantity, 0);

    entry = order(entryOrderId, "PARTIALLY_FILLED", 4, 101);
    const partial = await syncBrokerTrade(id);
    assert.ok(partial && !("recordType" in partial));
    assert.equal(partial.brokerStatus, "PARTIALLY_FILLED");
    assert.equal(partial.quantity, 4);
    assert.equal(partial.riskRewardMetrics?.entryPrice, 101);

    entry = order(entryOrderId, "FILLED", 10, 102);
    const filled = await syncBrokerTrade(id);
    assert.ok(filled && !("recordType" in filled));
    assert.equal(filled.brokerStatus, "FILLED");
    assert.equal(filled.entryPrice, 102);
    const persisted = await (await getDb()).tradeLifecycleEntry.findUniqueOrThrow({ where: { id } });
    const trade: TradeEntry = JSON.parse(persisted.payloadJson);
    assert.equal(trade.riskRewardMetrics?.entryPrice, 102);
    assert.equal(trade.riskRewardRatio?.toFixed(2), "1.86");

    const pending = await closeBrokerTrade(id, "Win", { exitPrice: 109 });
    assert.ok(pending && !("recordType" in pending));
    assert.equal(pending.brokerExitStatus, "SUBMITTED");
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "PAPER_TRADE");
    assert.equal(close.mock.callCount(), 1);

    exit = order(exitOrderId, "CANCELED", 0, null);
    const retryable = await syncBrokerTrade(id);
    assert.ok(retryable && !("recordType" in retryable));
    assert.equal(retryable.brokerExitOrderId, undefined);
    assert.equal(retryable.brokerClosing, undefined);
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");

    exit = order(exitOrderId, "SUBMITTED", 0, null);
    await closeBrokerTrade(id, "Win", { exitPrice: 109 });
    assert.equal(close.mock.callCount(), 2);

    exit = order(exitOrderId, "FILLED", 10, 110);
    const ledger = await syncBrokerTrade(id);
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.brokerStatus, "CLOSED");
    assert.equal(ledger.exitPrice, 110);
    assert.equal(ledger.recordType, "Closed Trade");
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "LEDGER");
    assert.equal(close.mock.callCount(), 2);
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("two concurrent paper-trade transitions commit only one lifecycle row", { skip: !process.env.TEST_DATABASE_URL }, async () => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  try {
    await seedWatchlist(id);
    const results = await Promise.allSettled([openPaperTradeEntry(id, {}), openPaperTradeEntry(id, {})]);
    assert.equal(results.filter((result) => result.status === "fulfilled" && result.value && !("rejected" in result.value)).length, 1);
    const row = await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } });
    assert.equal(row?.kind, "PAPER_TRADE");
    assert.equal(await (await getDb()).tradeLifecycleEntry.count({ where: { id } }), 1);
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("a confirmed unfilled cancellation is archived without a trade outcome", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const broker = getBrokerConnector("ALPACA");
  let entry = order(entryOrderId, "SUBMITTED", 0, null);
  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async () => entry);
  t.mock.method(broker, "cancelOrder", async () => { entry = order(entryOrderId, "CANCELED", 0, null); return true; });
  const close = t.mock.method(broker, "closePosition", async () => null);
  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    const canceled = await closeBrokerTrade(id, "Loss");
    assert.ok(canceled && "recordType" in canceled);
    assert.equal(canceled.recordType, "Canceled Order");
    assert.equal(canceled.brokerStatus, "CANCELED");
    assert.equal(canceled.outcome, undefined);
    assert.equal(close.mock.callCount(), 0);
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("an acknowledged cancellation does not close while the remaining entry is still open", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const broker = getBrokerConnector("ALPACA");
  const entry = order(entryOrderId, "PARTIALLY_FILLED", 4, 101);
  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async () => entry);
  t.mock.method(broker, "cancelOrder", async () => true);
  const close = t.mock.method(broker, "closePosition", async () => null);
  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    const pending = await closeBrokerTrade(id, "Loss");
    assert.ok(pending && !("recordType" in pending));
    assert.equal(pending.brokerStatus, "PARTIALLY_FILLED");
    assert.equal(close.mock.callCount(), 0);
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("concurrent broker close requests submit at most one exit", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const exitOrderId = `exit-${id}`;
  const broker = getBrokerConnector("ALPACA");
  const entry = order(entryOrderId, "FILLED", 10, 100);
  const exit = order(exitOrderId, "FILLED", 10, 110);
  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (orderId: string) => orderId === entryOrderId ? entry : exit);
  const close = t.mock.method(broker, "closePosition", async () => exit);
  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    await Promise.allSettled([closeBrokerTrade(id, "Win"), closeBrokerTrade(id, "Win")]);
    assert.equal(close.mock.callCount(), 1);
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "LEDGER");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("concurrent broker execution requests submit at most one order and never overwrite records", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const broker = getBrokerConnector("ALPACA");
  let callIndex = 0;
  const submit = t.mock.method(broker, "submitOrder", async () => {
    callIndex += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return order(`entry-${id}-${callIndex}`, "FILLED", 10, 100);
  });
  try {
    await seedWatchlist(id);
    const results = await Promise.allSettled([
      executeBrokerTrade(id, { quantity: 10 }),
      executeBrokerTrade(id, { quantity: 10 }),
    ]);
    assert.equal(submit.mock.callCount(), 1);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.filter((r) => r.status === "rejected").length, 1);
    const row = await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } });
    assert.equal(row?.kind, "PAPER_TRADE");
    assert.equal(JSON.parse(row!.payloadJson).brokerOrderId, `entry-${id}-1`);
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("ambiguous submission timeout prevents duplicate retries and recovers via clientOrderId lookup", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const broker = getBrokerConnector("ALPACA");
  let savedClientOrderId = "";
  let brokerRecovered: BrokerOrderResponse | null = null;
  const submit = t.mock.method(broker, "submitOrder", async (req: { clientOrderId?: string }) => {
    savedClientOrderId = req.clientOrderId || "";
    throw new Error("socket hang up");
  });
  t.mock.method(broker as AlpacaBrokerConnector, "getOrderByClientOrderId", async (clientId: string) => {
    if (clientId === savedClientOrderId) return brokerRecovered;
    return null;
  });
  try {
    await seedWatchlist(id);
    await assert.rejects(executeBrokerTrade(id, { quantity: 10 }), /uncertain|Reconcile/i);
    assert.equal(submit.mock.callCount(), 1);

    // Row stays locked in Executing; automatic/manual retry MUST NOT submit a second order.
    const lockedRow = await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } });
    assert.equal(lockedRow?.status, "Executing");
    await assert.rejects(executeBrokerTrade(id, { quantity: 10 }), /already in progress|pending reconciliation/i);
    assert.equal(submit.mock.callCount(), 1);

    // Once broker reports the order by clientOrderId, syncBrokerTrade recovers it seamlessly.
    brokerRecovered = {
      ...order(`recovered-${id}`, "FILLED", 10, 100.5),
      clientOrderId: savedClientOrderId,
    };
    const recovered = await syncBrokerTrade(id);
    assert.ok(recovered && !("recordType" in recovered));
    assert.equal(recovered.brokerOrderId, `recovered-${id}`);
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "PAPER_TRADE");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("partial entry fill followed by broker cancellation closes only confirmed filled quantity", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const exitOrderId = `exit-${id}`;
  const broker = getBrokerConnector("ALPACA");
  let entry: BrokerOrderResponse = order(entryOrderId, "PARTIALLY_FILLED", 4, 100);
  const closedQtys: number[] = [];
  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (orderId: string) =>
    orderId === entryOrderId ? entry : { ...order(exitOrderId, "FILLED", 4, 110), qty: 4 }
  );
  t.mock.method(broker, "cancelOrder", async () => {
    // Broker confirms remainder canceled while preserving filledQty = 4
    entry = { ...order(entryOrderId, "PARTIALLY_FILLED", 4, 100), isCanceled: true, rawStatus: "canceled" };
    return true;
  });
  t.mock.method(broker, "closePosition", async (_sym: string, _side: "BUY" | "SELL", qty: number) => {
    closedQtys.push(qty);
    return { ...order(exitOrderId, "FILLED", qty, 110), qty };
  });
  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.deepEqual(closedQtys, [4]);
    assert.equal(ledger.quantity, 4);
    assert.equal(ledger.exitPrice, 110);
    assert.equal(ledger.profitLoss, 40);
    assert.equal(ledger.outcome, "Win");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("partial exits accumulate fills, never oversell, and compute blended realized PnL", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const exit1Id = `exit1-${id}`;
  const exit2Id = `exit2-${id}`;
  const broker = getBrokerConnector("ALPACA");
  const entry = order(entryOrderId, "FILLED", 10, 100);
  let exit1: BrokerOrderResponse = { ...order(exit1Id, "SUBMITTED", 0, null), qty: 10 };
  const exit2: BrokerOrderResponse = { ...order(exit2Id, "FILLED", 6, 120), qty: 6 };
  const requestedCloseQtys: number[] = [];

  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (orderId: string) => {
    if (orderId === entryOrderId) return entry;
    if (orderId === exit1Id) return exit1;
    return exit2;
  });
  t.mock.method(broker, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number) => {
    requestedCloseQtys.push(qty);
    return requestedCloseQtys.length === 1 ? exit1 : exit2;
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    // First close attempt submits for 10, fills 4 @ 110, then cancels remainder
    await closeBrokerTrade(id, "Win");
    exit1 = { ...order(exit1Id, "PARTIALLY_FILLED", 4, 110), qty: 10, isCanceled: true, rawStatus: "canceled" };
    const afterPartialExit = await syncBrokerTrade(id);
    assert.ok(afterPartialExit && !("recordType" in afterPartialExit));
    assert.equal(afterPartialExit.brokerCumulativeExitQty, 4);
    assert.equal(afterPartialExit.brokerExitOrderId, undefined);
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");

    // Second close attempt MUST request only remaining 6 shares, never 10
    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.deepEqual(requestedCloseQtys, [10, 6]);
    // Blended exit price = (4 * 110 + 6 * 120) / 10 = 116; PnL = (116 - 100) * 10 = 160
    assert.equal(ledger.exitPrice, 116);
    assert.equal(ledger.profitLoss, 160);
    assert.equal(ledger.outcome, "Win");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("rejected closing order releases Closing lock so subsequent close succeeds", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const exitOrderId = `exit-${id}`;
  const broker = getBrokerConnector("ALPACA");
  const entry = order(entryOrderId, "FILLED", 10, 100);
  const exit = order(exitOrderId, "FILLED", 10, 94);
  let attempt = 0;

  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (oid: string) => oid === entryOrderId ? entry : exit);
  t.mock.method(broker, "closePosition", async () => {
    attempt += 1;
    if (attempt === 1) throw new BrokerRejectionError("Alpaca rejected close (422)", "BROKER_CLOSE_REJECTED", 422);
    return exit;
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    await assert.rejects(closeBrokerTrade(id, "Loss"), BrokerRejectionError);
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");

    const ledger = await closeBrokerTrade(id, "Loss");
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.exitPrice, 94);
    assert.equal(ledger.profitLoss, -60);
    assert.equal(ledger.outcome, "Loss");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("reconciles broker-executed Alpaca bracket child stop-loss fill directly to ledger", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-${id}`;
  const broker = getBrokerConnector("ALPACA");
  let entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
      { orderId: `sl-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "stop_loss" },
    ],
  };

  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async () => entry);

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    // Broker triggers stop-loss child leg
    entry = {
      ...order(entryOrderId, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "CANCELED", isCanceled: true, fillPrice: null, filledAt: null, role: "take_profit" },
        { orderId: `sl-${id}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 95, filledAt: "2026-01-01T00:05:00.000Z", role: "stop_loss" },
      ],
    };

    const ledger = await syncBrokerTrade(id);
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.brokerExitOrderId, `sl-${id}`);
    assert.equal(ledger.exitPrice, 95);
    assert.equal(ledger.profitLoss, -50);
    assert.equal(ledger.outcome, "Loss");
    assert.equal(ledger.stopLossHit, true);
    assert.equal((await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "LEDGER");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("sends persistence alert on both entry and exit order database persistence failures", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const alerts: string[] = [];
  const webhookServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      alerts.push(body);
      res.writeHead(204);
      res.end();
    });
  });
  webhookServer.listen(0, "127.0.0.1");
  t.after(() => webhookServer.close());
  await once(webhookServer, "listening");
  const addr = webhookServer.address();
  assert.ok(addr && typeof addr === "object");

  const prevWebhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = `http://127.0.0.1:${addr.port}/alert`;
  t.after(() => {
    if (prevWebhook === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevWebhook;
  });

  const db = await getDb();
  const broker = getBrokerConnector("ALPACA");

  // 1. Entry persistence failure (watchlist row deleted while broker order is in flight)
  const entryId = randomUUID();
  const entryOrderId = `entry-lost-${entryId}`;
  t.mock.method(broker, "submitOrder", async () => {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: entryId } });
    return order(entryOrderId, "FILLED", 10, 100);
  });
  try {
    await seedWatchlist(entryId);
    await assert.rejects(executeBrokerTrade(entryId, { quantity: 10 }), /could not be saved/);
    assert.ok(alerts.some((body) => body.includes(entryOrderId)));
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: entryId } });
  }

  // 2. Exit persistence failure (trade row deleted while broker exit order is in flight)
  const exitTradeId = randomUUID();
  const entryOrder2 = `entry2-${exitTradeId}`;
  const exitOrderLost = `exit-lost-${exitTradeId}`;
  t.mock.method(broker, "submitOrder", async () => order(entryOrder2, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async () => order(entryOrder2, "FILLED", 10, 100));
  t.mock.method(broker, "closePosition", async () => {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: exitTradeId } });
    return order(exitOrderLost, "FILLED", 10, 108);
  });
  try {
    await seedWatchlist(exitTradeId);
    await executeBrokerTrade(exitTradeId, { quantity: 10 });
    await assert.rejects(closeBrokerTrade(exitTradeId, "Win"), /could not be saved/);
    assert.ok(alerts.some((body) => body.includes(exitOrderLost)));
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: exitTradeId } });
  }
});

test("execution mode mismatch leaves watchlist intact with zero broker submissions", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const broker = getBrokerConnector("ALPACA");
  const submit = t.mock.method(broker, "submitOrder", async () => {
    throw new Error("Should never submit on mode mismatch");
  });
  try {
    await seedWatchlist(id);
    await assert.rejects(
      executeBrokerTrade(id, { broker: "ALPACA", executionMode: "LIVE", quantity: 5 }),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
    );
    assert.equal(submit.mock.callCount(), 0);
    const row = await (await getDb()).tradeLifecycleEntry.findUnique({ where: { id } });
    assert.equal(row?.kind, "WATCHLIST");
    assert.equal(row?.status, "Watching");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("manual close cancels open Alpaca bracket child legs before closing exact trade quantity", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const id = randomUUID();
  const entryOrderId = `entry-bracket-${id}`;
  const exitOrderId = `exit-bracket-${id}`;
  const broker = getBrokerConnector("ALPACA");
  const events: string[] = [];
  let entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
      { orderId: `sl-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "stop_loss" },
    ],
  };
  const exit = order(exitOrderId, "FILLED", 10, 106);

  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (oid: string) => oid === entryOrderId ? entry : exit);
  t.mock.method(broker, "cancelOrder", async (oid: string) => {
    events.push(`cancel:${oid}`);
    if (entry.legs) {
      entry = {
        ...entry,
        legs: entry.legs.map((leg) => leg.orderId === oid ? { ...leg, status: "CANCELED", isCanceled: true } : leg),
      };
    }
    return true;
  });
  t.mock.method(broker, "closePosition", async (_sym: string, _side: "BUY" | "SELL", qty: number) => {
    events.push(`close:${qty}`);
    return exit;
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.deepEqual(events, [`cancel:tp-${id}`, `cancel:sl-${id}`, "close:10"]);
    assert.equal(ledger.profitLoss, 60);
    assert.equal(ledger.outcome, "Win");
  } finally {
    await (await getDb()).tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("execution mode and simulation provenance isolation blocks PAPER-to-LIVE, LIVE-to-PAPER, simulated-to-configured, and missing-credential operations", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const broker = getBrokerConnector("ALPACA");

  // 1. Simulated PAPER trade must NEVER reach a LIVE or configured PAPER connector during sync or close
  const simTradeId = randomUUID();
  let mode: "PAPER" | "LIVE" = "PAPER";
  let simulated = true;
  t.mock.method(broker, "getExecutionMode", () => mode);
  t.mock.method(broker, "isSimulated", () => simulated);
  t.mock.method(broker, "isConfigured", () => !simulated);
  t.mock.method(broker, "submitOrder", async () => ({
    ...order(`alpaca-sim-${simTradeId.slice(0, 8)}`, "FILLED", 10, 100),
    executionMode: "PAPER" as const,
    simulated: true,
  }));
  const getOrderMock = t.mock.method(broker, "getOrder", async () => {
    throw new Error("getOrder must NOT be called on incompatible connector");
  });
  const closeMock = t.mock.method(broker, "closePosition", async () => {
    throw new Error("closePosition must NOT be called on incompatible connector");
  });

  try {
    await seedWatchlist(simTradeId);
    await executeBrokerTrade(simTradeId, { broker: "ALPACA", executionMode: "PAPER", quantity: 10 });

    // Switch connector to LIVE configured -> PAPER simulated trade MUST reject before any external call
    mode = "LIVE";
    simulated = false;
    await assert.rejects(
      syncBrokerTrade(simTradeId),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
    );
    await assert.rejects(
      closeBrokerTrade(simTradeId, "Win"),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
    );
    assert.equal(getOrderMock.mock.callCount(), 0);
    assert.equal(closeMock.mock.callCount(), 0);

    // Switch connector to configured PAPER -> simulated trade MUST reject (SIMULATION_PROVENANCE_MISMATCH)
    mode = "PAPER";
    simulated = false;
    await assert.rejects(
      syncBrokerTrade(simTradeId),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "SIMULATION_PROVENANCE_MISMATCH"
    );
    await assert.rejects(
      closeBrokerTrade(simTradeId, "Win"),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "SIMULATION_PROVENANCE_MISMATCH"
    );
    assert.equal(getOrderMock.mock.callCount(), 0);
    assert.equal(closeMock.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: simTradeId } });
  }

  // 2. Real PAPER trade -> LIVE connector rejected; Real trade -> missing credentials rejected (no fake fill)
  const realPaperId = randomUUID();
  const prevAlert = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = "http://127.0.0.1:9/noop";
  t.after(() => {
    if (prevAlert === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevAlert;
  });

  mode = "PAPER";
  simulated = false;
  t.mock.method(broker, "submitOrder", async () => ({
    ...order(`alp-real-${realPaperId}`, "FILLED", 10, 100),
    executionMode: "PAPER" as const,
    simulated: false,
  }));

  try {
    await seedWatchlist(realPaperId);
    await executeBrokerTrade(realPaperId, { broker: "ALPACA", executionMode: "PAPER", quantity: 10 });

    // PAPER -> LIVE blocked
    mode = "LIVE";
    simulated = false;
    await assert.rejects(
      closeBrokerTrade(realPaperId, "Win"),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
    );

    // Missing credentials (connector falls back to simulated) -> MUST reject instead of fabricating fill
    mode = "PAPER";
    simulated = true;
    await assert.rejects(
      syncBrokerTrade(realPaperId),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
    );
    await assert.rejects(
      closeBrokerTrade(realPaperId, "Win"),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_NOT_CONFIGURED"
    );
    assert.equal(closeMock.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: realPaperId } });
  }

  // 3. Real LIVE trade -> PAPER connector rejected
  const realLiveId = randomUUID();
  mode = "LIVE";
  simulated = false;
  t.mock.method(broker, "submitOrder", async () => ({
    ...order(`alp-live-${realLiveId}`, "FILLED", 10, 100),
    executionMode: "LIVE" as const,
    simulated: false,
  }));

  try {
    await seedWatchlist(realLiveId);
    await executeBrokerTrade(realLiveId, { broker: "ALPACA", executionMode: "LIVE", quantity: 10 });

    mode = "PAPER";
    await assert.rejects(
      syncBrokerTrade(realLiveId),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
    );
    await assert.rejects(
      closeBrokerTrade(realLiveId, "Win"),
      (err: unknown) => err instanceof BrokerRejectionError && err.code === "EXECUTION_MODE_MISMATCH"
    );
    assert.equal(closeMock.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: realLiveId } });
  }
});

test("ambiguous Alpaca exit timeout transmits client_order_id, keeps Closing locked on absent lookup, prevents duplicate exits, and recovers via orders:by_client_order_id", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  let exitPostCount = 0;
  let storedExitClientOrderId = "";
  let exitIndexed = false;

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      if (req.url === "/v2/orders" && req.method === "POST") {
        const payload = JSON.parse(body || "{}") as Record<string, unknown>;
        if (payload.side === "buy") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: `alp-entry-${id}`,
            client_order_id: payload.client_order_id,
            symbol: "NVDA",
            side: "buy",
            qty: "10",
            filled_qty: "10",
            filled_avg_price: "100.00",
            status: "filled",
          }));
          return;
        }
        // Exit POST /v2/orders: accept on server side, then simulate ambiguous 503/timeout!
        exitPostCount += 1;
        storedExitClientOrderId = String(payload.client_order_id || "");
        res.writeHead(503, { "Content-Type": "text/plain" });
        res.end("upstream timeout after acceptance");
        return;
      }
      if (req.url?.startsWith(`/v2/orders/alp-entry-${id}?nested=true`) && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: `alp-entry-${id}`,
          symbol: "NVDA",
          side: "buy",
          qty: "10",
          filled_qty: "10",
          filled_avg_price: "100.00",
          status: "filled",
        }));
        return;
      }
      if (req.url?.startsWith("/v2/orders:by_client_order_id") && req.method === "GET") {
        const parsed = new URL(req.url, "http://127.0.0.1");
        const lookupId = parsed.searchParams.get("client_order_id");
        if (exitIndexed && lookupId && lookupId === storedExitClientOrderId) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            id: `alp-exit-${id}`,
            client_order_id: storedExitClientOrderId,
            symbol: "NVDA",
            side: "sell",
            qty: "10",
            filled_qty: "10",
            filled_avg_price: "110.00",
            status: "filled",
          }));
          return;
        }
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const { AlpacaBrokerConnector: RealAlpaca } = await import("./alpaca");
  const savedEnv = { ...process.env };
  process.env.ALPACA_API_KEY_ID = "k";
  process.env.ALPACA_API_SECRET_KEY = "s";
  process.env.ALPACA_EXECUTION_MODE = "paper";
  process.env.ALPACA_BASE_URL = `http://127.0.0.1:${addr.port}`;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = "http://127.0.0.1:9/noop";
  const realAlpaca = new RealAlpaca();
  t.after(() => { process.env = savedEnv; });

  const singleton = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;
  t.mock.method(singleton, "isConfigured", () => realAlpaca.isConfigured());
  t.mock.method(singleton, "isSimulated", () => realAlpaca.isSimulated());
  t.mock.method(singleton, "getExecutionMode", () => realAlpaca.getExecutionMode());
  t.mock.method(singleton, "submitOrder", (req: Parameters<AlpacaBrokerConnector["submitOrder"]>[0]) => realAlpaca.submitOrder(req));
  t.mock.method(singleton, "getOrder", (oid: string) => realAlpaca.getOrder(oid));
  t.mock.method(singleton, "getOrderByClientOrderId", (cid: string, opts?: Parameters<NonNullable<AlpacaBrokerConnector["getOrderByClientOrderId"]>>[1]) => realAlpaca.getOrderByClientOrderId(cid, opts));
  t.mock.method(singleton, "closePosition", (...args: Parameters<AlpacaBrokerConnector["closePosition"]>) => realAlpaca.closePosition(...args));

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { broker: "ALPACA", executionMode: "PAPER", quantity: 10 });

    // Close times out (503) after broker accepted exit -> MUST keep "Closing" locked and transmit client_order_id
    await assert.rejects(closeBrokerTrade(id, "Win"), /uncertain|Reconcile/i);
    assert.equal(exitPostCount, 1);
    assert.ok(storedExitClientOrderId.startsWith("st-"));
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

    // Absent lookup (404 indexing lag) during sync MUST NOT release "Closing"!
    const stillPending = await syncBrokerTrade(id);
    assert.ok(stillPending && !("recordType" in stillPending));
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

    // Retrying closeBrokerTrade MUST NOT submit a duplicate exit order!
    await assert.rejects(closeBrokerTrade(id, "Win"), /unknown|reconcile/i);
    assert.equal(exitPostCount, 1);

    // Once broker indexes the exit order under client_order_id, sync recovers & finalizes cleanly
    exitIndexed = true;
    const ledger = await syncBrokerTrade(id);
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.recordType, "Closed Trade");
    assert.equal(ledger.exitPrice, 110);
    assert.equal(ledger.profitLoss, 100);
    assert.equal(exitPostCount, 1);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("ambiguous Coinbase entry and exit timeouts stay locked on absent lookup, preserve order params on recovery, and prevent duplicates", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const coinbase = getBrokerConnector("COINBASE") as CoinbaseBrokerConnector;

  let entryClientId = "";
  let exitClientId = "";
  let recoveredEntry: BrokerOrderResponse | null = null;
  let recoveredExit: BrokerOrderResponse | null = null;
  let submitCount = 0;
  let closeCount = 0;

  const prevAlert = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = "http://127.0.0.1:9/noop";
  t.after(() => {
    if (prevAlert === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevAlert;
  });

  t.mock.method(coinbase, "getExecutionMode", () => "LIVE" as const);
  t.mock.method(coinbase, "isConfigured", () => true);
  t.mock.method(coinbase, "isSimulated", () => false);
  t.mock.method(coinbase, "submitOrder", async (req: { clientOrderId?: string }) => {
    submitCount += 1;
    entryClientId = req.clientOrderId || "";
    throw new Error("ECONNRESET");
  });
  t.mock.method(coinbase, "closePosition", async (_s: string, _side: "BUY" | "SELL", _q: number, _ref?: number, opts?: { clientOrderId?: string }) => {
    closeCount += 1;
    exitClientId = opts?.clientOrderId || "";
    throw new Error("ETIMEDOUT");
  });
  t.mock.method(coinbase, "getOrderByClientOrderId", async (cid: string) => {
    if (cid === entryClientId) return recoveredEntry;
    if (cid === exitClientId) return recoveredExit;
    return null;
  });
  t.mock.method(coinbase, "getOrder", async (oid: string) => {
    if (recoveredEntry && oid === recoveredEntry.orderId) return recoveredEntry;
    if (recoveredExit && oid === recoveredExit.orderId) return recoveredExit;
    return null;
  });

  try {
    await seedWatchlist(id);
    await assert.rejects(
      executeBrokerTrade(id, {
        broker: "COINBASE",
        executionMode: "LIVE",
        quantity: 2,
        stopLoss: 94,
        takeProfit: 118,
        notes: "Preserve custom Coinbase notes",
      }),
      /uncertain|Reconcile/i
    );
    assert.equal(submitCount, 1);

    // Absent lookup MUST keep "Executing" locked (never silently reset to Watching)
    await assert.rejects(syncBrokerTrade(id), /locked in Executing/i);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Executing");

    // Recovery restores original stopLoss/takeProfit/notes
    recoveredEntry = {
      broker: "COINBASE",
      orderId: `cb-entry-${id}`,
      clientOrderId: entryClientId,
      symbol: "BTC-USD",
      side: "BUY",
      qty: 2,
      filledQty: 2,
      status: "FILLED",
      fillPrice: 100,
      fees: 1.5,
      submittedAt: "2026-01-01T00:00:00.000Z",
      filledAt: "2026-01-01T00:01:00.000Z",
      executionMode: "LIVE",
      simulated: false,
    };
    const recovered = await syncBrokerTrade(id);
    assert.ok(recovered && !("recordType" in recovered));
    assert.equal(recovered.stopLoss, 94);
    assert.equal(recovered.takeProfit, 118);
    assert.equal(recovered.notes, "Preserve custom Coinbase notes");
    assert.equal(recovered.fees, 1.5);

    // Ambiguous Coinbase exit timeout
    await assert.rejects(closeBrokerTrade(id, "Win"), /uncertain|Reconcile/i);
    assert.equal(closeCount, 1);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

    // Absent exit lookup keeps Closing locked and blocks duplicate close
    await syncBrokerTrade(id);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");
    await assert.rejects(closeBrokerTrade(id, "Win"), /unknown|reconcile/i);
    assert.equal(closeCount, 1);

    // Exit recovery completes to ledger with fees deducted
    recoveredExit = {
      broker: "COINBASE",
      orderId: `cb-exit-${id}`,
      clientOrderId: exitClientId,
      symbol: "BTC-USD",
      side: "SELL",
      qty: 2,
      filledQty: 2,
      status: "FILLED",
      fillPrice: 112,
      fees: 1.5,
      submittedAt: "2026-01-01T00:02:00.000Z",
      filledAt: "2026-01-01T00:03:00.000Z",
      executionMode: "LIVE",
      simulated: false,
    };
    const ledger = await syncBrokerTrade(id);
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.fees, 3);
    assert.equal(ledger.profitLoss, 21); // (112 - 100) * 2 - 3
    assert.equal(closeCount, 1);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("partial protective bracket fill followed by cancellation closes only remaining exposure and avoids double-counting across repeated syncs", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryOrderId = `entry-part-tp-${id}`;
  const exitOrderId = `exit-rem-${id}`;
  const broker = getBrokerConnector("ALPACA");

  let entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", isCanceled: true, rawStatus: "canceled", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      { orderId: `sl-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "CANCELED", isCanceled: true, rawStatus: "canceled", fillPrice: null, filledAt: null, role: "stop_loss" },
    ],
  };
  const closeQtys: number[] = [];

  t.mock.method(broker, "submitOrder", async () => order(entryOrderId, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async (oid: string) =>
    oid === entryOrderId ? entry : { ...order(exitOrderId, "FILLED", 6, 105), qty: 6 }
  );
  t.mock.method(broker, "closePosition", async (_sym: string, _side: "BUY" | "SELL", qty: number) => {
    closeQtys.push(qty);
    return { ...order(exitOrderId, "FILLED", qty, 105), qty };
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    // Sync THREE times in a row — must NEVER double-count the 4-share protective fill
    for (let i = 0; i < 3; i += 1) {
      const synced = await syncBrokerTrade(id);
      assert.ok(synced && !("recordType" in synced));
      assert.equal(synced.brokerCumulativeExitQty, 4);
      assert.equal(synced.brokerRemainingQty, 6);
      assert.equal(synced.brokerPartialRealizedPnl, 60);
    }

    // Manual close MUST submit for ONLY 6 remaining shares (never 10!)
    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.deepEqual(closeQtys, [6]);
    assert.equal(ledger.quantity, 10);
    assert.equal(ledger.exitPrice, 109); // (4 * 115 + 6 * 105) / 10
    assert.equal(ledger.profitLoss, 90);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("fully filled 4-share protective order against 10-share entry does not prematurely close ledger and tracks partial + final realized PnL with fees", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryOrderId = `entry-4of10-${id}`;
  const manualExitId = `exit-6of10-${id}`;
  const broker = getBrokerConnector("ALPACA");

  const entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    fees: 1,
    legs: [
      // Fully filled 4-share protective child order (status === "FILLED", qty === 4 < parent qty 10)
      { orderId: `tp-4-${id}`, side: "SELL", qty: 4, filledQty: 4, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", fees: 0.5, role: "take_profit" },
    ],
  };
  const closeQtys: number[] = [];

  t.mock.method(broker, "submitOrder", async () => ({ ...order(entryOrderId, "FILLED", 10, 100), fees: 1 }));
  t.mock.method(broker, "getOrder", async (oid: string) =>
    oid === entryOrderId ? entry : { ...order(manualExitId, "FILLED", 6, 110), qty: 6, fees: 0.5 }
  );
  t.mock.method(broker, "closePosition", async (_sym: string, _side: "BUY" | "SELL", qty: number) => {
    closeQtys.push(qty);
    return { ...order(manualExitId, "FILLED", qty, 110), qty, fees: 0.5 };
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    // Must NOT close prematurely to ledger — 6 shares remain open!
    const synced = await syncBrokerTrade(id);
    assert.ok(synced && !("recordType" in synced), "4-share filled child leg must NOT prematurely close 10-share trade");
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "PAPER_TRADE");
    assert.equal(synced.brokerCumulativeExitQty, 4);
    assert.equal(synced.brokerRemainingQty, 6);
    assert.equal(synced.brokerPartialRealizedPnl, 58.5); // 4 * (115 - 100) - 1.0 entry fee - 0.5 exit fee

    // Closing remaining 6 shares finalizes exact blended PnL net of all fees
    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.deepEqual(closeQtys, [6]);
    assert.equal(ledger.quantity, 10);
    assert.equal(ledger.exitPrice, 112); // (4 * 115 + 6 * 110) / 10
    assert.equal(ledger.fees, 2);
    assert.equal(ledger.profitLoss, 118); // (112 - 100) * 10 - 2
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("reconciles multiple protective child fills plus manual exit without double-counting", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryOrderId = `entry-multi-${id}`;
  const manualExitId = `exit-multi-${id}`;
  const broker = getBrokerConnector("ALPACA");

  const entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-1-${id}`, side: "SELL", qty: 3, filledQty: 3, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      { orderId: `sl-1-${id}`, side: "SELL", qty: 2, filledQty: 2, status: "FILLED", fillPrice: 95, filledAt: "2026-01-01T00:03:00.000Z", role: "stop_loss" },
    ],
  };
  const closeQtys: number[] = [];

  t.mock.method(broker, "submitOrder", async () => order(entryOrderId, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async (oid: string) =>
    oid === entryOrderId ? entry : { ...order(manualExitId, "FILLED", 5, 104), qty: 5 }
  );
  t.mock.method(broker, "closePosition", async (_sym: string, _side: "BUY" | "SELL", qty: number) => {
    closeQtys.push(qty);
    return { ...order(manualExitId, "FILLED", qty, 104), qty };
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    const synced1 = await syncBrokerTrade(id);
    const synced2 = await syncBrokerTrade(id);
    assert.ok(synced1 && !("recordType" in synced1));
    assert.ok(synced2 && !("recordType" in synced2));
    assert.equal(synced2.brokerCumulativeExitQty, 5);
    assert.equal(synced2.brokerRemainingQty, 5);

    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.deepEqual(closeQtys, [5]);
    // (3 * 115 + 2 * 95 + 5 * 104) / 10 = (345 + 190 + 520) / 10 = 105.5
    assert.equal(ledger.exitPrice, 105.5);
    assert.equal(ledger.profitLoss, 55);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("rejected, delayed, ambiguous, and partially-filled protective order cancellations prevent conflicting exits", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryOrderId = `entry-cancel-guard-${id}`;
  const exitOrderId = `exit-cancel-guard-${id}`;
  const broker = getBrokerConnector("ALPACA");

  let entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
    ],
  };
  let cancelMode: "reject" | "delay" | "throw" | "partial_fill_on_cancel" = "reject";
  const closeQtys: number[] = [];

  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (oid: string) =>
    oid === entryOrderId ? entry : { ...order(exitOrderId, "FILLED", 6, 106), qty: 6 }
  );
  t.mock.method(broker, "cancelOrder", async () => {
    if (cancelMode === "reject") return false;
    if (cancelMode === "delay") return true; // Acknowledged, but leg stays SUBMITTED on sync!
    if (cancelMode === "throw") throw new Error("cancel timeout");
    // Protective leg fills 4 shares during cancellation and cancels remaining 6
    entry = {
      ...order(entryOrderId, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", isCanceled: true, rawStatus: "canceled", fillPrice: 115, filledAt: "2026-01-01T00:04:00.000Z", role: "take_profit" },
      ],
    };
    return true;
  });
  const close = t.mock.method(broker, "closePosition", async (_sym: string, _side: "BUY" | "SELL", qty: number) => {
    closeQtys.push(qty);
    return { ...order(exitOrderId, "FILLED", qty, 106), qty };
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    // 1. Rejected cancellation while leg stays open -> MUST throw, 0 exits submitted
    cancelMode = "reject";
    await assert.rejects(closeBrokerTrade(id, "Win"), /Could not cancel active protective broker order/);
    assert.equal(close.mock.callCount(), 0);

    // 2. Ambiguous/throwing cancellation while leg stays open -> MUST throw, 0 exits submitted
    cancelMode = "throw";
    await assert.rejects(closeBrokerTrade(id, "Win"), /Could not cancel active protective broker order/);
    assert.equal(close.mock.callCount(), 0);

    // 3. Delayed cancellation (ack true, but authoritative sync still shows leg active) -> pending, 0 exits submitted
    cancelMode = "delay";
    const pending = await closeBrokerTrade(id, "Win");
    assert.ok(pending && !("recordType" in pending));
    assert.equal(close.mock.callCount(), 0);

    // 4. Leg partially fills 4 shares during cancellation and becomes terminal -> close submits ONLY 6 shares!
    cancelMode = "partial_fill_on_cancel";
    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.deepEqual(closeQtys, [6]);
    // (4 * 115 + 6 * 106) / 10 = (460 + 636) / 10 = 109.6 -> PnL = 96
    assert.equal(Number((ledger.exitPrice ?? 0).toFixed(4)), 109.6);
    assert.equal(Number((ledger.profitLoss ?? 0).toFixed(6)), 96);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("protective order filling completely during rejected cancellation finalizes to ledger with zero manual exits", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryOrderId = `entry-fill-on-cancel-${id}`;
  const broker = getBrokerConnector("ALPACA");

  let entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-full-${id}`, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
    ],
  };

  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async () => entry);
  t.mock.method(broker, "cancelOrder", async () => {
    // Alpaca returns 422 (false) because the TP order filled before cancel arrived
    entry = {
      ...order(entryOrderId, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-full-${id}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:04:00.000Z", role: "take_profit" },
      ],
    };
    return false;
  });
  const close = t.mock.method(broker, "closePosition", async () => {
    throw new Error("Manual exit must NOT be submitted when protective order already filled");
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    const ledger = await closeBrokerTrade(id, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(close.mock.callCount(), 0);
    assert.equal(ledger.exitPrice, 115);
    assert.equal(ledger.profitLoss, 150);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("Executing watchlist entries are protected from paper-trade, deletion, invalidation, risk evaluation, automation, skip, and rescanning with HTTP 409", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const testSymbol = `EXEC${id.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
  const broker = getBrokerConnector("ALPACA");

  t.mock.method(broker, "submitOrder", async () => {
    throw new Error("ambiguous timeout");
  });
  t.mock.method(broker as AlpacaBrokerConnector, "getOrderByClientOrderId", async () => null);

  const app = express();
  app.use(express.json(), watchlistRouter, brokersRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    await seedWatchlist(id, testSymbol);
    await assert.rejects(executeBrokerTrade(id, { quantity: 10 }), /uncertain|Reconcile/i);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Executing");

    // Service-level conflict checks across ALL watchlist mutations
    await assert.rejects(openPaperTradeEntry(id, { quantity: 5 }), WatchlistConflictError);
    await assert.rejects(deleteWatchlistEntry(id), WatchlistConflictError);
    await assert.rejects(moveWatchlistEntry(id, "Invalidated"), WatchlistConflictError);
    await assert.rejects(moveWatchlistEntry(id, "Expired"), WatchlistConflictError);
    await assert.rejects(moveWatchlistEntry(id, "Triggered"), WatchlistConflictError);
    await assert.rejects(evaluateWatchlistRiskGate(id), WatchlistConflictError);
    await assert.rejects(
      markWatchlistEntryPendingConfirmation(id, { triggerPrice: 101, triggerReason: "Automation" }),
      WatchlistConflictError
    );
    await assert.rejects(skipPendingWatchlistConfirmation(id), WatchlistConflictError);
    await assert.rejects(
      upsertWatchlistEntry({
        symbol: testSymbol,
        direction: "BULLISH",
        suggestedAction: "WATCH",
        confidenceScore: 0.9,
        startPrice: 100,
        thesis: "Rescan",
        entryTrigger: "Above 100",
        invalidation: "Below 95",
        watchConditions: [],
        timeHorizon: "1W",
        status: "Watching",
      }),
      WatchlistConflictError
    );

    // HTTP-level 409 Conflict verification across routes
    const paperRes = await fetch(`${base}/watchlist/${id}/paper-trade`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 5 }),
    });
    assert.equal(paperRes.status, 409);

    const deleteRes = await fetch(`${base}/watchlist/${id}`, { method: "DELETE" });
    assert.equal(deleteRes.status, 409);

    const statusRes = await fetch(`${base}/watchlist/${id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "Invalidated" }),
    });
    assert.equal(statusRes.status, 409);

    const gateRes = await fetch(`${base}/watchlist/${id}/evaluate-gate`, { method: "POST" });
    assert.equal(gateRes.status, 409);

    const skipRes = await fetch(`${base}/watchlist/${id}/skip-confirmation`, { method: "POST" });
    assert.equal(skipRes.status, 409);

    const rescanRes = await fetch(`${base}/watchlist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ symbol: testSymbol, direction: "BULLISH", startPrice: 100 }),
    });
    assert.equal(rescanRes.status, 409);

    // Verify the Executing watchlist entry was completely untouched
    const rowAfter = await db.tradeLifecycleEntry.findUnique({ where: { id } });
    assert.equal(rowAfter?.kind, "WATCHLIST");
    assert.equal(rowAfter?.status, "Executing");
    assert.equal(await db.tradeLifecycleEntry.count({ where: { symbol: testSymbol } }), 1);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { symbol: testSymbol } });
  }
});

test("concurrent broker execution vs paper-trade, deletion, and rescanning maintains atomic consistency", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const testSymbol = `RACE${id.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
  const broker = getBrokerConnector("ALPACA");

  const submitted = createDeferred<void>();
  const release = createDeferred<void>();
  const submit = t.mock.method(broker, "submitOrder", async () => {
    submitted.resolve();
    await release.promise;
    return order(`entry-race-${id}`, "FILLED", 10, 100);
  });

  try {
    await seedWatchlist(id, testSymbol);
    const execution = executeBrokerTrade(id, { quantity: 10 });
    try {
      // The broker call starts only after the database claim commits. Hold its
      // response until every competing write has finished, regardless of DB speed.
      await Promise.race([
        submitted.promise,
        execution.then(() => assert.fail("Execution finished before broker submission")),
      ]);
      const claimed = await db.tradeLifecycleEntry.findUniqueOrThrow({ where: { id } });
      assert.equal(claimed.status, "Executing");
      const attempts = await Promise.allSettled([
        openPaperTradeEntry(id, { quantity: 5 }),
        deleteWatchlistEntry(id),
        upsertWatchlistEntry({
          symbol: testSymbol,
          direction: "BULLISH",
          suggestedAction: "WATCH",
          confidenceScore: 0.9,
          startPrice: 100,
          thesis: "Concurrent rescan",
          entryTrigger: "Above 100",
          invalidation: "Below 95",
          watchConditions: [],
          timeHorizon: "1W",
          status: "Watching",
        }),
      ]);
      for (const attempt of attempts) {
        assert.equal(attempt.status, "rejected");
        assert.ok(attempt.reason instanceof WatchlistConflictError);
      }
      await t.test("conflicting writes preserve the exact in-flight claim", async () => {
        assert.deepEqual(await db.tradeLifecycleEntry.findUnique({ where: { id } }), claimed);
        assert.equal(submit.mock.callCount(), 1);
      });
    } finally {
      release.resolve();
      await execution;
    }

    const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });
    assert.equal(row?.kind, "PAPER_TRADE");
    assert.equal(JSON.parse(row!.payloadJson).brokerOrderId, `entry-race-${id}`);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { symbol: testSymbol } });
  }
});

test("stale cumulative fill regression (4 -> 2) preserves confirmed fills across protective, entry, and manual orders and submits only remaining 6 shares", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryOrderId = `entry-mono-${id}`;
  const exitOrderId = `exit-mono-${id}`;
  const broker = getBrokerConnector("ALPACA");

  let entry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", isCanceled: false, fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", fees: 0.4, role: "take_profit" },
    ],
  };
  let manualExit: BrokerOrderResponse = { ...order(exitOrderId, "PARTIALLY_FILLED", 3, 108), qty: 6, fees: 0.3 };
  const closeQtys: number[] = [];

  t.mock.method(broker, "submitOrder", async () => order(entryOrderId, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async (oid: string) => {
    if (oid === entryOrderId) return entry;
    if (oid === exitOrderId) return manualExit;
    return null;
  });
  t.mock.method(broker, "cancelOrder", async () => true);
  t.mock.method(broker, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number) => {
    closeQtys.push(qty);
    return manualExit;
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    // 1. Confirm 4 filled protective shares @ 115
    const first = await syncBrokerTrade(id);
    assert.ok(first && !("recordType" in first));
    assert.equal(first.brokerCumulativeExitQty, 4);
    assert.equal(first.brokerRemainingQty, 6);

    // 2. Stale non-terminal snapshot regresses protective order 4 -> 2 AND entry 10 -> 6:
    // MUST preserve 4 confirmed protective shares and 10 confirmed entry shares!
    entry = {
      ...order(entryOrderId, "PARTIALLY_FILLED", 6, 99),
      legs: [
        { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 2, status: "PARTIALLY_FILLED", isCanceled: false, fillPrice: 112, filledAt: "2026-01-01T00:01:30.000Z", fees: 0.1, role: "take_profit" },
      ],
    };
    const afterStale = await syncBrokerTrade(id);
    assert.ok(afterStale && !("recordType" in afterStale));
    assert.equal(afterStale.brokerFilledQty, 10);
    assert.equal(afterStale.entryPrice, 100);
    assert.equal(afterStale.brokerCumulativeExitQty, 4);
    assert.equal(afterStale.brokerRemainingQty, 6);
    assert.equal(afterStale.brokerExitFills?.[`tp-${id}`]?.avgFillPrice, 115);
    assert.equal(afterStale.brokerExitFills?.[`tp-${id}`]?.fees, 0.4);

    // 3. Protective leg cancels with 4 confirmed shares -> manual close MUST submit 6 (never 8!)
    entry = {
      ...order(entryOrderId, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", isCanceled: true, fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", fees: 0.4, role: "take_profit" },
      ],
    };
    const closing = await closeBrokerTrade(id, "Win");
    assert.ok(closing && !("recordType" in closing));
    assert.deepEqual(closeQtys, [6]);
    assert.equal(closing.brokerCumulativeExitQty, 7); // 4 protective + 3 manual

    // 4. Stale manual exit response regresses 3 -> 1: MUST preserve 3 manual shares (total 7)
    manualExit = { ...order(exitOrderId, "PARTIALLY_FILLED", 1, 107), qty: 6, fees: 0.1 };
    const afterStaleManual = await syncBrokerTrade(id);
    assert.ok(afterStaleManual && !("recordType" in afterStaleManual));
    assert.equal(afterStaleManual.brokerExitFilledQty, 3);
    assert.equal(afterStaleManual.brokerCumulativeExitQty, 7);
    assert.equal(afterStaleManual.brokerRemainingQty, 3);

    // 5. Contradictory TERMINAL regression on manual exit (3 -> terminal 1) flags reconciliation required
    manualExit = { ...order(exitOrderId, "PARTIALLY_FILLED", 1, 107), qty: 6, isCanceled: true, rawStatus: "canceled" };
    const flagged = await syncBrokerTrade(id);
    assert.ok(flagged && !("recordType" in flagged));
    assert.equal(flagged.brokerReconciliationRequired, true);
    assert.match(flagged.brokerReconciliationReason || "", /Contradictory terminal fill quantity/);
    assert.equal(flagged.brokerCumulativeExitQty, 7);
    await assert.rejects(closeBrokerTrade(id, "Win"), /manual reconciliation/i);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("concurrent out-of-order syncs cannot regress persisted cumulative fill state", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryOrderId = `entry-ooo-${id}`;
  const broker = getBrokerConnector("ALPACA");

  let callNum = 0;
  t.mock.method(broker, "submitOrder", async () => order(entryOrderId, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async () => {
    callNum += 1;
    if (callNum === 1) {
      // First sync starts earlier with stale snapshot (2 shares) and finishes AFTER second sync!
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        ...order(entryOrderId, "FILLED", 10, 100),
        legs: [
          { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 2, status: "PARTIALLY_FILLED", fillPrice: 114, filledAt: "2026-01-01T00:01:00.000Z", role: "take_profit" },
        ],
      };
    }
    return {
      ...order(entryOrderId, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-${id}`, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    const results = await Promise.allSettled([syncBrokerTrade(id), syncBrokerTrade(id)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const persisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
    assert.equal(persisted.brokerCumulativeExitQty, 4);
    assert.equal(persisted.brokerRemainingQty, 6);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("omitted legs, empty legs, failed cancellation with incomplete snapshot, and unresolved lookups block conflicting exits on Alpaca and Coinbase until authoritative confirmation", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();

  // Part A: Alpaca — failed cancel + omitted legs + empty legs + unresolved individual lookup -> blocked; authoritative cancel -> succeeds
  const alpId = randomUUID();
  const alpEntryId = `entry-omit-${alpId}`;
  const alpLegId = `tp-omit-${alpId}`;
  const alpExitId = `exit-omit-${alpId}`;
  const alpaca = getBrokerConnector("ALPACA");

  let parentSnapshot: BrokerOrderResponse = {
    ...order(alpEntryId, "FILLED", 10, 100),
    legs: [
      { orderId: alpLegId, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
    ],
  };
  let childLookupResult: BrokerOrderResponse | null | "throw" = null;
  let cancelReturns = false;

  t.mock.method(alpaca, "submitOrder", async () => parentSnapshot);
  t.mock.method(alpaca, "getOrder", async (oid: string) => {
    if (oid === alpEntryId) return parentSnapshot;
    if (oid === alpLegId) {
      if (childLookupResult === "throw") throw new Error("lookup timeout");
      return childLookupResult;
    }
    if (oid === alpExitId) return order(alpExitId, "FILLED", 10, 107);
    return null;
  });
  t.mock.method(alpaca, "cancelOrder", async () => cancelReturns);
  const alpClose = t.mock.method(alpaca, "closePosition", async () => order(alpExitId, "FILLED", 10, 107));

  try {
    await seedWatchlist(alpId);
    await executeBrokerTrade(alpId, { quantity: 10 });

    // 1. Failed cancellation + next snapshot OMITS legs + individual lookup returns null (unresolved)
    cancelReturns = false;
    parentSnapshot = order(alpEntryId, "FILLED", 10, 100); // legs omitted (undefined)
    childLookupResult = null;
    await assert.rejects(closeBrokerTrade(alpId, "Win"), /Could not (?:cancel active|verify cancellation of) protective broker order/);
    assert.equal(alpClose.mock.callCount(), 0);

    // 2. Empty legs: [] + individual lookup throws -> still blocked
    parentSnapshot = { ...order(alpEntryId, "FILLED", 10, 100), legs: [] };
    childLookupResult = "throw";
    await assert.rejects(closeBrokerTrade(alpId, "Win"), /Could not (?:cancel active|verify cancellation of) protective broker order/);
    assert.equal(alpClose.mock.callCount(), 0);

    // 3. Cancel acks true, empty legs: [], individual lookup confirms leg is STILL SUBMITTED -> pending, 0 exits!
    cancelReturns = true;
    childLookupResult = { ...order(alpLegId, "SUBMITTED", 0, null), side: "SELL" };
    const pending = await closeBrokerTrade(alpId, "Win");
    assert.ok(pending && !("recordType" in pending));
    assert.equal(alpClose.mock.callCount(), 0);

    // 4. Individual lookup authoritatively confirms CANCELED -> manual close proceeds cleanly!
    childLookupResult = { ...order(alpLegId, "CANCELED", 0, null), side: "SELL", isCanceled: true };
    const ledger = await closeBrokerTrade(alpId, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(alpClose.mock.callCount(), 1);
    assert.equal(ledger.profitLoss, 70);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: alpId } });
  }

  // Part B: Coinbase attached protective order omitted from parent snapshot blocks conflicting close
  const cbId = randomUUID();
  const cbEntryId = `cb-entry-prot-${cbId}`;
  const cbAttachedId = `cb-attached-${cbId}`;
  const coinbase = getBrokerConnector("COINBASE");

  const prevAlert = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = "http://127.0.0.1:9/noop";
  t.after(() => {
    if (prevAlert === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevAlert;
  });

  t.mock.method(coinbase, "getExecutionMode", () => "LIVE" as const);
  t.mock.method(coinbase, "isConfigured", () => true);
  t.mock.method(coinbase, "isSimulated", () => false);
  t.mock.method(coinbase, "submitOrder", async () => ({
    broker: "COINBASE" as const,
    orderId: cbEntryId,
    symbol: "BTC-USD",
    side: "BUY" as const,
    qty: 2,
    filledQty: 2,
    status: "FILLED" as const,
    fillPrice: 100,
    submittedAt: "2026-01-01T00:00:00.000Z",
    filledAt: "2026-01-01T00:00:10.000Z",
    executionMode: "LIVE" as const,
    simulated: false,
    attachedOrderId: cbAttachedId,
    legs: [
      { orderId: cbAttachedId, side: "SELL" as const, qty: 2, filledQty: 0, status: "SUBMITTED" as const, fillPrice: null, filledAt: null, role: "protective" as const },
    ],
  }));
  t.mock.method(coinbase, "getOrder", async (oid: string) => {
    if (oid === cbEntryId) {
      // Parent snapshot omits legs & keeps attachedOrderId
      return {
        broker: "COINBASE" as const,
        orderId: cbEntryId,
        symbol: "BTC-USD",
        side: "BUY" as const,
        qty: 2,
        filledQty: 2,
        status: "FILLED" as const,
        fillPrice: 100,
        submittedAt: "2026-01-01T00:00:00.000Z",
        filledAt: "2026-01-01T00:00:10.000Z",
        executionMode: "LIVE" as const,
        simulated: false,
        attachedOrderId: cbAttachedId,
      };
    }
    return null; // Unresolved attached order lookup
  });
  t.mock.method(coinbase, "cancelOrder", async () => false);
  const cbClose = t.mock.method(coinbase, "closePosition", async () => {
    throw new Error("Coinbase closePosition must NOT be called while attached protective order is unresolved");
  });

  try {
    await seedWatchlist(cbId);
    await executeBrokerTrade(cbId, { broker: "COINBASE", executionMode: "LIVE", quantity: 2 });
    await assert.rejects(closeBrokerTrade(cbId, "Win"), /Could not (?:cancel active|verify cancellation of) protective broker order/);
    assert.equal(cbClose.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: cbId } });
  }
});

test("unconfirmed broker exit and entry fill prices never substitute user exitPrice or startPrice, and finalize once authoritative prices arrive", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const broker = getBrokerConnector("ALPACA");

  // Reproduction A: Confirmed entry $100, protective exit 10/10 filled with fillPrice: null, user supplies exitPrice $123
  const idA = randomUUID();
  const entryIdA = `entry-noprice-exit-${idA}`;
  let entryA: BrokerOrderResponse = {
    ...order(entryIdA, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-${idA}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: null, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
    ],
  };
  t.mock.method(broker, "submitOrder", async () => order(entryIdA, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async () => entryA);
  const closeMockA = t.mock.method(broker, "closePosition", async () => {
    throw new Error("Should not submit another exit when all 10 shares already exited");
  });

  try {
    await seedWatchlist(idA);
    await executeBrokerTrade(idA, { quantity: 10 });

    // User attempts close with fabricated exitPrice $123 -> MUST stay pending in PAPER_TRADE, NO fabricated $230 profit!
    const pendingA = await closeBrokerTrade(idA, "Win", { exitPrice: 123 });
    assert.ok(pendingA && !("recordType" in pendingA));
    assert.equal(closeMockA.mock.callCount(), 0);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idA } }))?.kind, "PAPER_TRADE");

    // Once broker reports authoritative fillPrice $114, sync finalizes accurately ($140 profit)
    entryA = {
      ...order(entryIdA, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-${idA}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 114, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
    const ledgerA = await syncBrokerTrade(idA);
    assert.ok(ledgerA && "recordType" in ledgerA);
    assert.equal(ledgerA.exitPrice, 114);
    assert.equal(ledgerA.profitLoss, 140);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idA } });
  }

  // Reproduction B: Missing broker entry fill price MUST NOT substitute watchlist startPrice ($100)
  const idB = randomUUID();
  const entryIdB = `entry-noprice-entry-${idB}`;
  let entryB: BrokerOrderResponse = {
    ...order(entryIdB, "FILLED", 10, null),
    legs: [
      { orderId: `tp-${idB}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
    ],
  };
  t.mock.method(broker, "submitOrder", async () => order(entryIdB, "FILLED", 10, null));
  t.mock.method(broker, "getOrder", async () => entryB);

  try {
    await seedWatchlist(idB);
    await executeBrokerTrade(idB, { quantity: 10 });

    const pendingB = await syncBrokerTrade(idB);
    assert.ok(pendingB && !("recordType" in pendingB));
    assert.equal(pendingB.entryPrice, null);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idB } }))?.kind, "PAPER_TRADE");

    // Direct closeBrokerTrade also keeps it pending without fabricating startPrice
    const stillPendingB = await closeBrokerTrade(idB, "Win", { exitPrice: 115 });
    assert.ok(stillPendingB && !("recordType" in stillPendingB));
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idB } }))?.kind, "PAPER_TRADE");

    // Once broker reports authoritative entry fillPrice $102, sync finalizes with $130 profit (NOT $150 from startPrice $100!)
    entryB = {
      ...order(entryIdB, "FILLED", 10, 102),
      legs: [
        { orderId: `tp-${idB}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
    const ledgerB = await syncBrokerTrade(idB);
    assert.ok(ledgerB && "recordType" in ledgerB);
    assert.equal(ledgerB.entryPrice, 102);
    assert.equal(ledgerB.riskRewardMetrics?.entryPrice, 102);
    assert.equal(ledgerB.exitPrice, 115);
    assert.equal(ledgerB.profitLoss, 130);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idB } });
  }

  // Reproduction C: Increasing cumulative fills (4 @ $110 -> 10 @ null) MUST NOT reuse stale $110 partial average
  const idC = randomUUID();
  const entryIdC = `entry-inc-noprice-${idC}`;
  let entryC: BrokerOrderResponse = {
    ...order(entryIdC, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-${idC}`, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", fillPrice: 110, filledAt: "2026-01-01T00:01:00.000Z", role: "take_profit" },
    ],
  };
  t.mock.method(broker, "submitOrder", async () => order(entryIdC, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async () => entryC);

  try {
    await seedWatchlist(idC);
    await executeBrokerTrade(idC, { quantity: 10 });

    const partialC = await syncBrokerTrade(idC);
    assert.ok(partialC && !("recordType" in partialC));
    assert.equal(partialC.brokerExitFills?.[`tp-${idC}`]?.avgFillPrice, 110);

    // Cumulative fill grows to 10/10, but updated average price is not yet populated (null):
    // MUST clear avgFillPrice and stay pending (NOT finalize at stale $110!)
    entryC = {
      ...order(entryIdC, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-${idC}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: null, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
    const pendingC = await syncBrokerTrade(idC);
    assert.ok(pendingC && !("recordType" in pendingC));
    assert.equal(pendingC.brokerExitFills?.[`tp-${idC}`]?.avgFillPrice, null);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idC } }))?.kind, "PAPER_TRADE");

    // Authoritative final average price $114 arrives -> finalizes cleanly at $140 profit
    entryC = {
      ...order(entryIdC, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-${idC}`, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 114, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
    const ledgerC = await syncBrokerTrade(idC);
    assert.ok(ledgerC && "recordType" in ledgerC);
    assert.equal(ledgerC.exitPrice, 114);
    assert.equal(ledgerC.profitLoss, 140);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idC } });
  }

  // Verify ordinary non-broker paper trades still finalize cleanly with user/simulated exitPrice
  const paperId = randomUUID();
  try {
    await seedWatchlist(paperId);
    const opened = await openPaperTradeEntry(paperId, { quantity: 5, entryPrice: 100 });
    assert.ok(opened && !("rejected" in opened), "Expected paper trade approval");
    const paperLedger = await closeTradeEntry(paperId, "Win", { exitPrice: 110 });
    assert.ok(paperLedger);
    assert.equal(paperLedger.recordType, "Closed Trade");
    assert.equal(paperLedger.profitLoss, 50);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: paperId } });
  }
});

test("excessive cumulative exit fills (protective + protective and mixed manual + protective) trigger reconciliation alert, block exits, deduplicate duplicate events, and permit fractional rounding tolerance", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const broker = getBrokerConnector("ALPACA");

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      alerts.push(body);
      res.writeHead(204);
      res.end();
    });
  });
  alertServer.listen(0, "127.0.0.1");
  t.after(() => alertServer.close());
  await once(alertServer, "listening");
  const addr = alertServer.address();
  assert.ok(addr && typeof addr === "object");

  const prevWebhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = `http://127.0.0.1:${addr.port}/reconcile`;
  t.after(() => {
    if (prevWebhook === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevWebhook;
  });

  // 1. Protective A (6) + Protective B (6) = 12 > 10 entry -> reconciliation required, alert sent, NOT finalized to ledger
  const overId = randomUUID();
  const overEntryId = `entry-over-${overId}`;
  let overEntry: BrokerOrderResponse = {
    ...order(overEntryId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-a-${overId}`, side: "SELL", qty: 6, filledQty: 6, status: "FILLED", fillPrice: 112, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
    ],
  };
  t.mock.method(broker, "submitOrder", async () => order(overEntryId, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async () => overEntry);
  const closeSpy = t.mock.method(broker, "closePosition", async () => {
    throw new Error("Manual close must NOT run while overfill reconciliation is required");
  });

  try {
    await seedWatchlist(overId);
    await executeBrokerTrade(overId, { quantity: 10 });

    // Duplicate sync of same protective order A (6 shares) MUST remain deduplicated at 6 (NOT 12)
    await syncBrokerTrade(overId);
    const deduped = await syncBrokerTrade(overId);
    assert.ok(deduped && !("recordType" in deduped));
    assert.equal(deduped.brokerCumulativeExitQty, 6);
    assert.equal(deduped.brokerReconciliationRequired, undefined);

    // Second distinct protective order B reports 6 shares -> 12 total vs 10 entry -> OVERFILL DETECTED
    overEntry = {
      ...order(overEntryId, "FILLED", 10, 100),
      legs: [
        { orderId: `tp-a-${overId}`, side: "SELL", qty: 6, filledQty: 6, status: "FILLED", fillPrice: 112, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
        { orderId: `tp-b-${overId}`, side: "SELL", qty: 6, filledQty: 6, status: "FILLED", fillPrice: 114, filledAt: "2026-01-01T00:03:00.000Z", role: "take_profit" },
      ],
    };
    const overfilled = await syncBrokerTrade(overId);
    assert.ok(overfilled && !("recordType" in overfilled));
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: overId } }))?.kind, "PAPER_TRADE");
    assert.equal(overfilled.brokerReconciliationRequired, true);
    assert.equal(overfilled.brokerOverfillQty, 2);
    assert.equal(overfilled.brokerCumulativeExitQty, 12);
    assert.ok(overfilled.brokerExitFills?.[`tp-a-${overId}`]);
    assert.ok(overfilled.brokerExitFills?.[`tp-b-${overId}`]);
    assert.ok(alerts.some((msg) => msg.includes(overId) && msg.includes("Excessive cumulative exit fills")));

    // Manual close MUST be blocked until reconciled
    await assert.rejects(closeBrokerTrade(overId, "Win"), /manual reconciliation/i);
    assert.equal(closeSpy.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: overId } });
  }

  // 2. Mixed protective (6) + manual exit (5) = 11 > 10 entry -> reconciliation required, NOT closed to ledger
  const mixId = randomUUID();
  const mixEntryId = `entry-mix-over-${mixId}`;
  const mixExitId = `exit-mix-over-${mixId}`;
  let mixEntry: BrokerOrderResponse = {
    ...order(mixEntryId, "FILLED", 10, 100),
    legs: [
      { orderId: `tp-mix-${mixId}`, side: "SELL", qty: 6, filledQty: 6, status: "FILLED", fillPrice: 110, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
    ],
  };
  t.mock.method(broker, "submitOrder", async () => order(mixEntryId, "FILLED", 10, 100));
  t.mock.method(broker, "getOrder", async () => mixEntry);
  t.mock.method(broker, "closePosition", async () => ({ ...order(mixExitId, "FILLED", 5, 108), qty: 5 }));

  try {
    await seedWatchlist(mixId);
    await executeBrokerTrade(mixId, { quantity: 10 });
    const result = await closeBrokerTrade(mixId, "Win");
    assert.ok(result && !("recordType" in result));
    assert.equal(result.brokerReconciliationRequired, true);
    assert.equal(result.brokerOverfillQty, 1);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: mixId } }))?.kind, "PAPER_TRADE");
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: mixId } });
  }

  // 3. Legitimate fractional rounding within tolerance (0.33333334 + 0.33333333 + 0.33333334 = 1.00000001 vs 1) finalizes cleanly
  const fracId = randomUUID();
  const fracEntryId = `entry-frac-${fracId}`;
  const fracEntry: BrokerOrderResponse = {
    ...order(fracEntryId, "FILLED", 1, 100),
    qty: 1,
    legs: [
      { orderId: `f1-${fracId}`, side: "SELL", qty: 0.33333334, filledQty: 0.33333334, status: "FILLED", fillPrice: 110, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      { orderId: `f2-${fracId}`, side: "SELL", qty: 0.33333333, filledQty: 0.33333333, status: "FILLED", fillPrice: 110, filledAt: "2026-01-01T00:03:00.000Z", role: "take_profit" },
      { orderId: `f3-${fracId}`, side: "SELL", qty: 0.33333334, filledQty: 0.33333334, status: "FILLED", fillPrice: 110, filledAt: "2026-01-01T00:04:00.000Z", role: "take_profit" },
    ],
  };
  t.mock.method(broker, "submitOrder", async () => ({ ...order(fracEntryId, "FILLED", 1, 100), qty: 1 }));
  t.mock.method(broker, "getOrder", async () => fracEntry);

  try {
    await seedWatchlist(fracId);
    await executeBrokerTrade(fracId, { quantity: 1 });
    const ledger = await syncBrokerTrade(fracId);
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.recordType, "Closed Trade");
    assert.equal(Number((ledger.profitLoss ?? 0).toFixed(4)), 10);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: fracId } });
  }
});

test("delayed zero-fill entry rejection and expiration archive without trade outcome, survive repeated syncs, and stay inactive in automation; partial-fill rejection preserves filled shares", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const broker = getBrokerConnector("ALPACA");

  // 1. Delayed REJECTED entry (SUBMITTED -> REJECTED with 0 fills)
  const rejId = randomUUID();
  const rejOrderId = `entry-delayed-rej-${rejId}`;
  const rejSymbol = `REJ${rejId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
  let rejOrder: BrokerOrderResponse = order(rejOrderId, "SUBMITTED", 0, null);
  t.mock.method(broker, "submitOrder", async () => rejOrder);
  t.mock.method(broker, "getOrder", async () => rejOrder);

  try {
    await seedWatchlist(rejId, rejSymbol);
    const placed = await executeBrokerTrade(rejId, { quantity: 10 });
    assert.ok(placed && "order" in placed);
    assert.equal(placed.entry.brokerStatus, "SUBMITTED");

    // Subsequent sync receives delayed REJECTED status with 0 fills
    rejOrder = {
      ...order(rejOrderId, "REJECTED", 0, null),
      isRejected: true,
      rawStatus: "rejected",
      rejectionReason: "INSUFFICIENT_BUYING_POWER",
    };
    const archived = await syncBrokerTrade(rejId);
    assert.ok(archived && "recordType" in archived);
    assert.equal(archived.recordType, "Rejected Order");
    assert.equal(archived.brokerStatus, "REJECTED");
    assert.equal(archived.brokerOrderId, rejOrderId);
    assert.equal(archived.brokerRejectionReason, "INSUFFICIENT_BUYING_POWER");
    assert.equal(archived.outcome, undefined);
    assert.equal(archived.profitLoss, null);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: rejId } }))?.kind, "LEDGER");

    // Repeated terminal sync is idempotent and returns archived ledger entry
    const repeated = await syncBrokerTrade(rejId);
    assert.ok(repeated && "recordType" in repeated);
    assert.equal(repeated.recordType, "Rejected Order");
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: rejId } });
  }

  // 2. Delayed EXPIRED entry processed during runTriggerAutomation archives and never marks/closes
  const expId = randomUUID();
  const expOrderId = `entry-exp-${expId}`;
  const expSymbol = `EXP${expId.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
  let expOrder: BrokerOrderResponse = order(expOrderId, "SUBMITTED", 0, null);
  t.mock.method(broker, "submitOrder", async () => expOrder);
  t.mock.method(broker, "getOrder", async () => expOrder);

  try {
    await seedWatchlist(expId, expSymbol);
    await executeBrokerTrade(expId, { quantity: 10 });
    expOrder = { ...order(expOrderId, "CANCELED", 0, null), isCanceled: true, rawStatus: "expired" };
    const autoResult = await runTriggerAutomation();
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: expId } }))?.kind, "LEDGER");
    assert.equal(
      autoResult.actions.filter((a) => a.entryId === expId).length,
      0
    );
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: expId } });
  }

  // 3. Immediate zero-fill rejection rolls back watchlist setup cleanly
  const immId = randomUUID();
  t.mock.method(broker, "submitOrder", async () => ({
    ...order(`imm-rej-${immId}`, "REJECTED", 0, null),
    isRejected: true,
    rejectionReason: "SHORT_NOT_ALLOWED",
  }));
  try {
    await seedWatchlist(immId);
    await assert.rejects(executeBrokerTrade(immId, { quantity: 10 }), BrokerRejectionError);
    const row = await db.tradeLifecycleEntry.findUnique({ where: { id: immId } });
    assert.equal(row?.kind, "WATCHLIST");
    assert.equal(row?.status, "Watching");
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: immId } });
  }

  // 4. Partial-fill rejection (4 of 10 shares filled, remainder rejected) preserves 4-share exposure & closes only 4
  const partRejId = randomUUID();
  const partRejEntryId = `entry-part-rej-${partRejId}`;
  const partRejExitId = `exit-part-rej-${partRejId}`;
  let partRejOrder: BrokerOrderResponse = order(partRejEntryId, "SUBMITTED", 0, null);
  const closeQtys: number[] = [];
  t.mock.method(broker, "submitOrder", async () => partRejOrder);
  t.mock.method(broker, "getOrder", async (oid: string) =>
    oid === partRejEntryId ? partRejOrder : { ...order(partRejExitId, "FILLED", 4, 110), qty: 4 }
  );
  const cancelSpy = t.mock.method(broker, "cancelOrder", async () => true);
  t.mock.method(broker, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number) => {
    closeQtys.push(qty);
    return { ...order(partRejExitId, "FILLED", qty, 110), qty };
  });

  try {
    await seedWatchlist(partRejId);
    await executeBrokerTrade(partRejId, { quantity: 10 });

    partRejOrder = {
      ...order(partRejEntryId, "PARTIALLY_FILLED", 4, 100),
      isRejected: true,
      rawStatus: "rejected",
      rejectionReason: "REMAINDER_REJECTED",
    };
    const synced = await syncBrokerTrade(partRejId);
    assert.ok(synced && !("recordType" in synced));
    assert.equal(synced.brokerStatus, "PARTIALLY_FILLED");
    assert.equal(synced.brokerEntryOrderRejected, true);
    assert.equal(synced.quantity, 4);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: partRejId } }))?.kind, "PAPER_TRADE");

    // Closing must NOT try to cancel the already-rejected entry and must close ONLY 4 filled shares
    const ledger = await closeBrokerTrade(partRejId, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(cancelSpy.mock.callCount(), 0);
    assert.deepEqual(closeQtys, [4]);
    assert.equal(ledger.quantity, 4);
    assert.equal(ledger.profitLoss, 40);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: partRejId } });
  }
});

test("unresolved sibling protective orders block premature ledger finalization, detect late sibling overfills with alert, and finalize exactly once on authoritative cancellation", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const broker = getBrokerConnector("ALPACA");

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      alerts.push(body);
      res.writeHead(204);
      res.end();
    });
  });
  alertServer.listen(0, "127.0.0.1");
  t.after(() => alertServer.close());
  await once(alertServer, "listening");
  const addr = alertServer.address();
  assert.ok(addr && typeof addr === "object");

  const prevWebhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = `http://127.0.0.1:${addr.port}/reconcile`;
  t.after(() => {
    if (prevWebhook === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevWebhook;
  });

  // Scenario 1: TP fills 10 @ $115 while SL is omitted & lookup returns null -> stays open -> late SL fill triggers 20 vs 10 overfill alert!
  const idOver = randomUUID();
  const entryIdOver = `entry-sib-over-${idOver}`;
  const tpOver = `tp-sib-over-${idOver}`;
  const slOver = `sl-sib-over-${idOver}`;
  let parentOver: BrokerOrderResponse = {
    ...order(entryIdOver, "FILLED", 10, 100),
    legs: [
      { orderId: tpOver, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
      { orderId: slOver, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "stop_loss" },
    ],
  };
  let slLookupOver: BrokerOrderResponse | null = null;

  t.mock.method(broker, "submitOrder", async () => parentOver);
  t.mock.method(broker, "getOrder", async (oid: string) => {
    if (oid === entryIdOver) return parentOver;
    if (oid === slOver) return slLookupOver;
    return null;
  });
  t.mock.method(broker, "cancelOrder", async () => false);
  const closeSpyOver = t.mock.method(broker, "closePosition", async () => {
    throw new Error("Manual close must NOT submit while sibling protective order is unresolved");
  });

  try {
    await seedWatchlist(idOver);
    await executeBrokerTrade(idOver, { quantity: 10 });

    // TP fills all 10 shares @ $115, SL omitted from parent response and individual lookup returns null
    parentOver = {
      ...order(entryIdOver, "FILLED", 10, 100),
      legs: [
        { orderId: tpOver, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
    slLookupOver = null;

    // Repeated sync MUST keep trade in PAPER_TRADE (NOT finalized to LEDGER!) and preserve TP fill evidence
    for (let i = 0; i < 2; i += 1) {
      const pending = await syncBrokerTrade(idOver);
      assert.ok(pending && !("recordType" in pending), "Must NOT finalize while sibling SL is unresolved");
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idOver } }))?.kind, "PAPER_TRADE");
      assert.equal(pending.brokerCumulativeExitQty, 10);
      assert.deepEqual(pending.brokerChildOrderIds, [slOver]);
      assert.deepEqual(pending.brokerUnresolvedChildOrderIds, [slOver]);
    }

    // Manual close attempt must refuse while SL is unresolved and submit 0 manual exits
    await assert.rejects(closeBrokerTrade(idOver, "Win"), /protective broker order/);
    assert.equal(closeSpyOver.mock.callCount(), 0);

    // Late broker response reveals SL ALSO filled 10 shares @ $95 -> overfill (20 vs 10) detected & alerted!
    slLookupOver = { ...order(slOver, "FILLED", 10, 95), side: "SELL" };
    const overfilled = await syncBrokerTrade(idOver);
    assert.ok(overfilled && !("recordType" in overfilled));
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idOver } }))?.kind, "PAPER_TRADE");
    assert.equal(overfilled.brokerReconciliationRequired, true);
    assert.equal(overfilled.brokerOverfillQty, 10);
    assert.equal(overfilled.brokerCumulativeExitQty, 20);
    assert.ok(overfilled.brokerExitFills?.[tpOver]);
    assert.ok(overfilled.brokerExitFills?.[slOver]);
    assert.ok(alerts.some((msg) => msg.includes(idOver) && msg.includes("Excessive cumulative exit fills")));
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idOver } });
  }

  // Scenario 2: Same setup, then SL is authoritatively confirmed CANCELED (0 fills) -> finalizes exactly once with $150 profit!
  const idClean = randomUUID();
  const entryIdClean = `entry-sib-clean-${idClean}`;
  const tpClean = `tp-sib-clean-${idClean}`;
  const slClean = `sl-sib-clean-${idClean}`;
  let parentClean: BrokerOrderResponse = {
    ...order(entryIdClean, "FILLED", 10, 100),
    legs: [
      { orderId: tpClean, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
      { orderId: slClean, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "stop_loss" },
    ],
  };
  let slLookupClean: BrokerOrderResponse | null = null;

  t.mock.method(broker, "submitOrder", async () => parentClean);
  t.mock.method(broker, "getOrder", async (oid: string) => {
    if (oid === entryIdClean) return parentClean;
    if (oid === slClean) return slLookupClean;
    return null;
  });

  try {
    await seedWatchlist(idClean);
    await executeBrokerTrade(idClean, { quantity: 10 });

    parentClean = {
      ...order(entryIdClean, "FILLED", 10, 100),
      legs: [
        { orderId: tpClean, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
    const stillOpen = await syncBrokerTrade(idClean);
    assert.ok(stillOpen && !("recordType" in stillOpen));
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idClean } }))?.kind, "PAPER_TRADE");

    // Authoritative terminal CANCELED (0 fills) arrives for SL -> finalizes exactly once
    slLookupClean = { ...order(slClean, "CANCELED", 0, null), side: "SELL", isCanceled: true };
    const ledger = await syncBrokerTrade(idClean);
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.recordType, "Closed Trade");
    assert.equal(ledger.exitPrice, 115);
    assert.equal(ledger.profitLoss, 150);
    assert.equal(ledger.brokerExitOrderId, tpClean);

    // Subsequent sync returns the exact same ledger entry idempotently
    const again = await syncBrokerTrade(idClean);
    assert.ok(again && "recordType" in again);
    assert.equal(again.ledgerId, ledger.ledgerId);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idClean } });
  }
});

test("outstanding and ambiguous manual exits prevent premature finalization when protective TP fills until manual exit is confirmed terminal", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const id = randomUUID();
  const entryId = `entry-ambig-tp-${id}`;
  const tpId = `tp-ambig-${id}`;
  const manualExitId = `exit-ambig-${id}`;
  const broker = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;

  let parent: BrokerOrderResponse = order(entryId, "FILLED", 10, 100);
  let manualExitClientId = "";
  let recoveredManualExit: BrokerOrderResponse | null = null;
  let manualExitOrder: BrokerOrderResponse = order(manualExitId, "SUBMITTED", 0, null);

  t.mock.method(broker, "submitOrder", async () => parent);
  t.mock.method(broker, "closePosition", async (_s: string, _side: "BUY" | "SELL", _q: number, _ref?: number, opts?: { clientOrderId?: string }) => {
    manualExitClientId = opts?.clientOrderId || "";
    throw new Error("socket timeout after close submission");
  });
  t.mock.method(broker, "getOrderByClientOrderId", async (cid: string) =>
    cid === manualExitClientId ? recoveredManualExit : null
  );
  t.mock.method(broker, "getOrder", async (oid: string) => {
    if (oid === entryId) return parent;
    if (oid === manualExitId) return manualExitOrder;
    return null;
  });

  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });

    // Manual exit times out -> row stays locked in Closing with uncertain brokerExitClientOrderId
    await assert.rejects(closeBrokerTrade(id, "Win"), /uncertain|Reconcile/i);
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

    // Protective TP fills all 10 shares @ $115 while manual exit is STILL ambiguous (lookup returns null)
    parent = {
      ...order(entryId, "FILLED", 10, 100),
      legs: [
        { orderId: tpId, side: "SELL", qty: 10, filledQty: 10, status: "FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
      ],
    };
    const pendingAmbig = await syncBrokerTrade(id);
    assert.ok(pendingAmbig && !("recordType" in pendingAmbig), "Must NOT finalize while ambiguous manual exit is unresolved");
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "PAPER_TRADE");

    // Manual exit is recovered as SUBMITTED (still active at broker) -> STILL must NOT finalize!
    recoveredManualExit = { ...order(manualExitId, "SUBMITTED", 0, null), clientOrderId: manualExitClientId };
    const pendingActive = await syncBrokerTrade(id);
    assert.ok(pendingActive && !("recordType" in pendingActive), "Must NOT finalize while manual exit order is still SUBMITTED");
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "PAPER_TRADE");

    // Manual exit is confirmed CANCELED (0 fills) -> now safe to finalize with TP fill ($150 profit)!
    manualExitOrder = { ...order(manualExitId, "CANCELED", 0, null), isCanceled: true };
    const ledger = await syncBrokerTrade(id);
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.recordType, "Closed Trade");
    assert.equal(ledger.exitPrice, 115);
    assert.equal(ledger.profitLoss, 150);
    assert.equal(ledger.brokerExitOrderId, tpId);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("terminal zero-fill contradictions on nested protective legs, individual child lookups, and Coinbase attached orders flag reconciliation, emit alerts, block exits, and allow legitimate zero-fill cancellations", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA");

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      alerts.push(body);
      res.writeHead(204);
      res.end();
    });
  });
  alertServer.listen(0, "127.0.0.1");
  t.after(() => alertServer.close());
  await once(alertServer, "listening");
  const addr = alertServer.address();
  assert.ok(addr && typeof addr === "object");

  const prevWebhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = `http://127.0.0.1:${addr.port}/reconcile`;
  t.after(() => {
    if (prevWebhook === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevWebhook;
  });

  // Scenario 1 (Exact Codex reproduction): Nested protective leg confirms 4 fills -> later terminal CANCELED with 0 fills
  const idNested = randomUUID();
  const entryNestedId = `entry-zfill-nest-${idNested}`;
  const tpNestedId = `tp-zfill-nest-${idNested}`;
  const symNested = `ZFN${idNested.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
  let nestedParent: BrokerOrderResponse = {
    ...order(entryNestedId, "FILLED", 10, 100),
    legs: [
      { orderId: tpNestedId, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
    ],
  };
  t.mock.method(alpaca, "submitOrder", async () => nestedParent);
  t.mock.method(alpaca, "getOrder", async () => nestedParent);
  const nestedCloseSpy = t.mock.method(alpaca, "closePosition", async () => {
    throw new Error("Manual close must NOT submit after terminal zero-fill contradiction");
  });

  try {
    await seedWatchlist(idNested, symNested);
    await executeBrokerTrade(idNested, { quantity: 10 });
    const confirmed = await syncBrokerTrade(idNested);
    assert.ok(confirmed && !("recordType" in confirmed));
    assert.equal(confirmed.brokerCumulativeExitQty, 4);

    // Subsequent nested leg snapshot reports terminal CANCELED with 0 cumulative fills
    nestedParent = {
      ...order(entryNestedId, "FILLED", 10, 100),
      legs: [
        { orderId: tpNestedId, side: "SELL", qty: 10, filledQty: 0, status: "CANCELED", isCanceled: true, rawStatus: "canceled", fillPrice: null, filledAt: null, role: "take_profit" },
      ],
    };
    const flagged = await syncBrokerTrade(idNested);
    assert.ok(flagged && !("recordType" in flagged));
    assert.equal(flagged.brokerCumulativeExitQty, 4, "Previously confirmed 4 shares MUST be preserved");
    assert.equal(flagged.brokerExitFills?.[tpNestedId]?.filledQty, 4);
    assert.equal(flagged.brokerReconciliationRequired, true);
    assert.match(flagged.brokerReconciliationReason || "", /Contradictory terminal fill quantity.*reported terminal 0/);
    assert.ok(alerts.some((msg) => msg.includes(idNested) && msg.includes("terminal 0")));

    // Manual close MUST be blocked (no 6-share exit submitted)
    await assert.rejects(closeBrokerTrade(idNested, "Win"), /manual reconciliation/i);
    assert.equal(nestedCloseSpy.mock.callCount(), 0);

    // Automation MUST skip the flagged trade without closing or marking
    const autoRes = await runTriggerAutomation();
    assert.equal(autoRes.actions.filter((a) => a.entryId === idNested).length, 0);
    assert.equal(nestedCloseSpy.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idNested } });
  }

  // Scenario 2: Individual child-order lookup returns terminal CANCELED with 0 fills after 4 confirmed shares
  const idIndiv = randomUUID();
  const entryIndivId = `entry-zfill-ind-${idIndiv}`;
  const tpIndivId = `tp-zfill-ind-${idIndiv}`;
  let indivParent: BrokerOrderResponse = {
    ...order(entryIndivId, "FILLED", 10, 100),
    legs: [
      { orderId: tpIndivId, side: "SELL", qty: 10, filledQty: 4, status: "PARTIALLY_FILLED", fillPrice: 115, filledAt: "2026-01-01T00:02:00.000Z", role: "take_profit" },
    ],
  };
  let indivChildLookup: BrokerOrderResponse | null = null;
  t.mock.method(alpaca, "submitOrder", async () => indivParent);
  t.mock.method(alpaca, "getOrder", async (oid: string) => {
    if (oid === entryIndivId) return indivParent;
    if (oid === tpIndivId) return indivChildLookup;
    return null;
  });
  const indivCloseSpy = t.mock.method(alpaca, "closePosition", async () => {
    throw new Error("Manual close must NOT submit after individual lookup zero-fill contradiction");
  });

  try {
    await seedWatchlist(idIndiv);
    await executeBrokerTrade(idIndiv, { quantity: 10 });
    await syncBrokerTrade(idIndiv);

    // Parent snapshot omits legs; individual lookup returns terminal CANCELED with 0 fills
    indivParent = order(entryIndivId, "FILLED", 10, 100);
    indivChildLookup = { ...order(tpIndivId, "CANCELED", 0, null), side: "SELL", isCanceled: true };

    const flagged = await syncBrokerTrade(idIndiv);
    assert.ok(flagged && !("recordType" in flagged));
    assert.equal(flagged.brokerCumulativeExitQty, 4);
    assert.equal(flagged.brokerReconciliationRequired, true);
    assert.match(flagged.brokerReconciliationReason || "", /reported terminal 0/);
    assert.ok(alerts.some((msg) => msg.includes(idIndiv) && msg.includes("terminal 0")));

    await assert.rejects(closeBrokerTrade(idIndiv, "Win"), /manual reconciliation/i);
    assert.equal(indivCloseSpy.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idIndiv } });
  }

  // Scenario 3: Coinbase attached protective order confirms 0.4 fill -> later terminal CANCELLED with 0 fills
  const idCb = randomUUID();
  const cbEntryId = `cb-entry-zfill-${idCb}`;
  const cbAttachedId = `cb-att-zfill-${idCb}`;
  const coinbase = getBrokerConnector("COINBASE");

  t.mock.method(coinbase, "getExecutionMode", () => "LIVE" as const);
  t.mock.method(coinbase, "isConfigured", () => true);
  t.mock.method(coinbase, "isSimulated", () => false);

  let cbParent: BrokerOrderResponse = {
    broker: "COINBASE",
    orderId: cbEntryId,
    symbol: "BTC-USD",
    side: "BUY",
    qty: 1,
    filledQty: 1,
    status: "FILLED",
    fillPrice: 100,
    submittedAt: "2026-01-01T00:00:00.000Z",
    filledAt: "2026-01-01T00:00:10.000Z",
    executionMode: "LIVE",
    simulated: false,
    attachedOrderId: cbAttachedId,
    legs: [
      { orderId: cbAttachedId, side: "SELL", qty: 1, filledQty: 0.4, status: "PARTIALLY_FILLED", fillPrice: 112, filledAt: "2026-01-01T00:01:00.000Z", role: "protective" },
    ],
  };
  t.mock.method(coinbase, "submitOrder", async () => cbParent);
  t.mock.method(coinbase, "getOrder", async () => cbParent);
  const cbCloseSpy = t.mock.method(coinbase, "closePosition", async () => {
    throw new Error("Coinbase closePosition must NOT submit after zero-fill contradiction");
  });

  try {
    await seedWatchlist(idCb);
    await executeBrokerTrade(idCb, { broker: "COINBASE", executionMode: "LIVE", quantity: 1 });
    const confirmedCb = await syncBrokerTrade(idCb);
    assert.ok(confirmedCb && !("recordType" in confirmedCb));
    assert.equal(confirmedCb.brokerCumulativeExitQty, 0.4);

    cbParent = {
      ...cbParent,
      legs: [
        { orderId: cbAttachedId, side: "SELL", qty: 1, filledQty: 0, status: "CANCELED", isCanceled: true, rawStatus: "CANCELLED", fillPrice: null, filledAt: null, role: "protective" },
      ],
    };
    const flaggedCb = await syncBrokerTrade(idCb);
    assert.ok(flaggedCb && !("recordType" in flaggedCb));
    assert.equal(flaggedCb.brokerCumulativeExitQty, 0.4);
    assert.equal(flaggedCb.brokerReconciliationRequired, true);
    await assert.rejects(closeBrokerTrade(idCb, "Win"), /manual reconciliation/i);
    assert.equal(cbCloseSpy.mock.callCount(), 0);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idCb } });
  }

  // Scenario 4: Legitimate zero-fill cancellations (no earlier positive fill) -> NO false contradiction, clean close!
  const idLegit = randomUUID();
  const entryLegitId = `entry-legit-z-${idLegit}`;
  const tpLegitId = `tp-legit-z-${idLegit}`;
  const slLegitId = `sl-legit-z-${idLegit}`;
  const exitLegitId = `exit-legit-z-${idLegit}`;
  let legitParent: BrokerOrderResponse = {
    ...order(entryLegitId, "FILLED", 10, 100),
    legs: [
      { orderId: tpLegitId, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
      { orderId: slLegitId, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "stop_loss" },
    ],
  };
  t.mock.method(alpaca, "submitOrder", async () => legitParent);
  t.mock.method(alpaca, "getOrder", async (oid: string) => {
    if (oid === entryLegitId) return legitParent;
    if (oid === slLegitId) return { ...order(slLegitId, "CANCELED", 0, null), side: "SELL", isCanceled: true };
    if (oid === exitLegitId) return order(exitLegitId, "FILLED", 10, 108);
    return null;
  });
  t.mock.method(alpaca, "cancelOrder", async () => {
    // TP confirms CANCELED (0 fills) via nested legs; SL omitted from parent and confirms CANCELED (0 fills) via individual lookup
    legitParent = {
      ...order(entryLegitId, "FILLED", 10, 100),
      legs: [
        { orderId: tpLegitId, side: "SELL", qty: 10, filledQty: 0, status: "CANCELED", isCanceled: true, fillPrice: null, filledAt: null, role: "take_profit" },
      ],
    };
    return true;
  });
  t.mock.method(alpaca, "closePosition", async () => order(exitLegitId, "FILLED", 10, 108));

  try {
    await seedWatchlist(idLegit);
    await executeBrokerTrade(idLegit, { quantity: 10 });
    const ledger = await closeBrokerTrade(idLegit, "Win");
    assert.ok(ledger && "recordType" in ledger);
    assert.equal(ledger.recordType, "Closed Trade");
    assert.equal(ledger.profitLoss, 80);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idLegit } });
  }
});

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Fail promptly if a previous assertion or a rejected order prevents a rendezvous.
  const timer = setTimeout(() => reject(new Error("Broker test rendezvous timed out")), 10_000);
  timer.unref();
  const clear = () => clearTimeout(timer);
  void promise.then(clear, clear);
  return { promise, resolve, reject };
}

test("concurrent manual exit CANCELED and REJECTED zero-fill responses after sync recovered positive fills flag reconciliation, alert, block exits, and prevent late full-fill bypass; legitimate zero-fill controls still unlock", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      alerts.push(body);
      res.writeHead(204);
      res.end();
    });
  });
  alertServer.listen(0, "127.0.0.1");
  t.after(() => alertServer.close());
  await once(alertServer, "listening");
  const addr = alertServer.address();
  assert.ok(addr && typeof addr === "object");

  const prevWebhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = `http://127.0.0.1:${addr.port}/reconcile`;
  t.after(() => {
    if (prevWebhook === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevWebhook;
  });

  // Cases 1 & 2: Exact Codex reproduction for both CANCELED and REJECTED zero-fill responses
  for (const terminalType of ["CANCELED", "REJECTED"] as const) {
    const id = randomUUID();
    const entryOrderId = `entry-conc-${terminalType.toLowerCase()}-${id}`;
    const exitOrderId = `exit-conc-${terminalType.toLowerCase()}-${id}`;
    const sym = `C${terminalType[0]}${id.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let capturedExitClientId = "";
    let closeCalls = 0;

    const closeEntered = createDeferred<void>();
    const releaseClose = createDeferred<BrokerOrderResponse | null>();
    let currentExitLookup: BrokerOrderResponse | null = null;

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", _q: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      capturedExitClientId = opts?.clientOrderId || "";
      closeEntered.resolve();
      return releaseClose.promise;
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === capturedExitClientId ? currentExitLookup : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exitOrderId) return currentExitLookup;
      return null;
    });

    try {
      await seedWatchlist(id, sym);
      await executeBrokerTrade(id, { quantity: 10 });

      // Start closeBrokerTrade and hold broker.closePosition pending
      const closePromise = closeBrokerTrade(id, "Win");
      await closeEntered.promise;
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

      // While closePosition is pending, syncBrokerTrade recovers the same manual exit with 4 confirmed fills @ $115
      currentExitLookup = {
        ...order(exitOrderId, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        clientOrderId: capturedExitClientId,
      };
      const syncedDuringClose = await syncBrokerTrade(id);
      assert.ok(syncedDuringClose && !("recordType" in syncedDuringClose));
      assert.equal(syncedDuringClose.brokerCumulativeExitQty, 4);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

      // Release original closePosition with the SAME orderId/clientOrderId reporting CANCELED/REJECTED with 0 fills
      const alertsBefore = alerts.length;
      releaseClose.resolve({
        ...order(exitOrderId, terminalType, 0, null),
        side: "SELL",
        clientOrderId: capturedExitClientId,
        isCanceled: terminalType === "CANCELED",
        isRejected: terminalType === "REJECTED",
        rawStatus: terminalType.toLowerCase(),
      });

      const closeResult = await closePromise;
      assert.ok(closeResult && !("recordType" in closeResult));
      assert.equal(closeResult.brokerCumulativeExitQty, 4, "4 confirmed fills must be preserved");
      assert.equal(closeResult.brokerExitFills?.[exitOrderId]?.filledQty, 4);
      assert.equal(closeResult.brokerReconciliationRequired, true);
      assert.match(closeResult.brokerReconciliationReason || "", /Contradictory terminal fill quantity.*reported terminal 0/);
      assert.ok(
        alerts.slice(alertsBefore).some((msg) => msg.includes(id) && msg.includes("terminal 0")),
        `Expected reconciliation alert for ${terminalType}`
      );

      // Later sync reporting CANCELED with 4 fills MUST NOT release Closing or clear reconciliation flag
      currentExitLookup = {
        ...order(exitOrderId, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        clientOrderId: capturedExitClientId,
        isCanceled: true,
        rawStatus: "canceled",
      };
      const afterPartialSync = await syncBrokerTrade(id);
      assert.ok(afterPartialSync && !("recordType" in afterPartialSync));
      assert.equal(afterPartialSync.brokerReconciliationRequired, true);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

      // Later sync reporting a FULL 10-share fill @ $115 MUST NOT bypass reconciliation or finalize to LEDGER!
      currentExitLookup = {
        ...order(exitOrderId, "FILLED", 10, 115),
        side: "SELL",
        clientOrderId: capturedExitClientId,
      };
      const afterFullSync = await syncBrokerTrade(id);
      assert.ok(afterFullSync && !("recordType" in afterFullSync), "Late full fill must NOT bypass reconciliation");
      assert.equal(afterFullSync.brokerReconciliationRequired, true);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "PAPER_TRADE");

      // Subsequent manual close attempt MUST throw and submit 0 additional orders
      await assert.rejects(closeBrokerTrade(id, "Win"), /manual reconciliation/i);
      assert.equal(closeCalls, 1);

      // Automation MUST skip the flagged trade
      const autoRes = await runTriggerAutomation();
      assert.equal(autoRes.actions.filter((a) => a.entryId === id).length, 0);
      assert.equal(closeCalls, 1);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Case 3: Concurrent sync already unlocked Closing -> Triggered after 4-share canceled partial fill,
  // THEN delayed closePosition returns CANCELED with 0 fills -> MUST still detect contradiction and flag reconciliation!
  const idUnlocked = randomUUID();
  const entryUnlockedId = `entry-conc-unlock-${idUnlocked}`;
  const exitUnlockedId = `exit-conc-unlock-${idUnlocked}`;
  const entryUnlocked = order(entryUnlockedId, "FILLED", 10, 100);
  let unlockedClientId = "";
  let unlockedCloseCalls = 0;
  const unlockCloseEntered = createDeferred<void>();
  const unlockReleaseClose = createDeferred<BrokerOrderResponse | null>();

  t.mock.method(alpaca, "submitOrder", async () => entryUnlocked);
  t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", _q: number, _ref?: number, opts?: { clientOrderId?: string }) => {
    unlockedCloseCalls += 1;
    unlockedClientId = opts?.clientOrderId || "";
    unlockCloseEntered.resolve();
    return unlockReleaseClose.promise;
  });
  t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
    cid === unlockedClientId
      ? {
          ...order(exitUnlockedId, "PARTIALLY_FILLED", 4, 115),
          side: "SELL",
          clientOrderId: unlockedClientId,
          isCanceled: true,
          rawStatus: "canceled",
        }
      : null
  );
  t.mock.method(alpaca, "getOrder", async () => entryUnlocked);

  try {
    await seedWatchlist(idUnlocked);
    await executeBrokerTrade(idUnlocked, { quantity: 10 });
    const closePromise = closeBrokerTrade(idUnlocked, "Win");
    await unlockCloseEntered.promise;

    // Concurrent sync recovers terminal 4-share partial fill and unlocks Closing -> Triggered
    const unlocked = await syncBrokerTrade(idUnlocked);
    assert.ok(unlocked && !("recordType" in unlocked));
    assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id: idUnlocked } }))?.status, "Triggered");

    // Delayed closePosition arrives with contradictory terminal 0 fills
    const alertsBefore = alerts.length;
    unlockReleaseClose.resolve({
      ...order(exitUnlockedId, "CANCELED", 0, null),
      side: "SELL",
      clientOrderId: unlockedClientId,
      isCanceled: true,
      rawStatus: "canceled",
    });

    const flagged = await closePromise;
    assert.ok(flagged && !("recordType" in flagged));
    assert.equal(flagged.brokerReconciliationRequired, true);
    assert.equal(flagged.brokerCumulativeExitQty, 4);
    assert.ok(alerts.slice(alertsBefore).some((msg) => msg.includes(idUnlocked) && msg.includes("terminal 0")));

    await assert.rejects(closeBrokerTrade(idUnlocked, "Win"), /manual reconciliation/i);
    assert.equal(unlockedCloseCalls, 1);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idUnlocked } });
  }

  // Case 4 (Control): Legitimate zero-fill CANCELED and REJECTED manual exits (no prior positive fills) unlock cleanly
  for (const terminalType of ["CANCELED", "REJECTED"] as const) {
    const idCtrl = randomUUID();
    const entryCtrlId = `entry-ctrl-${terminalType.toLowerCase()}-${idCtrl}`;
    const exitCtrlId = `exit-ctrl-${terminalType.toLowerCase()}-${idCtrl}`;
    const exit2CtrlId = `exit2-ctrl-${terminalType.toLowerCase()}-${idCtrl}`;
    const entryCtrl = order(entryCtrlId, "FILLED", 10, 100);
    let ctrlClientId = "";
    let attempt = 0;

    const ctrlEntered = createDeferred<void>();
    const ctrlRelease = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entryCtrl);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", _q: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      attempt += 1;
      if (attempt === 1) {
        ctrlClientId = opts?.clientOrderId || "";
        ctrlEntered.resolve();
        return ctrlRelease.promise;
      }
      return { ...order(exit2CtrlId, "FILLED", 10, 108), side: "SELL" };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async () => null);
    t.mock.method(alpaca, "getOrder", async (oid: string) =>
      oid === entryCtrlId ? entryCtrl : { ...order(exit2CtrlId, "FILLED", 10, 108), side: "SELL" }
    );

    try {
      await seedWatchlist(idCtrl);
      await executeBrokerTrade(idCtrl, { quantity: 10 });

      const closePromise = closeBrokerTrade(idCtrl, "Win");
      await ctrlEntered.promise;
      // Concurrent sync runs with absent lookup (no positive fills persisted)
      await syncBrokerTrade(idCtrl);

      const alertsBefore = alerts.length;
      ctrlRelease.resolve({
        ...order(exitCtrlId, terminalType, 0, null),
        side: "SELL",
        clientOrderId: ctrlClientId,
        isCanceled: terminalType === "CANCELED",
        isRejected: terminalType === "REJECTED",
        rawStatus: terminalType.toLowerCase(),
      });

      await assert.rejects(
        closePromise,
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_CLOSE_REJECTED"
      );
      assert.equal(alerts.length, alertsBefore, "Legitimate zero-fill reject/cancel must NOT emit reconciliation alert");
      const rowAfter = await db.tradeLifecycleEntry.findUnique({ where: { id: idCtrl } });
      assert.equal(rowAfter?.status, "Triggered");
      assert.equal(JSON.parse(rowAfter!.payloadJson).brokerReconciliationRequired, undefined);

      // Subsequent close succeeds normally
      const ledger = await closeBrokerTrade(idCtrl, "Win");
      assert.ok(ledger && "recordType" in ledger);
      assert.equal(ledger.profitLoss, 80);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id: idCtrl } });
    }
  }

  // Case 5 (Sibling early-return path): Concurrent entry recovery (4 fills) + delayed submitOrder CANCELED (0 fills)
  const idEntryRace = randomUUID();
  const entryRaceOrderId = `entry-race-zfill-${idEntryRace}`;
  let entryRaceClientId = "";
  const entryEntered = createDeferred<void>();
  const entryRelease = createDeferred<BrokerOrderResponse>();

  t.mock.method(alpaca, "submitOrder", async (req: { clientOrderId?: string }) => {
    entryRaceClientId = req.clientOrderId || "";
    entryEntered.resolve();
    return entryRelease.promise;
  });
  t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
    cid === entryRaceClientId
      ? { ...order(entryRaceOrderId, "PARTIALLY_FILLED", 4, 100), clientOrderId: entryRaceClientId }
      : null
  );

  try {
    await seedWatchlist(idEntryRace);
    const execPromise = executeBrokerTrade(idEntryRace, { quantity: 10 });
    await entryEntered.promise;

    // Concurrent sync recovers 4 confirmed entry fills into PAPER_TRADE
    const recovered = await syncBrokerTrade(idEntryRace);
    assert.ok(recovered && !("recordType" in recovered));
    assert.equal(recovered.brokerFilledQty, 4);

    // Delayed submitOrder returns contradictory terminal CANCELED with 0 fills
    const alertsBefore = alerts.length;
    entryRelease.resolve({
      ...order(entryRaceOrderId, "CANCELED", 0, null),
      clientOrderId: entryRaceClientId,
      isCanceled: true,
      rawStatus: "canceled",
    });

    const execResult = await execPromise;
    assert.ok(execResult && "entry" in execResult);
    assert.equal(execResult.entry.brokerFilledQty, 4);
    assert.equal(execResult.entry.brokerReconciliationRequired, true);
    assert.ok(alerts.slice(alertsBefore).some((msg) => msg.includes(idEntryRace) && msg.includes("terminal 0")));
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id: idEntryRace } });
  }
});

test("delayed positive fills after concurrent Triggered unlock (4->7, 4->10, 0->10, newer attempt in-flight, matching 0->0, matching 4->4, and late price/fee updates) preserve all fills and prevent excessive exits", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      alerts.push(body);
      res.writeHead(204);
      res.end();
    });
  });
  alertServer.listen(0, "127.0.0.1");
  t.after(() => alertServer.close());
  await once(alertServer, "listening");
  const addr = alertServer.address();
  assert.ok(addr && typeof addr === "object");

  const prevWebhook = process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
  process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = `http://127.0.0.1:${addr.port}/alerts`;
  t.after(() => {
    if (prevWebhook === undefined) delete process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL;
    else process.env.BROKER_PERSISTENCE_ALERT_WEBHOOK_URL = prevWebhook;
  });

  // Scenarios 1, 2, 3: Terminal 4->7, Terminal 4->10, and Terminal 0->10 after concurrent sync unlocked Closing -> Triggered
  for (const scenario of [
    { name: "4_to_7", syncQty: 4, delayedQty: 7, delayedStatus: "PARTIALLY_FILLED" as const, delayedCanceled: true, expectedRemaining: 3 },
    { name: "4_to_10", syncQty: 4, delayedQty: 10, delayedStatus: "FILLED" as const, delayedCanceled: false, expectedRemaining: 0 },
    { name: "0_to_10", syncQty: 0, delayedQty: 10, delayedStatus: "FILLED" as const, delayedCanceled: false, expectedRemaining: 0 },
  ]) {
    const id = randomUUID();
    const sym = `D${scenario.name.slice(0, 1)}${id.replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const entryOrderId = `entry-${scenario.name}-${id}`;
    const exitOrderId = `exit-${scenario.name}-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let capturedClientId = "";
    const closeQtys: number[] = [];

    const closeEntered = createDeferred<void>();
    const releaseClose = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeQtys.push(qty);
      capturedClientId = opts?.clientOrderId || "";
      closeEntered.resolve();
      return releaseClose.promise;
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === capturedClientId
        ? {
            ...order(exitOrderId, scenario.syncQty > 0 ? "PARTIALLY_FILLED" : "CANCELED", scenario.syncQty, scenario.syncQty > 0 ? 115 : null),
            side: "SELL",
            clientOrderId: capturedClientId,
            isCanceled: true,
            rawStatus: "canceled",
          }
        : null
    );
    t.mock.method(alpaca, "getOrder", async () => entry);

    try {
      await seedWatchlist(id, sym);
      await executeBrokerTrade(id, { quantity: 10 });

      const closePromise = closeBrokerTrade(id, "Win");
      await closeEntered.promise;

      // Concurrent sync recovers terminal CANCELED with syncQty (4 or 0) and unlocks Closing -> Triggered
      const unlocked = await syncBrokerTrade(id);
      assert.ok(unlocked && !("recordType" in unlocked));
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");

      // Delayed closePosition resolves with higher cumulative fills (7 or 10)
      const alertsBefore = alerts.length;
      releaseClose.resolve({
        ...order(exitOrderId, scenario.delayedStatus, scenario.delayedQty, 115),
        side: "SELL",
        clientOrderId: capturedClientId,
        isCanceled: scenario.delayedCanceled,
        rawStatus: scenario.delayedCanceled ? "canceled" : "filled",
      });

      const res = await closePromise;
      assert.ok(res && !("recordType" in res), `${scenario.name} must NOT silently finalize to ledger`);
      assert.equal(res.brokerCumulativeExitQty, scenario.delayedQty, `${scenario.name} must persist delayed positive fills`);
      assert.equal(res.brokerRemainingQty, scenario.expectedRemaining);
      assert.equal(res.brokerExitFills?.[exitOrderId]?.filledQty, scenario.delayedQty);
      assert.equal(res.brokerReconciliationRequired, true);
      assert.match(res.brokerReconciliationReason || "", /Contradictory terminal fill quantity/);

      const newAlerts = alerts.slice(alertsBefore);
      assert.ok(newAlerts.some((msg) => msg.includes(id) && msg.includes("manual reconciliation")), `${scenario.name} must emit reconciliation alert`);
      assert.equal(
        newAlerts.some((msg) => msg.includes("not saved to Shadow Trader database")),
        false,
        `${scenario.name} must NOT emit a false persistence alert`
      );

      // Persisted state in DB stays PAPER_TRADE with reconciliation required
      const row = await db.tradeLifecycleEntry.findUnique({ where: { id } });
      assert.equal(row?.kind, "PAPER_TRADE");
      const persisted = JSON.parse(row!.payloadJson);
      assert.equal(persisted.brokerCumulativeExitQty, scenario.delayedQty);
      assert.equal(persisted.brokerReconciliationRequired, true);

      // Repeated sync keeps reconciliation flag and never finalizes to ledger
      const resynced = await syncBrokerTrade(id);
      assert.ok(resynced && !("recordType" in resynced));
      assert.equal(resynced.brokerReconciliationRequired, true);

      // Subsequent manual close MUST be rejected (ZERO additional broker exit orders submitted!)
      await assert.rejects(closeBrokerTrade(id, "Win"), /manual reconciliation/i);
      assert.deepEqual(closeQtys, [10]);

      // Automation MUST skip flagged trade
      const autoRes = await runTriggerAutomation();
      assert.equal(autoRes.actions.filter((a) => a.entryId === id).length, 0);
      assert.deepEqual(closeQtys, [10]);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 4: Matching zero-fill cancellations (0 in concurrent sync + 0 in delayed closePosition) -> NO false alerts, clean 10-share retry
  {
    const id = randomUUID();
    const entryOrderId = `entry-match-z-${id}`;
    const exit1Id = `exit1-match-z-${id}`;
    const exit2Id = `exit2-match-z-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let capturedClientId = "";
    const closeQtys: number[] = [];
    const closeEntered = createDeferred<void>();
    const releaseClose = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeQtys.push(qty);
      if (closeQtys.length === 1) {
        capturedClientId = opts?.clientOrderId || "";
        closeEntered.resolve();
        return releaseClose.promise;
      }
      return { ...order(exit2Id, "FILLED", qty, 112), side: "SELL", qty };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === capturedClientId
        ? { ...order(exit1Id, "CANCELED", 0, null), side: "SELL", clientOrderId: capturedClientId, isCanceled: true }
        : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) =>
      oid === entryOrderId ? entry : { ...order(exit2Id, "FILLED", 10, 112), side: "SELL" }
    );

    try {
      await seedWatchlist(id);
      await executeBrokerTrade(id, { quantity: 10 });
      const closePromise = closeBrokerTrade(id, "Win");
      await closeEntered.promise;

      await syncBrokerTrade(id);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");

      const alertsBefore = alerts.length;
      releaseClose.resolve({
        ...order(exit1Id, "CANCELED", 0, null),
        side: "SELL",
        clientOrderId: capturedClientId,
        isCanceled: true,
      });

      await assert.rejects(
        closePromise,
        (err: unknown) => err instanceof BrokerRejectionError && err.code === "BROKER_CLOSE_REJECTED"
      );
      assert.equal(alerts.length, alertsBefore, "Matching zero-fill cancellation must emit ZERO alerts");

      const ledger = await closeBrokerTrade(id, "Win");
      assert.ok(ledger && "recordType" in ledger);
      assert.deepEqual(closeQtys, [10, 10]);
      assert.equal(ledger.profitLoss, 120);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 5: Matching 4-share terminal fills + legitimate 6-share retry -> clean ledger ($90 profit, 0 alerts)
  {
    const id = randomUUID();
    const entryOrderId = `entry-match-4-${id}`;
    const exit1Id = `exit1-match-4-${id}`;
    const exit2Id = `exit2-match-4-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let capturedClientId = "";
    const closeQtys: number[] = [];
    const closeEntered = createDeferred<void>();
    const releaseClose = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeQtys.push(qty);
      if (closeQtys.length === 1) {
        capturedClientId = opts?.clientOrderId || "";
        closeEntered.resolve();
        return releaseClose.promise;
      }
      return { ...order(exit2Id, "FILLED", qty, 105), side: "SELL", qty };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === capturedClientId
        ? { ...order(exit1Id, "PARTIALLY_FILLED", 4, 115), side: "SELL", clientOrderId: capturedClientId, isCanceled: true, rawStatus: "canceled" }
        : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) =>
      oid === entryOrderId ? entry : { ...order(exit2Id, "FILLED", 6, 105), side: "SELL", qty: 6 }
    );

    try {
      await seedWatchlist(id);
      await executeBrokerTrade(id, { quantity: 10 });
      const closePromise = closeBrokerTrade(id, "Win");
      await closeEntered.promise;

      await syncBrokerTrade(id);
      const alertsBefore = alerts.length;
      releaseClose.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        clientOrderId: capturedClientId,
        isCanceled: true,
        rawStatus: "canceled",
      });
      const res1 = await closePromise;
      assert.ok(res1 && !("recordType" in res1));
      assert.equal(res1.brokerCumulativeExitQty, 4);
      assert.equal(res1.brokerRemainingQty, 6);
      assert.equal(res1.brokerReconciliationRequired, undefined);
      assert.equal(alerts.length, alertsBefore);

      const ledger = await closeBrokerTrade(id, "Win");
      assert.ok(ledger && "recordType" in ledger);
      assert.deepEqual(closeQtys, [10, 6]);
      assert.equal(ledger.quantity, 10);
      assert.equal(ledger.exitPrice, 109);
      assert.equal(ledger.profitLoss, 90);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 6: Delayed positive fills (4->7) arrive AFTER a newer close attempt (x2) has already started in Closing!
  {
    const id = randomUUID();
    const entryOrderId = `entry-newer-att-${id}`;
    const exit1Id = `exit1-newer-att-${id}`;
    const exit2Id = `exit2-newer-att-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let client2 = "";
    const closeQtys: number[] = [];

    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    const close2Entered = createDeferred<void>();
    const releaseClose2 = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeQtys.push(qty);
      if (closeQtys.length === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      client2 = opts?.clientOrderId || "";
      close2Entered.resolve();
      return releaseClose2.promise;
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1
        ? { ...order(exit1Id, "PARTIALLY_FILLED", 4, 115), side: "SELL", clientOrderId: client1, isCanceled: true, rawStatus: "canceled" }
        : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) =>
      oid === exit2Id
        ? { ...order(exit2Id, "FILLED", 6, 105), side: "SELL", qty: 6, clientOrderId: client2 }
        : entry
    );

    try {
      await seedWatchlist(id);
      await executeBrokerTrade(id, { quantity: 10 });

      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;

      // Concurrent sync unlocks attempt 1 at 4 terminal fills
      await syncBrokerTrade(id);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");

      // Newer close attempt 2 starts for remaining 6 shares and is held pending in Closing
      const close2Promise = closeBrokerTrade(id, "Win");
      await close2Entered.promise;
      assert.deepEqual(closeQtys, [10, 6]);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Closing");

      // Delayed attempt 1 resolves with contradictory 7 fills while attempt 2 is active!
      const alertsBefore = alerts.length;
      releaseClose1.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 7, 115),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      });
      const res1 = await close1Promise;
      assert.ok(res1 && !("recordType" in res1));
      assert.equal(res1.brokerCumulativeExitQty, 7);
      assert.equal(res1.brokerReconciliationRequired, true);
      // Must preserve attempt 2's active Closing claim!
      assert.equal(res1.brokerExitClientOrderId, client2);
      assert.ok(alerts.slice(alertsBefore).some((msg) => msg.includes(id) && msg.includes("Contradictory terminal fill quantity")));

      // Now attempt 2 resolves with 6 fills -> total 7 + 6 = 13 > 10 overfill -> MUST stay PAPER_TRADE with BOTH fills & reconciliation required!
      releaseClose2.resolve({
        ...order(exit2Id, "FILLED", 6, 105),
        side: "SELL",
        qty: 6,
        clientOrderId: client2,
      });
      const res2 = await close2Promise;
      assert.ok(res2 && !("recordType" in res2));
      assert.equal(res2.brokerCumulativeExitQty, 13);
      assert.equal(res2.brokerOverfillQty, 3);
      assert.equal(res2.brokerReconciliationRequired, true);
      assert.equal(res2.brokerExitFills?.[exit1Id]?.filledQty, 7);
      assert.equal(res2.brokerExitFills?.[exit2Id]?.filledQty, 6);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "PAPER_TRADE");
      const repeatedSync = await syncBrokerTrade(id);
      assert.ok(repeatedSync && !("recordType" in repeatedSync));
      assert.equal(repeatedSync.brokerReconciliationRequired, true);
      assert.equal(repeatedSync.brokerCumulativeExitQty, 13);
      await assert.rejects(closeBrokerTrade(id, "Win"), /manual reconciliation/i);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 8: Late fill-price (null -> $115) and fee ($0 -> $0.50) updates on already-recovered 4-share terminal exit order
  {
    const id = randomUUID();
    const entryOrderId = `entry-late-pf-${id}`;
    const exit1Id = `exit1-late-pf-${id}`;
    const exit2Id = `exit2-late-pf-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let capturedClientId = "";
    const closeQtys: number[] = [];
    const closeEntered = createDeferred<void>();
    const releaseClose = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeQtys.push(qty);
      if (closeQtys.length === 1) {
        capturedClientId = opts?.clientOrderId || "";
        closeEntered.resolve();
        return releaseClose.promise;
      }
      return { ...order(exit2Id, "FILLED", qty, 110), side: "SELL", qty, fees: 0.5 };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === capturedClientId
        ? { ...order(exit1Id, "PARTIALLY_FILLED", 4, null), side: "SELL", clientOrderId: capturedClientId, isCanceled: true, rawStatus: "canceled", fees: 0 }
        : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) =>
      oid === entryOrderId ? entry : { ...order(exit2Id, "FILLED", 6, 110), side: "SELL", qty: 6, fees: 0.5 }
    );

    try {
      await seedWatchlist(id);
      await executeBrokerTrade(id, { quantity: 10 });
      const closePromise = closeBrokerTrade(id, "Win");
      await closeEntered.promise;

      // Concurrent sync recovers 4 fills with fillPrice: null, fees: 0 and unlocks to Triggered
      const unlocked = await syncBrokerTrade(id);
      assert.ok(unlocked && !("recordType" in unlocked));
      assert.equal(unlocked.brokerExitFills?.[exit1Id]?.avgFillPrice, null);

      // Delayed closePosition arrives with same 4 fills plus authoritative fillPrice $115 and fee $0.50 -> MUST persist!
      const alertsBefore = alerts.length;
      releaseClose.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        clientOrderId: capturedClientId,
        isCanceled: true,
        rawStatus: "canceled",
        fees: 0.5,
      });
      const updated = await closePromise;
      assert.ok(updated && !("recordType" in updated));
      assert.equal(updated.brokerExitFills?.[exit1Id]?.avgFillPrice, 115);
      assert.equal(updated.brokerExitFills?.[exit1Id]?.fees, 0.5);
      assert.equal(updated.fees, 0.5);
      assert.equal(updated.brokerPartialRealizedPnl, 59.5); // 4 * (115 - 100) - 0.50
      assert.equal(updated.brokerReconciliationRequired, undefined);
      assert.equal(alerts.length, alertsBefore);

      // Retry closes remaining 6 shares @ $110 ($0.50 fee) -> finalizes with exact blended price $112, $1 fees, $119 PnL!
      const ledger = await closeBrokerTrade(id, "Win");
      assert.ok(ledger && "recordType" in ledger);
      assert.deepEqual(closeQtys, [10, 6]);
      assert.equal(ledger.exitPrice, 112); // (4 * 115 + 6 * 110) / 10
      assert.equal(ledger.fees, 1);
      assert.equal(ledger.profitLoss, 119); // (112 - 100) * 10 - 1
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }
});

test("durable post-finalization ledger reconciliation preserves delayed fills, overfills, late fees/prices, audit history, alert deduplication, concurrency, and persistence failure alerts", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;
  const { isTickerOnCooldown } = await import("../tradeGatekeeper");

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { content?: string };
        alerts.push(parsed.content ?? body);
      } catch {
        alerts.push(body);
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => alertServer.listen(0, "127.0.0.1", resolve));
  const address = alertServer.address() as { port: number };
  const prevWebhook = process.env.DISCORD_WEBHOOK_URL;
  process.env.DISCORD_WEBHOOK_URL = `http://127.0.0.1:${address.port}/alert`;
  t.after(async () => {
    if (prevWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prevWebhook;
    await new Promise<void>((resolve) => alertServer.close(() => resolve()));
  });

  // Scenario 1 & 6a: Delayed 4->7 fill correction after x2 finalized 6 shares to LEDGER + repeated sync deduplication
  {
    const id = randomUUID();
    const entryOrderId = `entry-pf-4to7-${id}`;
    const exit1Id = `exit1-pf-4to7-${id}`;
    const exit2Id = `exit2-pf-4to7-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    let submitCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let brokerExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      isCanceled: true,
      rawStatus: "canceled",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 110),
      side: "SELL",
      qty: 6,
    };

    t.mock.method(alpaca, "submitOrder", async () => {
      submitCalls += 1;
      return entry;
    });
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      assert.equal(qty, 6);
      return { ...brokerExit2, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...brokerExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...brokerExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });

      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;

      // Concurrent sync recovers x1 as terminal CANCELED with 4 fills @ $115 and unlocks to Triggered
      const unlocked = await syncBrokerTrade(id);
      assert.ok(unlocked && !("recordType" in unlocked));
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.status, "Triggered");

      // Second close submits remaining 6 shares @ $110 and finalizes to LEDGER ($120 profit)
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.profitLoss, 120);
      assert.equal(finalized.exitPrice, 112);
      assert.equal(finalized.brokerCumulativeExitQty, 10);
      assert.equal(finalized.brokerReconciliationStatus, "RECONCILED");
      assert.equal(finalized.brokerOriginalLedgerSnapshot?.profitLoss, 120);
      assert.equal((await db.tradeLifecycleEntry.findUnique({ where: { id } }))?.kind, "LEDGER");

      // Release delayed x1 with 7 cumulative fills -> broker now reports 13 exits against 10 entry!
      const alertsBefore = alerts.length;
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 7, 115),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      releaseClose1.resolve(brokerExit1);

      await assert.rejects(close1Promise, /Post-finalization broker discrepancy/i);

      // Verify durable persisted LEDGER state in PostgreSQL
      const persistedRow = await db.tradeLifecycleEntry.findUnique({ where: { id } });
      assert.equal(persistedRow?.kind, "LEDGER");
      const persisted = JSON.parse(persistedRow!.payloadJson);
      assert.equal(persisted.brokerReconciliationRequired, true);
      assert.equal(persisted.brokerReconciliationStatus, "DISPUTED");
      assert.equal(persisted.brokerCumulativeExitQty, 13);
      assert.equal(persisted.brokerOverfillQty, 3);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.filledQty, 7);
      assert.equal(persisted.brokerExitFills?.[exit2Id]?.filledQty, 6);
      assert.equal(persisted.brokerExitAttempts?.[client1]?.filledQty, 7);
      assert.equal(persisted.profitLoss, null);
      assert.equal(persisted.pnl, null);
      assert.equal(persisted.outcome, undefined);
      assert.equal(persisted.brokerOriginalLedgerSnapshot?.profitLoss, 120);
      assert.equal(persisted.brokerOriginalLedgerSnapshot?.brokerCumulativeExitQty, 10);
      assert.equal(persisted.brokerOriginalLedgerSnapshot?.outcome, "Win");
      assert.equal(persisted.brokerPostFinalizationHistory?.length, 1);
      assert.equal(persisted.brokerPostFinalizationHistory?.[0]?.kind, "discrepancy");
      assert.equal(persisted.brokerPostFinalizationHistory?.[0]?.changes?.overfillQty, 3);

      // Cooldown must ignore disputed record
      assert.equal(isTickerOnCooldown("NVDA", [persisted], new Date()), false);

      // Exactly 1 reconciliation alert emitted, ZERO persistence alerts
      const newAlerts = alerts.slice(alertsBefore);
      assert.equal(newAlerts.length, 1);
      assert.ok(newAlerts[0].includes("Post-finalization broker discrepancy"));
      assert.ok(!newAlerts[0].includes("could not be saved"));

      // Repeated sync returns the durably persisted disputed ledger with ZERO duplicate alerts and ZERO new broker orders
      const alertsBeforeResync = alerts.length;
      const resynced1 = await syncBrokerTrade(id);
      const resynced2 = await syncBrokerTrade(id);
      assert.ok(resynced1 && "recordType" in resynced1);
      assert.ok(resynced2 && "recordType" in resynced2);
      assert.equal(resynced1.brokerReconciliationRequired, true);
      assert.equal(resynced1.brokerCumulativeExitQty, 13);
      assert.equal(resynced1.brokerOverfillQty, 3);
      assert.equal(resynced1.profitLoss, null);
      assert.equal(resynced2.ledgerId, finalized.ledgerId);
      assert.equal(alerts.length, alertsBeforeResync, "Repeated sync must NOT emit duplicate alerts");
      assert.equal(closeCalls, 2, "Must NEVER submit corrective broker orders");
      assert.equal(submitCalls, 1, "Must NEVER reopen exposure");
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 2: Delayed 0->10 fill correction after x2 finalized all 10 shares to LEDGER (20 total exits!)
  {
    const id = randomUUID();
    const entryOrderId = `entry-pf-0to10-${id}`;
    const exit1Id = `exit1-pf-0to10-${id}`;
    const exit2Id = `exit2-pf-0to10-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      assert.equal(qty, 10);
      return { ...order(exit2Id, "FILLED", 10, 110), side: "SELL", qty: 10, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1
        ? { ...order(exit1Id, "CANCELED", 0, null), side: "SELL", clientOrderId: client1, isCanceled: true, rawStatus: "canceled" }
        : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => (oid === entryOrderId ? entry : null));

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });

      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;

      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.profitLoss, 100);
      assert.equal(finalized.brokerCumulativeExitQty, 10);

      const alertsBefore = alerts.length;
      releaseClose1.resolve({
        ...order(exit1Id, "FILLED", 10, 115),
        side: "SELL",
        qty: 10,
        clientOrderId: client1,
      });

      await assert.rejects(close1Promise, /Post-finalization broker discrepancy/i);

      const persistedRow = await db.tradeLifecycleEntry.findUnique({ where: { id } });
      assert.equal(persistedRow?.kind, "LEDGER");
      const persisted = JSON.parse(persistedRow!.payloadJson);
      assert.equal(persisted.brokerReconciliationRequired, true);
      assert.equal(persisted.brokerReconciliationStatus, "DISPUTED");
      assert.equal(persisted.brokerCumulativeExitQty, 20);
      assert.equal(persisted.brokerOverfillQty, 10);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.filledQty, 10);
      assert.equal(persisted.brokerExitFills?.[exit2Id]?.filledQty, 10);
      assert.equal(persisted.profitLoss, null);
      assert.equal(persisted.outcome, undefined);
      assert.equal(persisted.brokerOriginalLedgerSnapshot?.profitLoss, 100);
      assert.equal(alerts.slice(alertsBefore).length, 1);
      assert.ok(!alerts.slice(alertsBefore).some((m) => m.includes("could not be saved")));
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 3: Late fee update ($0 -> $0.50) after LEDGER finalization updates PnL $120 -> $119.50 cleanly
  {
    const id = randomUUID();
    const entryOrderId = `entry-pf-fee-${id}`;
    const exit1Id = `exit1-pf-fee-${id}`;
    const exit2Id = `exit2-pf-fee-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...order(exit2Id, "FILLED", qty, 110), side: "SELL", qty, fees: 0, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1
        ? { ...order(exit1Id, "PARTIALLY_FILLED", 4, 115), side: "SELL", fees: 0, clientOrderId: client1, isCanceled: true, rawStatus: "canceled" }
        : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => (oid === entryOrderId ? entry : null));

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.profitLoss, 120);
      assert.equal(finalized.fees, 0);

      const alertsBefore = alerts.length;
      releaseClose1.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        fees: 0.5,
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      });
      const updated = await close1Promise;
      assert.ok(updated && "recordType" in updated);
      assert.equal(updated.fees, 0.5);
      assert.equal(updated.profitLoss, 119.5);
      assert.equal(updated.pnl, 119.5);
      assert.equal(updated.outcome, "Win");
      assert.equal(updated.brokerReconciliationRequired, undefined);
      assert.equal(updated.brokerReconciliationStatus, "RECONCILED");
      assert.equal(updated.brokerOriginalLedgerSnapshot?.profitLoss, 120);
      assert.equal(updated.brokerOriginalLedgerSnapshot?.fees, 0);
      assert.equal(updated.brokerPostFinalizationHistory?.length, 1);
      assert.equal(updated.brokerPostFinalizationHistory?.[0]?.kind, "correction");
      assert.equal(updated.brokerPostFinalizationHistory?.[0]?.changes?.nextFees, 0.5);
      assert.equal(updated.brokerPostFinalizationHistory?.[0]?.changes?.nextProfitLoss, 119.5);
      assert.equal(alerts.length, alertsBefore, "Late fee correction must NOT emit discrepancy alerts");

      // Verify persisted DB record matches
      const persisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(persisted.profitLoss, 119.5);
      assert.equal(persisted.fees, 0.5);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 4: Late authoritative fill-price update ($115 -> $116 on x1) after LEDGER finalization + null price ignored
  {
    const id = randomUUID();
    const entryOrderId = `entry-pf-price-${id}`;
    const exit1Id = `exit1-pf-price-${id}`;
    const exit2Id = `exit2-pf-price-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let brokerExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      isCanceled: true,
      rawStatus: "canceled",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 110),
      side: "SELL",
      qty: 6,
    };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...brokerExit2, qty, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...brokerExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...brokerExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.exitPrice, 112);
      assert.equal(finalized.profitLoss, 120);

      // Late authoritative settlement price revision on x1: $115 -> $116 (same 4 fills)
      const alertsBefore = alerts.length;
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 116),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      releaseClose1.resolve(brokerExit1);

      const updated = await close1Promise;
      assert.ok(updated && "recordType" in updated);
      // Blended exitPrice = (4 * 116 + 6 * 110) / 10 = 112.4 -> profit = 124
      assert.equal(Number(updated.exitPrice?.toFixed(4)), 112.4);
      assert.equal(Number(updated.profitLoss?.toFixed(4)), 124);
      assert.equal(updated.brokerExitFills?.[exit1Id]?.avgFillPrice, 116);
      assert.equal(updated.brokerReconciliationRequired, undefined);
      assert.equal(updated.brokerReconciliationStatus, "RECONCILED");
      assert.equal(updated.brokerOriginalLedgerSnapshot?.exitPrice, 112);
      assert.equal(updated.brokerOriginalLedgerSnapshot?.profitLoss, 120);
      assert.equal(updated.brokerPostFinalizationHistory?.length, 1);
      assert.equal(updated.brokerPostFinalizationHistory?.[0]?.kind, "correction");
      assert.equal(alerts.length, alertsBefore);

      // Incomplete null price in later sync must NEVER clobber confirmed $116
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 4, null),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      const afterNullSync = await syncBrokerTrade(id);
      assert.ok(afterNullSync && "recordType" in afterNullSync);
      assert.equal(afterNullSync.brokerExitFills?.[exit1Id]?.avgFillPrice, 116);
      assert.equal(Number(afterNullSync.profitLoss?.toFixed(4)), 124);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 5: Matching delayed responses (both 4@115 and 0-fill cancel) leave ledger untouched with zero alerts
  for (const variant of ["matching_4", "matching_0"] as const) {
    const id = randomUUID();
    const entryOrderId = `entry-pf-${variant}-${id}`;
    const exit1Id = `exit1-pf-${variant}-${id}`;
    const exit2Id = `exit2-pf-${variant}-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    const exit1Response: BrokerOrderResponse =
      variant === "matching_4"
        ? { ...order(exit1Id, "PARTIALLY_FILLED", 4, 115), side: "SELL", isCanceled: true, rawStatus: "canceled" }
        : { ...order(exit1Id, "CANCELED", 0, null), side: "SELL", isCanceled: true, rawStatus: "canceled" };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...order(exit2Id, "FILLED", qty, 110), side: "SELL", qty, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...exit1Response, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => (oid === entryOrderId ? entry : null));

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      const originalUpdatedAt = finalized.updatedAt;
      const expectedProfit = variant === "matching_4" ? 120 : 100;
      assert.equal(finalized.profitLoss, expectedProfit);

      const alertsBefore = alerts.length;
      releaseClose1.resolve({ ...exit1Response, clientOrderId: client1 });
      const res = await close1Promise;
      assert.ok(res && "recordType" in res);
      assert.equal(res.ledgerId, finalized.ledgerId);
      assert.equal(res.updatedAt, originalUpdatedAt);
      assert.equal(res.profitLoss, expectedProfit);
      assert.equal(res.brokerReconciliationRequired, undefined);
      assert.equal(res.brokerPostFinalizationHistory, undefined);
      assert.equal(alerts.length, alertsBefore);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 6b & 7: Concurrent post-finalization updates preserve ALL evidence + concurrent duplicate-discrepancy syncs emit 1 alert
  {
    const id = randomUUID();
    const entryOrderId = `entry-pf-conc-${id}`;
    const exit1Id = `exit1-pf-conc-${id}`;
    const exit2Id = `exit2-pf-conc-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let brokerExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      fees: 0,
      isCanceled: true,
      rawStatus: "canceled",
    };
    let brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 110),
      side: "SELL",
      qty: 6,
      fees: 0,
    };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...brokerExit2, qty, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...brokerExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...brokerExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.profitLoss, 120);

      // Fire TWO concurrent post-finalization updates simultaneously:
      // 1) Delayed x1 reports $0.50 fee
      // 2) Concurrent syncBrokerTrade reports x2 with $0.75 fee & $110.50 authoritative price
      const alertsBefore = alerts.length;
      brokerExit2 = { ...order(exit2Id, "FILLED", 6, 110.5), side: "SELL", qty: 6, fees: 0.75 };
      releaseClose1.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        fees: 0.5,
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      });
      await Promise.all([close1Promise, syncBrokerTrade(id)]);

      // Both updates MUST be durably preserved without lost evidence!
      // Blended exitPrice = (4 * 115 + 6 * 110.5) / 10 = 112.3; totalFees = 1.25; PnL = 123 - 1.25 = 121.75
      const persisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.fees, 0.5);
      assert.equal(persisted.brokerExitFills?.[exit2Id]?.fees, 0.75);
      assert.equal(persisted.brokerExitFills?.[exit2Id]?.avgFillPrice, 110.5);
      assert.equal(persisted.fees, 1.25);
      assert.equal(Number(persisted.exitPrice?.toFixed(4)), 112.3);
      assert.equal(Number(persisted.profitLoss?.toFixed(4)), 121.75);
      assert.equal(persisted.brokerOriginalLedgerSnapshot?.profitLoss, 120);
      assert.equal(persisted.brokerPostFinalizationHistory?.length, 2);
      assert.equal(alerts.length, alertsBefore);

      // Now simulate TWO concurrent syncBrokerTrade calls discovering the SAME new discrepancy (x1: 4 -> 7)
      // -> optimistic concurrency guarantees exactly 1 alert total!
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 7, 115),
        side: "SELL",
        fees: 0.5,
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      const alertsBeforeDisc = alerts.length;
      const [s1, s2] = await Promise.all([syncBrokerTrade(id), syncBrokerTrade(id)]);
      assert.ok(s1 && "recordType" in s1);
      assert.ok(s2 && "recordType" in s2);
      assert.equal(alerts.slice(alertsBeforeDisc).length, 1, "Concurrent identical discrepancies must emit exactly 1 alert");
      const disputedPersisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(disputedPersisted.brokerReconciliationRequired, true);
      assert.equal(disputedPersisted.brokerCumulativeExitQty, 13);
      assert.equal(disputedPersisted.brokerOverfillQty, 3);
      assert.equal(disputedPersisted.profitLoss, null);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 8: Database persistence failures during post-finalization reconciliation trigger persistence alerts
  {
    const id = randomUUID();
    const entryOrderId = `entry-pf-dbfail-${id}`;
    const exit1Id = `exit1-pf-dbfail-${id}`;
    const exit2Id = `exit2-pf-dbfail-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let brokerExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      fees: 0,
      isCanceled: true,
      rawStatus: "canceled",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 110),
      side: "SELL",
      qty: 6,
      fees: 0,
    };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...brokerExit2, qty, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...brokerExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...brokerExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);

      // Inject a real PostgreSQL BEFORE UPDATE failure for this LEDGER row during both delayed close AND ledger sync
      const fnName = `fail_ledger_update_${id.replace(/-/g, "_")}`;
      const trigName = `trg_${fnName}`;
      await db.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$
        BEGIN
          IF NEW.id = '${id}' AND NEW.kind = 'LEDGER' THEN
            RAISE EXCEPTION 'simulated postgres write failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
      `);
      await db.$executeRawUnsafe(`
        CREATE TRIGGER ${trigName}
        BEFORE UPDATE ON "TradeLifecycleEntry"
        FOR EACH ROW EXECUTE FUNCTION ${fnName}();
      `);

      try {
        // 8a. Delayed close persistence failure -> emits persistence alert & throws
        const alertsBeforeCloseFail = alerts.length;
        brokerExit1 = {
          ...order(exit1Id, "PARTIALLY_FILLED", 7, 115),
          side: "SELL",
          clientOrderId: client1,
          isCanceled: true,
          rawStatus: "canceled",
        };
        releaseClose1.resolve(brokerExit1);
        await assert.rejects(close1Promise, /could not be saved/i);
        assert.ok(
          alerts.slice(alertsBeforeCloseFail).some((m) => m.includes(exit1Id)),
          "Delayed close DB failure must emit persistence alert"
        );

        // 8b. Ledger sync persistence failure -> emits persistence alert & throws
        const alertsBeforeSyncFail = alerts.length;
        await assert.rejects(syncBrokerTrade(id), /could not be saved/i);
        assert.ok(
          alerts.slice(alertsBeforeSyncFail).some((m) => m.includes(exit1Id) || m.includes(entryOrderId)),
          "Ledger sync DB failure must emit persistence alert"
        );
      } finally {
        await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${trigName} ON "TradeLifecycleEntry";`);
        await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS ${fnName}();`);
      }
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }
});

test("stale concurrent post-finalization syncs and delayed closes cannot overwrite newer exit/entry price corrections or clear active cooldowns, while legitimate newer corrections are accepted", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;
  const { isTickerOnCooldown } = await import("../tradeGatekeeper");

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { content?: string };
        alerts.push(parsed.content ?? body);
      } catch {
        alerts.push(body);
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => alertServer.listen(0, "127.0.0.1", resolve));
  const address = alertServer.address() as { port: number };
  const prevWebhook = process.env.DISCORD_WEBHOOK_URL;
  process.env.DISCORD_WEBHOOK_URL = `http://127.0.0.1:${address.port}/alert`;
  t.after(async () => {
    if (prevWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prevWebhook;
    await new Promise<void>((resolve) => alertServer.close(() => resolve()));
  });

  // Scenarios 1, 2, 3, 5: Exact Codex reproduction (10 @ $100; exit1 4 @ $115, exit2 6 @ $90.50 -> $3 profit;
  // Sync A fetches stale $115 and holds on exit2; Sync B updates exit1 -> $114 (-$1 loss, cooldown ACTIVE);
  // Sync A releases stale snapshot -> MUST refetch and preserve -$1 loss & active cooldown;
  // plus stale delayed close, legitimate forward correction ($113.50), timestamp-ordered correction, and unorderable stale replica)
  {
    const id = randomUUID();
    const entryOrderId = `entry-stale-exit-${id}`;
    const exit1Id = `exit1-stale-exit-${id}`;
    const exit2Id = `exit2-stale-exit-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let client2 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();

    let brokerExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      isCanceled: true,
      rawStatus: "canceled",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 90.5),
      side: "SELL",
      qty: 6,
    };

    let holdNextExit2Fetch = false;
    const syncAHeldOnExit2 = createDeferred<void>();
    const releaseSyncAExit2 = createDeferred<BrokerOrderResponse>();

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      client2 = opts?.clientOrderId || "";
      assert.equal(qty, 6);
      return { ...brokerExit2, clientOrderId: client2 };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...brokerExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...brokerExit1, clientOrderId: client1 };
      if (oid === exit2Id) {
        if (holdNextExit2Fetch) {
          holdNextExit2Fetch = false;
          syncAHeldOnExit2.resolve();
          return releaseSyncAExit2.promise;
        }
        return { ...brokerExit2, clientOrderId: client2 };
      }
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });

      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);

      // Finalize trade with exit1 (4 @ $115) + exit2 (6 @ $90.50) -> gross $1003 - $1000 = $3 Win, cooldown OFF
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(Number(finalized.profitLoss?.toFixed(4)), 3);
      assert.equal(finalized.outcome, "Win");
      assert.equal(isTickerOnCooldown("NVDA", [finalized], new Date()), false);

      // Start Sync A: fetches stale exit1 ($115), then holds on exit2
      holdNextExit2Fetch = true;
      const syncAPromise = syncBrokerTrade(id);
      await syncAHeldOnExit2.promise;

      // Broker settles exit1 at $114 -> Sync B updates ledger to -$1 Loss and activates cooldown
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 114),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      const syncBResult = await syncBrokerTrade(id);
      assert.ok(syncBResult && "recordType" in syncBResult);
      assert.equal(Number(syncBResult.profitLoss?.toFixed(4)), -1);
      assert.equal(syncBResult.outcome, "Loss");
      assert.equal(isTickerOnCooldown("NVDA", [syncBResult], new Date()), true);

      // Release Sync A with its stale exit2 response -> MUST detect ledger drift, refetch fresh $114,
      // and NEVER overwrite -$1 Loss back to $3 Win or clear cooldown!
      releaseSyncAExit2.resolve({ ...brokerExit2, clientOrderId: client2 });
      const syncAResult = await syncAPromise;
      assert.ok(syncAResult && "recordType" in syncAResult);
      assert.equal(Number(syncAResult.profitLoss?.toFixed(4)), -1);
      assert.equal(syncAResult.outcome, "Loss");
      assert.equal(syncAResult.brokerExitFills?.[exit1Id]?.avgFillPrice, 114);
      assert.equal(syncAResult.brokerReconciliationRequired, undefined);

      const afterSyncAPersisted = JSON.parse(
        (await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson
      );
      assert.equal(Number(afterSyncAPersisted.profitLoss?.toFixed(4)), -1);
      assert.equal(afterSyncAPersisted.outcome, "Loss");
      assert.equal(afterSyncAPersisted.brokerPostFinalizationHistory?.length, 1);
      assert.equal(isTickerOnCooldown("NVDA", [afterSyncAPersisted], new Date()), true);

      // Delayed close1 response arrives with stale $115 -> revalidates against broker ($114) and preserves -$1 Loss!
      releaseClose1.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      });
      const delayedCloseRes = await close1Promise;
      assert.ok(delayedCloseRes && "recordType" in delayedCloseRes);
      assert.equal(Number(delayedCloseRes.profitLoss?.toFixed(4)), -1);
      assert.equal(delayedCloseRes.outcome, "Loss");
      assert.equal(isTickerOnCooldown("NVDA", [delayedCloseRes], new Date()), true);

      // Scenario 5a: Legitimate newer forward price correction ($114 -> $113.50) IS still accepted cleanly!
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 113.5),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
        updatedAt: "2026-01-01T00:10:00.000Z",
      };
      const newerForward = await syncBrokerTrade(id);
      assert.ok(newerForward && "recordType" in newerForward);
      assert.equal(Number(newerForward.profitLoss?.toFixed(4)), -3);
      assert.equal(newerForward.outcome, "Loss");
      assert.equal(newerForward.brokerExitFills?.[exit1Id]?.avgFillPrice, 113.5);
      assert.equal(newerForward.brokerReconciliationRequired, undefined);
      assert.equal(newerForward.brokerPostFinalizationHistory?.length, 2);

      // Older broker timestamp snapshot ($115 with updatedAt 00:05 < 00:10) is ignored without dispute or overwrite!
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
        updatedAt: "2026-01-01T00:05:00.000Z",
      };
      const olderTsSync = await syncBrokerTrade(id);
      assert.ok(olderTsSync && "recordType" in olderTsSync);
      assert.equal(Number(olderTsSync.profitLoss?.toFixed(4)), -3);
      assert.equal(olderTsSync.brokerExitFills?.[exit1Id]?.avgFillPrice, 113.5);
      assert.equal(olderTsSync.brokerReconciliationRequired, undefined);

      // Unorderable superseded price ($115 with equal/unorderable timestamp 00:10) MUST require reconciliation instead of silently flipping Loss -> Win!
      const alertsBeforeConflict = alerts.length;
      brokerExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
        updatedAt: "2026-01-01T00:10:00.000Z",
      };
      const unorderable = await syncBrokerTrade(id);
      assert.ok(unorderable && "recordType" in unorderable);
      assert.equal(unorderable.brokerReconciliationRequired, true);
      assert.equal(unorderable.brokerReconciliationStatus, "DISPUTED");
      assert.equal(unorderable.profitLoss, null);
      assert.equal(unorderable.outcome, undefined);
      assert.equal(alerts.slice(alertsBeforeConflict).length, 1);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 4: Equivalent stale entry-price correction cannot overwrite newer entry price or clear cooldown
  {
    const id = randomUUID();
    const entryOrderId = `entry-stale-entry-${id}`;
    const exitOrderId = `exit-stale-entry-${id}`;
    let brokerEntry: BrokerOrderResponse = order(entryOrderId, "FILLED", 10, 100);
    const brokerExit: BrokerOrderResponse = {
      ...order(exitOrderId, "FILLED", 10, 100.3),
      side: "SELL",
    };

    let holdNextExitFetch = false;
    const syncAHeldOnExit = createDeferred<void>();
    const releaseSyncAExit = createDeferred<BrokerOrderResponse>();

    t.mock.method(alpaca, "submitOrder", async () => brokerEntry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", _q: number, _ref?: number, opts?: { clientOrderId?: string }) => ({
      ...brokerExit,
      clientOrderId: opts?.clientOrderId,
    }));
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return brokerEntry;
      if (oid === exitOrderId) {
        if (holdNextExitFetch) {
          holdNextExitFetch = false;
          syncAHeldOnExit.resolve();
          return releaseSyncAExit.promise;
        }
        return brokerExit;
      }
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(Number(finalized.profitLoss?.toFixed(4)), 3);
      assert.equal(finalized.outcome, "Win");
      assert.equal(isTickerOnCooldown("NVDA", [finalized], new Date()), false);

      // Start Sync A: fetches stale entry ($100), holds on exit
      holdNextExitFetch = true;
      const syncAPromise = syncBrokerTrade(id);
      await syncAHeldOnExit.promise;

      // Broker settles entry at $100.40 -> Sync B updates ledger to -$1 Loss & activates cooldown
      brokerEntry = order(entryOrderId, "FILLED", 10, 100.4);
      const syncB = await syncBrokerTrade(id);
      assert.ok(syncB && "recordType" in syncB);
      assert.equal(Number(syncB.entryPrice?.toFixed(4)), 100.4);
      assert.equal(Number(syncB.profitLoss?.toFixed(4)), -1);
      assert.equal(syncB.outcome, "Loss");
      assert.equal(isTickerOnCooldown("NVDA", [syncB], new Date()), true);

      // Release Sync A -> MUST refetch fresh entry ($100.40) and preserve -$1 Loss & active cooldown!
      releaseSyncAExit.resolve(brokerExit);
      const syncA = await syncAPromise;
      assert.ok(syncA && "recordType" in syncA);
      assert.equal(Number(syncA.entryPrice?.toFixed(4)), 100.4);
      assert.equal(Number(syncA.profitLoss?.toFixed(4)), -1);
      assert.equal(syncA.outcome, "Loss");
      assert.equal(isTickerOnCooldown("NVDA", [syncA], new Date()), true);

      const persisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(Number(persisted.entryPrice?.toFixed(4)), 100.4);
      assert.equal(Number(persisted.profitLoss?.toFixed(4)), -1);
      assert.equal(persisted.brokerPostFinalizationHistory?.length, 1);
      assert.equal(persisted.brokerPostFinalizationHistory?.[0]?.orderId, entryOrderId);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }
});

test("post-finalization audit history accurately attributes second-exit-only, multi-order, and entry-only corrections without spurious duplicate events", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;

  const id = randomUUID();
  const entryOrderId = `entry-attr-${id}`;
  const exit1Id = `exit1-attr-${id}`;
  const exit2Id = `exit2-attr-${id}`;
  let entryClientId = "";
  let client1 = "";
  let client2 = "";
  let closeCalls = 0;
  const close1Entered = createDeferred<void>();
  const releaseClose1 = createDeferred<BrokerOrderResponse | null>();

  let brokerEntry: BrokerOrderResponse = {
    ...order(entryOrderId, "FILLED", 10, 100),
    fees: 0,
  };
  let brokerExit1: BrokerOrderResponse = {
    ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
    side: "SELL",
    fees: 0,
    isCanceled: true,
    rawStatus: "canceled",
  };
  let brokerExit2: BrokerOrderResponse = {
    ...order(exit2Id, "FILLED", 6, 110),
    side: "SELL",
    qty: 6,
    fees: 0,
  };

  t.mock.method(alpaca, "submitOrder", async (req: { clientOrderId?: string }) => {
    entryClientId = req.clientOrderId || "";
    brokerEntry = { ...brokerEntry, clientOrderId: entryClientId };
    return brokerEntry;
  });
  t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
    closeCalls += 1;
    if (closeCalls === 1) {
      client1 = opts?.clientOrderId || "";
      close1Entered.resolve();
      return releaseClose1.promise;
    }
    client2 = opts?.clientOrderId || "";
    assert.equal(qty, 6);
    return { ...brokerExit2, clientOrderId: client2 };
  });
  t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
    cid === client1 ? { ...brokerExit1, clientOrderId: client1 } : null
  );
  t.mock.method(alpaca, "getOrder", async (oid: string) => {
    if (oid === entryOrderId) return { ...brokerEntry, clientOrderId: entryClientId };
    if (oid === exit1Id) return { ...brokerExit1, clientOrderId: client1 };
    if (oid === exit2Id) return { ...brokerExit2, clientOrderId: client2 };
    return null;
  });

  try {
    await seedWatchlist(id, "NVDA");
    await executeBrokerTrade(id, { quantity: 10 });

    const close1Promise = closeBrokerTrade(id, "Win");
    await close1Entered.promise;
    await syncBrokerTrade(id);
    const finalized = await closeBrokerTrade(id, "Win");
    assert.ok(finalized && "recordType" in finalized);
    assert.equal(finalized.profitLoss, 120);

    // Resolve matching close1 so it doesn't linger
    releaseClose1.resolve({ ...brokerExit1, clientOrderId: client1 });
    await close1Promise;

    // Scenario 6: Update ONLY exit2 ($110 -> $110.50, fees $0 -> $0.75); leave exit1 unchanged!
    brokerExit2 = {
      ...order(exit2Id, "FILLED", 6, 110.5),
      side: "SELL",
      qty: 6,
      fees: 0.75,
    };
    const afterExit2Only = await syncBrokerTrade(id);
    assert.ok(afterExit2Only && "recordType" in afterExit2Only);
    // Blended exitPrice = (4*115 + 6*110.5)/10 = 112.3; profit = 123 - 0.75 = 122.25
    assert.equal(Number(afterExit2Only.profitLoss?.toFixed(4)), 122.25);
    assert.equal(afterExit2Only.brokerPostFinalizationHistory?.length, 1);
    const ev1 = afterExit2Only.brokerPostFinalizationHistory![0];
    assert.equal(ev1.orderId, exit2Id, "History event MUST attribute exit2, NOT exit1");
    assert.equal(ev1.clientOrderId, client2);
    assert.deepEqual(ev1.affectedOrderIds, [exit2Id]);
    assert.deepEqual(ev1.affectedClientOrderIds, [client2]);
    assert.equal(ev1.orderChanges?.length, 1);
    assert.deepEqual(ev1.orderChanges?.[0], {
      role: "exit",
      orderId: exit2Id,
      clientOrderId: client2,
      previousFilledQty: 6,
      nextFilledQty: 6,
      previousPrice: 110,
      nextPrice: 110.5,
      previousFees: 0,
      nextFees: 0.75,
    });

    // Scenario 9a: Repeated identical evidence produces ZERO additional history events
    const prevUpdatedAt1 = afterExit2Only.updatedAt;
    const repeat1 = await syncBrokerTrade(id);
    assert.ok(repeat1 && "recordType" in repeat1);
    assert.equal(repeat1.updatedAt, prevUpdatedAt1);
    assert.equal(repeat1.brokerPostFinalizationHistory?.length, 1);

    // Scenario 7: Simultaneous multi-order corrections (BOTH exit1 AND exit2 change in one sync)
    brokerExit1 = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115.5),
      side: "SELL",
      fees: 0.25,
      isCanceled: true,
      rawStatus: "canceled",
    };
    brokerExit2 = {
      ...order(exit2Id, "FILLED", 6, 111),
      side: "SELL",
      qty: 6,
      fees: 1.0,
    };
    const afterMulti = await syncBrokerTrade(id);
    assert.ok(afterMulti && "recordType" in afterMulti);
    // Blended = (4*115.5 + 6*111)/10 = 112.8; fees = 1.25; profit = 128 - 1.25 = 126.75
    assert.equal(Number(afterMulti.profitLoss?.toFixed(4)), 126.75);
    assert.equal(afterMulti.brokerPostFinalizationHistory?.length, 2);
    const ev2 = afterMulti.brokerPostFinalizationHistory![1];
    assert.deepEqual(ev2.affectedOrderIds, [exit1Id, exit2Id]);
    assert.deepEqual(ev2.affectedClientOrderIds, [client1, client2]);
    assert.equal(ev2.orderChanges?.length, 2);
    assert.equal(ev2.orderChanges?.[0]?.orderId, exit1Id);
    assert.equal(ev2.orderChanges?.[0]?.previousPrice, 115);
    assert.equal(ev2.orderChanges?.[0]?.nextPrice, 115.5);
    assert.equal(ev2.orderChanges?.[0]?.previousFees, 0);
    assert.equal(ev2.orderChanges?.[0]?.nextFees, 0.25);
    assert.equal(ev2.orderChanges?.[1]?.orderId, exit2Id);
    assert.equal(ev2.orderChanges?.[1]?.previousPrice, 110.5);
    assert.equal(ev2.orderChanges?.[1]?.nextPrice, 111);
    assert.equal(ev2.orderChanges?.[1]?.previousFees, 0.75);
    assert.equal(ev2.orderChanges?.[1]?.nextFees, 1.0);

    // Scenario 8: Entry-only fee and price correction ($100 -> $100.25, entry fees $0 -> $1.00)
    brokerEntry = {
      ...order(entryOrderId, "FILLED", 10, 100.25),
      fees: 1.0,
      clientOrderId: entryClientId,
    };
    const afterEntryOnly = await syncBrokerTrade(id);
    assert.ok(afterEntryOnly && "recordType" in afterEntryOnly);
    // Gross = (112.8 - 100.25)*10 = 125.5; totalFees = 1.0 + 0.25 + 1.0 = 2.25; profit = 123.25
    assert.equal(Number(afterEntryOnly.entryPrice?.toFixed(4)), 100.25);
    assert.equal(Number(afterEntryOnly.fees?.toFixed(4)), 2.25);
    assert.equal(Number(afterEntryOnly.profitLoss?.toFixed(4)), 123.25);
    assert.equal(afterEntryOnly.brokerPostFinalizationHistory?.length, 3);
    const ev3 = afterEntryOnly.brokerPostFinalizationHistory![2];
    assert.equal(ev3.orderId, entryOrderId, "Entry-only correction MUST attribute entryOrderId");
    assert.equal(ev3.clientOrderId, entryClientId);
    assert.deepEqual(ev3.affectedOrderIds, [entryOrderId]);
    assert.equal(ev3.orderChanges?.length, 1);
    assert.deepEqual(ev3.orderChanges?.[0], {
      role: "entry",
      orderId: entryOrderId,
      clientOrderId: entryClientId,
      previousFilledQty: 10,
      nextFilledQty: 10,
      previousPrice: 100,
      nextPrice: 100.25,
      previousFees: 0,
      nextFees: 1.0,
    });

    // Scenario 9b: Repeated identical evidence produces zero additional history events & preserves original snapshot
    const prevUpdatedAt3 = afterEntryOnly.updatedAt;
    const repeat3 = await syncBrokerTrade(id);
    assert.ok(repeat3 && "recordType" in repeat3);
    assert.equal(repeat3.updatedAt, prevUpdatedAt3);
    assert.equal(repeat3.brokerPostFinalizationHistory?.length, 3);
    assert.equal(repeat3.brokerOriginalLedgerSnapshot?.entryPrice, 100);
    assert.equal(repeat3.brokerOriginalLedgerSnapshot?.exitPrice, 112);
    assert.equal(repeat3.brokerOriginalLedgerSnapshot?.profitLoss, 120);
  } finally {
    await db.tradeLifecycleEntry.deleteMany({ where: { id } });
  }
});

test("newer broker evidence timestamps persist with unchanged prices across exits, entries, and protective legs without spurious history events, blocking intermediate stale prices", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;
  const { isTickerOnCooldown } = await import("../tradeGatekeeper");

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { content?: string };
        alerts.push(parsed.content ?? body);
      } catch {
        alerts.push(body);
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => alertServer.listen(0, "127.0.0.1", resolve));
  const address = alertServer.address() as { port: number };
  const prevWebhook = process.env.DISCORD_WEBHOOK_URL;
  process.env.DISCORD_WEBHOOK_URL = `http://127.0.0.1:${address.port}/alert`;
  t.after(async () => {
    if (prevWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prevWebhook;
    await new Promise<void>((resolve) => alertServer.close(() => resolve()));
  });

  // Scenario 1 & 4: Exit timestamp advancement (15:10 $114 -> 15:05 $115 -> 15:30 $114 -> 15:20 $115)
  {
    const id = randomUUID();
    const entryOrderId = `entry-ts-exit-${id}`;
    const exit1Id = `exit1-ts-exit-${id}`;
    const exit2Id = `exit2-ts-exit-${id}`;
    const entry: BrokerOrderResponse = {
      ...order(entryOrderId, "FILLED", 10, 100),
      updatedAt: "2026-01-01T15:00:00.000Z",
    };
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let brokerExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      isCanceled: true,
      rawStatus: "canceled",
      updatedAt: "2026-01-01T15:01:00.000Z",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 90.5),
      side: "SELL",
      qty: 6,
      updatedAt: "2026-01-01T15:02:00.000Z",
    };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...brokerExit2, qty, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...brokerExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...brokerExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.brokerEntryEvidenceUpdatedAt, "2026-01-01T15:00:00.000Z");
      assert.equal(finalized.brokerExitFills?.[exit1Id]?.evidenceUpdatedAt, "2026-01-01T15:01:00.000Z");
      assert.equal(Number(finalized.profitLoss?.toFixed(4)), 3);

      releaseClose1.resolve({ ...brokerExit1, clientOrderId: client1 });
      await close1Promise;

      const alertsBefore = alerts.length;
      // 1. 15:10 corrected exit price $114 -> -$1 loss, cooldown active
      brokerExit1 = { ...brokerExit1, fillPrice: 114, updatedAt: "2026-01-01T15:10:00.000Z" };
      const step1 = await syncBrokerTrade(id);
      assert.ok(step1 && "recordType" in step1);
      assert.equal(Number(step1.profitLoss?.toFixed(4)), -1);
      assert.equal(step1.outcome, "Loss");
      assert.equal(step1.brokerExitFills?.[exit1Id]?.evidenceUpdatedAt, "2026-01-01T15:10:00.000Z");
      assert.equal(step1.brokerPostFinalizationHistory?.length, 1);
      assert.equal(isTickerOnCooldown("NVDA", [step1], new Date()), true);

      // 2. 15:05 stale exit price $115 -> ignored
      brokerExit1 = { ...brokerExit1, fillPrice: 115, updatedAt: "2026-01-01T15:05:00.000Z" };
      const step2 = await syncBrokerTrade(id);
      assert.ok(step2 && "recordType" in step2);
      assert.equal(Number(step2.profitLoss?.toFixed(4)), -1);
      assert.equal(step2.brokerExitFills?.[exit1Id]?.evidenceUpdatedAt, "2026-01-01T15:10:00.000Z");
      assert.equal(step2.brokerPostFinalizationHistory?.length, 1);

      // 3. 15:30 unchanged exit price $114 -> persists 15:30 timestamp WITHOUT creating history event or alert!
      brokerExit1 = { ...brokerExit1, fillPrice: 114, updatedAt: "2026-01-01T15:30:00.000Z" };
      const step3 = await syncBrokerTrade(id);
      assert.ok(step3 && "recordType" in step3);
      assert.equal(Number(step3.profitLoss?.toFixed(4)), -1);
      assert.equal(step3.brokerExitFills?.[exit1Id]?.evidenceUpdatedAt, "2026-01-01T15:30:00.000Z");
      assert.equal(step3.brokerPostFinalizationHistory?.length, 1, "Timestamp-only update must NOT add financial history event");
      const persistedStep3 = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(persistedStep3.brokerExitFills?.[exit1Id]?.evidenceUpdatedAt, "2026-01-01T15:30:00.000Z");

      // Identical 15:30 repeat is completely idempotent (updatedAt unchanged)
      const step3Repeat = await syncBrokerTrade(id);
      assert.ok(step3Repeat && "recordType" in step3Repeat);
      assert.equal(step3Repeat.updatedAt, step3.updatedAt);

      // 4. 15:20 intermediate stale exit price $115 (< 15:30) -> MUST be ignored; -$1 loss & cooldown stay intact!
      brokerExit1 = { ...brokerExit1, fillPrice: 115, updatedAt: "2026-01-01T15:20:00.000Z" };
      const step4 = await syncBrokerTrade(id);
      assert.ok(step4 && "recordType" in step4);
      assert.equal(Number(step4.profitLoss?.toFixed(4)), -1);
      assert.equal(step4.outcome, "Loss");
      assert.equal(step4.brokerExitFills?.[exit1Id]?.avgFillPrice, 114);
      assert.equal(step4.brokerExitFills?.[exit1Id]?.evidenceUpdatedAt, "2026-01-01T15:30:00.000Z");
      assert.equal(step4.brokerReconciliationRequired, undefined);
      assert.equal(step4.brokerPostFinalizationHistory?.length, 1);
      assert.equal(isTickerOnCooldown("NVDA", [step4], new Date()), true);
      assert.equal(alerts.length, alertsBefore);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 2: Entry timestamp advancement (15:10 $100.40 -> 15:05 $100 -> 15:30 $100.40 -> 15:20 $100)
  {
    const id = randomUUID();
    const entryOrderId = `entry-ts-entry-${id}`;
    const exitOrderId = `exit-ts-entry-${id}`;
    let brokerEntry: BrokerOrderResponse = {
      ...order(entryOrderId, "FILLED", 10, 100),
      updatedAt: "2026-01-01T15:00:00.000Z",
    };
    const brokerExit: BrokerOrderResponse = {
      ...order(exitOrderId, "FILLED", 10, 100.3),
      side: "SELL",
      updatedAt: "2026-01-01T15:01:00.000Z",
    };

    t.mock.method(alpaca, "submitOrder", async () => brokerEntry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", _q: number, _ref?: number, opts?: { clientOrderId?: string }) => ({
      ...brokerExit,
      clientOrderId: opts?.clientOrderId,
    }));
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return brokerEntry;
      if (oid === exitOrderId) return brokerExit;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.brokerEntryEvidenceUpdatedAt, "2026-01-01T15:00:00.000Z");
      assert.equal(Number(finalized.profitLoss?.toFixed(4)), 3);

      const alertsBefore = alerts.length;
      // 15:10 $100.40 -> -$1 loss, cooldown active
      brokerEntry = { ...brokerEntry, fillPrice: 100.4, updatedAt: "2026-01-01T15:10:00.000Z" };
      const e1 = await syncBrokerTrade(id);
      assert.ok(e1 && "recordType" in e1);
      assert.equal(Number(e1.profitLoss?.toFixed(4)), -1);
      assert.equal(e1.brokerEntryEvidenceUpdatedAt, "2026-01-01T15:10:00.000Z");
      assert.equal(e1.brokerPostFinalizationHistory?.length, 1);

      // 15:30 unchanged $100.40 -> persists 15:30 without history event
      brokerEntry = { ...brokerEntry, fillPrice: 100.4, updatedAt: "2026-01-01T15:30:00.000Z" };
      const e2 = await syncBrokerTrade(id);
      assert.ok(e2 && "recordType" in e2);
      assert.equal(e2.brokerEntryEvidenceUpdatedAt, "2026-01-01T15:30:00.000Z");
      assert.equal(e2.brokerPostFinalizationHistory?.length, 1);

      // 15:20 stale $100 (< 15:30) -> MUST be ignored; -$1 loss & cooldown stay intact!
      brokerEntry = { ...brokerEntry, fillPrice: 100, updatedAt: "2026-01-01T15:20:00.000Z" };
      const e3 = await syncBrokerTrade(id);
      assert.ok(e3 && "recordType" in e3);
      assert.equal(Number(e3.entryPrice?.toFixed(4)), 100.4);
      assert.equal(Number(e3.profitLoss?.toFixed(4)), -1);
      assert.equal(e3.outcome, "Loss");
      assert.equal(e3.brokerEntryEvidenceUpdatedAt, "2026-01-01T15:30:00.000Z");
      assert.equal(e3.brokerReconciliationRequired, undefined);
      assert.equal(isTickerOnCooldown("NVDA", [e3], new Date()), true);
      assert.equal(alerts.length, alertsBefore);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 3: Protective child-order timestamp advancement (15:10 $99.90 -> 15:30 $99.90 -> 15:20 $100.30)
  {
    const id = randomUUID();
    const entryOrderId = `entry-ts-prot-${id}`;
    const tpId = `tp-ts-prot-${id}`;
    const slId = `sl-ts-prot-${id}`;
    let parentOrder: BrokerOrderResponse = {
      ...order(entryOrderId, "FILLED", 10, 100),
      updatedAt: "2026-01-01T15:00:00.000Z",
      legs: [
        { orderId: tpId, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "take_profit" },
        { orderId: slId, side: "SELL", qty: 10, filledQty: 0, status: "SUBMITTED", fillPrice: null, filledAt: null, role: "stop_loss" },
      ],
    };

    t.mock.method(alpaca, "submitOrder", async () => parentOrder);
    t.mock.method(alpaca, "getOrder", async (oid: string) => (oid === entryOrderId ? parentOrder : null));

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });

      // Protective TP fills 10 @ $100.30 ($3 Win) and SL cancels -> finalizes to LEDGER
      parentOrder = {
        ...order(entryOrderId, "FILLED", 10, 100),
        updatedAt: "2026-01-01T15:00:00.000Z",
        legs: [
          {
            orderId: tpId,
            side: "SELL",
            qty: 10,
            filledQty: 10,
            status: "FILLED",
            fillPrice: 100.3,
            filledAt: "2026-01-01T15:02:00.000Z",
            updatedAt: "2026-01-01T15:02:00.000Z",
            role: "take_profit",
          },
          { orderId: slId, side: "SELL", qty: 10, filledQty: 0, status: "CANCELED", isCanceled: true, fillPrice: null, filledAt: null, role: "stop_loss" },
        ],
      };
      const finalized = await syncBrokerTrade(id);
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(Number(finalized.profitLoss?.toFixed(4)), 3);
      assert.equal(finalized.brokerExitFills?.[tpId]?.evidenceUpdatedAt, "2026-01-01T15:02:00.000Z");

      const alertsBefore = alerts.length;
      // 15:10 protective TP settles at $99.90 -> -$1 loss, cooldown active
      parentOrder = {
        ...parentOrder,
        legs: [
          { ...parentOrder.legs![0], fillPrice: 99.9, updatedAt: "2026-01-01T15:10:00.000Z" },
          parentOrder.legs![1],
        ],
      };
      const p1 = await syncBrokerTrade(id);
      assert.ok(p1 && "recordType" in p1);
      assert.equal(Number(p1.profitLoss?.toFixed(4)), -1);
      assert.equal(p1.brokerExitFills?.[tpId]?.evidenceUpdatedAt, "2026-01-01T15:10:00.000Z");
      assert.equal(p1.brokerPostFinalizationHistory?.length, 1);

      // 15:30 unchanged $99.90 -> persists 15:30 without history event
      parentOrder = {
        ...parentOrder,
        legs: [
          { ...parentOrder.legs![0], fillPrice: 99.9, updatedAt: "2026-01-01T15:30:00.000Z" },
          parentOrder.legs![1],
        ],
      };
      const p2 = await syncBrokerTrade(id);
      assert.ok(p2 && "recordType" in p2);
      assert.equal(p2.brokerExitFills?.[tpId]?.evidenceUpdatedAt, "2026-01-01T15:30:00.000Z");
      assert.equal(p2.brokerPostFinalizationHistory?.length, 1);

      // 15:20 stale $100.30 (< 15:30) -> MUST be ignored; -$1 loss & cooldown stay intact!
      parentOrder = {
        ...parentOrder,
        legs: [
          { ...parentOrder.legs![0], fillPrice: 100.3, updatedAt: "2026-01-01T15:20:00.000Z" },
          parentOrder.legs![1],
        ],
      };
      const p3 = await syncBrokerTrade(id);
      assert.ok(p3 && "recordType" in p3);
      assert.equal(Number(p3.profitLoss?.toFixed(4)), -1);
      assert.equal(p3.outcome, "Loss");
      assert.equal(p3.brokerExitFills?.[tpId]?.avgFillPrice, 99.9);
      assert.equal(p3.brokerExitFills?.[tpId]?.evidenceUpdatedAt, "2026-01-01T15:30:00.000Z");
      assert.equal(p3.brokerReconciliationRequired, undefined);
      assert.equal(isTickerOnCooldown("NVDA", [p3], new Date()), true);
      assert.equal(alerts.length, alertsBefore);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }
});

test("delayed-close revalidation preserves increased fills, overfills, and contradictory reduced/zero terminal quantities across all price branches and concurrent revalidations", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;

  const alerts: string[] = [];
  const alertServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(body) as { content?: string };
        alerts.push(parsed.content ?? body);
      } catch {
        alerts.push(body);
      }
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((resolve) => alertServer.listen(0, "127.0.0.1", resolve));
  const address = alertServer.address() as { port: number };
  const prevWebhook = process.env.DISCORD_WEBHOOK_URL;
  process.env.DISCORD_WEBHOOK_URL = `http://127.0.0.1:${address.port}/alert`;
  t.after(async () => {
    if (prevWebhook === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prevWebhook;
    await new Promise<void>((resolve) => alertServer.close(() => resolve()));
  });

  // Scenarios 5, 6, 7: Revalidation returning 7 confirmed fills with original ($115), delayed ($116), and third ($117) prices
  for (const freshPrice of [115, 116, 117]) {
    const id = randomUUID();
    const entryOrderId = `entry-reval-${freshPrice}-${id}`;
    const exit1Id = `exit1-reval-${freshPrice}-${id}`;
    const exit2Id = `exit2-reval-${freshPrice}-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let freshExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      isCanceled: true,
      rawStatus: "canceled",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 110),
      side: "SELL",
      qty: 6,
    };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...brokerExit2, qty, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...freshExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...freshExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);
      assert.equal(finalized.profitLoss, 120);

      // Broker now reports 7 confirmed fills at freshPrice ($115, $116, or $117) while delayed exit1 reports 4 @ $116!
      const alertsBefore = alerts.length;
      freshExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 7, freshPrice),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      releaseClose1.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 116),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      });

      await assert.rejects(close1Promise, /Post-finalization broker discrepancy/i);

      const persisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(persisted.brokerCumulativeExitQty, 13, `freshPrice=${freshPrice} must immediately record 13 total exits`);
      assert.equal(persisted.brokerOverfillQty, 3);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.filledQty, 7);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.avgFillPrice, freshPrice);
      assert.equal(persisted.brokerReconciliationRequired, true);
      assert.equal(persisted.brokerReconciliationStatus, "DISPUTED");
      assert.equal(persisted.profitLoss, null);
      assert.equal(persisted.outcome, undefined);
      assert.equal(persisted.brokerOriginalLedgerSnapshot?.profitLoss, 120);
      assert.equal(persisted.brokerPostFinalizationHistory?.length, 1);
      assert.equal(persisted.brokerPostFinalizationHistory?.[0]?.orderId, exit1Id);
      assert.equal(persisted.brokerPostFinalizationHistory?.[0]?.orderChanges?.[0]?.nextFilledQty, 7);
      assert.equal(alerts.slice(alertsBefore).length, 1);
      assert.equal(closeCalls, 2, "Must NEVER submit corrective broker orders");

      // Repeated sync after revalidation emits ZERO duplicate alerts
      const alertsBeforeResync = alerts.length;
      const resync = await syncBrokerTrade(id);
      assert.ok(resync && "recordType" in resync);
      assert.equal(resync.brokerCumulativeExitQty, 13);
      assert.equal(resync.brokerReconciliationRequired, true);
      assert.equal(alerts.length, alertsBeforeResync);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 8: Revalidation returning contradictory reduced (2) or zero (0) terminal quantities
  for (const regressed of [
    { label: "zero", qty: 0, status: "CANCELED" as const, price: null },
    { label: "reduced", qty: 2, status: "PARTIALLY_FILLED" as const, price: 115 },
  ]) {
    const id = randomUUID();
    const entryOrderId = `entry-reval-${regressed.label}-${id}`;
    const exit1Id = `exit1-reval-${regressed.label}-${id}`;
    const exit2Id = `exit2-reval-${regressed.label}-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let freshExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      isCanceled: true,
      rawStatus: "canceled",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 110),
      side: "SELL",
      qty: 6,
    };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...brokerExit2, qty, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...freshExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...freshExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);

      const alertsBefore = alerts.length;
      freshExit1 = {
        ...order(exit1Id, regressed.status, regressed.qty, regressed.price),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      releaseClose1.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 116),
        side: "SELL",
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      });

      await assert.rejects(close1Promise, /Post-finalization broker discrepancy/i);

      const persisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.filledQty, 4, "Must preserve previously confirmed 4 fills monotonically");
      assert.equal(persisted.brokerCumulativeExitQty, 10);
      assert.equal(persisted.brokerReconciliationRequired, true);
      assert.equal(persisted.brokerReconciliationStatus, "DISPUTED");
      assert.equal(persisted.profitLoss, null);
      assert.equal(persisted.outcome, undefined);
      assert.equal(alerts.slice(alertsBefore).length, 1);
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }

  // Scenario 9: Concurrent revalidation (delayed close1 + concurrent syncBrokerTrade) with 7 fills -> 1 alert, zero lost evidence
  {
    const id = randomUUID();
    const entryOrderId = `entry-reval-conc-${id}`;
    const exit1Id = `exit1-reval-conc-${id}`;
    const exit2Id = `exit2-reval-conc-${id}`;
    const entry = order(entryOrderId, "FILLED", 10, 100);
    let client1 = "";
    let closeCalls = 0;
    const close1Entered = createDeferred<void>();
    const releaseClose1 = createDeferred<BrokerOrderResponse | null>();
    let freshExit1: BrokerOrderResponse = {
      ...order(exit1Id, "PARTIALLY_FILLED", 4, 115),
      side: "SELL",
      fees: 0,
      isCanceled: true,
      rawStatus: "canceled",
    };
    const brokerExit2: BrokerOrderResponse = {
      ...order(exit2Id, "FILLED", 6, 110),
      side: "SELL",
      qty: 6,
      fees: 0.5,
    };

    t.mock.method(alpaca, "submitOrder", async () => entry);
    t.mock.method(alpaca, "closePosition", async (_s: string, _side: "BUY" | "SELL", qty: number, _ref?: number, opts?: { clientOrderId?: string }) => {
      closeCalls += 1;
      if (closeCalls === 1) {
        client1 = opts?.clientOrderId || "";
        close1Entered.resolve();
        return releaseClose1.promise;
      }
      return { ...brokerExit2, qty, fees: 0, clientOrderId: opts?.clientOrderId };
    });
    t.mock.method(alpaca, "getOrderByClientOrderId", async (cid: string) =>
      cid === client1 ? { ...freshExit1, clientOrderId: client1 } : null
    );
    t.mock.method(alpaca, "getOrder", async (oid: string) => {
      if (oid === entryOrderId) return entry;
      if (oid === exit1Id) return { ...freshExit1, clientOrderId: client1 };
      if (oid === exit2Id) return brokerExit2;
      return null;
    });

    try {
      await seedWatchlist(id, "NVDA");
      await executeBrokerTrade(id, { quantity: 10 });
      const close1Promise = closeBrokerTrade(id, "Win");
      await close1Entered.promise;
      await syncBrokerTrade(id);
      const finalized = await closeBrokerTrade(id, "Win");
      assert.ok(finalized && "recordType" in finalized);

      const alertsBefore = alerts.length;
      freshExit1 = {
        ...order(exit1Id, "PARTIALLY_FILLED", 7, 115),
        side: "SELL",
        fees: 0.25,
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      };
      releaseClose1.resolve({
        ...order(exit1Id, "PARTIALLY_FILLED", 4, 116),
        side: "SELL",
        fees: 0.25,
        clientOrderId: client1,
        isCanceled: true,
        rawStatus: "canceled",
      });

      const results = await Promise.allSettled([close1Promise, syncBrokerTrade(id)]);
      assert.equal(results[1].status, "fulfilled");

      const persisted = JSON.parse((await db.tradeLifecycleEntry.findUnique({ where: { id } }))!.payloadJson);
      assert.equal(persisted.brokerCumulativeExitQty, 13);
      assert.equal(persisted.brokerOverfillQty, 3);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.filledQty, 7);
      assert.equal(persisted.brokerExitFills?.[exit1Id]?.fees, 0.25);
      assert.equal(persisted.brokerExitFills?.[exit2Id]?.fees, 0.5);
      assert.equal(persisted.fees, 0.75);
      assert.equal(persisted.brokerReconciliationRequired, true);
      assert.equal(persisted.brokerReconciliationStatus, "DISPUTED");
      assert.equal(persisted.profitLoss, null);
      assert.equal(alerts.slice(alertsBefore).length, 1, "Concurrent revalidation must emit exactly 1 deduplicated alert");
    } finally {
      await db.tradeLifecycleEntry.deleteMany({ where: { id } });
    }
  }
});

for (const entryFee of [0, 0.25]) {
  test(`active close preserves concurrent entry evidence and cooldown (fee ${entryFee})`, {
    skip: !process.env.TEST_DATABASE_URL,
  }, async (t) => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    const { isTickerOnCooldown } = await import("../tradeGatekeeper");
    const rows = (await getDb()).tradeLifecycleEntry;
    const id = randomUUID();
    const broker = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;
    const at = (minute: number) => `2026-01-01T15:${minute}:00.000Z`;
    let entry = { ...order(`entry-${id}`, "FILLED", 10, 100.40), updatedAt: at(10), fees: 0 };
    const exit: BrokerOrderResponse = {
      ...order(`exit-${id}`, "FILLED", 10, 100.30),
      side: "SELL", filledAt: at(31), updatedAt: at(31),
    };
    const started = createDeferred<void>();
    const reply = createDeferred<BrokerOrderResponse>();
    t.mock.method(broker, "submitOrder", async () => entry);
    t.mock.method(broker, "getOrder", async (oid: string) =>
      oid === entry.orderId ? entry : oid === exit.orderId ? exit : null
    );
    t.mock.method(broker, "getOrderByClientOrderId", async () => null);
    const close = t.mock.method(broker, "closePosition", async () => {
      started.resolve();
      return reply.promise;
    });
    const read = () => rows.findUniqueOrThrow({ where: { id } });
    let pending: ReturnType<typeof closeBrokerTrade> | undefined;
    try {
      await seedWatchlist(id);
      await executeBrokerTrade(id, { quantity: 10 });
      pending = closeBrokerTrade(id, "Loss");
      await Promise.race([started.promise, pending.then(() => assert.fail("Close never submitted"))]);

      // The broker confirms the same price while the exit submission is in flight.
      entry = { ...entry, updatedAt: at(30), fees: entryFee };
      await syncBrokerTrade(id);
      const closing = await read();
      const synced = JSON.parse(closing.payloadJson) as TradeEntry;
      assert.equal(closing.status, "Closing");
      assert.equal(synced.brokerEntryEvidenceUpdatedAt, at(30));
      assert.equal(synced.brokerEntryFees, entryFee);
      assert.ok(synced.brokerExitClientOrderId);

      reply.resolve(exit);
      await pending;
      const finalized = await read();
      const ledger = JSON.parse(finalized.payloadJson) as LedgerEntry;
      assert.equal(finalized.kind, "LEDGER");
      assert.equal(ledger.brokerEntryEvidenceUpdatedAt, at(30));
      assert.equal(ledger.brokerExitAttempts?.[synced.brokerExitClientOrderId]?.orderId, exit.orderId);
      assert.equal(ledger.fees, entryFee);
      assert.equal(Number(ledger.profitLoss?.toFixed(2)), -1 - entryFee);

      // An older price would turn the loss into a win and clear the cooldown.
      entry = { ...entry, updatedAt: at(20), fillPrice: 100 };
      await syncBrokerTrade(id);
      const stale = await read();
      assert.equal(stale.payloadJson, finalized.payloadJson);
      assert.equal(stale.updatedAt.getTime(), finalized.updatedAt.getTime());
      assert.equal(ledger.outcome, "Loss");
      assert.ok(isTickerOnCooldown("NVDA", [ledger]));

      entry = { ...entry, updatedAt: at(40), fillPrice: 100.50 };
      await syncBrokerTrade(id);
      await syncBrokerTrade(id);
      const corrected = JSON.parse((await read()).payloadJson) as LedgerEntry;
      assert.equal(corrected.brokerEntryEvidenceUpdatedAt, at(40));
      assert.equal(Number(corrected.profitLoss?.toFixed(2)), -2 - entryFee);
      assert.equal(corrected.brokerPostFinalizationHistory?.length, 1);
      assert.equal(close.mock.callCount(), 1);
    } finally {
      reply.resolve(exit);
      await pending?.catch(() => {});
      await rows.deleteMany({ where: { id } });
    }
  });
}

test("active close retains revised entry fills and protective orders discovered during submission", {
  skip: !process.env.TEST_DATABASE_URL,
}, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const rows = (await getDb()).tradeLifecycleEntry;
  const id = randomUUID();
  const broker = getBrokerConnector("ALPACA") as AlpacaBrokerConnector;
  let entry = order(`entry-${id}`, "FILLED", 10, 100);
  const stopId = `stop-${id}`;
  const exit = { ...order(`exit-${id}`, "FILLED", 10, 110), side: "SELL" as const };
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  t.mock.method(broker, "submitOrder", async () => entry);
  t.mock.method(broker, "getOrder", async (oid: string) => oid === entry.orderId ? entry : null);
  t.mock.method(broker, "getOrderByClientOrderId", async () => null);
  const close = t.mock.method(broker, "closePosition", async () => {
    // A correction to a previously terminal entry must stay flagged even if the
    // original ten-share exit fills before the operator reviews the discrepancy.
    entry = {
      ...order(entry.orderId, "FILLED", 12, 101), qty: 12, fees: 0.50,
      legs: [{
        orderId: stopId, side: "SELL", qty: 12, filledQty: 0, status: "SUBMITTED",
        fillPrice: null, filledAt: null, role: "stop_loss",
      }],
    };
    await syncBrokerTrade(id);
    return exit;
  });
  try {
    await seedWatchlist(id);
    await executeBrokerTrade(id, { quantity: 10 });
    await closeBrokerTrade(id, "Win");
    const row = await rows.findUniqueOrThrow({ where: { id } });
    const trade = JSON.parse(row.payloadJson) as TradeEntry;
    assert.equal(row.kind, "PAPER_TRADE");
    assert.equal(trade.brokerReconciliationRequired, true);
    assert.equal(trade.brokerFilledQty, 12);
    assert.equal(trade.entryPrice, 101);
    assert.equal(trade.brokerEntryFees, 0.50);
    assert.deepEqual(trade.brokerChildOrderIds, [stopId]);
    assert.equal(trade.brokerCumulativeExitQty, 10);
    assert.equal(trade.brokerRemainingQty, 2);
    await assert.rejects(closeBrokerTrade(id, "Win"), /manual reconciliation/i);
    assert.equal(close.mock.callCount(), 1);
  } finally {
    await rows.deleteMany({ where: { id } });
  }
});

test("broker HTTP execution requires a current preview and cannot reverse a reviewed buy", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const rows = (await getDb()).tradeLifecycleEntry;
  const id = randomUUID();
  const broker = getBrokerConnector("COINBASE");
  t.mock.method(broker, "isSimulated", () => true);
  t.mock.method(broker, "getExecutionMode", () => "PAPER");
  const submit = t.mock.method(broker, "submitOrder", async (request: BrokerOrderRequest) => ({
    ...order(randomUUID(), "SUBMITTED", 0, null),
    symbol: request.symbol, side: request.side, qty: request.qty, broker: "COINBASE",
  }));
  const app = express();
  app.use(express.json(), brokersRouter);
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    server.close();
    await rows.deleteMany({ where: { id } });
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}/watchlist/${id}/broker-`;
  const preview = async () => {
    const response = await fetch(base + "preview");
    assert.equal(response.status, 200);
    return await response.json() as { confirmationId: string; broker: string; side: string; isSimulated: boolean };
  };
  const execute = (confirmationId?: string, mode = "PAPER") => fetch(base + "execute", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ confirmationId, executionMode: mode, quantity: 1 }),
  });

  await seedWatchlist(id, "LTC");
  const buy = await preview();
  assert.equal(buy.broker, "COINBASE");
  assert.equal(buy.isSimulated, true);
  assert.equal(buy.side, "BUY");
  assert.equal((await execute()).status, 409);
  assert.equal((await execute(buy.confirmationId, "LIVE")).status, 409);

  const row = await rows.findUniqueOrThrow({ where: { id } });
  const revised = { ...JSON.parse(row.payloadJson), direction: "SHORT", stopLoss: 105, takeProfit: 70 };
  await rows.update({ where: { id }, data: {
    payloadJson: JSON.stringify(revised), updatedAt: new Date(row.updatedAt.getTime() + 1),
  } });
  assert.equal((await execute(buy.confirmationId)).status, 409);
  assert.equal(submit.mock.callCount(), 0);
  const sell = await preview();
  assert.equal(sell.side, "SELL");
  assert.notEqual(sell.confirmationId, buy.confirmationId);
  const response = await execute(sell.confirmationId);
  assert.equal(response.status, 201, await response.text());
  assert.equal(submit.mock.callCount(), 1);
  assert.equal(submit.mock.calls[0].arguments[0].side, "SELL");
  assert.equal(submit.mock.calls[0].arguments[0].qty, 1);
});

test("automation discards a quote when the entry was rescanned during the request", { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const rows = (await getDb()).tradeLifecycleEntry;
  const id = randomUUID();
  const symbol = 'R' + randomUUID().slice(0, 6).toUpperCase();
  await seedWatchlist(id, symbol);
  const previous = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = 'mock-for-automation';
  t.after(async () => {
    if (previous === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = previous;
    await rows.deleteMany({ where: { id } });
  });
  let rescanned = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!String(url).includes('symbol=' + symbol)) return new Response('', { status: 404 });
    const row = await rows.findUniqueOrThrow({ where: { id } });
    const revised = { ...JSON.parse(row.payloadJson), entryPrice: 115, entryTrigger: 'Above $115' };
    await rows.update({ where: { id }, data: {
      updatedAt: new Date(row.updatedAt.getTime() + 1), payloadJson: JSON.stringify(revised),
    } });
    rescanned = true;
    return Response.json({ c: 103, pc: 100, t: Math.floor(Date.now() / 1000) });
  });
  const result = await runTriggerAutomation();
  assert.ok(rescanned);
  assert.ok(result.errors.some(e => e.symbol === symbol && /stale trigger/.test(e.message)));
  assert.equal(result.actions.some(action => action.symbol === symbol), false);
  assert.equal((await rows.findUniqueOrThrow({ where: { id } })).status, 'Watching');
});
