import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { dbTest, isolatedDatabase, startApi } from "../../routes/routeTestFixtures";
import {
  automationStatus,
  configureAutonomousAccount,
  recoverAutomationScheduler,
  runPaperScan,
  setAutomationMode,
  startAutomationScheduler,
  stopAutomationScheduler,
} from "../automationScheduler";
import { getBrokerConnector } from "../brokers/brokerManager";
import { getDb } from "../db";
import { getBudget } from "../paperBudget";
import {
  clearLedgerEntries,
  closeTradeEntry,
  deleteLedgerEntry,
  listTradeEntries,
  listWatchlistEntries,
  openAutonomousPaperTrade,
  openPaperTradeEntry,
  updatePaperTradeEntry,
  upsertWatchlistEntry,
} from "../watchlist";
import {
  evaluateAndPersistAllStrategies,
  listDecisionAudits,
  loadPersistedAccountConfig,
  openShadowTradeEvaluation,
  updateShadowTradesForSymbol,
} from "./persistenceRecovery";
import { buildPerformanceReport, FORWARD_TEST_ORIGINS } from "./performanceEngine";
import { loadTamperProofPortfolioRisk } from "./portfolioRisk";
import { listTradeIntelligenceRecords, recordTradeExitIntelligence } from "./tradeIntelligence";
import { runAdaptiveResearchCycle } from "./adaptiveResearch";
import { resetAiBudgetRuntimeState } from "./aiBudgetManager";

function makeApprovedWatchInput(symbol: string, extra?: Partial<Parameters<typeof upsertWatchlistEntry>[0]>) {
  return {
    symbol,
    direction: "BULLISH",
    suggestedAction: "WATCH",
    confidenceScore: 0.9,
    startPrice: 100,
    entryPrice: 100,
    stopLoss: 95,
    takeProfit: 115,
    thesis: `${symbol} breakout thesis`,
    entryTrigger: "Breakout above $100",
    invalidation: "Below $95",
    watchConditions: ["Volume confirmation"],
    volumeConfirmation: true,
    volumeRatio: 2.0,
    trendStrength: 0.85,
    marketCondition: "Bullish momentum",
    triggerType: "BREAKOUT",
    timeHorizon: "1D",
    status: "Watching" as const,
    strategyId: "BREAKOUT_MOMENTUM",
    strategyVersion: "v1",
    marketRegime: "STRONG_BULLISH_TREND",
    ...extra,
  };
}

test("tamper-proof loss limits: deleting Trust Ledger display rows cannot reset daily or cumulative loss limits", dbTest, async (t) => {
  await isolatedDatabase(t);
  const budget = { capital: 10_000, dailyLoss: 100, totalLoss: 300 };

  const { entry } = await upsertWatchlistEntry(makeApprovedWatchInput("NVDA"));
  const opened = await openAutonomousPaperTrade(entry, 100, "Breakout trigger", () => true, budget);
  assert.ok(opened && !("rejected" in opened));

  // Mark adverse excursion, then close as a $100 loss (exhausts daily loss limit!)
  await updatePaperTradeEntry(opened.id, { currentPrice: 96 });
  const closed = await closeTradeEntry(opened.id, "Loss", { exitPrice: 95, notes: "Stop hit" });
  assert.ok(closed);

  const db = await getDb();
  const beforeDeleteRisk = await loadTamperProofPortfolioRisk(db, budget);
  assert.equal(beforeDeleteRisk.dailyLossRemaining, 0);
  assert.equal(beforeDeleteRisk.circuitBreakerTripped, true);

  // User deletes the individual ledger entry AND clears the entire Trust Ledger!
  assert.equal(await deleteLedgerEntry(closed.id), true);
  await clearLedgerEntries();

  // Tamper-proof budget & portfolio risk MUST STILL show $0 remaining daily loss!
  const afterDeleteRisk = await loadTamperProofPortfolioRisk(db, budget);
  assert.equal(afterDeleteRisk.dailyLossRemaining, 0);
  assert.equal(afterDeleteRisk.dailyLossUsed, 100);
  assert.equal(afterDeleteRisk.cumulativeLossUsed, 100);
  assert.equal(afterDeleteRisk.circuitBreakerTripped, true);

  const legacyBudgetCheck = await getBudget(db, budget);
  assert.equal(legacyBudgetCheck.risk, 0);

  // Attempting to open another autonomous trade must be REJECTED even with empty Trust Ledger
  const { entry: entry2 } = await upsertWatchlistEntry(makeApprovedWatchInput("AAPL"));
  const rejected = await openAutonomousPaperTrade(entry2, 100, "Breakout trigger", () => true, budget);
  assert.ok(rejected && "rejected" in rejected);

  // Verify immutable TradeIntelligenceRecord preserved entry snapshot, MFE/MAE, and outcome
  const intel = await listTradeIntelligenceRecords();
  assert.equal(intel.length, 1);
  assert.equal(intel[0].symbol, "NVDA");
  assert.equal(intel[0].status, "CLOSED");
  assert.equal(intel[0].outcome, "LOSS");
  assert.ok((intel[0].mae ?? 0) >= 80);
  assert.equal(intel[0].entrySnapshot.entryTrigger, "Breakout above $100");
});

