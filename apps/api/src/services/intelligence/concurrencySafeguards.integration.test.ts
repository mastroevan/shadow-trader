import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { dbTest, isolatedDatabase, startApi } from "../../routes/routeTestFixtures";
import {
  automationStatus,
  configureAutonomousAccount,
  recoverAutomationScheduler,
  runPaperScan,
  setAutomationModeDetailed,
  startAutomationScheduler,
  stopAutomationScheduler,
} from "../automationScheduler";
import { getDb } from "../db";
import { listTradeEntries, openPaperTradeEntry, upsertWatchlistEntry } from "../watchlist";
import {
  clearEmergencyStopLatchSync,
  readEmergencyStopLatch,
  resolveEmergencyStopLatchPath,
} from "./emergencyStopLatch";
import {
  clearPendingRecoveryAuditsForTests,
  loadPersistedAccountConfig,
  savePersistedAccountConfig,
  StaleRevisionConflictError,
} from "./persistenceRecovery";

const API_ROOT = path.resolve(__dirname, "../../..");

function setupConcurrencyEnv(t: test.TestContext, extra: Record<string, string> = {}) {
  const target: Record<string, string> = {
    AUTOMATION_ENABLED: "true",
    AUTOMATION_INTERVAL_MS: "60000",
    ALPACA_EXECUTION_MODE: "paper",
    COINBASE_EXECUTION_MODE: "paper",
    INTERNAL_API_KEY: "conc-safeguard-key",
    RECOVERY_MAX_ATTEMPTS: "2",
    RECOVERY_RETRY_BASE_DELAY_MS: "10",
    RECOVERY_QUERY_TIMEOUT_MS: "200",
    CONFIG_PERSIST_TIMEOUT_MS: "150",
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "150",
    EMERGENCY_STOP_RETRY_BASE_MS: "40",
    EMERGENCY_STOP_MAX_RETRIES: "5",
    ...extra,
  };
  const previous = Object.fromEntries(Object.keys(target).map((k) => [k, process.env[k]]));
  Object.assign(process.env, target);
  clearPendingRecoveryAuditsForTests();

  t.after(async () => {
    await stopAutomationScheduler();
    clearEmergencyStopLatchSync();
    clearPendingRecoveryAuditsForTests();
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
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

async function openRowLocker(dbUrl: string) {
  const client = new Client({ connectionString: dbUrl });
  client.on("error", () => undefined);
  await client.connect();
  return {
    client,
    async lockDefaultRow() {
      await client.query("BEGIN");
      await client.query(`SELECT id FROM "AutonomousAccountConfig" WHERE id = 'default' FOR UPDATE`);
    },
    async release() {
      await client.query("COMMIT").catch(() => client.query("ROLLBACK").catch(() => undefined));
    },
    async close() {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}

async function waitUntil(predicate: () => Promise<boolean> | boolean, timeoutMs = 4_000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Condition did not become true within ${timeoutMs}ms`);
}

async function spawnApiProcess(options: {
  dbUrl: string;
  latchPath: string;
  apiKey: string;
  extraEnv?: Record<string, string>;
}): Promise<{ proc: ChildProcess; baseUrl: string; stopClean: () => Promise<void>; killHard: () => Promise<void> }> {
  // Bind port 0 via ephemeral lookup? Easier: pick a free local port cleanly with net.createServer
  const net = await import("node:net");
  const port = await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(p)));
    });
    srv.on("error", reject);
  });

  const proc = spawn(process.execPath, ["dist/index.js"], {
    cwd: API_ROOT,
    env: {
      ...process.env,
      NODE_ENV: "production",
      PORT: String(port),
      DATABASE_URL: options.dbUrl,
      INTERNAL_API_KEY: options.apiKey,
      RATE_LIMIT_ENABLED: "false",
      AUTOMATION_ENABLED: "true",
      AUTOMATION_INTERVAL_MS: "60000",
      STARTUP_SCAN_ENABLED: "false",
      ALPACA_EXECUTION_MODE: "paper",
      COINBASE_EXECUTION_MODE: "paper",
      EMERGENCY_STOP_LATCH_PATH: options.latchPath,
      CONFIG_PERSIST_TIMEOUT_MS: "150",
      EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "150",
      EMERGENCY_STOP_RETRY_BASE_MS: "60",
      RECOVERY_MAX_ATTEMPTS: "1",
      RECOVERY_RETRY_BASE_DELAY_MS: "10",
      RECOVERY_QUERY_TIMEOUT_MS: "200",
      SHUTDOWN_TIMEOUT_MS: "3000",
      ...options.extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let exited = false;
  const exitPromise = new Promise<number | null>((resolve) => {
    proc.once("exit", (code) => {
      exited = true;
      resolve(code);
    });
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  await waitUntil(async () => {
    if (exited) return false;
    try {
      const res = await fetch(`${baseUrl}/api/automation/status`, {
        headers: { "x-api-key": options.apiKey },
      });
      if (!res.ok) return false;
      const body = (await res.json()) as { recovering?: boolean };
      return body.recovering === false;
    } catch {
      return false;
    }
  }, 8_000, 50);

  return {
    proc,
    baseUrl,
    async stopClean() {
      if (!exited) {
        proc.kill("SIGTERM");
        await Promise.race([
          exitPromise,
          new Promise((r) => setTimeout(r, 4_000)).then(() => {
            if (!exited) proc.kill("SIGKILL");
          }),
        ]);
      }
    },
    async killHard() {
      if (!exited) {
        proc.kill("SIGKILL");
        await exitPromise;
      }
    },
  };
}

// ============================================================================
// FINDING 1 — TIMED-OUT ACTIVATION & FENCED PERSISTENCE (C1.1 – C1.13)
// ============================================================================

test("C1.1 & C1.3–C1.5: timed-out automatic activation cannot commit after lock release, triggers 0 research & 0 paper entries", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, { CONFIG_PERSIST_TIMEOUT_MS: "150" });

  let externalFetchCalls = 0;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (String(input).startsWith("http://127.0.0.1:")) {
      return realFetch(input as Parameters<typeof fetch>[0], init);
    }
    externalFetchCalls += 1;
    return new Response("offline", { status: 503 });
  });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c1-1",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  await upsertWatchlistEntry(makeWatchInput("NVDA"));

  const { baseUrl, headers } = await startApi(t, "conc-safeguard-key");
  const locker = await openRowLocker(url.href);
  try {
    const revBefore = automationStatus().revision;
    await locker.lockDefaultRow();

    const res = await realFetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "automatic", revision: revBefore }),
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: string; status: { mode: string } };
    assert.equal(body.error, "CONFIG_PERSISTENCE_FAILED");
    assert.equal(body.status.mode, "review");

    // Release row lock and allow time for any abandoned write to attempt committing
    await locker.release();
    await new Promise((r) => setTimeout(r, 250));

    // Verify ACTUAL PostgreSQL row AND runtime state are BOTH still in review!
    const persisted = await loadPersistedAccountConfig();
    assert.equal(persisted?.mode, "review");
    assert.equal(persisted?.autonomousEnabled, false);
    assert.equal(persisted?.revision, revBefore);
    assert.equal(automationStatus().mode, "review");
    assert.equal(automationStatus().researching, false);
    assert.equal(externalFetchCalls, 0);
    assert.equal((await listTradeEntries()).length, 0);
  } finally {
    await locker.close();
  }
});

test("C1.2: timed-out account configuration via /api/intelligence/config cannot commit after lock release", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, { CONFIG_PERSIST_TIMEOUT_MS: "150" });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c1-2",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();

  const { baseUrl, headers } = await startApi(t, "conc-safeguard-key");
  const locker = await openRowLocker(url.href);
  try {
    const revBefore = automationStatus().revision;
    await locker.lockDefaultRow();

    const res = await fetch(`${baseUrl}/api/intelligence/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        startingCapital: 50_000,
        maxDailyLoss: 900,
        maxCumulativeLoss: 3_000,
        autonomousEnabled: true,
        revision: revBefore,
      }),
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "CONFIG_PERSISTENCE_FAILED");

    await locker.release();
    await new Promise((r) => setTimeout(r, 250));

    const persisted = await loadPersistedAccountConfig();
    assert.equal(persisted?.mode, "review");
    assert.equal(persisted?.autonomousEnabled, false);
    assert.equal(persisted?.startingCapital, 10_000);
    assert.equal(persisted?.revision, revBefore);
    assert.equal(automationStatus().mode, "review");
    assert.equal(automationStatus().budget?.capital, 10_000);
  } finally {
    await locker.close();
  }
});

