-- Additive migration for Adaptive Strategy Optimization & Performance Intelligence Engine
-- Safe and idempotent: never modifies or drops existing tables or historical data.

CREATE TABLE IF NOT EXISTS "TradeIntelligenceRecord" (
    "id" TEXT NOT NULL,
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
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TradeIntelligenceRecord_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "TradeIntelligenceRecord_tradeId_key" ON "TradeIntelligenceRecord"("tradeId");
CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_origin_status_idx" ON "TradeIntelligenceRecord"("origin", "status");
CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_strategyId_origin_status_idx" ON "TradeIntelligenceRecord"("strategyId", "origin", "status");
CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_symbol_decisionTimestamp_idx" ON "TradeIntelligenceRecord"("symbol", "decisionTimestamp");
CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_marketRegime_strategyId_idx" ON "TradeIntelligenceRecord"("marketRegime", "strategyId");
CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_exitTimestamp_idx" ON "TradeIntelligenceRecord"("exitTimestamp");
CREATE INDEX IF NOT EXISTS "TradeIntelligenceRecord_decisionTimestamp_idx" ON "TradeIntelligenceRecord"("decisionTimestamp");

CREATE TABLE IF NOT EXISTS "AutonomousAccountConfig" (
    "id" TEXT NOT NULL,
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
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutonomousAccountConfig_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "StrategyProfile" (
    "strategyId" TEXT NOT NULL,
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
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "StrategyProfile_pkey" PRIMARY KEY ("strategyId")
);

CREATE INDEX IF NOT EXISTS "StrategyProfile_state_idx" ON "StrategyProfile"("state");
CREATE INDEX IF NOT EXISTS "StrategyProfile_score_idx" ON "StrategyProfile"("score");

CREATE TABLE IF NOT EXISTS "OptimizationActivityEvent" (
    "id" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "severity" TEXT NOT NULL,
    "symbol" TEXT,
    "strategyId" TEXT,
    "title" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "metadataJson" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OptimizationActivityEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "OptimizationActivityEvent_createdAt_idx" ON "OptimizationActivityEvent"("createdAt");
CREATE INDEX IF NOT EXISTS "OptimizationActivityEvent_eventType_createdAt_idx" ON "OptimizationActivityEvent"("eventType", "createdAt");
CREATE INDEX IF NOT EXISTS "OptimizationActivityEvent_strategyId_createdAt_idx" ON "OptimizationActivityEvent"("strategyId", "createdAt");

CREATE TABLE IF NOT EXISTS "AutonomousDecisionAudit" (
    "id" TEXT NOT NULL,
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
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AutonomousDecisionAudit_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_createdAt_idx" ON "AutonomousDecisionAudit"("createdAt");
CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_symbol_createdAt_idx" ON "AutonomousDecisionAudit"("symbol", "createdAt");
CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_cycleId_idx" ON "AutonomousDecisionAudit"("cycleId");
CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_tradeId_idx" ON "AutonomousDecisionAudit"("tradeId");
CREATE INDEX IF NOT EXISTS "AutonomousDecisionAudit_decisionOutcome_createdAt_idx" ON "AutonomousDecisionAudit"("decisionOutcome", "createdAt");

CREATE TABLE IF NOT EXISTS "PortfolioEquitySnapshot" (
    "id" TEXT NOT NULL,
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
    "cumulativeLossUsed" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "PortfolioEquitySnapshot_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PortfolioEquitySnapshot_timestamp_idx" ON "PortfolioEquitySnapshot"("timestamp");

CREATE TABLE IF NOT EXISTS "AiUsageLedger" (
    "dateKey" TEXT NOT NULL,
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
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiUsageLedger_pkey" PRIMARY KEY ("dateKey")
);

CREATE TABLE IF NOT EXISTS "ShadowTradeEvaluation" (
    "id" TEXT NOT NULL,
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
    "metadataJson" TEXT NOT NULL,

    CONSTRAINT "ShadowTradeEvaluation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ShadowTradeEvaluation_strategyId_status_idx" ON "ShadowTradeEvaluation"("strategyId", "status");
CREATE INDEX IF NOT EXISTS "ShadowTradeEvaluation_status_openedAt_idx" ON "ShadowTradeEvaluation"("status", "openedAt");