test("restart recovery restores config, reconciles open positions, preserves emergency stop, and requires explicit re-arm", dbTest, async (t) => {
  await isolatedDatabase(t);
  t.mock.method(globalThis, "fetch", async () => new Response("offline", { status: 503 }));
  const prevAuto = process.env.AUTOMATION_ENABLED;
  const prevKey = process.env.INTERNAL_API_KEY;
  process.env.AUTOMATION_ENABLED = "true";
  process.env.INTERNAL_API_KEY = "test-recovery-key";
  t.after(async () => {
    await stopAutomationScheduler();
    if (prevAuto === undefined) delete process.env.AUTOMATION_ENABLED;
    else process.env.AUTOMATION_ENABLED = prevAuto;
    if (prevKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevKey;
  });

  startAutomationScheduler();
  const cfgRes = await configureAutonomousAccount({
    startingCapital: 25_000,
    maxDailyLoss: 500,
    maxCumulativeLoss: 2_000,
    autonomousEnabled: true,
  });
  assert.equal(cfgRes.ok, true);
  assert.equal(automationStatus().mode, "automatic");

  // Open an active paper position before simulated restart
  const { entry } = await upsertWatchlistEntry(makeApprovedWatchInput("MSFT"));
  const opened = await openPaperTradeEntry(entry.id, { quantity: 10 });
  assert.ok(opened && "entry" in opened);

  // Simulate clean API shutdown & restart
  await stopAutomationScheduler();
  assert.equal(automationStatus().budget, null);

  startAutomationScheduler();
  const recovery = await recoverAutomationScheduler();
  assert.ok(recovery.restoredConfig);
  assert.equal(recovery.restoredConfig.startingCapital, 25_000);
  assert.equal(recovery.restoredConfig.maxDailyLoss, 500);
  assert.equal(recovery.restoredConfig.maxCumulativeLoss, 2_000);
  assert.equal(recovery.reconciledOpenPositions, 1);
  assert.equal(recovery.requiresReArm, true);
  assert.equal(recovery.emergencyStopPreserved, false);
  // Automatic entries MUST be disarmed until user explicitly re-arms!
  assert.equal(automationStatus().mode, "review");
  assert.equal(automationStatus().requiresReArm, true);

  // Now test Emergency Stop persistence across restart
  const stoppedStatus = await setAutomationMode("stopped", automationStatus().revision);
  assert.equal(stoppedStatus?.mode, "stopped");
  assert.equal(stoppedStatus?.emergencyStop, true);

  await stopAutomationScheduler();
  startAutomationScheduler();
  const recoveryAfterStop = await recoverAutomationScheduler();
  assert.equal(recoveryAfterStop.emergencyStopPreserved, true);
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);

  const persisted = await loadPersistedAccountConfig();
  assert.equal(persisted?.emergencyStop, true);
});