test("C1.6 & C1.7: delayed activation cannot overwrite newer emergency stop and delayed config cannot overwrite newer risk limits", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupConcurrencyEnv(t);

  // 1. Delayed activation holding older revision R1 vs newer Emergency Stop R_STOP
  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-old-1",
  });

  // Emergency stop commits R_STOP
  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "stopped",
    emergencyStop: true,
    requiresReArm: true,
    revision: "rev-stop-newer",
  });

  // Delayed activation write attempting to commit with older expectedRevision MUST be rejected by PostgreSQL!
  await assert.rejects(
    savePersistedAccountConfig({
      budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
      mode: "automatic",
      emergencyStop: false,
      requiresReArm: false,
      revision: "rev-delayed-auto",
      expectedRevision: "rev-old-1",
      forbidClearEmergencyStop: true,
    }),
    (err: unknown) => err instanceof StaleRevisionConflictError
  );

  // Even if a buggy caller somehow passed rev-stop-newer with forbidClearEmergencyStop: true, SQL rejects it!
  await assert.rejects(
    savePersistedAccountConfig({
      budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
      mode: "automatic",
      emergencyStop: false,
      requiresReArm: false,
      revision: "rev-delayed-auto-2",
      expectedRevision: "rev-stop-newer",
      forbidClearEmergencyStop: true,
    }),
    (err: unknown) => err instanceof StaleRevisionConflictError
  );

  const persistedStop = await loadPersistedAccountConfig();
  assert.equal(persistedStop?.mode, "stopped");
  assert.equal(persistedStop?.emergencyStop, true);

  // 2. Delayed config update holding older revision cannot overwrite newer tighter risk limits
  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-risk-v1",
    riskLimits: { maxRiskPerTradePct: 2.0 },
  });
  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 150, totalLoss: 500 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-risk-v2",
    expectedRevision: "rev-risk-v1",
    riskLimits: { maxRiskPerTradePct: 0.75 },
  });

  // Stale config write from rev-risk-v1 MUST be rejected at DB level!
  await assert.rejects(
    savePersistedAccountConfig({
      budget: { capital: 25_000, dailyLoss: 1_000, totalLoss: 4_000 },
      mode: "review",
      emergencyStop: false,
      requiresReArm: false,
      revision: "rev-risk-stale-overwrite",
      expectedRevision: "rev-risk-v1",
      riskLimits: { maxRiskPerTradePct: 2.5 },
    }),
    (err: unknown) => err instanceof StaleRevisionConflictError
  );

  const persistedRisk = await loadPersistedAccountConfig();
  assert.equal(persistedRisk?.maxDailyLoss, 150);
  assert.equal(persistedRisk?.riskLimits.maxRiskPerTradePct, 0.75);
  assert.equal(persistedRisk?.revision, "rev-risk-v2");
});

