import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { getDb } from "./db";
import {
  closeTradeEntry,
  listWatchlistEntries,
  markWatchlistEntryPendingConfirmation,
  openPaperTradeEntry,
  skipPendingWatchlistConfirmation,
  updatePaperTradeEntry,
  upsertWatchlistEntry,
} from "./watchlist";

const skipDb = !process.env.TEST_DATABASE_URL;

test(
  "upsertWatchlistEntry updates Triggered Review setups with fresh levels and traceId without duplicating",
  { skip: skipDb },
  async (t) => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    const db = await getDb();
    const symbol = `WL${randomUUID().slice(0, 6).toUpperCase()}`;
    t.after(async () => {
      await db.tradeLifecycleEntry.deleteMany({ where: { symbol } });
    });

    const first = await upsertWatchlistEntry({
      symbol,
      direction: "LONG",
      suggestedAction: "BUY",
      confidenceScore: 0.85,
      startPrice: 100,
      thesis: "Initial thesis",
      entryTrigger: "Breakout above $102",
      invalidation: "Below $95",
      stopLossTrigger: "$95",
      takeProfitTrigger: "$118",
      watchConditions: ["VWAP hold"],
      traceId: "trace-old",
      volumeConfirmation: true,
      volumeRatio: 1.5,
      trendStrength: 0.8,
      timeHorizon: "1W",
      status: "Watching",
    });

    assert.equal(first.created, true);
    assert.equal(first.entry.entryPrice, 102);
    assert.equal(first.entry.stopLoss, 95);
    assert.equal(first.entry.takeProfit, 118);

    // Trigger into Triggered Review
    const pending = await markWatchlistEntryPendingConfirmation(first.entry.id, {
      triggerPrice: 103,
      triggerReason: "Crossed $102",
    });
    assert.ok(pending);
    assert.equal(pending.status, "Triggered Review");
    assert.ok(Array.isArray(pending.gateChecklist) && pending.gateChecklist.length > 0);

    // Rescan with new levels & new traceId -> must update in-place without duplicating
    const rescanned = await upsertWatchlistEntry({
      symbol,
      direction: "LONG",
      suggestedAction: "BUY",
      confidenceScore: 0.9,
      startPrice: 110,
      thesis: "Updated thesis",
      entryTrigger: "EMA 20 hold above $112",
      invalidation: "Below $105",
      stopLossTrigger: "$105",
      takeProfitTrigger: "$130",
      watchConditions: ["Higher low"],
      traceId: "trace-new",
      volumeConfirmation: true,
      volumeRatio: 1.8,
      trendStrength: 0.9,
      timeHorizon: "1W",
      status: "Watching",
    });

    assert.equal(rescanned.created, false);
    assert.equal(rescanned.entry.id, first.entry.id);
    assert.equal(rescanned.entry.traceId, "trace-new");
    assert.equal(rescanned.entry.entryPrice, 112);
    assert.equal(rescanned.entry.stopLoss, 105);
    assert.equal(rescanned.entry.takeProfit, 130);
    assert.equal(rescanned.entry.status, "Watching");
    assert.equal(rescanned.entry.triggerPrice, null);

    const activeForSymbol = (await listWatchlistEntries()).filter((e) => e.symbol === symbol);
    assert.equal(activeForSymbol.length, 1);

    // Trigger again and skip confirmation -> must clear gateChecklist
    await markWatchlistEntryPendingConfirmation(first.entry.id, {
      triggerPrice: 113,
      triggerReason: "Crossed $112",
    });
    const skipped = await skipPendingWatchlistConfirmation(first.entry.id);
    assert.ok(skipped);
    assert.equal(skipped.status, "Watching");
    assert.equal(skipped.gateStatus, undefined);
    assert.equal(skipped.gateChecklist, undefined);
  }
);

