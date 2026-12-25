import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { dbTest, isolatedDatabase, startApi } from "../../routes/routeTestFixtures";
import {
  AutomationPersistenceError,
  automationStatus,
  configureAutonomousAccount,
  recoverAutomationScheduler,
  retryEmergencyStopPersistenceNow,
  runPaperScan,
  setAutomationMode,
  setAutomationModeDetailed,
  startAutomationScheduler,
  stopAutomationScheduler,
} from "../automationScheduler";
import { getDb } from "../db";
import { runStartupScan, startStartupScanner, stopStartupScanner } from "../startupScanner";
import { listTradeEntries, upsertWatchlistEntry } from "../watchlist";
import { runAdaptiveResearchCycle } from "./adaptiveResearch";
import {
  AiBudgetExhaustedError,
  canConsumeAiBudget,
  getAiUsageStatus,
  recordAiRequestOutcome,
  reserveAiRequestBudget,
  resetAiBudgetRuntimeState,
  runWithBoundedBackoff,
} from "./aiBudgetManager";
import {
  clearPendingRecoveryAuditsForTests,
  listOptimizationActivity,
  loadPersistedAccountConfig,
  savePersistedAccountConfig,
} from "./persistenceRecovery";

function setupAutomationEnv(t: test.TestContext, extra: Record<string, string> = {}) {
  const target: Record<string, string> = {
    AUTOMATION_ENABLED: "true",
    AUTOMATION_INTERVAL_MS: "60000",
    ALPACA_EXECUTION_MODE: "paper",
    COINBASE_EXECUTION_MODE: "paper",
    INTERNAL_API_KEY: "safeguard-test-key",
    RECOVERY_MAX_ATTEMPTS: "2",
    RECOVERY_RETRY_BASE_DELAY_MS: "10",
    RECOVERY_QUERY_TIMEOUT_MS: "250",
    CONFIG_PERSIST_TIMEOUT_MS: "300",
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "250",
    EMERGENCY_STOP_RETRY_BASE_MS: "50",
    AI_BUDGET_QUERY_TIMEOUT_MS: "250",
    ...extra,
  };
  const previous = Object.fromEntries(Object.keys(target).map((k) => [k, process.env[k]]));
  Object.assign(process.env, target);
  clearPendingRecoveryAuditsForTests();
  resetAiBudgetRuntimeState();

  t.after(async () => {
    await stopAutomationScheduler();
    await stopStartupScanner();
    clearPendingRecoveryAuditsForTests();
    resetAiBudgetRuntimeState();
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

function makeFreshBullishSnapshot(instrument: import("../../types/market").Instrument) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    instrument,
    news: [],
    technicals: null,
    quote: {
      source: "finnhub" as const,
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
      volume: i === 29 ? 350 : 100,
    })),
  };
}

function makeApprovedSetupResult(symbol: string) {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    meta: { symbol, quoteSource: "finnhub" },
    agentStatus: "AI_AGENT",
    news: [],
    quote: { price: 120, timestamp: nowSec - 5 },
    riskRewardMetrics: {
      status: "VALID",
      entryPrice: 120,
      entrySource: "entryZone",
      stopLoss: 115,
      takeProfit: 135,
      ratio: 3,
    },
    riskFields: {
      triggerType: "BREAKOUT",
      volumeRatio: 2.5,
      trendStrength: 0.9,
      volumeConfirmation: true,
    },
    thesis: {
      confidenceScore: 0.9,
      direction: "BULLISH",
      suggestedAction: "WATCH",
      strategy: "BREAKOUT_MOMENTUM",
      thesis: "Mocked breakout thesis",
    },
  } as unknown as import("../setupAnalysis").SetupAnalysisResult;
}

function makeWatchInput(symbol: string) {
  return {
    symbol,
    direction: "BULLISH",
    suggestedAction: "WATCH",
    confidenceScore: 0.9,
    startPrice: 100,
    entryPrice: 100,
    stopLoss: 95,
    takeProfit: 115,
    thesis: `${symbol} setup`,
    entryTrigger: "Breakout above $100",
    invalidation: "Below $95",
    watchConditions: ["Volume confirmation"],
    volumeConfirmation: true,
    volumeRatio: 2.0,
    trendStrength: 0.85,
    marketCondition: "Bullish",
    triggerType: "BREAKOUT",
    timeHorizon: "1D",
    status: "Watching" as const,
  };
}

// ============================================================================
// FINDING 1 — EMERGENCY STOP RECOVERY FAILURE (8 REQUIRED TESTS)
// ============================================================================