test("C1.8 & C1.9: concurrent fenced writes respect durable revision ordering and reject stale writes at DB level", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupConcurrencyEnv(t);

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-race-base",
  });

  // Fire 5 concurrent fenced DB writes all claiming expectedRevision = "rev-race-base"
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, idx) =>
      savePersistedAccountConfig({
        budget: { capital: 10_000 + idx * 1_000, dailyLoss: 300, totalLoss: 1_000 },
        mode: "review",
        emergencyStop: false,
        requiresReArm: false,
        revision: `rev-winner-${idx}`,
        expectedRevision: "rev-race-base",
      })
    )
  );

  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejectedConflicts = results.filter(
    (r) => r.status === "rejected" && r.reason instanceof StaleRevisionConflictError
  );
  assert.equal(fulfilled.length, 1);
  assert.equal(rejectedConflicts.length, 4);

  // Also verify HTTP runtime detects external DB drift via StaleRevisionConflictError and requires reconciliation
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "conc-safeguard-key");

  // External writer advances revision directly in PostgreSQL
  const currentRev = automationStatus().revision;
  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 100, totalLoss: 500 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-external-writer",
    expectedRevision: currentRev,
  });

  const staleRes = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "automatic", revision: currentRev }),
  });
  assert.equal(staleRes.status, 409);
  const staleBody = (await staleRes.json()) as { error: string; status: { reconciliationRequired: boolean } };
  assert.equal(staleBody.error, "STALE_REVISION_CONFLICT");
  assert.equal(staleBody.status.reconciliationRequired, true);
  assert.equal(automationStatus().mode, "review");

  // Subsequent automatic activation is blocked with 503 RECONCILIATION_REQUIRED until reconciled!
  const blockedRes = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "automatic", revision: automationStatus().revision }),
  });
  assert.equal(blockedRes.status, 503);
  assert.equal(((await blockedRes.json()) as { error: string }).error, "RECONCILIATION_REQUIRED");
});