test("suspended strategy collects isolated shadow trades without opening real positions and recovers safely", dbTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const alpacaSubmit = t.mock.method(getBrokerConnector("ALPACA"), "submitOrder", async () => {
    throw new Error("Live/broker order must never be called");
  });

  // Seed a SUSPENDED StrategyProfile
  const now = new Date();
  await db.strategyProfile.create({
    data: {
      strategyId: "MEAN_REVERSION",
      strategyVersion: "v1",
      state: "SUSPENDED",
      score: 24,
      allocationMultiplier: 0,
      sampleSize: 20,
      consecutiveStateCycles: 0,
      pendingTargetState: null,
      scoreBreakdownJson: JSON.stringify({ finalScore: 24, components: [] }),
      metricsJson: JSON.stringify({ sampleSize: 20 }),
      regimeScoresJson: "{}",
      recoveryStatsJson: "{}",
      degradationReason: "Drawdown breach",
      suspendedAt: new Date(now.getTime() - 60_000),
      lastEvaluatedAt: now,
      updatedAt: now,
    },
  });

  // Open 5 isolated shadow trades and hit take profit on all 5
  const symbols = ["NVDA", "AAPL", "MSFT", "AMD", "META"];
  for (const sym of symbols) {
    const id = await openShadowTradeEvaluation({
      strategyId: "MEAN_REVERSION",
      symbol: sym,
      assetClass: "stock",
      direction: "LONG",
      marketRegime: "MEAN_REVERSION_CONDITIONS",
      entryPrice: 100,
      stopLoss: 95,
      takeProfit: 110,
    });
    assert.ok(id);
    const closedCount = await updateShadowTradesForSymbol(sym, 111);
    assert.equal(closedCount, 1);
  }

  // Verify NO account-level paper positions were opened
  assert.equal((await listTradeEntries()).length, 0);
  assert.equal(alpacaSubmit.mock.callCount(), 0);

  // Two evaluation cycles (hysteresisCycles=2) transition SUSPENDED -> RECOVERY
  const eval1 = await evaluateAndPersistAllStrategies();
  const mr1 = eval1.find((s) => s.strategyId === "MEAN_REVERSION");
  assert.equal(mr1?.pendingTargetState, "RECOVERY");

  const eval2 = await evaluateAndPersistAllStrategies();
  const mr2 = eval2.find((s) => s.strategyId === "MEAN_REVERSION");
  assert.equal(mr2?.state, "RECOVERY");
  assert.equal(mr2?.allocationMultiplier, 0.35);
});