test("F1.1: emergency stop survives a normal restart", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);

  await savePersistedAccountConfig({
    budget: { capital: 15_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "stopped",
    emergencyStop: true,
    requiresReArm: true,
    revision: "rev-normal-stop",
  });

  const recovery = await recoverAutomationScheduler();
  startAutomationScheduler();

  assert.equal(recovery.failed, false);
  assert.equal(recovery.emergencyStopPreserved, true);
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  assert.equal(automationStatus().recoveryFailed, false);
  assert.equal(runPaperScan(), null);
});

test("F1.2: emergency stop remains effective during database unavailability", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const db = await getDb();

  await savePersistedAccountConfig({
    budget: { capital: 15_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "stopped",
    emergencyStop: true,
    requiresReArm: true,
    revision: "rev-stop-outage",
  });

  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig" RENAME TO "AutonomousAccountConfig_outage";`);
  try {
    const recovery = await recoverAutomationScheduler({ maxAttempts: 2, baseDelayMs: 10 });
    startAutomationScheduler();

    assert.equal(recovery.failed, true);
    assert.equal(recovery.failureCode, "DB_READ_FAILED");
    assert.equal(recovery.attempts, 2);
    assert.equal(recovery.emergencyStopPreserved, true);
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal(automationStatus().recoveryFailed, true);
    assert.equal(automationStatus().available, false);
    assert.equal(runPaperScan(), null);
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig_outage" RENAME TO "AutonomousAccountConfig";`);
  }
});

test("F1.3: missing configuration table prevents automation, scans, exits, and HTTP activation", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const db = await getDb();
  const { baseUrl, headers } = await startApi(t, "safeguard-test-key");

  // Seed an open watchlist setup to ensure zero automated scans/entries run
  await upsertWatchlistEntry(makeWatchInput("NVDA"));

  await db.$executeRawUnsafe(`DROP TABLE "AutonomousAccountConfig";`);

  const recovery = await recoverAutomationScheduler({ maxAttempts: 2, baseDelayMs: 5 });
  startAutomationScheduler();
  startStartupScanner(() => !automationStatus().recoveryFailed && !automationStatus().emergencyStop);

  assert.equal(recovery.failed, true);
  assert.equal(automationStatus().recoveryFailed, true);
  assert.equal(automationStatus().emergencyStop, true);
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(runPaperScan(), null);

  // HTTP mode & config endpoints must fail closed with 503 RECOVERY_FAILED
  const modeRes = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mode: "automatic",
      revision: automationStatus().revision,
      budget: { capital: 10_000, dailyLoss: 200, totalLoss: 800 },
    }),
  });
  assert.equal(modeRes.status, 503);
  const modeJson = (await modeRes.json()) as { error: string };
  assert.equal(modeJson.error, "RECOVERY_FAILED");

  const cfgRes = await fetch(`${baseUrl}/api/intelligence/config`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      startingCapital: 10_000,
      maxDailyLoss: 200,
      maxCumulativeLoss: 800,
      autonomousEnabled: true,
    }),
  });
  assert.equal(cfgRes.status, 503);
  const cfgJson = (await cfgRes.json()) as { error: string };
  assert.equal(cfgJson.error, "RECOVERY_FAILED");

  // Overview exposes clear recovery failure flag for dashboard warning
  const overviewRes = await fetch(`${baseUrl}/api/intelligence/overview`, { headers });
  assert.equal(overviewRes.status, 200);
  const overview = (await overviewRes.json()) as { safety: { recoveryFailed: boolean; emergencyStop: boolean } };
  assert.equal(overview.safety.recoveryFailed, true);
  assert.equal(overview.safety.emergencyStop, true);
  assert.equal((await listTradeEntries()).length, 0);
});

test("F1.4: database timeouts prevent automation and fail closed", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupAutomationEnv(t);
  await getDb();

  const blocker = new Client({ connectionString: url.href });
  await blocker.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query(`LOCK TABLE "AutonomousAccountConfig" IN ACCESS EXCLUSIVE MODE`);

    const recovery = await recoverAutomationScheduler({
      maxAttempts: 2,
      baseDelayMs: 5,
      timeoutMs: 80,
    });
    startAutomationScheduler();

    assert.equal(recovery.failed, true);
    assert.equal(recovery.failureCode, "DB_TIMEOUT");
    assert.equal(recovery.attempts, 2);
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal(automationStatus().recoveryFailed, true);
    assert.equal(runPaperScan(), null);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    await blocker.end();
  }
});