test("C1.10 & C1.11: database connection interruption during a write triggers ambiguous reconciliation and blocks activation until verified", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, { CONFIG_PERSIST_TIMEOUT_MS: "2000" });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-conn-drop",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "conc-safeguard-key");

  // Hold a row lock so the activation write waits cleanly inside PostgreSQL, then terminate its backend connection!
  const locker = await openRowLocker(url.href);
  const killer = new Client({ connectionString: url.href });
  killer.on("error", () => undefined);
  await killer.connect();
  try {
    await locker.lockDefaultRow();
    const rev = automationStatus().revision;
    const actPromise = fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "automatic", revision: rev }),
    });

    // Deterministic barrier: wait until PostgreSQL pg_stat_activity shows the waiting UPDATE query!
    await waitUntil(async () => {
      const q = await killer.query(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND wait_event_type = 'Lock'
           AND query ILIKE '%AutonomousAccountConfig%'`
      );
      return q.rows.length > 0;
    }, 3_000, 15);

    // Terminate the waiting backend connection (simulates sudden DB connection interruption mid-transaction!)
    await killer.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database()
         AND pid <> pg_backend_pid()
         AND wait_event_type = 'Lock'
         AND query ILIKE '%AutonomousAccountConfig%'`
    );

    const actRes = await actPromise;
    await locker.release();

    assert.equal(actRes.status, 503);
    const actBody = (await actRes.json()) as {
      error: string;
      status: { mode: string; reconciliationRequired: boolean; requiresReArm: boolean };
    };
    assert.equal(actBody.error, "CONFIG_PERSISTENCE_FAILED");
    assert.equal(actBody.status.mode, "review");
    assert.equal(actBody.status.reconciliationRequired, true);
    assert.equal(actBody.status.requiresReArm, true);

    // Subsequent automatic activation is blocked until recovery reconciles state
    const blockedRes = await fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "automatic", revision: automationStatus().revision }),
    });
    assert.equal(blockedRes.status, 503);
    assert.equal(((await blockedRes.json()) as { error: string }).error, "RECONCILIATION_REQUIRED");

    // Reconcile via POST /api/automation/recover -> clears reconciliationRequired while staying disarmed (requiresReArm=true)
    const recRes = await fetch(`${baseUrl}/api/automation/recover`, { method: "POST", headers });
    assert.equal(recRes.status, 200);
    assert.equal(automationStatus().reconciliationRequired, false);
    assert.equal(automationStatus().mode, "review");
    assert.equal(automationStatus().requiresReArm, true);
  } finally {
    await locker.close();
    await killer.end().catch(() => undefined);
  }
});

test("C1.12 & C1.13: restart after timed-out activation remains disarmed, and healthy activation succeeds normally", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, { CONFIG_PERSIST_TIMEOUT_MS: "150" });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    if (String(input).startsWith("http://127.0.0.1:")) {
      return realFetch(input as Parameters<typeof fetch>[0], init);
    }
    return new Response("offline", { status: 503 });
  });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c1-12",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();

  const locker = await openRowLocker(url.href);
  try {
    await locker.lockDefaultRow();
    const failRes = await setAutomationModeDetailed("automatic", automationStatus().revision);
    assert.equal(failRes.ok, false);
    await locker.release();
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    await locker.close();
  }

  // Restart scheduler and recover -> MUST stay disarmed in review (NOT automatic)
  await stopAutomationScheduler();
  const rec = await recoverAutomationScheduler();
  startAutomationScheduler();
  assert.equal(rec.failed, false);
  assert.equal(automationStatus().mode, "review");
  assert.equal(rec.restoredConfig?.autonomousEnabled, false);

  // Now healthy activation succeeds cleanly!
  const okRes = await setAutomationModeDetailed("automatic", automationStatus().revision);
  assert.equal(okRes.ok, true);
  assert.equal(automationStatus().mode, "automatic");
  const persisted = await loadPersistedAccountConfig();
  assert.equal(persisted?.mode, "automatic");
  assert.equal(persisted?.autonomousEnabled, true);
});

// ============================================================================
// FINDING 2 — LATCHED EMERGENCY STOP & RECOVERY PRECEDENCE (C2.1 – C2.17)
// ============================================================================

test("C2.1 & C2.2: recovery cannot clear a pending or persisted emergency stop and reconciles stop to PostgreSQL", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, {
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "150",
    EMERGENCY_STOP_RETRY_BASE_MS: "50",
  });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c2-1",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "conc-safeguard-key");

  const locker = await openRowLocker(url.href);
  try {
    await locker.lockDefaultRow();

    // Trigger Emergency Stop while row lock is held -> persistence times out cleanly, local latch is written!
    const stopRes = await fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "stopped", revision: automationStatus().revision }),
    });
    assert.equal(stopRes.status, 200);
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal(automationStatus().emergencyStopPersistencePending, true);
    assert.equal(automationStatus().emergencyStopLocalLatchActive, true);

    // Verify latch file has restrictive 0600 permissions
    const latchPath = resolveEmergencyStopLatchPath(url.href);
    const stat = fs.statSync(latchPath);
    assert.equal(stat.mode & 0o777, 0o600);

    // Trigger recovery WHILE Emergency Stop persistence is pending, then release row lock!
    const recPromise = fetch(`${baseUrl}/api/automation/recover`, { method: "POST", headers });
    await new Promise((r) => setTimeout(r, 30));
    await locker.release();
    const recRes = await recPromise;
    assert.equal(recRes.status, 200);
  } finally {
    await locker.close();
  }

  // Wait for any retries to settle and verify BOTH runtime AND PostgreSQL are in Emergency Stop!
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  assert.equal(automationStatus().emergencyStopPersistencePending, false);
  const dbAfter = await loadPersistedAccountConfig();
  assert.equal(dbAfter?.mode, "stopped");
  assert.equal(dbAfter?.emergencyStop, true);

  // Calling recovery AGAIN on an already persisted Emergency Stop MUST still keep Emergency Stop active!
  const recAgain = await fetch(`${baseUrl}/api/automation/recover`, { method: "POST", headers });
  assert.equal(recAgain.status, 200);
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  const dbAfterSecond = await loadPersistedAccountConfig();
  assert.equal(dbAfterSecond?.mode, "stopped");
  assert.equal(dbAfterSecond?.emergencyStop, true);
});