test("concurrent autonomous trade entries serialize cleanly under shared risk limits", dbTest, async (t) => {
  await isolatedDatabase(t);
  const budget = { capital: 10_000, dailyLoss: 100, totalLoss: 300 };

  const { entry: a } = await upsertWatchlistEntry(makeApprovedWatchInput("JPM"));
  const { entry: b } = await upsertWatchlistEntry(makeApprovedWatchInput("DIS"));

  // Both entries want $100 stop risk (20 shares * $5 stop); shared dailyLoss is $100 -> only ONE can fill!
  const results = await Promise.all([
    openAutonomousPaperTrade(a, 100, "Breakout", () => true, budget),
    openAutonomousPaperTrade(b, 100, "Breakout", () => true, budget),
  ]);
  const opened = results.filter((r) => r && !("rejected" in r));
  const rejected = results.filter((r) => r && "rejected" in r);
  assert.equal(opened.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal((await listTradeEntries()).length, 1);
});

test("backward compatibility: legacy paper trade without TradeIntelligenceRecord closes cleanly without fabricating indicators", dbTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const legacyId = randomUUID();
  const now = new Date();
  const legacyTrade = {
    id: legacyId,
    symbol: "AAPL",
    direction: "BULLISH",
    suggestedAction: "WATCH",
    confidenceScore: 0.8,
    startPrice: 180,
    entryPrice: 180,
    currentPrice: 185,
    stopLoss: 175,
    takeProfit: 195,
    quantity: 10,
    fees: 0,
    slippage: 0,
    stopLossHit: false,
    status: "Triggered",
    thesis: "Legacy trade",
    entryTrigger: "Breakout above 180",
    invalidation: "Below 175",
    watchConditions: [],
    timeHorizon: "1W",
    notes: "",
    entryDate: now.toISOString(),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  await db.tradeLifecycleEntry.create({
    data: {
      id: legacyId,
      kind: "PAPER_TRADE",
      symbol: "AAPL",
      status: "Triggered",
      payloadJson: JSON.stringify(legacyTrade),
      createdAt: now,
      updatedAt: now,
    },
  });

  const closed = await closeTradeEntry(legacyId, "Win", { exitPrice: 190 });
  assert.ok(closed);
  assert.equal(closed.profitLoss, 100);

  const intel = await listTradeIntelligenceRecords();
  assert.equal(intel.length, 1);
  assert.equal(intel[0].tradeId, legacyId);
  assert.equal(intel[0].realizedPnl, 100);
  // Missing entry-time indicators MUST remain explicitly null/uncertain, NEVER fabricated
  assert.equal(intel[0].marketRegime, "UNCERTAIN_INSUFFICIENT_DATA");
  assert.equal(intel[0].entrySnapshot.rsi, null);
  assert.equal(intel[0].entrySnapshot.atr, null);
  assert.equal(intel[0].aiModel, null);
});

test("intelligence & walk-forward HTTP routes enforce auth and serve authoritative overview, config, and validation", dbTest, async (t) => {
  await isolatedDatabase(t);
  t.after(() => stopAutomationScheduler());
  const { baseUrl, headers } = await startApi(t, "intel-http-secret");

  // Unauthorized requests MUST fail with 401
  const unauthOverview = await fetch(`${baseUrl}/api/intelligence/overview`);
  assert.equal(unauthOverview.status, 401);
  const unauthWf = await fetch(`${baseUrl}/api/backtest/walk-forward`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ symbol: "NVDA", allowSynthetic: true }),
  });
  assert.equal(unauthWf.status, 401);

  // Authorized config update persists capital/loss limits
  const cfgRes = await fetch(`${baseUrl}/api/intelligence/config`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      startingCapital: 15_000,
      maxDailyLoss: 300,
      maxCumulativeLoss: 1_200,
      autonomousEnabled: false,
    }),
  });
  assert.equal(cfgRes.status, 200);

  // Authorized overview returns consistent authoritative portfolio & strategies
  const overviewRes = await fetch(`${baseUrl}/api/intelligence/overview`, { headers });
  assert.equal(overviewRes.status, 200);
  const overview = (await overviewRes.json()) as {
    safety: { liveTradingDisabled: boolean };
    portfolio: { startingCapital: number; dailyLossLimit: number; cumulativeLossLimit: number };
    strategies: Array<{ strategyId: string; score: number }>;
  };
  assert.equal(overview.safety.liveTradingDisabled, true);
  assert.equal(overview.portfolio.startingCapital, 15_000);
  assert.equal(overview.portfolio.dailyLossLimit, 300);
  assert.equal(overview.portfolio.cumulativeLossLimit, 1_200);
  assert.equal(overview.strategies.length, 5);

  // Authorized walk-forward validation returns structured out-of-sample report (mock external market feed offline)
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (String(input).startsWith(baseUrl)) return realFetch(input as Parameters<typeof fetch>[0], init);
    return new Response("offline", { status: 503 });
  });
  const wfRes = await realFetch(`${baseUrl}/api/backtest/walk-forward`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      symbol: "BTC/USD",
      assetClass: "crypto",
      strategy: "BREAKOUT_MOMENTUM",
      lookbackDays: 45,
      timeframe: "1h",
      allowSynthetic: true,
    }),
  });
  assert.equal(wfRes.status, 200);
  const wf = (await wfRes.json()) as {
    symbol: string;
    folds: unknown[];
    overfittingAssessment: { promotionEligible: boolean };
  };
  assert.equal(wf.symbol, "BTC/USD");
  assert.ok(wf.folds.length >= 2);
  assert.equal(wf.overfittingAssessment.promotionEligible, false);

  // Verify watchlist entries unaffected
  assert.ok(Array.isArray(await listWatchlistEntries()));
});

test("adaptive research rejects stale market data, handles AI provider errors without mocking success, and audits decisions", dbTest, async (t) => {
  await isolatedDatabase(t);
  resetAiBudgetRuntimeState();
  const budget = { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 };
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. Stale quote (>120s old) is rejected before AI calls
  let analyzeCalls = 0;
  const staleReport = await runAdaptiveResearchCycle({
    budget,
    active: () => true,
    enforceMarketHours: false,
    skipDuplicateSuppression: true,
    source: {
      async snapshot(instrument) {
        return {
          instrument,
          news: [],
          technicals: null,
          quote: {
            source: "finnhub",
            symbol: instrument.symbol,
            assetClass: instrument.assetClass,
            price: 100,
            high: 101,
            low: 99,
            open: 100,
            previousClose: 99,
            timestamp: nowSec - 600, // stale 10m ago
            raw: {},
          },
          candles: Array.from({ length: 30 }, (_, i) => ({
            timestamp: nowSec - (31 - i) * 300,
            open: 90 + i,
            high: 91 + i,
            low: 89 + i,
            close: 90 + i,
            volume: i === 29 ? 300 : 100,
          })),
        };
      },
      async analyze() {
        analyzeCalls += 1;
        throw new Error("Should not call AI on stale data");
      },
    },
  });
  assert.equal(analyzeCalls, 0);
  assert.equal(staleReport.added.length, 0);
  assert.ok(staleReport.rejected > 0);

  // 2. AI provider failure is handled gracefully, recorded as PROVIDER_ERROR audit, and adds 0 setups
  const errReport = await runAdaptiveResearchCycle({
    budget,
    active: () => true,
    enforceMarketHours: false,
    skipDuplicateSuppression: true,
    maxAnalyzePerCycle: 1,
    source: {
      async snapshot(instrument) {
        return {
          instrument,
          news: [],
          technicals: null,
          quote: {
            source: "finnhub",
            symbol: instrument.symbol,
            assetClass: instrument.assetClass,
            price: 120,
            high: 121,
            low: 118,
            open: 119,
            previousClose: 118,
            timestamp: nowSec - 10,
            raw: {},
          },
          candles: Array.from({ length: 30 }, (_, i) => ({
            timestamp: nowSec - (31 - i) * 300,
            open: 90 + i,
            high: 91 + i,
            low: 89 + i,
            close: 90 + i,
            volume: i === 29 ? 300 : 100,
          })),
        };
      },
      async analyze() {
        throw new Error("Provider upstream 503 outage");
      },
    },
  });
  assert.equal(errReport.analyzed, 1);
  assert.equal(errReport.added.length, 0);
  assert.ok(errReport.errors >= 1);
  const audits = await listDecisionAudits({ outcome: "PROVIDER_ERROR" });
  assert.ok(audits.length >= 1);
});