test("F1.5: malformed persisted configuration prevents automation", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const db = await getDb();

  // Insert corrupted configuration row (invalid mode + malformed JSON + misordered loss limits)
  await db.autonomousAccountConfig.create({
    data: {
      id: "default",
      startingCapital: 10_000,
      maxDailyLoss: 500,
      maxCumulativeLoss: 200, // invalid: daily > cumulative
      autonomousEnabled: true,
      mode: "corrupted_mode",
      emergencyStop: false,
      requiresReArm: false,
      revision: "rev-bad",
      riskLimitsJson: "{not-valid-json",
      circuitBreakerJson: "{}",
      updatedAt: new Date(),
    },
  });

  const recovery = await recoverAutomationScheduler({ maxAttempts: 3, baseDelayMs: 5 });
  startAutomationScheduler();

  assert.equal(recovery.failed, true);
  assert.equal(recovery.failureCode, "MALFORMED_CONFIG");
  assert.equal(recovery.attempts, 1); // does not needlessly retry corrupt row
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  assert.equal(automationStatus().recoveryFailed, true);
  assert.equal(runPaperScan(), null);
});

test("F1.6: successful recovery following an outage requires explicit re-arming and flushes audit history", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const db = await getDb();

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 250, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-healthy-before",
  });

  // Outage during initial startup recovery
  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig" RENAME TO "AutonomousAccountConfig_tmp";`);
  const failedRec = await recoverAutomationScheduler({ maxAttempts: 1, baseDelayMs: 0 });
  startAutomationScheduler();
  assert.equal(failedRec.failed, true);
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  assert.equal(automationStatus().recoveryFailed, true);

  // Restore table and re-run recovery
  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig_tmp" RENAME TO "AutonomousAccountConfig";`);
  const recovered = await recoverAutomationScheduler({ maxAttempts: 1, baseDelayMs: 0 });

  assert.equal(recovered.failed, false);
  assert.equal(recovered.requiresReArm, true);
  assert.equal(automationStatus().recoveryFailed, false);
  assert.equal(automationStatus().mode, "review"); // NEVER automatically enters "automatic"
  assert.equal(automationStatus().requiresReArm, true);

  // Recovery failure and restoration events are persisted in audit history once storage is back
  const events = await listOptimizationActivity(20);
  assert.ok(events.some((e) => e.eventType === "RECOVERY_FAILED"));
  assert.ok(events.some((e) => e.eventType === "RECOVERY_RESTORED"));
});

test("F1.7: a genuinely new account initializes safely without false recovery failure", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);

  const recovery = await recoverAutomationScheduler();
  startAutomationScheduler();

  assert.equal(recovery.failed, false);
  assert.equal(recovery.restoredConfig, null);
  assert.equal(recovery.emergencyStopPreserved, false);
  assert.equal(recovery.requiresReArm, false);
  assert.equal(automationStatus().mode, "review");
  assert.equal(automationStatus().emergencyStop, false);
  assert.equal(automationStatus().recoveryFailed, false);
  assert.equal(automationStatus().available, true);
  assert.equal(automationStatus().budget, null);
});

test("F1.8: no automation executes while startup recovery is pending", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupAutomationEnv(t);
  await getDb();

  const blocker = new Client({ connectionString: url.href });
  await blocker.connect();
  let recoveryPromise: Promise<unknown> | null = null;
  try {
    await blocker.query("BEGIN");
    await blocker.query(`LOCK TABLE "AutonomousAccountConfig" IN ACCESS EXCLUSIVE MODE`);

    // Start recovery (will block on table lock)
    recoveryPromise = recoverAutomationScheduler({ maxAttempts: 1, timeoutMs: 2_000 });
    // Give event loop a tick to enter recovering state
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(automationStatus().recovering, true);
    assert.equal(automationStatus().available, false);
    assert.equal(runPaperScan(), null);
    const attemptArm = await setAutomationModeDetailed("automatic", automationStatus().revision, {
      capital: 10_000,
      dailyLoss: 200,
      totalLoss: 800,
    });
    assert.equal(attemptArm.ok, false);
    if (!attemptArm.ok) {
      assert.equal(attemptArm.error, "RECOVERY_PENDING");
    }
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    await blocker.end();
    if (recoveryPromise) await recoveryPromise;
  }
});

// ============================================================================
// FINDING 2 — AUTOMATIC MODE ACTIVATES AFTER FAILED PERSISTENCE (10 TESTS)
// ============================================================================