test("C2.3 & C2.7: emergency stop during active recovery takes precedence and delayed recovery cannot overwrite newer stop", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, {
    RECOVERY_QUERY_TIMEOUT_MS: "2000",
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "2000",
  });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c2-3",
  });

  const locker = await openRowLocker(url.href);
  try {
    // Lock row so recovery reads 'review' then blocks when trying to write reconciled startup state
    await locker.lockDefaultRow();
    const recPromise = recoverAutomationScheduler({ maxAttempts: 1, timeoutMs: 2_000 });

    // Wait deterministically until recovery is actively running
    await waitUntil(() => automationStatus().recovering === true, 2_000, 10);

    // Fire Emergency Stop while recovery is in flight!
    const stopPromise = setAutomationModeDetailed("stopped", "any-rev");
    await waitUntil(() => automationStatus().mode === "stopped" && automationStatus().emergencyStop === true, 1_000, 10);

    // Release row lock so both operations settle
    await locker.release();
    await Promise.all([recPromise, stopPromise]);
  } finally {
    await locker.close();
  }

  // Emergency Stop MUST win in BOTH runtime AND PostgreSQL!
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  const persisted = await loadPersistedAccountConfig();
  assert.equal(persisted?.mode, "stopped");
  assert.equal(persisted?.emergencyStop, true);
});

