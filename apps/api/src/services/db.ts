import { PrismaPg } from "@prisma/adapter-pg";
import type { PoolConfig } from "pg";
import { PrismaClient, type Prisma } from "../generated/prisma/client";

let prisma: PrismaClient | null = null;
let initPromise: Promise<PrismaClient> | null = null;

function readPositiveIntEnv(name: string, fallback: number, min = 1, max = 600_000): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

export function getDbPoolConfig(connectionString: string): PoolConfig {
  const statementTimeoutMs = readPositiveIntEnv("DB_STATEMENT_TIMEOUT_MS", 15_000, 100);
  return {
    connectionString,
    max: readPositiveIntEnv("DB_POOL_MAX", 10, 1, 100),
    idleTimeoutMillis: readPositiveIntEnv("DB_IDLE_TIMEOUT_MS", 30_000, 1_000),
    connectionTimeoutMillis: readPositiveIntEnv("DB_CONNECT_TIMEOUT_MS", 5_000, 500),
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs,
  };
}

export function shouldAutoInitSchema(): boolean {
  // Never execute runtime DDL in production; rely on `prisma migrate deploy`.
  if (process.env.NODE_ENV === "production") {
    return false;
  }
  const explicit = process.env.DB_AUTO_INIT_SCHEMA?.trim().toLowerCase();
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  return process.env.NODE_ENV === "test";
}

export async function getDb() {
  if (prisma) return prisma;

  initPromise ??= initDb().catch((error) => {
    initPromise = null;
    throw error;
  });

  return initPromise;
}

export async function disconnectDb(): Promise<void> {
  const client = prisma;
  prisma = null;
  initPromise = null;
  if (client) {
    await client.$disconnect().catch(() => undefined);
  }
}