test("F2.1–F2.5: failed DB persistence rejects both HTTP endpoints & service calls with 0 research calls, 0 paper entries, and consistent state", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const db = await getDb();

  let fetchCallsOutsideLocal = 0;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    const urlStr = String(input);
    if (urlStr.startsWith("http://127.0.0.1:")) {
      return realFetch(input as Parameters<typeof fetch>[0], init);
    }
    fetchCallsOutsideLocal += 1;
    return new Response("blocked", { status: 503 });
  });

  // Start in valid persisted review mode with saved budget
  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-base-f2",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  await upsertWatchlistEntry(makeWatchInput("NVDA"));

  const { baseUrl, headers } = await startApi(t, "safeguard-test-key");
  const revisionBefore = automationStatus().revision;
  const budgetBefore = automationStatus().budget;

  // Inject real PostgreSQL write failure via BEFORE INSERT OR UPDATE trigger (reads still work!)
  await db.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION fail_account_config_writes() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'simulated disk full write failure';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_fail_account_config_writes
      BEFORE INSERT OR UPDATE ON "AutonomousAccountConfig"
      FOR EACH ROW EXECUTE FUNCTION fail_account_config_writes();
  `);

  // 1. POST /api/automation/mode -> automatic MUST return 503 CONFIG_PERSISTENCE_FAILED
  const modeRes = await realFetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "automatic", revision: revisionBefore }),
  });
  assert.equal(modeRes.status, 503);
  const modeBody = (await modeRes.json()) as { error: string; status: { mode: string; revision: string } };
  assert.equal(modeBody.error, "CONFIG_PERSISTENCE_FAILED");
  assert.equal(modeBody.status.mode, "review");
  assert.equal(automationStatus().mode, "review");
  assert.equal(automationStatus().revision, revisionBefore);
  assert.equal(automationStatus().researching, false);

  // 2. Service-level setAutomationMode throws AutomationPersistenceError
  await assert.rejects(
    setAutomationMode("automatic", revisionBefore),
    (err: unknown) => err instanceof AutomationPersistenceError && err.code === "CONFIG_PERSISTENCE_FAILED"
  );
  assert.equal(automationStatus().mode, "review");

  // 3. POST /api/intelligence/config -> autonomousEnabled: true MUST return 503 CONFIG_PERSISTENCE_FAILED
  const cfgRes = await realFetch(`${baseUrl}/api/intelligence/config`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      startingCapital: 25_000,
      maxDailyLoss: 500,
      maxCumulativeLoss: 2_000,
      autonomousEnabled: true,
    }),
  });
  assert.equal(cfgRes.status, 503);
  const cfgBody = (await cfgRes.json()) as { error: string; status: { mode: string; budget: { capital: number } } };
  assert.equal(cfgBody.error, "CONFIG_PERSISTENCE_FAILED");
  assert.equal(cfgBody.status.mode, "review");
  assert.deepEqual(automationStatus().budget, budgetBefore);
  assert.equal(automationStatus().mode, "review");
  assert.equal(automationStatus().researching, false);

  // 4. Verify ZERO research calls and ZERO paper entries occurred
  assert.equal(fetchCallsOutsideLocal, 0);
  assert.equal((await listTradeEntries()).length, 0);

  // 5. Runtime and persisted configuration remain strictly consistent
  const persisted = await loadPersistedAccountConfig();
  assert.equal(persisted?.mode, "review");
  assert.equal(persisted?.startingCapital, 10_000);
  assert.equal(persisted?.autonomousEnabled, false);
});

test("F2.6: emergency stop works immediately during database outages and retries persistence safely upon recovery", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const db = await getDb();

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-stop-outage-2",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "safeguard-test-key");

  // Make account config table completely unavailable
  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig" RENAME TO "AutonomousAccountConfig_down";`);
  try {
    const stopRes = await fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "stopped", revision: "any-even-stale" }),
    });
    assert.equal(stopRes.status, 200);
    const stopBody = (await stopRes.json()) as {
      mode: string;
      emergencyStop: boolean;
      emergencyStopPersistencePending: boolean;
      emergencyStopPersistenceError: string | null;
    };
    assert.equal(stopBody.mode, "stopped");
    assert.equal(stopBody.emergencyStop, true);
    assert.equal(stopBody.emergencyStopPersistencePending, true);
    assert.ok(stopBody.emergencyStopPersistenceError);
    assert.equal(runPaperScan(), null);
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig_down" RENAME TO "AutonomousAccountConfig";`);
  }

  // Retry persistence now that DB is back
  const persistedNow = await retryEmergencyStopPersistenceNow();
  assert.equal(persistedNow, true);
  assert.equal(automationStatus().emergencyStopPersistencePending, false);
  assert.equal(automationStatus().emergencyStopPersistenceError, null);
  const dbRow = await loadPersistedAccountConfig();
  assert.equal(dbRow?.emergencyStop, true);
  assert.equal(dbRow?.mode, "stopped");
});