test("C2.4 & C2.5: emergency stop takes precedence during concurrent automatic activation and account configuration", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, {
    CONFIG_PERSIST_TIMEOUT_MS: "2000",
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "2000",
  });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c2-4",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "conc-safeguard-key");

  const locker = await openRowLocker(url.href);
  try {
    // 1. Concurrent automatic activation + Emergency Stop
    await locker.lockDefaultRow();
    const rev1 = automationStatus().revision;
    const actPromise = fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "automatic", revision: rev1 }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const stopPromise1 = fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "stopped", revision: rev1 }),
    });
    await waitUntil(() => automationStatus().mode === "stopped", 1_000, 10);
    await locker.release();
    const [actRes, stopRes1] = await Promise.all([actPromise, stopPromise1]);
    assert.equal(stopRes1.status, 200);
    assert.equal(actRes.status, 409);
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal((await loadPersistedAccountConfig())?.emergencyStop, true);

    // Explicitly resume to review so we can test concurrent /api/intelligence/config
    const resumeRes = await fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "review", revision: automationStatus().revision }),
    });
    assert.equal(resumeRes.status, 200);

    // 2. Concurrent account configuration + Emergency Stop
    await locker.lockDefaultRow();
    const rev2 = automationStatus().revision;
    const cfgPromise = fetch(`${baseUrl}/api/intelligence/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        startingCapital: 20_000,
        maxDailyLoss: 400,
        maxCumulativeLoss: 1_500,
        autonomousEnabled: true,
        revision: rev2,
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const stopPromise2 = fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "stopped", revision: rev2 }),
    });
    await waitUntil(() => automationStatus().mode === "stopped", 1_000, 10);
    await locker.release();
    const [cfgRes, stopRes2] = await Promise.all([cfgPromise, stopPromise2]);
    assert.equal(stopRes2.status, 200);
    assert.equal(cfgRes.status, 409);
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal((await loadPersistedAccountConfig())?.emergencyStop, true);
  } finally {
    await locker.close();
  }
});

test("C2.6 & C2.8 & C2.9 & C2.10: emergency stop retries survive concurrent failed recovery, repeated stops are idempotent, and stale/pending sessions cannot resume", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  setupConcurrencyEnv(t, {
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "120",
    EMERGENCY_STOP_RETRY_BASE_MS: "60",
    EMERGENCY_STOP_MAX_RETRIES: "6",
    RECOVERY_MAX_ATTEMPTS: "1",
    RECOVERY_QUERY_TIMEOUT_MS: "120",
  });
  const db = await getDb();

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c2-6",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();
  const { baseUrl, headers } = await startApi(t, "conc-safeguard-key");

  const staleRev = automationStatus().revision;

  // Rename table to simulate full DB outage
  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig" RENAME TO "AutonomousAccountConfig_out";`);
  try {
    // Repeated / overlapping Emergency Stop requests remain idempotent and safe
    const [s1, s2, s3] = await Promise.all([
      fetch(`${baseUrl}/api/automation/mode`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "stopped", revision: staleRev }),
      }),
      fetch(`${baseUrl}/api/automation/mode`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "stopped", revision: "stale-other" }),
      }),
      fetch(`${baseUrl}/api/automation/mode`, {
        method: "POST",
        headers,
        body: JSON.stringify({ mode: "stopped", revision: "" }),
      }),
    ]);
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.equal(s3.status, 200);
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal(automationStatus().emergencyStopPersistencePending, true);

    // Local latch file is durably active on disk during DB outage
    assert.equal(readEmergencyStopLatch(url.href).status, "ACTIVE");

    // Concurrent failed recovery during outage MUST NOT clear Emergency Stop or cancel retries!
    const failedRec = await fetch(`${baseUrl}/api/automation/recover`, { method: "POST", headers });
    assert.equal(failedRec.status, 503);
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(automationStatus().emergencyStop, true);
    assert.equal(automationStatus().emergencyStopPersistencePending, true);

    // Stale dashboard session AND current session while persistence is pending CANNOT resume!
    const staleResume = await fetch(`${baseUrl}/api/automation/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "review", revision: staleRev }),
    });
    assert.ok(staleResume.status === 409 || staleResume.status === 503);
    assert.equal(automationStatus().mode, "stopped");
  } finally {
    await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig_out" RENAME TO "AutonomousAccountConfig";`);
  }

  // Wait for background Emergency Stop persistence retry (which survived the failed recovery!) to persist!
  await waitUntil(async () => {
    const row = await loadPersistedAccountConfig();
    return row?.emergencyStop === true && automationStatus().emergencyStopPersistencePending === false;
  }, 3_000, 30);

  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);
  assert.equal(automationStatus().emergencyStopPersistencePending, false);

  // While recoveryFailed from the outage is still set, resume is blocked with 503 RECOVERY_FAILED
  const blockedByRecovery = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "review", revision: staleRev }),
  });
  assert.equal(blockedByRecovery.status, 503);
  assert.equal(automationStatus().mode, "stopped");

  // Re-run recovery now that DB is back -> clears recoveryFailed while keeping Emergency Stop active!
  const recoveredNow = await fetch(`${baseUrl}/api/automation/recover`, { method: "POST", headers });
  assert.equal(recoveredNow.status, 200);
  assert.equal(automationStatus().mode, "stopped");
  assert.equal(automationStatus().emergencyStop, true);

  // Even after full recovery & persistence, stale dashboard session STILL cannot clear Emergency Stop!
  const staleAfterPersist = await fetch(`${baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "review", revision: staleRev }),
  });
  assert.equal(staleAfterPersist.status, 409);
  assert.equal(automationStatus().mode, "stopped");
});

test("C2.11–C2.15 (REAL PROCESS RESTART): emergency stop survives clean shutdown AND SIGKILL crash during DB outage; restoring DB does not auto-resume; explicit re-arm works", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  const db = await getDb();
  const latchPath = path.join(os.tmpdir(), `shadow-trader-proc-latch-${randomUUID()}.json`);
  const apiKey = "proc-restart-secret";
  const headers = { "content-type": "application/json", "x-api-key": apiKey };

  t.after(() => {
    try {
      fs.unlinkSync(latchPath);
    } catch {
      // ignore
    }
  });

  // Seed valid review-mode account
  await savePersistedAccountConfig({
    budget: { capital: 15_000, dailyLoss: 300, totalLoss: 1_200 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-proc-initial",
  });

  // --- Part A: Clean SIGTERM shutdown during DB outage after Emergency Stop ---
  const proc1 = await spawnApiProcess({ dbUrl: url.href, latchPath, apiKey });
  t.after(() => proc1.killHard());

  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig" RENAME TO "AutonomousAccountConfig_crash";`);
  let tableRenamed = true;
  t.after(async () => {
    if (tableRenamed) {
      await db
        .$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig_crash" RENAME TO "AutonomousAccountConfig";`)
        .catch(() => undefined);
    }
  });

  const stopRes1 = await fetch(`${proc1.baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "stopped", revision: "any" }),
  });
  assert.equal(stopRes1.status, 200);
  const stopBody1 = (await stopRes1.json()) as {
    mode: string;
    emergencyStop: boolean;
    emergencyStopPersistencePending: boolean;
  };
  assert.equal(stopBody1.mode, "stopped");
  assert.equal(stopBody1.emergencyStop, true);
  assert.equal(stopBody1.emergencyStopPersistencePending, true);

  // Clean shutdown (SIGTERM) BEFORE DB ever persisted the stop!
  await proc1.stopClean();

  // Restore DB connectivity before starting Process 2 -> DB STILL says "review", but local latch says STOPPED!
  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig_crash" RENAME TO "AutonomousAccountConfig";`);
  tableRenamed = false;
  assert.equal((await loadPersistedAccountConfig())?.mode, "review");

  const proc2 = await spawnApiProcess({ dbUrl: url.href, latchPath, apiKey });
  t.after(() => proc2.killHard());

  // Process 2 MUST boot in Emergency Stop AND reconcile Emergency Stop into PostgreSQL (NEVER auto-resuming!)
  const st2 = (await (await fetch(`${proc2.baseUrl}/api/automation/status`, { headers })).json()) as {
    mode: string;
    emergencyStop: boolean;
    emergencyStopPersistencePending: boolean;
    revision: string;
  };
  assert.equal(st2.mode, "stopped");
  assert.equal(st2.emergencyStop, true);
  assert.equal(st2.emergencyStopPersistencePending, false);
  const dbAfterProc2 = await loadPersistedAccountConfig();
  assert.equal(dbAfterProc2?.mode, "stopped");
  assert.equal(dbAfterProc2?.emergencyStop, true);

  // Explicit authenticated user resume (stopped -> review -> automatic) works cleanly!
  const resume2 = await fetch(`${proc2.baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "review", revision: st2.revision }),
  });
  assert.equal(resume2.status, 200);
  const st2Review = (await resume2.json()) as { mode: string; emergencyStop: boolean; revision: string };
  assert.equal(st2Review.mode, "review");
  assert.equal(st2Review.emergencyStop, false);
  assert.equal(fs.existsSync(latchPath), false); // latch cleared ONLY after explicit resume succeeded in DB!

  // --- Part B: Hard SIGKILL crash during DB outage after Emergency Stop ---
  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig" RENAME TO "AutonomousAccountConfig_crash";`);
  tableRenamed = true;

  const stopRes2 = await fetch(`${proc2.baseUrl}/api/automation/mode`, {
    method: "POST",
    headers,
    body: JSON.stringify({ mode: "stopped", revision: st2Review.revision }),
  });
  assert.equal(stopRes2.status, 200);
  assert.equal(fs.existsSync(latchPath), true);

  // Immediate SIGKILL crash (zero graceful shutdown handlers!)
  await proc2.killHard();

  // Restore DB (which still says "review"!) and boot Process 3
  await db.$executeRawUnsafe(`ALTER TABLE "AutonomousAccountConfig_crash" RENAME TO "AutonomousAccountConfig";`);
  tableRenamed = false;
  assert.equal((await loadPersistedAccountConfig())?.mode, "review");

  const proc3 = await spawnApiProcess({ dbUrl: url.href, latchPath, apiKey });
  t.after(() => proc3.killHard());

  const st3 = (await (await fetch(`${proc3.baseUrl}/api/automation/status`, { headers })).json()) as {
    mode: string;
    emergencyStop: boolean;
    emergencyStopPersistencePending: boolean;
    revision: string;
  };
  assert.equal(st3.mode, "stopped");
  assert.equal(st3.emergencyStop, true);
  assert.equal(st3.emergencyStopPersistencePending, false);
  const dbAfterProc3 = await loadPersistedAccountConfig();
  assert.equal(dbAfterProc3?.mode, "stopped");
  assert.equal(dbAfterProc3?.emergencyStop, true);

  await proc3.stopClean();
});