test("failed DB transaction leaves no partial trade intelligence and suspended strategies never block open position exits", dbTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();

  // 1. Rollback safety: aborted transaction leaves 0 rows in both tables
  await assert.rejects(
    db.$transaction(async (tx) => {
      const id = randomUUID();
      const now = new Date();
      await tx.tradeLifecycleEntry.create({
        data: {
          id,
          kind: "PAPER_TRADE",
          symbol: "NVDA",
          status: "Triggered",
          payloadJson: JSON.stringify({ id, symbol: "NVDA", status: "Triggered" }),
          createdAt: now,
          updatedAt: now,
        },
      });
      throw new Error("Simulated mid-transaction failure");
    }),
    /Simulated mid-transaction failure/
  );
  assert.equal(await db.tradeLifecycleEntry.count(), 0);
  assert.equal(await db.tradeIntelligenceRecord.count(), 0);

  // 2. Open position continues protective exit management even after its strategy is SUSPENDED
  const { entry } = await upsertWatchlistEntry(makeApprovedWatchInput("NVDA"));
  const opened = await openPaperTradeEntry(entry.id, { quantity: 5 });
  assert.ok(opened && "entry" in opened);

  const now = new Date();
  await db.strategyProfile.upsert({
    where: { strategyId: "BREAKOUT_MOMENTUM" },
    create: {
      strategyId: "BREAKOUT_MOMENTUM",
      strategyVersion: "v1",
      state: "SUSPENDED",
      score: 20,
      allocationMultiplier: 0,
      sampleSize: 20,
      consecutiveStateCycles: 0,
      pendingTargetState: null,
      scoreBreakdownJson: "{}",
      metricsJson: "{}",
      regimeScoresJson: "{}",
      recoveryStatsJson: "{}",
      degradationReason: "Suspended during open trade test",
      suspendedAt: now,
      lastEvaluatedAt: now,
      updatedAt: now,
    },
    update: { state: "SUSPENDED", allocationMultiplier: 0, suspendedAt: now },
  });

  // Protective stop mark and close MUST still succeed
  const marked = await updatePaperTradeEntry(opened.entry.id, { currentPrice: 94 });
  assert.ok(marked);
  assert.equal(marked.stopLossHit, true);
  const closed = await closeTradeEntry(opened.entry.id, "Loss", { exitPrice: 94 });
  assert.ok(closed);
  assert.equal(closed.recordType, "Closed Trade");
});

