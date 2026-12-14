import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import brokersRouter from "../../routes/brokers";
import watchlistRouter from "../../routes/watchlist";
import { getDb } from "../db";
import { closeBrokerTrade, executeBrokerTrade, getBrokerConnector, syncBrokerTrade } from "./brokerManager";
import type { BrokerOrderResponse } from "./types";
import type { WatchlistEntry } from "../watchlist";
import { openPaperTradeEntry } from "../watchlist";

function order(id: string, status: BrokerOrderResponse["status"], filledQty: number, fillPrice: number | null): BrokerOrderResponse {
  return {
    broker: "ALPACA", orderId: id, symbol: "NVDA", side: "BUY", qty: 10,
    filledQty, status, fillPrice, submittedAt: "2026-01-01T00:00:00.000Z",
    filledAt: filledQty ? "2026-01-01T00:01:00.000Z" : null,
    executionMode: "PAPER",
  };
}

async function seedWatchlist(id: string) {
  const db = await getDb();
  const now = new Date();
  const entry: WatchlistEntry = {
    id, symbol: "NVDA", direction: "BULLISH", suggestedAction: "WATCH", confidenceScore: 0.9,
    startPrice: 100, entryPrice: 100, stopLoss: 95, takeProfit: 115,
    volumeConfirmation: true, trendStrength: 0.8, thesis: "Integration test",
    entryTrigger: "Above 100", invalidation: "Below 95", watchConditions: [],
    timeHorizon: "1W", status: "Watching", gateStatus: "APPROVED",
    createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  await db.tradeLifecycleEntry.create({
    data: { id, kind: "WATCHLIST", symbol: "NVDA", status: "Watching", payloadJson: JSON.stringify(entry), createdAt: now, updatedAt: now },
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
  const post = (route: string, quantity: unknown) =>
    fetch(`http://127.0.0.1:${address.port}/watchlist/${id}/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity }),
    });
  const rows = (await getDb()).tradeLifecycleEntry;
  try {
    await seedWatchlist(id);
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

    entry = order(entryOrderId, "FILLED", 10, 102);
    const filled = await syncBrokerTrade(id);
    assert.ok(filled && !("recordType" in filled));
    assert.equal(filled.brokerStatus, "FILLED");
    assert.equal(filled.entryPrice, 102);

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