test(
  "updatePaperTradeEntry checks new stopLoss, allows clearing stopLossHit on widen, and closes profitable trailing stop as Win",
  { skip: skipDb },
  async (t) => {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    const db = await getDb();
    const symbol = `PT${randomUUID().slice(0, 6).toUpperCase()}`;
    t.after(async () => {
      await db.tradeLifecycleEntry.deleteMany({ where: { symbol } });
    });

    const { entry } = await upsertWatchlistEntry({
      symbol,
      direction: "LONG",
      suggestedAction: "BUY",
      confidenceScore: 0.88,
      startPrice: 100,
      thesis: "Momentum breakout",
      entryTrigger: "Buy above $100",
      invalidation: "Below $95",
      entryPrice: 100,
      stopLoss: 95,
      takeProfit: 120,
      watchConditions: [],
      volumeConfirmation: true,
      volumeRatio: 1.5,
      trendStrength: 0.85,
      timeHorizon: "1W",
      status: "Watching",
    });

    const opened = await openPaperTradeEntry(entry.id, { quantity: 10 });
    assert.ok(opened && !("rejected" in opened));

    // Tighten stop up to $105 while price is $104 -> hits new stop immediately
    const tightened = await updatePaperTradeEntry(opened.entry.id, {
      currentPrice: 104,
      stopLoss: 105,
    });
    assert.ok(tightened);
    assert.equal(tightened.stopLoss, 105);
    assert.equal(tightened.stopLossHit, true);

    // Widen stop back to $98 while price is $104 -> clears stopLossHit
    const widened = await updatePaperTradeEntry(opened.entry.id, {
      stopLoss: 98,
    });
    assert.ok(widened);
    assert.equal(widened.stopLoss, 98);
    assert.equal(widened.stopLossHit, false);
    assert.equal(widened.stopLossHitAt, undefined);

    // Move stop into profit at $106 and close at trailing stop $106 -> must record outcome "Win"
    await updatePaperTradeEntry(opened.entry.id, {
      currentPrice: 106,
      stopLoss: 106,
    });
    const closed = await closeTradeEntry(opened.entry.id, "Loss", {
      exitPrice: 106,
      stopLossHit: true,
      notes: "Trailing stop closed in profit",
    });
    assert.ok(closed);
    assert.equal(closed.outcome, "Win");
    assert.equal(closed.profitLoss, 60);
    assert.equal(closed.lossReason, undefined);
  }
);

test("a rescan invalidates an automation quote captured for the earlier version", { skip: skipDb }, async (t) => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  const db = await getDb();
  const symbol = "R" + randomUUID().slice(0, 6).toUpperCase();
  t.after(async () => { await db.tradeLifecycleEntry.deleteMany({ where: { symbol } }); });
  const input = {
    symbol, direction: "LONG", suggestedAction: "BUY", confidenceScore: 0.9,
    startPrice: 100, thesis: "Breakout", entryTrigger: "Above $102", invalidation: "Below $95",
    stopLoss: 95, takeProfit: 160, volumeConfirmation: true, trendStrength: 0.9,
    watchConditions: [], timeHorizon: "1W", status: "Watching" as const,
  };
  const { entry } = await upsertWatchlistEntry(input);
  const before = (await listWatchlistEntries()).find(e => e.id === entry.id)!;
  const { entry: updated } = await upsertWatchlistEntry({ ...input, entryTrigger: "Above $115" });
  assert.equal(updated.id, before.id);
  await assert.rejects(markWatchlistEntryPendingConfirmation(entry.id, {
    triggerPrice: 103, triggerReason: "Crossed 102", expectedUpdatedAt: before.updatedAt,
  }), /stale trigger/);
  const current = (await listWatchlistEntries()).find(e => e.id === entry.id)!;
  assert.equal(current.status, "Watching");
  assert.equal(current.entryPrice, 115);

  const { entry: pullback } = await upsertWatchlistEntry({
    ...input, entryPrice: 95, triggerType: "PULLBACK", entryTrigger: "Buy on a dip",
  });
  await markWatchlistEntryPendingConfirmation(pullback.id, {
    expectedUpdatedAt: pullback.updatedAt, triggerPrice: 94, triggerReason: "Dip below 95",
  });
  const skipped = await skipPendingWatchlistConfirmation(pullback.id);
  assert.equal(skipped?.entryPrice, 95);
  assert.equal(skipped?.triggerPrice, null);
});