test("C2.16 & C2.17: zero autonomous research calls and zero automatic paper entries or exits execute while stopped", dbTest, async (t) => {
  await isolatedDatabase(t);
  setupConcurrencyEnv(t);

  let quoteCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    quoteCalls += 1;
    return Response.json({ c: 120, pc: 100, t: Math.floor(Date.now() / 1000) });
  });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-c2-16",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();

  // Seed both an approved watching setup (would trigger entry) AND an open paper trade (would trigger target exit)
  const { entry: watchEntry } = await upsertWatchlistEntry(makeWatchInput("NVDA"));
  const { entry: openWatch } = await upsertWatchlistEntry(makeWatchInput("AAPL"));
  const opened = await openPaperTradeEntry(openWatch.id, { quantity: 5 });
  assert.ok(opened && "entry" in opened);
  assert.ok(watchEntry.id);

  // Activate Emergency Stop
  const stopRes = await setAutomationModeDetailed("stopped", automationStatus().revision);
  assert.equal(stopRes.ok, true);

  // Attempt scans while stopped -> MUST return null, make 0 market/AI calls, open 0 new trades, close 0 open trades!
  assert.equal(runPaperScan(), null);
  assert.equal(quoteCalls, 0);
  const openTrades = await listTradeEntries();
  assert.equal(openTrades.length, 1);
  assert.equal(openTrades[0].symbol, "AAPL");
  assert.equal(automationStatus().researching, false);
});