test("F2.7: emergency stop takes precedence over concurrent activation requests via both HTTP endpoints", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupAutomationEnv(t, {
    CONFIG_PERSIST_TIMEOUT_MS: "3000",
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "3000",
  });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-race",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "safeguard-test-key");

  // Hold a real PostgreSQL FOR UPDATE row lock on AutonomousAccountConfig to stall activation persistence
  const locker = new Client({ connectionString: url.href });
  await locker.connect();
  try {
    await locker.query("BEGIN");
    await locker.query(`SELECT id FROM "AutonomousAccountConfig" WHERE id = 'default' FOR UPDATE`);

    const rev = automationStatus().revision;
    // Fire concurrent activation via /api/automation/mode (will stall on DB write)
    const activationPromise = fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "automatic", revision: rev }),
    });

    // Wait briefly so activation enters persistence step
    await new Promise((r) => setTimeout(r, 40));
    // Runtime MUST NOT be automatic yet while DB write is pending!
    assert.equal(automationStatus().mode, "review");

    // Fire Emergency Stop concurrently while activation DB write is in flight
    const stopPromise = fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "stopped", revision: rev }),
    });

    // Emergency Stop takes effect IMMEDIATELY in memory even before lock is released!
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);

    // Release DB row lock so both DB writes settle
    await locker.query("COMMIT");

    const [actRes, stopRes] = await Promise.all([activationPromise, stopPromise]);
    assert.equal(stopRes.status, 200);
    assert.equal(actRes.status, 409);
    const actBody = (await actRes.json()) as { error: string };
    assert.equal(actBody.error, "EMERGENCY_STOP_PREEMPTED");

    // Both memory AND PostgreSQL MUST end in Emergency Stop (stopped), NEVER automatic!
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal(automationStatus().researching, false);
    const persisted = await loadPersistedAccountConfig();
    assert.equal(persisted?.mode, "stopped");
    assert.equal(persisted?.emergencyStop, true);

    // Repeat concurrency preemption test against POST /api/intelligence/config
    const reviewRes = await fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "review", revision: automationStatus().revision }),
    });
    assert.equal(reviewRes.status, 200);
    assert.equal(automationStatus().mode, "review");

    await locker.query("BEGIN");
    await locker.query(`SELECT id FROM "AutonomousAccountConfig" WHERE id = 'default' FOR UPDATE`);

    const cfgRev = automationStatus().revision;
    const cfgActPromise = fetch(`${baseUrl}/api/intelligence/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        startingCapital: 18_000,
        maxDailyLoss: 350,
        maxCumulativeLoss: 1_200,
        autonomousEnabled: true,
        revision: cfgRev,
      }),
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(automationStatus().mode, "review");

    const stopPromise2 = fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "stopped", revision: cfgRev }),
    });

    await new Promise((r) => setTimeout(r, 25));
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);

    await locker.query("COMMIT");

    const [cfgActRes, stopRes2] = await Promise.all([cfgActPromise, stopPromise2]);
    assert.equal(stopRes2.status, 200);
    assert.equal(cfgActRes.status, 409);
    const cfgActBody = (await cfgActRes.json()) as { error: string };
    assert.equal(cfgActBody.error, "EMERGENCY_STOP_PREEMPTED");
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal(automationStatus().researching, false);
    const persisted2 = await loadPersistedAccountConfig();
    assert.equal(persisted2?.mode, "stopped");
    assert.equal(persisted2?.emergencyStop, true);
  } finally {
    await locker.query("ROLLBACK").catch(() => undefined);
    await locker.end();
  }
});

test("F2.8: stale revision requests cannot re-arm automation on either HTTP endpoint", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-initial",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "safeguard-test-key");

  const staleRev = automationStatus().revision;
  // Trigger Emergency Stop which rotates revision
  const stopRes = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "stopped", revision: staleRev }),
  });
  assert.equal(stopRes.status, 200);

  // Stale revision on /api/automation/mode MUST fail with 409
  const staleModeRes = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "automatic", revision: staleRev }),
  });
  assert.equal(staleModeRes.status, 409);
  assert.equal(automationStatus().mode, "stopped");

  // Stale revision on /api/intelligence/config MUST fail with 409 STALE_REVISION
  const staleCfgRes = await fetch(`${baseUrl}/api/intelligence/config`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      startingCapital: 12_000,
      maxDailyLoss: 250,
      maxCumulativeLoss: 900,
      autonomousEnabled: true,
      revision: staleRev,
    }),
  });
  assert.equal(staleCfgRes.status, 409);
  const staleCfgBody = (await staleCfgRes.json()) as { error: string };
  assert.equal(staleCfgBody.error, "STALE_REVISION");
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
});

test("F2.9: successful persistence permits normal activation via both HTTP endpoints", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (String(input).startsWith("http://127.0.0.1:")) {
      return realFetch(input as Parameters<typeof fetch>[0], init);
    }
    return new Response("offline", { status: 503 });
  });

  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "safeguard-test-key");

  // 1. /api/intelligence/config persists & activates automatic
  const cfgRes = await realFetch(`${baseUrl}/api/intelligence/config`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      startingCapital: 20_000,
      maxDailyLoss: 400,
      maxCumulativeLoss: 1_500,
      autonomousEnabled: true,
      revision: automationStatus().revision,
    }),
  });
  assert.equal(cfgRes.status, 200);
  assert.equal(automationStatus().mode, "automatic");
  let persisted = await loadPersistedAccountConfig();
  assert.equal(persisted?.mode, "automatic");
  assert.equal(persisted?.startingCapital, 20_000);

  // 2. /api/automation/mode switches cleanly to review and back to automatic
  const rev1 = automationStatus().revision;
  const reviewRes = await realFetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "review", revision: rev1 }),
  });
  assert.equal(reviewRes.status, 200);
  assert.equal(automationStatus().mode, "review");

  const rev2 = automationStatus().revision;
  const autoRes = await realFetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "automatic", revision: rev2 }),
  });
  assert.equal(autoRes.status, 200);
  assert.equal(automationStatus().mode, "automatic");
  persisted = await loadPersistedAccountConfig();
  assert.equal(persisted?.mode, "automatic");
});

test("F2.10: restart following failed persistence remains safe in durable review mode", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t);
  const db = await getDb();

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 250, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-pre-fail",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();

  // Fail writes during activation attempt
  await db.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION fail_cfg_write_f210() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'simulated write failure';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_fail_cfg_write_f210
      BEFORE INSERT OR UPDATE ON "AutonomousAccountConfig"
      FOR EACH ROW EXECUTE FUNCTION fail_cfg_write_f210();
  `);

  const failRes = await configureAutonomousAccount({
    startingCapital: 30_000,
    maxDailyLoss: 600,
    maxCumulativeLoss: 2_000,
    autonomousEnabled: true,
  });
  assert.equal(failRes.ok, false);
  assert.equal(automationStatus().mode, "review");

  // Drop write failure trigger and simulate restart
  await db.$executeRawUnsafe(`DROP TRIGGER trg_fail_cfg_write_f210 ON "AutonomousAccountConfig";`);
  await stopAutomationScheduler();

  const recovered = await recoverAutomationScheduler();
  startAutomationScheduler();
  assert.equal(recovered.failed, false);
  assert.equal(automationStatus().mode, "review");
  assert.equal(automationStatus().budget?.capital, 10_000);
  assert.equal(automationStatus().emergencyStop, false);
});

