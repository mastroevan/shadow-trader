import { automationStatus, runPaperScan, setAutomationMode, startAutomationScheduler, stopAutomationScheduler } from "./automationScheduler";
import { openAutonomousPaperTrade, skipPendingWatchlistConfirmation } from "./watchlist";

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";
import { createApp } from "../app";
import { resolveApiEnvPath } from "../loadEnv";
import { getMalformedPayloadStats, resetMalformedPayloadStats } from "../utils/safePayload";
import { getCanonicalSymbolVariants } from "../utils/symbols";
import { disconnectDb, getDb, getDbPoolConfig, shouldAutoInitSchema } from "./db";
import { createThesisRecord, listThesisRecordsPaginated } from "./theses";
import { isTickerOnCooldown } from "./tradeGatekeeper";
import { AlpacaBrokerConnector } from "./brokers/alpaca";
import { executeBrokerTrade, getBrokerConnector, syncBrokerTrade } from "./brokers/brokerManager";
import { listLedgerEntries, listRecentClosedTradesForSymbol, listWatchlistEntries, listTradeEntries, openPaperTradeEntry } from "./watchlist";

const execFileAsync = promisify(execFile);
const API_ROOT = path.resolve(__dirname, "../..");

// Lifecycle tests use real symbols. Keep their rows invisible to other test
// files even when the root test runner runs multiple workers in parallel.
async function isolatedDatabase(t: test.TestContext, select = true) {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  const name = "shadow_p2_" + randomUUID().replace(/-/g, "");
  url.pathname = "/postgres";
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  const previous = process.env.DATABASE_URL;
  t.after(async () => {
    if (select) {
      await disconnectDb();
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
    try {
      await admin.query('DROP DATABASE IF EXISTS "' + name + '" WITH (FORCE)');
    } finally {
      await admin.end();
    }
  });
  await admin.query('CREATE DATABASE "' + name + '"');
  url.pathname = "/" + name;
  if (select) {
    await disconnectDb();
    process.env.DATABASE_URL = url.href;
  }
  return url;
}

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  const prevRateLimit = process.env.RATE_LIMIT_ENABLED;
  const prevApiKey = process.env.INTERNAL_API_KEY;
  process.env.RATE_LIMIT_ENABLED = "false";
  delete process.env.INTERNAL_API_KEY;

  const app = createApp();
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevRateLimit === undefined) delete process.env.RATE_LIMIT_ENABLED;
    else process.env.RATE_LIMIT_ENABLED = prevRateLimit;
    if (prevApiKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevApiKey;
  }
}

test("getDbPoolConfig, shouldAutoInitSchema, resolveApiEnvPath, and symbol variants enforce P2-04 defaults", () => {
  const prevMax = process.env.DB_POOL_MAX;
  const prevIdle = process.env.DB_IDLE_TIMEOUT_MS;
  const prevConn = process.env.DB_CONNECT_TIMEOUT_MS;
  const prevStmt = process.env.DB_STATEMENT_TIMEOUT_MS;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAutoInit = process.env.DB_AUTO_INIT_SCHEMA;

  try {
    process.env.DB_POOL_MAX = "16";
    process.env.DB_IDLE_TIMEOUT_MS = "12000";
    process.env.DB_CONNECT_TIMEOUT_MS = "4000";
    process.env.DB_STATEMENT_TIMEOUT_MS = "9000";
    const cfg = getDbPoolConfig("postgresql://example/db");
    assert.equal(cfg.max, 16);
    assert.equal(cfg.idleTimeoutMillis, 12000);
    assert.equal(cfg.connectionTimeoutMillis, 4000);
    assert.equal(cfg.statement_timeout, 9000);

    process.env.NODE_ENV = "production";
    process.env.DB_AUTO_INIT_SCHEMA = "true";
    assert.equal(shouldAutoInitSchema(), false, "production must never auto-create schema");

    process.env.NODE_ENV = "test";
    delete process.env.DB_AUTO_INIT_SCHEMA;
    assert.equal(shouldAutoInitSchema(), true);

    process.env.DB_AUTO_INIT_SCHEMA = "false";
    assert.equal(shouldAutoInitSchema(), false);

    // .env resolution stays anchored to the repository root regardless of cwd
    const fromSrc = resolveApiEnvPath(path.join(API_ROOT, "src"));
    const fromDist = resolveApiEnvPath(path.join(API_ROOT, "dist"));
    assert.equal(fromSrc, fromDist);
    assert.equal(path.basename(fromSrc), ".env");

    const btcVariants = getCanonicalSymbolVariants("BTC/USD");
    assert.ok(btcVariants.includes("BTC-USD"));
    assert.ok(btcVariants.includes("BTC/USD"));
    assert.ok(btcVariants.includes("BTC"));
    assert.ok(btcVariants.includes("BITCOIN"));

    const amznVariants = getCanonicalSymbolVariants("amazon");
    assert.ok(amznVariants.includes("AMZN"));
    assert.ok(amznVariants.includes("AMAZON"));
  } finally {
    if (prevMax === undefined) delete process.env.DB_POOL_MAX;
    else process.env.DB_POOL_MAX = prevMax;
    if (prevIdle === undefined) delete process.env.DB_IDLE_TIMEOUT_MS;
    else process.env.DB_IDLE_TIMEOUT_MS = prevIdle;
    if (prevConn === undefined) delete process.env.DB_CONNECT_TIMEOUT_MS;
    else process.env.DB_CONNECT_TIMEOUT_MS = prevConn;
    if (prevStmt === undefined) delete process.env.DB_STATEMENT_TIMEOUT_MS;
    else process.env.DB_STATEMENT_TIMEOUT_MS = prevStmt;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevAutoInit === undefined) delete process.env.DB_AUTO_INIT_SCHEMA;
    else process.env.DB_AUTO_INIT_SCHEMA = prevAutoInit;
  }
});