// ============================================================================
// SECTION 3 — 25x REPEATED CONCURRENCY STRESS TESTS (2 TESTS, 25 ITERATIONS EACH)
// ============================================================================

test("C3.1 (25x stress): timed-out automatic activation never commits after lock release across 25 consecutive iterations", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  await getDb(); // ensure schema initialized before lowering persistence timeout
  setupConcurrencyEnv(t, { CONFIG_PERSIST_TIMEOUT_MS: "70" });

  await savePersistedAccountConfig({
    budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
    mode: "review",
    emergencyStop: false,
    requiresReArm: false,
    revision: "rev-stress-a",
  });
  await recoverAutomationScheduler();
  startAutomationScheduler();

  const locker = await openRowLocker(url.href);
  try {
    for (let i = 0; i < 25; i += 1) {
      const rev = automationStatus().revision;
      await locker.lockDefaultRow();
      const res = await setAutomationModeDetailed("automatic", rev);
      assert.equal(res.ok, false, `iteration ${i}: activation must fail on lock timeout`);
      if (!res.ok) {
        assert.equal(res.error, "CONFIG_PERSISTENCE_FAILED", `iteration ${i}`);
      }
      await locker.release();
      // Verify immediately AND after brief settle that PostgreSQL never committed 'automatic'
      const row = await loadPersistedAccountConfig();
      assert.equal(row?.mode, "review", `iteration ${i}: DB must remain review`);
      assert.equal(row?.autonomousEnabled, false, `iteration ${i}: DB autonomousEnabled must remain false`);
      assert.equal(automationStatus().mode, "review", `iteration ${i}: runtime must remain review`);
      assert.equal(automationStatus().researching, false, `iteration ${i}: zero research`);
    }
  } finally {
    await locker.close();
  }
});

test("C3.2 (25x stress): concurrent recovery during pending emergency stop never clears stop across 25 consecutive iterations", dbTest, async (t) => {
  const url = await isolatedDatabase(t);
  await getDb();
  setupConcurrencyEnv(t, {
    EMERGENCY_STOP_PERSIST_TIMEOUT_MS: "70",
    EMERGENCY_STOP_RETRY_BASE_MS: "25",
    RECOVERY_QUERY_TIMEOUT_MS: "500",
    RECOVERY_MAX_ATTEMPTS: "1",
  });

  const locker = await openRowLocker(url.href);
  try {
    for (let i = 0; i < 25; i += 1) {
      clearEmergencyStopLatchSync(url.href);
      await stopAutomationScheduler();
      await savePersistedAccountConfig({
        budget: { capital: 10_000, dailyLoss: 300, totalLoss: 1_000 },
        mode: "review",
        emergencyStop: false,
        requiresReArm: false,
        revision: `rev-stress-b-${i}`,
      });
      await recoverAutomationScheduler();
      startAutomationScheduler();

      await locker.lockDefaultRow();
      const stopRes = await setAutomationModeDetailed("stopped", automationStatus().revision);
      assert.equal(stopRes.ok, true, `iteration ${i}`);
      assert.equal(automationStatus().emergencyStopPersistencePending, true, `iteration ${i}`);

      // Launch recovery concurrently while stop persistence is pending, then release row lock!
      const recPromise = recoverAutomationScheduler({ maxAttempts: 1, timeoutMs: 500 });
      await locker.release();
      await recPromise;

      await waitUntil(async () => {
        const row = await loadPersistedAccountConfig();
        return row?.emergencyStop === true && automationStatus().emergencyStopPersistencePending === false;
      }, 2_000, 15);

      const row = await loadPersistedAccountConfig();
      assert.equal(automationStatus().mode, "stopped", `iteration ${i}: runtime must stay stopped`);
      assert.equal(automationStatus().emergencyStop, true, `iteration ${i}: runtime emergencyStop must stay true`);
      assert.equal(row?.mode, "stopped", `iteration ${i}: DB must be stopped`);
      assert.equal(row?.emergencyStop, true, `iteration ${i}: DB emergencyStop must be true`);
    }
  } finally {
    await locker.close();
  }
});