// ============================================================================
// FINDING 3 — AI REQUEST BUDGET BYPASS DURING DATABASE FAILURES (11 TESTS)
// ============================================================================

test("F3.1 & F3.8: exhausted daily allowance stays exhausted during DB outage and recovery restores accurate remaining allowance", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "2" });
  const db = await getDb();

  // Consume full daily limit of 2
  const r1 = await reserveAiRequestBudget();
  const r2 = await reserveAiRequestBudget();
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  const exhausted = await canConsumeAiBudget();
  assert.equal(exhausted.allowed, false);
  assert.equal(exhausted.code, "AI_BUDGET_EXHAUSTED");

  // Simulate DB outage on AiUsageLedger
  await db.$executeRawUnsafe(`ALTER TABLE "AiUsageLedger" RENAME TO "AiUsageLedger_down";`);
  try {
    const duringOutage = await canConsumeAiBudget();
    assert.equal(duringOutage.allowed, false);
    assert.equal(duringOutage.code, "AI_BUDGET_UNAVAILABLE");
    assert.equal(duringOutage.status.trackingAvailable, false);
    assert.equal(duringOutage.status.remainingBudget, 0);
    assert.equal(duringOutage.status.requestsToday, 2);
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "AiUsageLedger_down" RENAME TO "AiUsageLedger";`);
  }

  // Recovery restores accurate persisted counts
  const afterRecovery = await getAiUsageStatus();
  assert.equal(afterRecovery.trackingAvailable, true);
  assert.equal(afterRecovery.trackingError, null);
  assert.equal(afterRecovery.requestsToday, 2);
  assert.equal(afterRecovery.remainingBudget, 0);

  // Raise limit to 5 and confirm accurate remaining allowance (5 - 2 = 3)
  process.env.AI_DAILY_REQUEST_LIMIT = "5";
  const recoveredAllowance = await canConsumeAiBudget();
  assert.equal(recoveredAllowance.allowed, true);
  assert.equal(recoveredAllowance.status.remainingBudget, 3);
});

test("F3.2 & F3.11: missing AiUsageLedger table blocks ALL paid AI calls across adaptive research and startup scanner while deterministic screening still runs", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, {
    AI_DAILY_REQUEST_LIMIT: "10",
    STARTUP_SCAN_STOCK_TICKERS: "NVDA,AAPL",
    STARTUP_SCAN_CRYPTO_TICKERS: "",
  });
  const db = await getDb();
  await db.$executeRawUnsafe(`DROP TABLE "AiUsageLedger";`);

  let analyzeCalls = 0;
  const report = await runAdaptiveResearchCycle({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    active: () => true,
    enforceMarketHours: false,
    skipDuplicateSuppression: true,
    maxAnalyzePerCycle: 2,
    source: {
      snapshot: async (instrument) => makeFreshBullishSnapshot(instrument),
      analyze: async ({ symbol }) => {
        analyzeCalls += 1;
        return makeApprovedSetupResult(symbol);
      },
    },
  });

  // Zero paid AI requests!
  assert.equal(analyzeCalls, 0);
  assert.equal(report.analyzed, 0);
  assert.equal(report.limited, true);
  assert.match(report.limitReason ?? "", /tracking is unavailable/i);
  // Safe deterministic non-AI screening STILL ran!
  assert.ok(report.screened > 0);
  assert.ok(Object.keys(report.regimesObserved).length > 0);

  // Startup scanner also fails closed with 0 provider calls
  const scanRes = await runStartupScan();
  assert.equal(scanRes.scanned, 0);
  assert.equal(scanRes.skipped[0]?.reason, "AI_BUDGET_RESERVATION_FAILED");
});

test("F3.3: database timeouts block paid AI requests fail-closed", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "10", AI_BUDGET_QUERY_TIMEOUT_MS: "80" });
  await getDb();

  const blocker = new Client({ connectionString: url.href });
  await blocker.connect();
  let providerCalled = false;
  try {
    await blocker.query("BEGIN");
    await blocker.query(`LOCK TABLE "AiUsageLedger" IN ACCESS EXCLUSIVE MODE`);

    const check = await canConsumeAiBudget(new Date(), undefined, { timeoutMs: 80 });
    assert.equal(check.allowed, false);
    assert.equal(check.code, "AI_BUDGET_UNAVAILABLE");
    assert.equal(check.status.remainingBudget, 0);

    await assert.rejects(
      runWithBoundedBackoff(
        async () => {
          providerCalled = true;
          return "should-never-run";
        },
        { enforceBudget: true, timeoutMs: 80, maxRetries: 1, baseDelayMs: 5 }
      ),
      (err: unknown) => err instanceof AiBudgetExhaustedError && err.code === "AI_BUDGET_UNAVAILABLE"
    );
    assert.equal(providerCalled, false);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    await blocker.end();
  }
});

test("F3.4: failed usage reservation blocks provider invocation even when reads succeed", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "10" });
  const db = await getDb();

  // Reads return 0/10, but writes to AiUsageLedger fail
  await db.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION fail_ai_ledger_writes() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'simulated readonly ledger failure';
    END;
    $$ LANGUAGE plpgsql;
    CREATE TRIGGER trg_fail_ai_ledger_writes
      BEFORE INSERT OR UPDATE ON "AiUsageLedger"
      FOR EACH ROW EXECUTE FUNCTION fail_ai_ledger_writes();
  `);

  let providerInvocations = 0;
  const reservation = await reserveAiRequestBudget();
  assert.equal(reservation.allowed, false);
  assert.equal(reservation.code, "AI_BUDGET_RESERVATION_FAILED");
  assert.equal(reservation.status.trackingAvailable, false);
  assert.equal(reservation.status.remainingBudget, 0);

  await assert.rejects(
    runWithBoundedBackoff(
      async () => {
        providerInvocations += 1;
        return "paid-result";
      },
      { enforceBudget: true, maxRetries: 0 }
    ),
    (err: unknown) => err instanceof AiBudgetExhaustedError && err.code === "AI_BUDGET_RESERVATION_FAILED"
  );
  assert.equal(providerInvocations, 0);
});