test(
  "prisma migrate deploy initializes a fresh database with P2 indexes and production-mode DB connects cleanly",
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const migratedUrl = await isolatedDatabase(t);

    const prismaBin = path.join(API_ROOT, "node_modules/.bin/prisma");
    await execFileAsync(prismaBin, ["migrate", "deploy"], {
      cwd: API_ROOT,
      env: { ...process.env, DATABASE_URL: migratedUrl.href },
      timeout: 30_000,
    });

    const { stdout: statusOut } = await execFileAsync(prismaBin, ["migrate", "status"], {
      cwd: API_ROOT,
      env: { ...process.env, DATABASE_URL: migratedUrl.href },
      timeout: 30_000,
    });
    assert.match(statusOut, /Database schema is up to date/i);

    const checkClient = new Client({ connectionString: migratedUrl.href });
    await checkClient.connect();
    try {
      const { rows } = await checkClient.query(
        `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`
      );
      const indexes = new Set(rows.map((r) => r.indexname));
      assert.ok(indexes.has("TradeLifecycleEntry_ledgerId_key"));
      assert.ok(indexes.has("TradeLifecycleEntry_kind_symbol_updatedAt_idx"));
      assert.ok(indexes.has("TradeLifecycleEntry_kind_updatedAt_idx"));
      assert.ok(indexes.has("ThesisRecord_symbol_generatedAt_idx"));
      assert.ok(indexes.has("ThesisRecord_status_generatedAt_idx"));

      // Verify EXPLAIN can use a composite cooldown index when seqscan is disabled.
      await checkClient.query("SET enable_seqscan = off");
      const plan = await checkClient.query(
        `EXPLAIN SELECT * FROM "TradeLifecycleEntry"
         WHERE "kind" = 'LEDGER'
           AND "symbol" IN ('BTC-USD', 'BTC/USD', 'BTC')
           AND "updatedAt" >= NOW() - INTERVAL '24 hours'
         ORDER BY "updatedAt" DESC`
      );
      const planText = plan.rows.map((r) => r["QUERY PLAN"]).join("\n");
      assert.match(planText, /TradeLifecycleEntry_kind_(symbol_)?updatedAt_idx/);
    } finally {
      await checkClient.end().catch(() => undefined);
    }
  }
);

test(
  "symbol-specific time-bounded cooldown query matches aliases, excludes stale losses, and skips unrelated symbols",
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    await isolatedDatabase(t);
    const db = await getDb();
    const now = new Date();
    const recentIso = new Date(now.getTime() - 30 * 60_000).toISOString();
    const oldIso = new Date(now.getTime() - 72 * 60 * 60_000).toISOString();

    const ids = [randomUUID(), randomUUID(), randomUUID()];

    await db.tradeLifecycleEntry.createMany({
      data: [
        {
          id: ids[0],
          kind: "LEDGER",
          symbol: "BTC-USD",
          status: "Triggered",
          ledgerId: randomUUID(),
          payloadJson: JSON.stringify({
            id: ids[0],
            ledgerId: randomUUID(),
            symbol: "BTC-USD",
            recordType: "Closed Trade",
            outcome: "Loss",
            closedAt: recentIso,
            createdAt: recentIso,
            updatedAt: recentIso,
          }),
          createdAt: new Date(recentIso),
          updatedAt: new Date(recentIso),
        },
        {
          id: ids[1],
          kind: "LEDGER",
          symbol: "BTC/USD",
          status: "Triggered",
          ledgerId: randomUUID(),
          payloadJson: JSON.stringify({
            id: ids[1],
            ledgerId: randomUUID(),
            symbol: "BTC/USD",
            recordType: "Closed Trade",
            outcome: "Loss",
            closedAt: oldIso,
            createdAt: oldIso,
            updatedAt: oldIso,
          }),
          createdAt: new Date(oldIso),
          updatedAt: new Date(oldIso),
        },
        {
          id: ids[2],
          kind: "LEDGER",
          symbol: "P2CONTROL",
          status: "Triggered",
          ledgerId: randomUUID(),
          payloadJson: JSON.stringify({
            id: ids[2],
            ledgerId: randomUUID(),
            symbol: "P2CONTROL",
            recordType: "Closed Trade",
            outcome: "Loss",
            closedAt: recentIso,
            createdAt: recentIso,
            updatedAt: recentIso,
          }),
          createdAt: new Date(recentIso),
          updatedAt: new Date(recentIso),
        },
      ],
    });

    const recentBtc = await listRecentClosedTradesForSymbol("BTC/USD", now);
    assert.equal(recentBtc.length, 1);
    assert.equal(recentBtc[0].symbol, "BTC-USD");
    assert.equal(isTickerOnCooldown("BTC/USD", recentBtc, now), true);

    const recentMsft = await listRecentClosedTradesForSymbol("MSFT", now);
    assert.equal(recentMsft.length, 0);
    assert.equal(isTickerOnCooldown("MSFT", recentMsft, now), false);
  }
);