async function initDb() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
  }

  const adapter = new PrismaPg(getDbPoolConfig(process.env.DATABASE_URL), {
    onPoolError: (error) => {
      console.error("PostgreSQL pool error:", error.message);
    },
  });

  const client = new PrismaClient({ adapter });
  try {
    if (shouldAutoInitSchema()) {
      // initPromise only coordinates callers in this process. Serialize first-time
      // test DDL across API instances and release the lock on either commit or rollback.
      await client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('shadow-trader:schema', 0))`;
        await ensureSchema(tx);
      }, { isolationLevel: "ReadCommitted", timeout: 30_000 });
    } else {
      await client.$queryRaw`SELECT 1`;
    }
    prisma = client;
    return client;
  } catch (error) {
    await client.$disconnect().catch(() => undefined);
    throw error;
  }
}

async function ensureSchema(client: Prisma.TransactionClient) {
  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "TradeLifecycleEntry" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "kind" TEXT NOT NULL,
      "symbol" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "ledgerId" TEXT,
      "payloadJson" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "TradeLifecycleEntry_ledgerId_key"
    ON "TradeLifecycleEntry"("ledgerId")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_status_idx"
    ON "TradeLifecycleEntry"("kind", "status")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_symbol_idx"
    ON "TradeLifecycleEntry"("kind", "symbol")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_symbol_updatedAt_idx"
    ON "TradeLifecycleEntry"("kind", "symbol", "updatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_updatedAt_idx"
    ON "TradeLifecycleEntry"("kind", "updatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_updatedAt_idx"
    ON "TradeLifecycleEntry"("updatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ThesisRecord" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "symbol" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "payloadJson" TEXT NOT NULL,
      "generatedAt" TIMESTAMP(3) NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_symbol_idx"
    ON "ThesisRecord"("symbol")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_status_idx"
    ON "ThesisRecord"("status")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_generatedAt_idx"
    ON "ThesisRecord"("generatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_symbol_generatedAt_idx"
    ON "ThesisRecord"("symbol", "generatedAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ThesisRecord_status_generatedAt_idx"
    ON "ThesisRecord"("status", "generatedAt")
  `);

  // Adaptive Strategy Optimization & Performance Intelligence tables
  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "TradeIntelligenceRecord" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "tradeId" TEXT NOT NULL,
      "thesisId" TEXT,
      "traceId" TEXT,
      "symbol" TEXT NOT NULL,
      "assetClass" TEXT NOT NULL,
      "origin" TEXT NOT NULL,
      "status" TEXT NOT NULL,
      "strategyId" TEXT NOT NULL,
      "strategyVersion" TEXT NOT NULL,
      "setupType" TEXT,
      "direction" TEXT NOT NULL,
      "tradingStyle" TEXT,
      "timeframe" TEXT,
      "marketRegime" TEXT NOT NULL,
      "aiProvider" TEXT,
      "aiModel" TEXT,
      "aiConfidence" DOUBLE PRECISION,
      "entryPrice" DOUBLE PRECISION,
      "stopLoss" DOUBLE PRECISION,
      "takeProfit" DOUBLE PRECISION,
      "calculatedRiskReward" DOUBLE PRECISION,
      "positionSize" DOUBLE PRECISION,
      "simulatedCapitalAtEntry" DOUBLE PRECISION,
      "plannedDollarRisk" DOUBLE PRECISION,
      "optimizationScore" DOUBLE PRECISION,
      "optimizationPolicyVersion" TEXT,
      "decisionTimestamp" TIMESTAMP(3) NOT NULL,
      "marketDataTimestamp" TIMESTAMP(3),
      "marketDataSource" TEXT,
      "entrySnapshotJson" TEXT NOT NULL,
      "exitPrice" DOUBLE PRECISION,
      "exitTimestamp" TIMESTAMP(3),
      "exitReason" TEXT,
      "realizedPnl" DOUBLE PRECISION,
      "realizedReturnPct" DOUBLE PRECISION,
      "realizedRMultiple" DOUBLE PRECISION,
      "estimatedFees" DOUBLE PRECISION,
      "estimatedSlippage" DOUBLE PRECISION,
      "mfe" DOUBLE PRECISION,
      "mae" DOUBLE PRECISION,
      "mfePct" DOUBLE PRECISION,
      "maePct" DOUBLE PRECISION,
      "holdingDurationMs" DOUBLE PRECISION,
      "outcome" TEXT,
      "isAutonomous" BOOLEAN NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP(3) NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE UNIQUE INDEX IF NOT EXISTS "TradeIntelligenceRecord_tradeId_key"
    ON "TradeIntelligenceRecord"("tradeId")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_origin_status_idx"
    ON "TradeIntelligenceRecord"("origin", "status")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_strategyId_origin_status_idx"
    ON "TradeIntelligenceRecord"("strategyId", "origin", "status")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_symbol_decisionTimestamp_idx"
    ON "TradeIntelligenceRecord"("symbol", "decisionTimestamp")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_marketRegime_strategyId_idx"
    ON "TradeIntelligenceRecord"("marketRegime", "strategyId")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_exitTimestamp_idx"
    ON "TradeIntelligenceRecord"("exitTimestamp")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_decisionTimestamp_idx"
    ON "TradeIntelligenceRecord"("decisionTimestamp")
  `);

  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "AutonomousAccountConfig" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "startingCapital" DOUBLE PRECISION NOT NULL,
      "maxDailyLoss" DOUBLE PRECISION NOT NULL,
      "maxCumulativeLoss" DOUBLE PRECISION NOT NULL,
      "autonomousEnabled" BOOLEAN NOT NULL DEFAULT false,
      "mode" TEXT NOT NULL,
      "emergencyStop" BOOLEAN NOT NULL DEFAULT false,
      "requiresReArm" BOOLEAN NOT NULL DEFAULT false,
      "revision" TEXT NOT NULL,
      "riskLimitsJson" TEXT NOT NULL,
      "circuitBreakerJson" TEXT NOT NULL,
      "lastReconciledAt" TIMESTAMP(3),
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);

  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "StrategyProfile" (
      "strategyId" TEXT NOT NULL PRIMARY KEY,
      "strategyVersion" TEXT NOT NULL,
      "state" TEXT NOT NULL,
      "score" DOUBLE PRECISION NOT NULL,
      "allocationMultiplier" DOUBLE PRECISION NOT NULL,
      "sampleSize" INTEGER NOT NULL,
      "consecutiveStateCycles" INTEGER NOT NULL DEFAULT 0,
      "pendingTargetState" TEXT,
      "scoreBreakdownJson" TEXT NOT NULL,
      "metricsJson" TEXT NOT NULL,
      "regimeScoresJson" TEXT NOT NULL,
      "recoveryStatsJson" TEXT NOT NULL,
      "degradationReason" TEXT,
      "suspendedAt" TIMESTAMP(3),
      "lastEvaluatedAt" TIMESTAMP(3) NOT NULL,
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "StrategyProfile_state_idx"
    ON "StrategyProfile"("state")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "StrategyProfile_score_idx"
    ON "StrategyProfile"("score")
  `);

  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "OptimizationActivityEvent" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "eventType" TEXT NOT NULL,
      "severity" TEXT NOT NULL,
      "symbol" TEXT,
      "strategyId" TEXT,
      "title" TEXT NOT NULL,
      "detail" TEXT NOT NULL,
      "metadataJson" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "OptimizationActivityEvent_createdAt_idx"
    ON "OptimizationActivityEvent"("createdAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "OptimizationActivityEvent_eventType_createdAt_idx"
    ON "OptimizationActivityEvent"("eventType", "createdAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "OptimizationActivityEvent_strategyId_createdAt_idx"
    ON "OptimizationActivityEvent"("strategyId", "createdAt")
  `);

  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "AutonomousDecisionAudit" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "requestId" TEXT,
      "cycleId" TEXT,
      "tradeId" TEXT,
      "symbol" TEXT NOT NULL,
      "assetClass" TEXT,
      "strategyId" TEXT,
      "strategyVersion" TEXT,
      "marketRegime" TEXT,
      "dataFreshnessMs" DOUBLE PRECISION,
      "strategyScore" DOUBLE PRECISION,
      "gatekeeperResult" TEXT,
      "decisionOutcome" TEXT NOT NULL,
      "explanation" TEXT NOT NULL,
      "executionResult" TEXT,
      "failureReason" TEXT,
      "riskBudgetBeforeJson" TEXT,
      "riskBudgetAfterJson" TEXT,
      "detailsJson" TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_createdAt_idx"
    ON "AutonomousDecisionAudit"("createdAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_symbol_createdAt_idx"
    ON "AutonomousDecisionAudit"("symbol", "createdAt")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_cycleId_idx"
    ON "AutonomousDecisionAudit"("cycleId")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_tradeId_idx"
    ON "AutonomousDecisionAudit"("tradeId")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_decisionOutcome_createdAt_idx"
    ON "AutonomousDecisionAudit"("decisionOutcome", "createdAt")
  `);

  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "PortfolioEquitySnapshot" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "timestamp" TIMESTAMP(3) NOT NULL,
      "startingCapital" DOUBLE PRECISION NOT NULL,
      "equity" DOUBLE PRECISION NOT NULL,
      "availableCapital" DOUBLE PRECISION NOT NULL,
      "reservedCapital" DOUBLE PRECISION NOT NULL,
      "reservedRisk" DOUBLE PRECISION NOT NULL,
      "realizedPnl" DOUBLE PRECISION NOT NULL,
      "unrealizedPnl" DOUBLE PRECISION NOT NULL,
      "drawdown" DOUBLE PRECISION NOT NULL,
      "drawdownPct" DOUBLE PRECISION NOT NULL,
      "openPositions" INTEGER NOT NULL,
      "dailyLossUsed" DOUBLE PRECISION NOT NULL,
      "cumulativeLossUsed" DOUBLE PRECISION NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "PortfolioEquitySnapshot_timestamp_idx"
    ON "PortfolioEquitySnapshot"("timestamp")
  `);

  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "AiUsageLedger" (
      "dateKey" TEXT NOT NULL PRIMARY KEY,
      "requestCount" INTEGER NOT NULL DEFAULT 0,
      "successCount" INTEGER NOT NULL DEFAULT 0,
      "errorCount" INTEGER NOT NULL DEFAULT 0,
      "fallbackCount" INTEGER NOT NULL DEFAULT 0,
      "screenedCount" INTEGER NOT NULL DEFAULT 0,
      "acceptedCount" INTEGER NOT NULL DEFAULT 0,
      "rejectedCount" INTEGER NOT NULL DEFAULT 0,
      "lastSuccessAt" TIMESTAMP(3),
      "lastResearchCycleAt" TIMESTAMP(3),
      "lastErrorAt" TIMESTAMP(3),
      "lastErrorMessage" TEXT,
      "providerErrorsJson" TEXT NOT NULL DEFAULT '{}',
      "updatedAt" TIMESTAMP(3) NOT NULL
    )
  `);

  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ShadowTradeEvaluation" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "strategyId" TEXT NOT NULL,
      "strategyVersion" TEXT NOT NULL,
      "symbol" TEXT NOT NULL,
      "assetClass" TEXT NOT NULL,
      "direction" TEXT NOT NULL,
      "marketRegime" TEXT NOT NULL,
      "entryPrice" DOUBLE PRECISION NOT NULL,
      "stopLoss" DOUBLE PRECISION NOT NULL,
      "takeProfit" DOUBLE PRECISION NOT NULL,
      "currentPrice" DOUBLE PRECISION,
      "exitPrice" DOUBLE PRECISION,
      "status" TEXT NOT NULL,
      "outcome" TEXT,
      "realizedRMultiple" DOUBLE PRECISION,
      "realizedPnlPct" DOUBLE PRECISION,
      "openedAt" TIMESTAMP(3) NOT NULL,
      "closedAt" TIMESTAMP(3),
      "metadataJson" TEXT NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ShadowTradeEvaluation_strategyId_status_idx"
    ON "ShadowTradeEvaluation"("strategyId", "status")
  `);
  await client.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "ShadowTradeEvaluation_status_openedAt_idx"
    ON "ShadowTradeEvaluation"("status", "openedAt")
  `);
}