test("F3.5: concurrent requests and simultaneous research cycles cannot exceed daily allowance", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "2" });

  // 1. Direct concurrent reservation storm (6 simultaneous callers for limit=2)
  const reservations = await Promise.all(
    Array.from({ length: 6 }, () => reserveAiRequestBudget({ overrideDailyLimit: 2 }))
  );
  const granted = reservations.filter((r) => r.allowed);
  const denied = reservations.filter((r) => !r.allowed);
  assert.equal(granted.length, 2);
  assert.equal(denied.length, 4);

  const statusAfterStorm = await getAiUsageStatus();
  assert.equal(statusAfterStorm.requestsToday, 2);
  assert.equal(statusAfterStorm.remainingBudget, 0);

  // 2. Simultaneous research cycles with fresh limit=2 across next UTC day
  const tomorrow = new Date(Date.now() + 86_400_000);
  let totalProviderCalls = 0;
  const budget = { capital: 20_000, dailyLoss: 500, totalLoss: 2_000 };
  const source = {
    snapshot: async (instrument: import("../../types/market").Instrument) => makeFreshBullishSnapshot(instrument),
    analyze: async ({ symbol }: { symbol: string }) => {
      totalProviderCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return makeApprovedSetupResult(symbol);
    },
  };

  await Promise.all([
    runAdaptiveResearchCycle({
      budget,
      active: () => true,
      enforceMarketHours: false,
      skipDuplicateSuppression: true,
      maxAnalyzePerCycle: 2,
      now: tomorrow,
      source,
    }),
    runAdaptiveResearchCycle({
      budget,
      active: () => true,
      enforceMarketHours: false,
      skipDuplicateSuppression: true,
      maxAnalyzePerCycle: 2,
      now: tomorrow,
      source,
    }),
    runAdaptiveResearchCycle({
      budget,
      active: () => true,
      enforceMarketHours: false,
      skipDuplicateSuppression: true,
      maxAnalyzePerCycle: 2,
      now: tomorrow,
      source,
    }),
  ]);

  assert.equal(totalProviderCalls, 2);
  const tomorrowUsage = await getAiUsageStatus(tomorrow);
  assert.equal(tomorrowUsage.requestsToday, 2);
  assert.equal(tomorrowUsage.remainingBudget, 0);
});