test(
  "theses API supports pagination, filtering, optimistic concurrency conflicts, and resilient malformed payloads",
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    await isolatedDatabase(t);
    resetMalformedPayloadStats();
    const db = await getDb();
    const createdIds: string[] = [];
    const corruptedWatchlistId = randomUUID();
    const corruptedThesisId = randomUUID();

    const uniqueTickerA = `P2A${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const uniqueTickerB = `P2B${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;

    for (let i = 0; i < 3; i += 1) {
      const rec = await createThesisRecord({
        symbol: uniqueTickerA,
        direction: "BULLISH",
        suggestedAction: "WATCH",
        confidenceScore: 0.8,
        thesis: { summary: `Test thesis ${i}` },
        evidence: { quote: {}, signals: [], signalDetails: [], news: [], technicals: {} },
        traceId: `trace-${i}`,
        initialPrice: 100 + i,
      });
      createdIds.push(rec.id);
    }

    await createThesisRecord({
      symbol: uniqueTickerB,
      direction: "BEARISH",
      suggestedAction: "WATCH",
      confidenceScore: 0.75,
      thesis: { summary: "Other ticker" },
      evidence: { quote: {}, signals: [], signalDetails: [], news: [], technicals: {} },
      traceId: "trace-b",
      initialPrice: 200,
    });

    // Inject corrupted rows into both tables to verify list endpoints survive without crashing.
    const now = new Date();
    await db.thesisRecord.create({
      data: {
        id: corruptedThesisId,
        symbol: uniqueTickerA,
        status: "ACTIVE",
        payloadJson: "{broken-json",
        generatedAt: now,
        updatedAt: now,
      },
    });
    await db.tradeLifecycleEntry.create({
      data: {
        id: corruptedWatchlistId,
        kind: "WATCHLIST",
        symbol: uniqueTickerA,
        status: "Watching",
        ledgerId: null,
        payloadJson: "[not-an-object]",
        createdAt: now,
        updatedAt: now,
      },
    });

    await withServer(async (baseUrl) => {
      // Filtered + paginated GET /api/theses skips the corrupted row cleanly
      const page1Res = await fetch(
        `${baseUrl}/api/theses?symbol=${uniqueTickerA}&limit=2&offset=0`
      );
      assert.equal(page1Res.status, 200);
      const page1 = (await page1Res.json()) as {
        records: Array<{ id: string; symbol: string; updatedAt: string }>;
        pagination: { total: number; limit: number; offset: number; hasMore: boolean };
      };
      assert.equal(page1.pagination.total, 4); // 3 valid + 1 corrupted row in DB
      assert.equal(page1.pagination.limit, 2);
      assert.equal(page1.pagination.offset, 0);
      assert.equal(page1.pagination.hasMore, true);
      assert.ok(page1.records.length >= 1 && page1.records.length <= 2);
      assert.ok(page1.records.every((r) => r.symbol === uniqueTickerA));

      // Invalid status query returns 400
      const badQueryRes = await fetch(`${baseUrl}/api/theses?status=BOGUS`);
      assert.equal(badQueryRes.status, 400);

      // Optimistic concurrency on PATCH /api/theses/:id/outcome
      const targetId = createdIds[0];
      const getRes = await fetch(`${baseUrl}/api/theses/${targetId}`);
      assert.equal(getRes.status, 200);
      const { record: initialRecord } = (await getRes.json()) as {
        record: { id: string; updatedAt: string };
      };
      assert.ok(initialRecord.updatedAt);

      const firstPatch = await fetch(`${baseUrl}/api/theses/${targetId}/outcome`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: "TRIGGERED",
          finalPrice: 105,
          notes: "First update",
          expectedUpdatedAt: initialRecord.updatedAt,
        }),
      });
      assert.equal(firstPatch.status, 200);
      const { record: updatedRecord } = (await firstPatch.json()) as {
        record: { status: string; updatedAt: string };
      };
      assert.equal(updatedRecord.status, "TRIGGERED");
      assert.notEqual(updatedRecord.updatedAt, initialRecord.updatedAt);

      // Re-submitting with stale expectedUpdatedAt returns 409 THESIS_CONFLICT
      const stalePatch = await fetch(`${baseUrl}/api/theses/${targetId}/outcome`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: "INVALIDATED",
          finalPrice: 95,
          notes: "Stale update",
          expectedUpdatedAt: initialRecord.updatedAt,
        }),
      });
      assert.equal(stalePatch.status, 409);
      const conflictBody = (await stalePatch.json()) as { error: string };
      assert.equal(conflictBody.error, "THESIS_CONFLICT");

      // Status filter returns only the updated TRIGGERED record for uniqueTickerA
      const triggeredPage = await listThesisRecordsPaginated({
        symbol: uniqueTickerA,
        status: "TRIGGERED",
      });
      assert.equal(triggeredPage.total, 1);
      assert.equal(triggeredPage.records[0].id, targetId);

      // Watchlist and ledger listings also tolerate corrupted payload rows
      const watchlist = await listWatchlistEntries();
      assert.ok(Array.isArray(watchlist));
      const ledger = await listLedgerEntries();
      assert.ok(Array.isArray(ledger));

      assert.ok(
        getMalformedPayloadStats().count >= 2,
        "Malformed payloads should be logged and counted"
      );
    });
  }
);

test(
  "compiled API server handles SIGTERM gracefully after serving HTTP health checks",
  { skip: !process.env.TEST_DATABASE_URL },
  async (t) => {
    const port = 34000 + Math.floor(Math.random() * 10000);
    const child = spawn(process.execPath, [path.join(API_ROOT, "dist/index.js")], {
      cwd: API_ROOT,
      env: {
        ...process.env,
        NODE_ENV: "production",
        PORT: String(port),
        DATABASE_URL: process.env.TEST_DATABASE_URL,
        AUTOMATION_ENABLED: "false",
        STARTUP_SCAN_ENABLED: "false",
        INTERNAL_API_KEY: "p2-shutdown-test-key",
        SHUTDOWN_TIMEOUT_MS: "3000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    t.after(() => {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGKILL");
      }
    });

    // Wait for /health to come online
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, "API server should start and serve /health");

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        child.once("exit", (code, signal) => resolve({ code, signal }));
      }
    );

    child.kill("SIGTERM");
    const result = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("API did not exit within 5 seconds of SIGTERM")), 5000).unref()
      ),
    ]);

    assert.equal(result.code, 0, "API server must exit cleanly with code 0 on SIGTERM");
  }
);

const databaseTest = { skip: !process.env.TEST_DATABASE_URL };