test("audit regression: suspended strategy cannot open a paper position even from a pre-existing approved watchlist entry", dbTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const budget = { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 };

  // Watchlist entry was saved earlier with allocationMultiplier = 1.0
  const { entry } = await upsertWatchlistEntry(
    makeApprovedWatchInput("NVDA", {
      strategyId: "BREAKOUT_MOMENTUM",
      allocationMultiplier: 1.0,
    })
  );

  // Strategy is subsequently SUSPENDED in StrategyProfile
  const now = new Date();
  await db.strategyProfile.create({
    data: {
      strategyId: "BREAKOUT_MOMENTUM",
      strategyVersion: "v1",
      state: "SUSPENDED",
      score: 22,
      allocationMultiplier: 0,
      sampleSize: 20,
      consecutiveStateCycles: 0,
      pendingTargetState: null,
      scoreBreakdownJson: "{}",
      metricsJson: "{}",
      regimeScoresJson: "{}",
      recoveryStatsJson: "{}",
      degradationReason: "Drawdown breach",
      suspendedAt: now,
      lastEvaluatedAt: now,
      updatedAt: now,
    },
  });

  // Attempting to open autonomously (both WITH budget and WITHOUT budget) MUST fail closed!
  const withBudget = await openAutonomousPaperTrade(entry, 100, "Breakout", () => true, budget);
  assert.ok(withBudget && "rejected" in withBudget);
  assert.match(withBudget.reasons.join(" "), /SUSPENDED/i);

  const withoutBudget = await openAutonomousPaperTrade(entry, 100, "Breakout", () => true);
  assert.ok(withoutBudget && "rejected" in withoutBudget);
  assert.match(withoutBudget.reasons.join(" "), /SUSPENDED/i);

  assert.equal((await listTradeEntries()).length, 0);
});

test("audit regression: automatic mode requires configured account limits and Emergency Stop persists without saved budget", dbTest, async (t) => {
  await isolatedDatabase(t);
  const prevAuto = process.env.AUTOMATION_ENABLED;
  const prevKey = process.env.INTERNAL_API_KEY;
  process.env.AUTOMATION_ENABLED = "true";
  process.env.INTERNAL_API_KEY = "audit-sec-key";
  t.after(async () => {
    await stopAutomationScheduler();
    if (prevAuto === undefined) delete process.env.AUTOMATION_ENABLED;
    else process.env.AUTOMATION_ENABLED = prevAuto;
    if (prevKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevKey;
  });

  startAutomationScheduler();
  // 1. Missing account limits: automatic activation without budget MUST be refused
  assert.equal(automationStatus().budget, null);
  assert.equal(await setAutomationMode("automatic", automationStatus().revision), null);
  assert.equal(automationStatus().mode, "review");

  const { baseUrl, headers } = await startApi(t, "audit-sec-key");
  const unbudgetedRes = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "automatic", revision: automationStatus().revision }),
  });
  assert.equal(unbudgetedRes.status, 409);
  const unbudgetedBody = (await unbudgetedRes.json()) as { error: string };
  assert.equal(unbudgetedBody.error, "ACCOUNT_BUDGET_REQUIRED");

  // 2. Emergency Stop WITHOUT saved budget MUST persist across restart even when recover runs BEFORE startAutomationScheduler
  const stopped = await setAutomationMode("stopped", automationStatus().revision);
  assert.equal(stopped?.mode, "stopped");
  assert.equal(stopped?.emergencyStop, true);

  await stopAutomationScheduler();

  // Startup sequence: recoverAutomationScheduler completes BEFORE startAutomationScheduler
  const recovered = await recoverAutomationScheduler();
  startAutomationScheduler();
  assert.equal(recovered.emergencyStopPreserved, true);
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  assert.equal(automationStatus().budget, null);
  assert.equal(runPaperScan(), null);
});