test("F3.6: PostgreSQL retries respect remaining allowance and count every attempt accurately", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "2" });

  let attempts = 0;
  await assert.rejects(
    runWithBoundedBackoff(
      async () => {
        attempts += 1;
        throw new Error("Status 503 upstream overloaded");
      },
      { enforceBudget: true, maxRetries: 5, baseDelayMs: 5 }
    ),
    (err: unknown) => err instanceof AiBudgetExhaustedError && err.code === "AI_BUDGET_EXHAUSTED"
  );

  assert.equal(attempts, 2);
  const usage = await getAiUsageStatus();
  assert.equal(usage.requestsToday, 2);
  assert.equal(usage.remainingBudget, 0);
});

test("F3.7: restart preserves previously consumed usage from PostgreSQL", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "3" });

  assert.equal((await reserveAiRequestBudget()).allowed, true);
  assert.equal((await reserveAiRequestBudget()).allowed, true);

  // Simulate full API process restart (clear all in-memory caches/ledgers)
  resetAiBudgetRuntimeState();

  const afterRestart = await getAiUsageStatus();
  assert.equal(afterRestart.trackingAvailable, true);
  assert.equal(afterRestart.requestsToday, 2);
  assert.equal(afterRestart.remainingBudget, 1);

  assert.equal((await reserveAiRequestBudget()).allowed, true);
  const fourth = await reserveAiRequestBudget();
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.code, "AI_BUDGET_EXHAUSTED");
});

test("F3.9: legitimate UTC daily rollover resets usage cleanly without conflating with DB errors", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "2" });

  const day1 = new Date("2026-12-24T23:59:50.000Z");
  const day2 = new Date("2026-12-25T00:00:10.000Z");

  assert.equal((await reserveAiRequestBudget({ now: day1 })).allowed, true);
  assert.equal((await reserveAiRequestBudget({ now: day1 })).allowed, true);
  assert.equal((await canConsumeAiBudget(day1)).allowed, false);

  // Next UTC day has no row yet — genuinely fresh allowance!
  const day2Check = await canConsumeAiBudget(day2);
  assert.equal(day2Check.allowed, true);
  assert.equal(day2Check.status.dateKey, "2026-12-25");
  assert.equal(day2Check.status.requestsToday, 0);
  assert.equal(day2Check.status.remainingBudget, 2);
  assert.equal(day2Check.status.trackingAvailable, true);
});

test("F3.10: provider billing cooldowns remain effective across budget checks and reservations", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupAutomationEnv(t, { AI_DAILY_REQUEST_LIMIT: "100", AI_PROVIDER_COOLDOWN_MS: "60000" });

  await recordAiRequestOutcome({
    outcome: "FALLBACK",
    errorCode: "AGENT_QUOTA",
    errorMessage: "status 402 insufficient_quota billing credits exhausted",
  });

  const check = await canConsumeAiBudget();
  assert.equal(check.allowed, false);
  assert.equal(check.code, "AI_BILLING_PAUSED");

  const res = await reserveAiRequestBudget();
  assert.equal(res.allowed, false);
  assert.equal(res.code, "AI_BILLING_PAUSED");
});