test("legacy baseline rejects drift, upgrades the partial key and preserves data and history", databaseTest, async (t) => {
  const url = await isolatedDatabase(t);
  const client = new Client({ connectionString: url.href });
  await client.connect();
  const options = { cwd: API_ROOT, env: { ...process.env }, timeout: 30_000 };
  const prisma = path.join(API_ROOT, "node_modules/.bin/prisma");
  const baseline = () => execFileAsync("npm", ["run", "db:baseline:legacy"], options);
  const preflight = await readFile(path.join(API_ROOT, "prisma/check-legacy.sql"), "utf8");
  try {
    await assert.rejects(client.query(preflight), /Legacy columns/);
    const init = await readFile(path.join(API_ROOT, "prisma/migrations/20260703034147_init_postgres/migration.sql"), "utf8");
    // Reproduce the exact difference between P1 runtime DDL and the initial migration.
    await client.query(init.replace('("ledgerId");', '("ledgerId") WHERE "ledgerId" IS NOT NULL;'));
    await client.query(`
      INSERT INTO "TradeLifecycleEntry" VALUES ('old', 'LEDGER', 'BTC', 'Triggered', 'ledger-1', '{"saved":true}', now(), now());
      INSERT INTO "ThesisRecord" VALUES ('thesis', 'BTC', 'ACTIVE', '{"saved":true}', now(), now());
      ALTER TABLE "ThesisRecord" ALTER COLUMN "symbol" DROP NOT NULL;
    `);
    await assert.rejects(baseline(), /Legacy columns/);
    assert.equal((await client.query("SELECT to_regclass('public._prisma_migrations') AS history")).rows[0].history, null);
    await client.query('ALTER TABLE "ThesisRecord" ALTER COLUMN "symbol" SET NOT NULL');
    await client.query('ALTER INDEX "ThesisRecord_symbol_idx" RENAME TO "wrong"');
    await assert.rejects(client.query(preflight), /incompatible legacy index/);
    await client.query('ALTER INDEX "wrong" RENAME TO "ThesisRecord_symbol_idx"');
    await baseline();
    await execFileAsync(prisma, ["migrate", "deploy"], options);
    await execFileAsync(prisma, ["migrate", "status"], options);
    await assert.rejects(client.query(preflight), /Prisma history/);
    const key = await client.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'TradeLifecycleEntry_ledgerId_key'`);
    assert.match(key.rows[0].indexdef, /CREATE UNIQUE INDEX/);
    assert.doesNotMatch(key.rows[0].indexdef, /WHERE/);
    const saved = await client.query(`SELECT l."ledgerId", l."payloadJson" AS ledger, t."payloadJson" AS thesis
      FROM "TradeLifecycleEntry" l CROSS JOIN "ThesisRecord" t`);
    assert.deepEqual(saved.rows, [{ ledgerId: "ledger-1", ledger: '{"saved":true}', thesis: '{"saved":true}' }]);
  } finally {
    await client.end();
  }
});

test("legacy database with historical BrokerOrder/TradingControl migration deploys idempotently and preserves all data", databaseTest, async (t) => {
  const url = await isolatedDatabase(t);
  const client = new Client({ connectionString: url.href });
  await client.connect();
  const options = { cwd: API_ROOT, env: { ...process.env, DATABASE_URL: url.href }, timeout: 30_000 };
  const prisma = path.join(API_ROOT, "node_modules/.bin/prisma");
  try {
    // 1. Seed a legacy database matching the historical local DB state (initial migration + historical extra migration + tables)
    const initSql = await readFile(
      path.join(API_ROOT, "prisma/migrations/20260703034147_init_postgres/migration.sql"),
      "utf8"
    );
    await client.query(initSql);
    await client.query(`
      CREATE TABLE "_prisma_migrations" (
        "id" VARCHAR(36) NOT NULL PRIMARY KEY,
        "checksum" VARCHAR(64) NOT NULL,
        "finished_at" TIMESTAMPTZ,
        "migration_name" VARCHAR(255) NOT NULL,
        "logs" TEXT,
        "rolled_back_at" TIMESTAMPTZ,
        "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "applied_steps_count" INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE "BrokerOrder" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "clientOrderId" TEXT NOT NULL UNIQUE,
        "brokerId" TEXT NOT NULL,
        "brokerOrderId" TEXT,
        "entryId" TEXT NOT NULL,
        "symbol" TEXT NOT NULL,
        "side" TEXT NOT NULL,
        "purpose" TEXT NOT NULL,
        "state" TEXT NOT NULL,
        "payloadJson" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL
      );
      CREATE TABLE "TradingControl" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "enabled" BOOLEAN NOT NULL,
        "reason" TEXT,
        "payloadJson" TEXT NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL
      );
      INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "applied_steps_count") VALUES
        ('init-id', 'legacy-init', now(), '20260703034147_init_postgres', 1),
        ('legacy-extra-id', 'legacy-extra', now(), '20260905000000_add_broker_orders_and_trading_control', 1);
      INSERT INTO "TradingControl" VALUES ('default', true, NULL, '{"preserved":true}', now());
      INSERT INTO "BrokerOrder" VALUES ('bo-1', 'co-1', 'ALPACA', 'ext-1', 'e-1', 'NVDA', 'BUY', 'ENTRY', 'FILLED', '{"preserved":true}', now(), now());
      INSERT INTO "TradeLifecycleEntry" VALUES ('e-1', 'LEDGER', 'NVDA', 'Triggered', 'l-1', '{"preserved":true}', now(), now());
      INSERT INTO "ThesisRecord" VALUES ('t-1', 'NVDA', 'ACTIVE', '{"preserved":true}', now(), now());
    `);

    await t.test("backup restores all legacy rows with a Prisma schema URL configured", async () => {
      // Rehearse the documented pre-upgrade archive round trip in a second empty database.
      const restored = await isolatedDatabase(t, false);
      const dir = await mkdtemp(path.join(tmpdir(), "shadow-backup-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const archive = (action: string, db: URL) => execFileAsync("bash",
        ["../../scripts/database_archive.sh", action, db.pathname.slice(1), path.join(dir, "test.dump")],
        { ...options, env: {
          ...options.env, DATABASE_URL: url.href.split("?")[0] + "?schema=public",
          PGHOST: url.hostname, PGPORT: url.port || "5432",
          PGUSER: decodeURIComponent(url.username) || process.env.USER,
          PGPASSWORD: decodeURIComponent(url.password) || process.env.PGPASSWORD,
        } });
      await archive("backup", url);
      await archive("restore", restored);
      const copy = new Client({ connectionString: restored.href });
      await copy.connect();
      try {
        for (const table of ["_prisma_migrations", "TradingControl", "BrokerOrder", "TradeLifecycleEntry", "ThesisRecord"]) {
          const sql = `SELECT * FROM "${table}" ORDER BY id`;
          assert.deepEqual((await copy.query(sql)).rows, (await client.query(sql)).rows);
        }
      } finally {
        await copy.end();
      }
    });
    // 2. Apply pending P2 migrations twice to confirm repeatable idempotency
    await execFileAsync(prisma, ["migrate", "deploy"], options);
    await execFileAsync(prisma, ["migrate", "deploy"], options);

    // 3. Confirm migrate status succeeds cleanly
    const { stdout: statusOut } = await execFileAsync(prisma, ["migrate", "status"], options);
    assert.match(statusOut, /Database schema is up to date/i);

    // 4. Confirm all active and legacy tables and rows are preserved untouched
    const counts = await client.query(`
      SELECT
        (SELECT count(*)::int FROM "TradeLifecycleEntry") AS lifecycle_count,
        (SELECT count(*)::int FROM "ThesisRecord") AS thesis_count,
        (SELECT count(*)::int FROM "BrokerOrder") AS broker_order_count,
        (SELECT count(*)::int FROM "TradingControl") AS trading_control_count
    `);
    assert.deepEqual(counts.rows[0], {
      lifecycle_count: 1,
      thesis_count: 1,
      broker_order_count: 1,
      trading_control_count: 1,
    });

    await t.test("read-only migration audit reports extra migrations and legacy tables", async () => {
      const { stdout } = await execFileAsync("npm", ["run", "--silent", "db:audit:migrations"], options);
      const report = JSON.parse(stdout);
      assert.equal(report.migrations.length, 5);
      assert.ok(report.migrations.some((row: { migration_name: string; classification: string }) =>
        row.migration_name === "20261223150000_adaptive_strategy_engine" && row.classification === "TRACKED_IN_REPO"));
      assert.ok(report.migrations.some((row: { classification: string }) =>
        row.classification === "HISTORICAL_EXTRA_MIGRATION"));
      for (const name of ["TradingControl", "BrokerOrder"]) {
        assert.ok(report.tables.some((row: { table_name: string; classification: string }) =>
          row.table_name === name && row.classification === "LEGACY_UNREFERENCED_TABLE"));
      }
    });
  } finally {
    await client.end();
  }
});

function setupRow(symbol: string) {
  const id = randomUUID();
  const now = new Date();
  const entry = {
    id, symbol, status: "Watching", direction: "BULLISH", suggestedAction: "WATCH",
    confidenceScore: 0.9, startPrice: 100, entryPrice: 100, stopLoss: 95, takeProfit: 115,
    volumeConfirmation: true, trendStrength: 0.8, thesis: "test", entryTrigger: "Above 100",
    invalidation: "Below 95", watchConditions: [], timeHorizon: "1W",
    createdAt: now.toISOString(), updatedAt: now.toISOString(),
  };
  return { id, symbol, kind: "WATCHLIST", status: entry.status, payloadJson: JSON.stringify(entry),
    createdAt: now, updatedAt: now };
}

function lossRow(symbol: string) {
  const id = randomUUID();
  const ledgerId = randomUUID();
  const now = new Date(Date.now() - 60_000);
  return { id, ledgerId, symbol, kind: "LEDGER", status: "Triggered", createdAt: now, updatedAt: now,
    payloadJson: JSON.stringify({ id, ledgerId, symbol, recordType: "Closed Trade",
      outcome: "Loss", closedAt: now.toISOString(), updatedAt: now.toISOString() }) };
}

test("historical crypto pair aliases block paper and broker opens without submitting orders", databaseTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const submit = t.mock.method(getBrokerConnector("COINBASE"), "submitOrder", async () => {
    throw new Error("Unexpected submission");
  });
  for (const [stored, current] of [
    ["BITCOIN/USD", "BTC/USD"], ["BITCOIN-USD", "BTC/USD"], ["ETHEREUM/BTC", "ETH/BTC"],
    ["ether/bitcoin", "ETH-BTC"], ["ETH/BTC", "ETHEREUM-BITCOIN"],
  ]) {
    const setup = setupRow(current);
    const loss = lossRow(stored);
    await db.tradeLifecycleEntry.createMany({ data: [setup, loss] });
    const trades = await listRecentClosedTradesForSymbol(current);
    assert.equal(isTickerOnCooldown(current, trades), true, stored);
    assert.equal(isTickerOnCooldown("ETH/USD", trades), false);
    for (const result of [await openPaperTradeEntry(setup.id, {}), await executeBrokerTrade(setup.id)]) {
      assert.ok(result && "rejected" in result);
      assert.match(result.reasons.join(" "), /cooldown/i);
    }
    await db.tradeLifecycleEntry.deleteMany({ where: { id: { in: [setup.id, loss.id] } } });
  }
  assert.equal(submit.mock.callCount(), 0);
});

test("simultaneous NVDA loss and approval fixtures cannot affect each other's database", databaseTest, async (t) => {
  const lossDb = await isolatedDatabase(t, false);
  const approvalDb = await isolatedDatabase(t);
  assert.notEqual(lossDb.pathname, approvalDb.pathname);
  const db = await getDb();
  const setup = setupRow("NVDA");
  await db.tradeLifecycleEntry.create({ data: setup });
  const loss = lossRow("NVDA");
  const other = new Client({ connectionString: lossDb.href });
  await other.connect();
  try {
    // Keep a committed recent loss visible for the entire paper transition.
    await other.query(await readFile(path.join(API_ROOT, "prisma/migrations/20260703034147_init_postgres/migration.sql"), "utf8"));
    await other.query('INSERT INTO "TradeLifecycleEntry" VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [loss.id, loss.kind, loss.symbol, loss.status, loss.ledgerId, loss.payloadJson, loss.createdAt, loss.updatedAt]);
    const result = await openPaperTradeEntry(setup.id, { quantity: 5 });
    assert.ok(result && "entry" in result);
    assert.equal(result.entry.quantity, 5);
  } finally {
    await other.end();
  }
});

test("well-formed JSON with invalid row shapes is counted and skipped across models", databaseTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const good = setupRow("GOOD");
  const badTrade = setupRow("BROKEN");
  const badLedger = lossRow("GOOD");
  await db.tradeLifecycleEntry.createMany({ data: [
    good,
    { ...setupRow("EMPTY"), payloadJson: "{}" },
    { ...badTrade, kind: "PAPER_TRADE", status: "Triggered",
      payloadJson: JSON.stringify({ ...JSON.parse(badTrade.payloadJson), status: "Triggered", quantity: "bad" }) },
    { ...badLedger, payloadJson: JSON.stringify({ ...JSON.parse(badLedger.payloadJson), symbol: 123 }) },
  ] });
  await db.thesisRecord.create({ data: { id: randomUUID(), symbol: "GOOD", status: "ACTIVE",
    payloadJson: "{}", generatedAt: new Date(), updatedAt: new Date() } });
  resetMalformedPayloadStats();
  assert.deepEqual((await listWatchlistEntries()).map(row => row.id), [good.id]);
  assert.deepEqual(await listTradeEntries(), []);
  assert.deepEqual(await listLedgerEntries(), []);
  assert.deepEqual(await listRecentClosedTradesForSymbol("GOOD"), []);
  assert.deepEqual((await listThesisRecordsPaginated({})).records, []);
  assert.equal(getMalformedPayloadStats().count, 5);
});

for (const stalled of [false, true]) {
  test(`compiled API shutdown ${stalled ? "enforces a deadline for stuck work" : "drains both active jobs before database disconnect"}`,
    { ...databaseTest, timeout: 10_000 }, async () => {
      // Exercise the compiled entry point and real timers. Replace only the job
      // dependencies so no external provider or live broker can be reached.
      const bootstrap = `
        const original = global.setInterval;
        global.setInterval = (fn, ms, ...rest) => original(fn, ms === 60000 ? 10 : ms, ...rest);
        const watchlist = require("./dist/services/watchlist");
        const setup = require("./dist/services/setupAnalysis");
        const db = require("./dist/services/db");
        const started = new Set();
        function hold(job, delay) {
          started.add(job);
          return new Promise(resolve => {
            process.once("SIGTERM", () => {
              if (process.env.STALL === "yes" && job === "automation") return;
              setTimeout(() => {
                console.log(job + " finished");
                resolve([]);
              }, delay);
            });
            if (started.size === 2) process.kill(process.pid, "SIGTERM");
          });
        }
        watchlist.listWatchlistEntries = () => hold("automation", 120);
        watchlist.listTradeEntries = async () => [];
        setup.analyzeSetup = async () => {
          await hold("scanner", 60);
          return { agentStatus: "RULE_BASED_FALLBACK", thesis: {}, meta: { symbol: "TEST" } };
        };
        db.disconnectDb = async () => console.log("database disconnected");
        require("./dist/index");
      `;
      const run = execFileAsync(process.execPath, ["-e", bootstrap], {
        cwd: API_ROOT, timeout: 7500, killSignal: "SIGKILL",
        env: {
          ...process.env, NODE_ENV: "production", PORT: "0", DATABASE_URL: process.env.TEST_DATABASE_URL,
          AUTOMATION_ENABLED: "true", AUTOMATION_INTERVAL_MS: "60000", STARTUP_SCAN_ENABLED: "true",
          STARTUP_SCAN_DELAY_MS: "0", STARTUP_SCAN_TICKERS: "", STARTUP_SCAN_STOCK_TICKERS: "TEST",
          STARTUP_SCAN_CRYPTO_TICKERS: "", SHUTDOWN_TIMEOUT_MS: stalled ? "500" : "3000",
          STALL: stalled ? "yes" : "no",
        },
      });
      if (stalled) {
        await assert.rejects(run, { code: 1, stderr: /Graceful shutdown timed out/ });
      } else {
        const { stdout } = await run;
        assert.match(stdout, /scanner finished[\s\S]*automation finished[\s\S]*database disconnected[\s\S]*shutdown complete/);
      }
    });
}

test("direct paper and broker requests preserve malformed watchlist data for review", databaseTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const row = { ...setupRow("BROKEN"), payloadJson: "{}" };
  await db.tradeLifecycleEntry.create({ data: row });
  const submit = t.mock.method(getBrokerConnector("ALPACA"), "submitOrder", async () => {
    throw new Error("Unexpected submission");
  });
  await assert.rejects(openPaperTradeEntry(row.id, {}), { code: "INVALID_STORED_TRADE" });
  await assert.rejects(executeBrokerTrade(row.id), { code: "INVALID_STORED_TRADE" });
  assert.equal(submit.mock.callCount(), 0);
  assert.deepEqual(await db.tradeLifecycleEntry.findUnique({ where: { id: row.id } }), { ...row, ledgerId: null });
});

for (const payloadJson of ["{}", "{bad"]) {
  test(`broker sync and both close routes reject stored ${payloadJson} without touching the trade`, databaseTest, async (t) => {
    await isolatedDatabase(t);
    const db = await getDb();
    const row = await db.tradeLifecycleEntry.create({
      data: { ...setupRow("BROKEN"), kind: "PAPER_TRADE", status: "Triggered", payloadJson },
    });
    const requested = t.mock.method(getBrokerConnector("ALPACA"), "getOrder", async () => {
      throw new Error("Unexpected broker request");
    });
    resetMalformedPayloadStats();
    await withServer(async baseUrl => {
      for (const endpoint of ["broker-sync", "broker-close", "close"]) {
        const response = await fetch(`${baseUrl}/api/trade-list/${row.id}/${endpoint}`, {
          method: endpoint === "close" ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ outcome: "Win", exitPrice: 110 }),
        });
        assert.equal(response.status, 409, endpoint);
        assert.equal((await response.json() as { error: string }).error, "INVALID_STORED_TRADE");
        assert.deepEqual(await db.tradeLifecycleEntry.findUnique({ where: { id: row.id } }), row);
      }
    });
    assert.equal(requested.mock.callCount(), 0);
    assert.equal(getMalformedPayloadStats().count, 3);
  });
}

test("broker sync rejects malformed ledger and pending recovery snapshots before broker lookup", databaseTest, async (t) => {
  await isolatedDatabase(t);
  const db = await getDb();
  const alpaca = getBrokerConnector("ALPACA");
  assert.ok(alpaca instanceof AlpacaBrokerConnector);
  const lookup = t.mock.method(alpaca, "getOrderByClientOrderId", async () => {
    throw new Error("Unexpected lookup");
  });
  const pending = setupRow("PENDING");
  const payloadJson = JSON.stringify({
    ...JSON.parse(pending.payloadJson), brokerProvider: "ALPACA", brokerClientOrderId: "pending",
    pendingOrderParams: { previousPayloadJson: "{invalid" },
  });
  const rows = [
    { ...lossRow("LEDGER"), payloadJson: "{}" },
    { ...pending, status: "Executing", payloadJson },
    { ...setupRow("EMPTY"), status: "Executing", payloadJson: "{bad" },
  ];
  for (const data of rows) {
    const saved = await db.tradeLifecycleEntry.create({ data });
    await assert.rejects(syncBrokerTrade(saved.id), { code: "INVALID_STORED_TRADE" });
    assert.deepEqual(await db.tradeLifecycleEntry.findUnique({ where: { id: saved.id } }), saved);
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test("SIGTERM drains the current startup ticker but never begins queued analyses", { timeout: 10_000 }, async () => {
  const { stdout } = await execFileAsync(process.execPath, ["-e", `
    const setup = require("./dist/services/setupAnalysis");
    setup.analyzeSetup = async ({symbol}) => {
      console.log("begin " + symbol);
      if (symbol === "FIRST") {
        const stopping = new Promise(resolve => process.once("SIGTERM", resolve));
        process.kill(process.pid, "SIGTERM");
        await stopping;
      }
      console.log("finish " + symbol);
      return { agentStatus: "RULE_BASED_FALLBACK", thesis: {}, meta: { symbol } };
    };
    require("./dist/index");
  `], {
    cwd: API_ROOT, timeout: 7500, killSignal: "SIGKILL",
    env: {
      ...process.env, NODE_ENV: "production", PORT: "0", DATABASE_URL: "", AUTOMATION_ENABLED: "false",
      STARTUP_SCAN_ENABLED: "true", STARTUP_SCAN_DELAY_MS: "0", STARTUP_SCAN_TICKERS: "",
      STARTUP_SCAN_STOCK_TICKERS: "FIRST,SECOND,THIRD", STARTUP_SCAN_CRYPTO_TICKERS: "",
    },
  });
  assert.match(stdout, /begin FIRST[\s\S]*finish FIRST[\s\S]*scanned: 1[\s\S]*shutdown complete/);
  assert.doesNotMatch(stdout, /begin (SECOND|THIRD)/);
});

test("API image starts Node directly so the process handles Docker stop", async () => {
  const dockerfile = await readFile(path.join(API_ROOT, "Dockerfile"), "utf8");
  const cmd = dockerfile.trim().split("\n").at(-1)!;
  assert.match(cmd, /^CMD /);
  assert.deepEqual(JSON.parse(cmd.slice(4)), ["node", "dist/index.js"]);
});

test("local automatic paper trading", databaseTest, async (t) => {
  await isolatedDatabase(t);
  const rows = (await getDb()).tradeLifecycleEntry;
  const env = { AUTOMATION_ENABLED: "true", AUTOMATION_INTERVAL_MS: "60000",
    FINNHUB_API_KEY: "offline", ALPACA_EXECUTION_MODE: "paper", COINBASE_EXECUTION_MODE: "paper" };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(async () => {
    await stopAutomationScheduler();
    for (const [k, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
  });
  const seed = async (symbol: string, extra = {}) => {
    const row = setupRow(symbol);
    row.payloadJson = JSON.stringify({ ...JSON.parse(row.payloadJson), entryPriceSource: "explicit",
      gateStatus: "APPROVED", positionSize: 999, ...extra });
    await rows.create({ data: row });
    return row.id;
  };
  const prices = new Map<string, number>();
  let age = 0;
  let beforeQuote: (() => Promise<void>) | undefined;
  const http = fetch;
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (String(input).startsWith("http://127.0.0.1:")) return http(input, init);
    const url = new URL(input);
    assert.equal(url.hostname, "finnhub.io");
    await beforeQuote?.();
    return Response.json({ c: prices.get(url.searchParams.get("symbol")!) ?? 100,
      pc: 99, t: Math.floor(Date.now() / 1000) - age });
  });
  const broker = getBrokerConnector("ALPACA");
  const submit = t.mock.method(broker, "submitOrder", async () => { throw new Error("unexpected broker"); });
  const close = t.mock.method(broker, "closePosition", async () => { throw new Error("unexpected broker"); });
  const sync = t.mock.method(broker, "getOrder", async () => { throw new Error("unexpected broker"); });
  startAutomationScheduler();
  const defaultBudget = { capital: 10000, dailyLoss: 500, totalLoss: 2000 };
  const arm = () =>
    setAutomationMode(
      "automatic",
      automationStatus().revision,
      automationStatus().budget ? undefined : defaultBudget
    );
  await t.test("authenticated toggle starts in review and rejects invalid, unbudgeted, or stale modes", async () => {
    assert.equal(automationStatus().mode, "review");
    await withServer(async base => {
      const key = randomUUID();
      process.env.INTERNAL_API_KEY = key;
      const post = (mode: string, revision: string, token: string = key, budget?: typeof defaultBudget) => fetch(base + "/api/automation/mode", {
        method: "POST", headers: { "content-type": "application/json", "x-api-key": token },
        body: JSON.stringify({ mode, revision, ...(budget ? { budget } : {}) }),
      });
      const rev = automationStatus().revision;
      assert.equal((await post("automatic", rev, "wrong")).status, 401);
      assert.equal((await post("live", rev)).status, 400);
      // Automatic activation without configured account limits MUST fail closed
      assert.equal((await post("automatic", rev)).status, 409);
      assert.equal((await post("automatic", rev, key, defaultBudget)).status, 200);
      assert.equal((await post("review", rev)).status, 409);
      assert.equal((await post("stopped", rev)).status, 200);
      assert.equal((await http(base + "/api/automation/run", { method: "POST", headers: { "x-api-key": key } })).status, 409);
    });
  });
  await t.test("live configuration and disabled scheduler cannot arm paper entries", async () => {
    process.env.COINBASE_EXECUTION_MODE = "live";
    assert.equal(await arm(), null);
    assert.equal(runPaperScan(), null);
    process.env.COINBASE_EXECUTION_MODE = "paper";
    process.env.AUTOMATION_ENABLED = "false";
    assert.equal(await arm(), null);
    process.env.AUTOMATION_ENABLED = "true";
    assert.ok(await arm());
  });
  await t.test("overlapping scans open once at the quote with server sizing, then close at target", async () => {
    const id = await seed("NVDA");
    const first = runPaperScan();
    assert.equal(first, runPaperScan());
    assert.equal((await first)?.actions[0]?.type, "PAPER_OPENED");
    const opened = await rows.findUniqueOrThrow({ where: { id } });
    assert.equal(opened.kind, "PAPER_TRADE");
    const trade = JSON.parse(opened.payloadJson);
    assert.equal(trade.quantity, 20);
    assert.equal(trade.entryPrice, 100);
    assert.equal(trade.brokerOrderId, undefined);
    prices.set("NVDA", 116);
    assert.equal((await runPaperScan())?.actions[0]?.type, "EXIT_TRIGGERED");
    assert.equal((await rows.findUniqueOrThrow({ where: { id } })).kind, "LEDGER");
    assert.equal((await runPaperScan())?.actions.length, 0);
  });
  await t.test("stop loss closes once and the latest loss blocks a new setup", async () => {
    await seed("TSLA");
    await runPaperScan();
    prices.set("TSLA", 94);
    assert.equal((await runPaperScan())?.actions[0]?.type, "STOP_LOSS_HIT");
    prices.set("TSLA", 100);
    await seed("TSLA");
    assert.equal((await runPaperScan())?.actions[0]?.type, "ENTRY_TRIGGER_INVALID");
    assert.equal(await rows.count({ where: { kind: "PAPER_TRADE" } }), 0);
    await rows.deleteMany({});
  });
  await t.test("rejected, neutral, proof, avoided and broker records do not open or prompt", async () => {
    await seed("AAPL", { gateStatus: "REJECTED" });
    await seed("IBM", { direction: "NEUTRAL" });
    await seed("AMD", { proofKind: "demo" });
    await seed("SHOP", { suggestedAction: "AVOID" });
    await seed("META", { brokerSimulated: false });
    await seed("QCOM", { triggerType: "NO_TRADE" });
    await runPaperScan();
    await setAutomationMode("review", automationStatus().revision);
    await runPaperScan();
    assert.equal(await rows.count({ where: { status: "Watching" } }), 6);
    await rows.deleteMany({});
  });
  await t.test("skipping review suppresses repeated triggers and automatic re-entry", async () => {
    const id = await seed("AAPL");
    assert.equal((await runPaperScan())?.actions[0]?.type, "ENTRY_TRIGGERED");
    await skipPendingWatchlistConfirmation(id);
    assert.equal((await runPaperScan())?.actions.length, 0);
    await arm();
    assert.equal((await runPaperScan())?.actions.length, 0);
    await rows.deleteMany({});
  });
  await t.test("stale quotes and adverse trigger prices cannot use earlier approval", async () => {
    await seed("AAPL");
    age = 300;
    assert.equal((await runPaperScan())?.errors.length, 1);
    age = 0;
    prices.set("AAPL", 114);
    assert.equal((await runPaperScan())?.actions[0]?.type, "ENTRY_TRIGGER_INVALID");
    assert.equal(await rows.count({ where: { kind: "PAPER_TRADE" } }), 0);
    await rows.deleteMany({});
  });
  await t.test("a trade edited during quote retrieval cannot be marked or closed by the old scan", async () => {
    const id = await seed("INTC");
    await runPaperScan();
    prices.set("INTC", 116);
    beforeQuote = async () => {
      await rows.update({ where: { id }, data: { updatedAt: new Date(Date.now() + 1000) } });
    };
    const result = await runPaperScan();
    beforeQuote = undefined;
    assert.equal(result?.errors.length, 0);
    const trade = await rows.findUniqueOrThrow({ where: { id } });
    assert.equal(trade.kind, "PAPER_TRADE");
    assert.equal(JSON.parse(trade.payloadJson).currentPrice, 100);
    await rows.deleteMany({});
  });
  await t.test("emergency stop invalidates an in-flight quote and stale re-arm requests", async () => {
    await seed("MSFT");
    const old = automationStatus().revision;
    let stop: ReturnType<typeof setAutomationMode> | undefined;
    beforeQuote = async () => { stop = setAutomationMode("stopped", old); };
    await runPaperScan();
    await stop;
    beforeQuote = undefined;
    assert.equal(automationStatus().mode, "stopped");
    assert.equal(await setAutomationMode("automatic", old), null);
    assert.equal(await rows.count({ where: { kind: "PAPER_TRADE" } }), 0);
    await rows.deleteMany({});
    await arm();
  });
  await t.test("alias collisions and concurrent workers produce one paper trade", async () => {
    await seed("BTC/USD");
    await seed("BTC-USD");
    const entries = await listWatchlistEntries();
    const results = await Promise.all(entries.map(entry => openAutonomousPaperTrade(entry, 100, "test", () => true)));
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await rows.count({ where: { kind: "PAPER_TRADE" } }), 1);
    await rows.deleteMany({});
  });
  await t.test("paper scheduler never marks, syncs or closes a broker trade", async () => {
    const row = setupRow("AMD");
    const payloadJson = JSON.stringify({ ...JSON.parse(row.payloadJson), status: "Triggered",
      brokerOrderId: "fixture", brokerStatus: "SUBMITTED", quantity: 3 });
    await rows.create({ data: { ...row, kind: "PAPER_TRADE", status: "Triggered", payloadJson } });
    await runPaperScan();
    assert.equal((await rows.findUniqueOrThrow({ where: { id: row.id } })).payloadJson, payloadJson);
    assert.equal(submit.mock.callCount() + sync.mock.callCount() + close.mock.callCount(), 0);
  });
});

test("research screens both markets, limits paid calls and fills within shared loss limits", databaseTest, async t => {
  await isolatedDatabase(t);
  const { research } = await import("./paperResearch");
  const limits = { capital: 10000, dailyLoss: 10, totalLoss: 100 };
  const calls: string[] = [];
  const classes = new Set<string>();
  const feeds: NonNullable<Parameters<typeof research>[2]> = {
    async snapshot(instrument) {
      classes.add(instrument.assetClass);
      return {
        instrument, news: [], technicals: null,
        quote: { price:100, timestamp:Date.now()/1000 } as import("../types/market").MarketQuote,
        candles: Array.from({length:30}, (_,i)=>({ timestamp:Date.now()/1000-(31-i)*300,
          open:60+i, close:60+i, high:61+i, low:59+i, volume:i===29 ? (instrument.symbol==="BTC-USD" ? 400 : 200) : 100 })),
      };
    },
    async analyze({symbol}) {
      calls.push(symbol);
      return { meta:{symbol}, agentStatus:"AI_AGENT", news:[], quote:{price:100,timestamp:Date.now()/1000},
        riskRewardMetrics:{status:"VALID",entryPrice:100,entrySource:"entryZone",stopLoss:95,takeProfit:115},
        riskFields:{triggerType:"BREAKOUT",volumeRatio:3,trendStrength:1,volumeConfirmation:true},
        thesis:{confidenceScore:0.95,direction:"BULLISH", suggestedAction:"WATCH",thesis:"test"}
      } as unknown as import("./setupAnalysis").SetupAnalysisResult;
    },
  };
  assert.equal((await research(limits,()=>false,feeds)).analyzed,0);
  const fallback = await research(limits,()=>true,{...feeds, async analyze(input) {
    return {...await feeds.analyze(input), agentStatus: "RULE_BASED_FALLBACK" as const};
  }});
  assert.equal(fallback.analyzed,2);
  assert.deepEqual(fallback.added,[]);
  calls.length = 0;
  const result = await research(limits,()=>true,feeds);
  assert.deepEqual([...classes].sort(),["crypto","stock"]);
  assert.equal(calls.length,2);
  assert.equal(result.added.length,2,JSON.stringify(result));
  assert.ok(result.added.includes("BTC/USD"));
  assert.ok(result.added.some(symbol => !symbol.includes("/")));
  const saved = await listWatchlistEntries();
  assert.equal(await openAutonomousPaperTrade(saved[0],100,"test",()=>true),null);
  await Promise.all(saved.map(e=>openAutonomousPaperTrade(e,100,"test",()=>true,limits)));
  const opened = await listTradeEntries();
  assert.equal(opened.length,1);
  assert.equal(opened[0].quantity,2);
  assert.equal((await research(limits,()=>true,feeds)).limited,true);
});