test("audit regression: deleting a legacy losing trade preserves both daily loss exhaustion and 24h cooldown", dbTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const budget = { capital: 10_000, dailyLoss: 100, totalLoss: 300 };

  // Seed a legacy pre-Phase-2 LEDGER row with NO TradeIntelligenceRecord row
  const legacyId = randomUUID();
  const ledgerId = randomUUID();
  const now = new Date();
  await db.tradeLifecycleEntry.create({
    data: {
      id: legacyId,
      kind: "LEDGER",
      symbol: "TSLA",
      status: "Triggered",
      ledgerId,
      payloadJson: JSON.stringify({
        id: legacyId,
        ledgerId,
        symbol: "TSLA",
        recordType: "Closed Trade",
        direction: "BULLISH",
        outcome: "Loss",
        entryPrice: 200,
        exitPrice: 190,
        quantity: 10,
        profitLoss: -100,
        pnl: -100,
        profitLossPercent: -0.05,
        closedAt: now.toISOString(),
        exitDate: now.toISOString(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      }),
      createdAt: now,
      updatedAt: now,
    },
  });
  assert.equal(await db.tradeIntelligenceRecord.count(), 0);

  // Startup recovery backfills migrated legacy closed ledger rows automatically
  await recoverAutomationScheduler();
  assert.equal(await db.tradeIntelligenceRecord.count(), 1);

  // Delete the legacy row from the visible Trust Ledger
  assert.equal(await deleteLedgerEntry(legacyId), true);
  assert.equal(await db.tradeLifecycleEntry.count({ where: { kind: "LEDGER" } }), 0);

  // 1. Daily loss limit MUST remain exhausted ($0 remaining), NOT restored to $100
  const riskAfterDelete = await loadTamperProofPortfolioRisk(db, budget);
  assert.equal(riskAfterDelete.dailyLossUsed, 100);
  assert.equal(riskAfterDelete.dailyLossRemaining, 0);
  assert.equal(riskAfterDelete.circuitBreakerTripped, true);

  // 2. Post-loss 24h cooldown for TSLA MUST STILL block:
  //    (a) a newly saved TSLA watchlist setup (rejected at gate evaluation & manual paper open), AND
  //    (b) a previously APPROVED TSLA watchlist setup attempting autonomous open
  const { entry: freshTsla } = await upsertWatchlistEntry(makeApprovedWatchInput("TSLA"));
  assert.equal(freshTsla.gateStatus, "REJECTED");
  assert.match((freshTsla.gateReasons ?? []).join(" "), /cooldown/i);

  const manualAttempt = await openPaperTradeEntry(freshTsla.id, { quantity: 5 });
  assert.ok(manualAttempt && "rejected" in manualAttempt);
  assert.match(manualAttempt.reasons.join(" "), /cooldown/i);

  // Force stored gateStatus = APPROVED to simulate an entry saved BEFORE the deleted legacy loss
  const preExistingRow = await db.tradeLifecycleEntry.findUniqueOrThrow({ where: { id: freshTsla.id } });
  const preExistingApproved = { ...JSON.parse(preExistingRow.payloadJson), gateStatus: "APPROVED", gateReasons: [] };
  await db.tradeLifecycleEntry.update({
    where: { id: freshTsla.id },
    data: { payloadJson: JSON.stringify(preExistingApproved) },
  });
  const autoAttempt = await openAutonomousPaperTrade(
    { ...preExistingApproved, updatedAt: preExistingRow.updatedAt.toISOString() },
    100,
    "Breakout",
    () => true,
    { capital: 50_000, dailyLoss: 5_000, totalLoss: 10_000 }
  );
  assert.ok(autoAttempt && "rejected" in autoAttempt);
  assert.match(autoAttempt.reasons.join(" "), /cooldown/i);
});

test("audit regression: research passes preferred strategy to AI and shadow close triggers immediate strategy re-evaluation", dbTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  resetAiBudgetRuntimeState();
  const now = new Date();
  const nowSec = Math.floor(now.getTime() / 1000);
  const budget = { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 };

  // Seed SUSPENDED MEAN_REVERSION with 4 closed winning shadow trades + 1 open shadow trade on NVDA
  await db.strategyProfile.create({
    data: {
      strategyId: "MEAN_REVERSION",
      strategyVersion: "v1",
      state: "SUSPENDED",
      score: 25,
      allocationMultiplier: 0,
      sampleSize: 20,
      consecutiveStateCycles: 0,
      pendingTargetState: null,
      scoreBreakdownJson: "{}",
      metricsJson: "{}",
      regimeScoresJson: "{}",
      recoveryStatsJson: "{}",
      degradationReason: "Drawdown breach",
      suspendedAt: new Date(now.getTime() - 120_000),
      lastEvaluatedAt: now,
      updatedAt: now,
    },
  });
  for (const sym of ["AAPL", "MSFT", "AMD", "META"]) {
    await openShadowTradeEvaluation({
      strategyId: "MEAN_REVERSION",
      symbol: sym,
      assetClass: "stock",
      direction: "LONG",
      marketRegime: "MEAN_REVERSION_CONDITIONS",
      entryPrice: 100,
      stopLoss: 95,
      takeProfit: 110,
    });
    await updateShadowTradesForSymbol(sym, 112);
  }
  await openShadowTradeEvaluation({
    strategyId: "MEAN_REVERSION",
    symbol: "NVDA",
    assetClass: "stock",
    direction: "LONG",
    marketRegime: "MEAN_REVERSION_CONDITIONS",
    entryPrice: 100,
    stopLoss: 95,
    takeProfit: 110,
  });

  const receivedAnalyzeInputs: Array<{ preferredStrategy?: string; marketRegime?: string }> = [];
  const report = await runAdaptiveResearchCycle({
    budget,
    active: () => true,
    enforceMarketHours: false,
    skipDuplicateSuppression: true,
    maxAnalyzePerCycle: 1,
    source: {
      async snapshot(instrument) {
        return {
          instrument,
          news: [],
          technicals: null,
          quote: {
            source: "finnhub",
            symbol: instrument.symbol,
            assetClass: instrument.assetClass,
            price: instrument.symbol === "NVDA" ? 115 : 100,
            high: 116,
            low: 99,
            open: 100,
            previousClose: 100,
            timestamp: nowSec - 10,
            raw: {},
          },
          candles: Array.from({ length: 30 }, (_, i) => ({
            timestamp: nowSec - (31 - i) * 300,
            open: 90 + i,
            high: 91 + i,
            low: 89 + i,
            close: 90 + i,
            volume: i === 29 ? 300 : 100,
          })),
        };
      },
      async analyze(input) {
        receivedAnalyzeInputs.push({
          preferredStrategy: input.preferredStrategy,
          marketRegime: input.marketRegime,
        });
        throw new Error("Stop after verifying preferred strategy passed");
      },
    },
  });

  // 1. Preferred strategy & market regime explicitly passed to AI analysis
  assert.equal(receivedAnalyzeInputs.length, 1);
  assert.ok(receivedAnalyzeInputs[0].preferredStrategy && receivedAnalyzeInputs[0].preferredStrategy.length > 0);
  assert.ok(receivedAnalyzeInputs[0].marketRegime && receivedAnalyzeInputs[0].marketRegime.length > 0);

  // 2. Closing the 5th NVDA shadow trade during screening immediately triggered strategy re-evaluation
  assert.equal(report.shadowClosed, 1);
  const mrProfile = await db.strategyProfile.findUniqueOrThrow({ where: { strategyId: "MEAN_REVERSION" } });
  assert.equal(mrProfile.pendingTargetState, "RECOVERY");
  assert.equal(mrProfile.consecutiveStateCycles, 1);
});

test("audit regression: manual paper trades do not distort autonomous strategy optimization scores or states", dbTest, async (t) => {
  await isolatedDatabase(t);
  const now = new Date();

  // Record 18 losing MANUAL_PAPER trades on BREAKOUT_MOMENTUM
  for (let i = 0; i < 18; i++) {
    const id = randomUUID();
    const ts = new Date(now.getTime() - (20 - i) * 86_400_000).toISOString();
    await recordTradeExitIntelligence({
      id,
      ledgerId: randomUUID(),
      recordType: "Closed Trade",
      symbol: "NVDA",
      direction: "BULLISH",
      suggestedAction: "WATCH",
      confidenceScore: 0.8,
      startPrice: 100,
      entryPrice: 100,
      exitPrice: 90,
      stopLoss: 95,
      takeProfit: 115,
      quantity: 10,
      fees: 0,
      slippage: 0,
      profitLoss: -100,
      pnl: -100,
      profitLossPercent: -0.1,
      outcome: "Loss",
      stopLossHit: true,
      status: "Triggered",
      thesis: "Manual trade",
      entryTrigger: "Breakout above 100",
      invalidation: "Below 95",
      watchConditions: [],
      triggerType: "BREAKOUT",
      timeHorizon: "1D",
      notes: "Manual discretionary trade",
      entryDate: ts,
      exitDate: ts,
      closedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  // Optimization engine MUST evaluate only AUTONOMOUS_PAPER trades -> BREAKOUT_MOMENTUM stays INSUFFICIENT_DATA (n=0)
  const profiles = await evaluateAndPersistAllStrategies();
  const bo = profiles.find((p) => p.strategyId === "BREAKOUT_MOMENTUM");
  assert.ok(bo);
  assert.equal(bo.sampleSize, 0);
  assert.equal(bo.state, "INSUFFICIENT_DATA");
  assert.equal(bo.score, 50);

  // Full forward report still separates MANUAL_PAPER vs AUTONOMOUS_PAPER cleanly in byOrigin
  const allForward = await listTradeIntelligenceRecords({ origins: FORWARD_TEST_ORIGINS });
  const fullReport = buildPerformanceReport(allForward);
  assert.equal(fullReport.byOrigin.MANUAL_PAPER?.totalTrades, 18);
  assert.equal(fullReport.byOrigin.AUTONOMOUS_PAPER, undefined);
});
