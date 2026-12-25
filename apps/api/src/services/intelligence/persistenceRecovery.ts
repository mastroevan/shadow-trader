import { randomUUID } from "node:crypto";
import { getRequestId, logger } from "../../utils/logger";
import { safeParseJsonPayload } from "../../utils/safePayload";
import { getDb } from "../db";
import type { Budget } from "../paperBudget";
import type { LedgerEntry } from "../watchlist";
import {
  DEFAULT_PORTFOLIO_RISK_LIMITS,
  loadTamperProofPortfolioRisk,
  validatePortfolioRiskLimits,
  type PortfolioRiskLimits,
  type PortfolioRiskSnapshot,
} from "./portfolioRisk";
import {
  AUTONOMOUS_OPTIMIZATION_ORIGINS,
  buildPerformanceReport,
  type PerformanceMetrics,
} from "./performanceEngine";
import {
  DEFAULT_SCORING_CONFIG,
  evaluateStrategyState,
  type ShadowRecoveryEvidence,
  type StrategyEvaluationResult,
} from "./strategyScoring";
import {
  STRATEGY_CATALOG,
  STRATEGY_IDS,
  type MarketRegime,
  type StrategyId,
  type StrategyState,
} from "./strategyCatalog";
import {
  listTradeIntelligenceRecords,
  recordTradeExitIntelligence,
} from "./tradeIntelligence";

export type PersistedAutonomousMode = "review" | "automatic" | "stopped";

export type PersistedAccountConfig = {
  budgetConfigured: boolean;
  startingCapital: number;
  maxDailyLoss: number;
  maxCumulativeLoss: number;
  autonomousEnabled: boolean;
  mode: PersistedAutonomousMode;
  emergencyStop: boolean;
  requiresReArm: boolean;
  revision: string;
  riskLimits: PortfolioRiskLimits;
  circuitBreaker: {
    consecutiveLosses: number;
    trippedAt: string | null;
    reason: string | null;
  };
  lastReconciledAt: string | null;
  updatedAt: string;
};

export type PersistedStrategyProfile = {
  strategyId: StrategyId;
  strategyVersion: string;
  name: string;
  state: StrategyState;
  score: number;
  allocationMultiplier: number;
  sampleSize: number;
  consecutiveStateCycles: number;
  pendingTargetState: StrategyState | null;
  scoreBreakdown: StrategyEvaluationResult["breakdown"];
  metrics: PerformanceMetrics;
  regimeScores: Record<string, { score: number; sampleSize: number; winRate: number | null; expectancyR: number | null }>;
  recoveryStats: ShadowRecoveryEvidence;
  degradationReason: string | null;
  suspendedAt: string | null;
  lastEvaluatedAt: string;
  updatedAt: string;
};

export type ActivityEventType =
  | "STRATEGY_PROMOTED"
  | "STRATEGY_DOWNGRADED"
  | "STRATEGY_SUSPENDED"
  | "STRATEGY_RESTORED"
  | "REGIME_CHANGED"
  | "ALLOCATION_REDUCED"
  | "RISK_LIMIT_REACHED"
  | "RESEARCH_CYCLE_COMPLETED"
  | "STRATEGY_EVALUATED"
  | "EMERGENCY_STOP_TRIGGERED"
  | "EMERGENCY_STOP_PERSISTENCE_FAILED"
  | "RECOVERY_FAILED"
  | "RECOVERY_RESTORED"
  | "RESTART_RECOVERED"
  | "SHADOW_TRADE_EVALUATED";

export type AccountConfigErrorCode =
  | "DB_READ_FAILED"
  | "DB_TIMEOUT"
  | "MALFORMED_CONFIG"
  | "DB_WRITE_FAILED";

export class AccountConfigLoadError extends Error {
  readonly code: AccountConfigErrorCode;
  constructor(code: AccountConfigErrorCode, message: string) {
    super(message);
    this.name = "AccountConfigLoadError";
    this.code = code;
  }
}

export class DatabaseTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseTimeoutError";
  }
}

export class StaleRevisionConflictError extends Error {
  readonly code = "STALE_REVISION_CONFLICT" as const;
  constructor(message: string) {
    super(message);
    this.name = "StaleRevisionConflictError";
  }
}

export type PersistenceFailureClass = "CONFLICT" | "DEFINITIVE_ROLLBACK" | "AMBIGUOUS";

export function extractPgErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const err = error as Record<string, unknown>;
  if (typeof err.code === "string" && err.code) {
    // Prisma P2010 wraps driver/database SQLSTATE in meta.code
    if (err.code === "P2010" && err.meta && typeof err.meta === "object") {
      const metaCode = (err.meta as Record<string, unknown>).code;
      if (typeof metaCode === "string" && metaCode) return metaCode;
    }
    if (err.meta && typeof err.meta === "object") {
      const driverErr = (err.meta as Record<string, unknown>).driverAdapterError as
        | { cause?: { originalCode?: string } }
        | undefined;
      if (typeof driverErr?.cause?.originalCode === "string") {
        return driverErr.cause.originalCode;
      }
    }
    return err.code;
  }
  const cause = err.cause as Record<string, unknown> | undefined;
  if (cause && typeof cause.code === "string") return cause.code;
  if (cause && typeof cause.originalCode === "string") return cause.originalCode;
  return null;
}

/**
 * Classifies a persistence failure to distinguish:
 * - CONFLICT: Database-level optimistic concurrency / revision fence rejected the write.
 * - DEFINITIVE_ROLLBACK: PostgreSQL or pre-commit validation definitely rolled back or never started the write.
 * - AMBIGUOUS: Network drop, backend termination, or client-side timeout where commit state cannot be proven.
 */
export function classifyPersistenceFailure(error: unknown): {
  classification: PersistenceFailureClass;
  isTimeout: boolean;
  pgCode: string | null;
} {
  if (error instanceof StaleRevisionConflictError) {
    return { classification: "CONFLICT", isTimeout: false, pgCode: null };
  }
  const pgCode = extractPgErrorCode(error);
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  const cleaned = sanitizePersistenceErrorMessage(error, "");

  // Definitive PostgreSQL server-side lock_timeout (55P03) or statement_timeout (57014)
  if (
    pgCode === "55P03" ||
    pgCode === "57014" ||
    /canceling statement due to (?:lock|statement) timeout|lock_not_available/i.test(rawMessage)
  ) {
    return { classification: "DEFINITIVE_ROLLBACK", isTimeout: true, pgCode };
  }

  // Definitive PostgreSQL schema/constraint/trigger/permission rejection or pre-transaction pool/connect failure
  const definitiveCodes = new Set([
    "P2021", // table does not exist
    "P2022", // column does not exist
    "P2002", // unique violation
    "P2003", // foreign key
    "P1001", // cannot reach database server
    "P2024", // pool acquire timeout before transaction began
    "42P01", // undefined_table
    "42703", // undefined_column
    "42501", // insufficient_privilege
    "25006", // read_only_sql_transaction
    "23505", // unique_violation
    "23502", // not_null_violation
    "P0001", // PL/pgSQL RAISE EXCEPTION (trigger failure)
    "ECONNREFUSED",
    "ENOTFOUND",
  ]);
  if (pgCode && definitiveCodes.has(pgCode)) {
    return { classification: "DEFINITIVE_ROLLBACK", isTimeout: pgCode === "P2024", pgCode };
  }
  if (/unable to start a transaction in the given time/i.test(rawMessage)) {
    return { classification: "DEFINITIVE_ROLLBACK", isTimeout: true, pgCode };
  }
  if (/does not exist in the current database|code:\s*`?P0001`?/i.test(cleaned)) {
    return { classification: "DEFINITIVE_ROLLBACK", isTimeout: false, pgCode };
  }

  // Connection interruption, backend termination, or outer JS race timeout -> AMBIGUOUS!
  const isTimeout = error instanceof DatabaseTimeoutError || isDatabaseTimeoutError(error);
  return { classification: "AMBIGUOUS", isTimeout, pgCode };
}

export type AccountConfigLoadResult =
  | { status: "NO_DATABASE" }
  | { status: "NOT_FOUND" }
  | { status: "FOUND"; config: PersistedAccountConfig }
  | {
      status: "ERROR";
      errorCode: Exclude<AccountConfigErrorCode, "DB_WRITE_FAILED">;
      message: string;
    };

export type DecisionOutcome =
  | "SELECTED"
  | "REJECTED"
  | "WATCHLIST_ADDED"
  | "TRADE_OPENED"
  | "TRADE_CLOSED"
  | "SIZE_REDUCED"
  | "SHADOW_LOGGED"
  | "BUDGET_BLOCKED"
  | "RISK_BLOCKED"
  | "STALE_DATA"
  | "PROVIDER_ERROR";

export type RestartRecoveryResult = {
  failed: boolean;
  failureCode: AccountConfigErrorCode | null;
  failureReason: string | null;
  attempts: number;
  restoredConfig: PersistedAccountConfig | null;
  reconciledOpenPositions: number;
  portfolioSnapshot: PortfolioRiskSnapshot | null;
  requiresReArm: boolean;
  emergencyStopPreserved: boolean;
  warnings: string[];
};

export type StartupRecoveryOptions = {
  maxAttempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  requireReArmAfterOutage?: boolean;
  forceEmergencyStop?: boolean;
  forcedEmergencyStopRevision?: string;
  forcedEmergencyStopBudget?: Budget | null;
  isCancelled?: () => boolean;
};

export type SaveAccountConfigInput = {
  budget: Budget | null;
  mode: PersistedAutonomousMode;
  emergencyStop: boolean;
  requiresReArm: boolean;
  revision: string;
  /**
   * Durable database-level optimistic concurrency fence:
   * - `undefined`: unconditional upsert (reserved for Emergency Stop or direct fixture setup)
   * - `null`: expect INSERT-only (fails with StaleRevisionConflictError if row already exists)
   * - `string`: conditional UPDATE WHERE revision = expectedRevision (fails with StaleRevisionConflictError on mismatch)
   */
  expectedRevision?: string | null;
  /**
   * When true alongside a string `expectedRevision`, the SQL UPDATE also requires
   * `"emergencyStop" = false` at the row level so delayed/stale writes can never clear a newer stop.
   */
  forbidClearEmergencyStop?: boolean;
  /**
   * PostgreSQL server-side SET LOCAL lock_timeout & statement_timeout in milliseconds.
   */
  timeoutMs?: number;
  riskLimits?: Partial<PortfolioRiskLimits>;
  circuitBreaker?: { consecutiveLosses: number; trippedAt: string | null; reason: string | null };
  lastReconciledAt?: Date | null;
};

const ACCOUNT_CONFIG_ID = "default";
const VALID_PERSISTED_MODES = new Set<PersistedAutonomousMode>(["review", "automatic", "stopped"]);
const MAX_PENDING_RECOVERY_AUDITS = 20;

type PendingAuditEntry = {
  eventType: ActivityEventType;
  severity: "INFO" | "WARN" | "CRITICAL";
  title: string;
  detail: string;
  metadata: Record<string, unknown>;
  recordedAt: string;
};

const pendingRecoveryAudits: PendingAuditEntry[] = [];

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

export function sanitizePersistenceErrorMessage(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!raw.trim()) return fallback;
  // Prisma errors include multi-line invocation frames with local filesystem paths; extract the final diagnostic line.
  let core = raw;
  if (raw.includes("invocation") && raw.includes("\n")) {
    const lines = raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !/^\d+\s/.test(l) && !l.startsWith("→") && !/^Invalid\s+`/.test(l));
    const lastLine = lines[lines.length - 1];
    if (lastLine) core = lastLine;
  }
  core = core.replace(/^Invalid\s+`[^`]+`\s+invocation:\s*/i, "");
  const cleaned = core
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .replace(/\/[^\s:'"]+\.(?:ts|js|mjs|cjs)(?::\d+(?::\d+)?)?/g, "[redacted-path]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 220);
}

export function isDatabaseTimeoutError(error: unknown): boolean {
  if (error instanceof DatabaseTimeoutError) return true;
  const pgCode = extractPgErrorCode(error);
  if (pgCode === "55P03" || pgCode === "57014" || pgCode === "P2024") return true;
  if (!(error instanceof Error)) return false;
  const cleaned = sanitizePersistenceErrorMessage(error, "");
  return /\b(timed out|lock timeout|statement timeout|query read timeout|etimedout|connection timeout|lock_not_available)\b/i.test(
    cleaned
  );
}

export async function withBoundedDbTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  // Attach noop catch on original promise so a late rejection after timeout never becomes unhandled.
  operation.catch(() => undefined);
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new DatabaseTimeoutError(`${label} timed out after ${timeoutMs}ms.`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function enqueuePendingRecoveryAudit(entry: PendingAuditEntry): void {
  if (pendingRecoveryAudits.length >= MAX_PENDING_RECOVERY_AUDITS) {
    pendingRecoveryAudits.shift();
  }
  pendingRecoveryAudits.push(entry);
}

export async function flushPendingRecoveryAudits(): Promise<number> {
  if (!process.env.DATABASE_URL || pendingRecoveryAudits.length === 0) return 0;
  let flushed = 0;
  while (pendingRecoveryAudits.length > 0) {
    const next = pendingRecoveryAudits[0];
    try {
      const db = await getDb();
      await db.optimizationActivityEvent.create({
        data: {
          id: randomUUID(),
          eventType: next.eventType,
          severity: next.severity,
          symbol: null,
          strategyId: null,
          title: next.title,
          detail: next.detail,
          metadataJson: JSON.stringify({ ...next.metadata, originalRecordedAt: next.recordedAt }),
          createdAt: new Date(next.recordedAt),
        },
      });
      pendingRecoveryAudits.shift();
      flushed += 1;
    } catch {
      break;
    }
  }
  return flushed;
}

export function clearPendingRecoveryAuditsForTests(): void {
  pendingRecoveryAudits.length = 0;
}

function validateAndParseAccountConfigRow(row: {
  startingCapital: number;
  maxDailyLoss: number;
  maxCumulativeLoss: number;
  autonomousEnabled: boolean;
  mode: string;
  emergencyStop: boolean;
  requiresReArm: boolean;
  revision: string;
  riskLimitsJson: string;
  circuitBreakerJson: string;
  lastReconciledAt: Date | null;
  updatedAt: Date;
}): { ok: true; config: PersistedAccountConfig } | { ok: false; reason: string } {
  if (!VALID_PERSISTED_MODES.has(row.mode as PersistedAutonomousMode)) {
    return { ok: false, reason: `Persisted mode "${String(row.mode)}" is invalid.` };
  }
  if (
    typeof row.emergencyStop !== "boolean" ||
    typeof row.autonomousEnabled !== "boolean" ||
    typeof row.requiresReArm !== "boolean"
  ) {
    return { ok: false, reason: "Persisted boolean safety flags are invalid." };
  }
  if (typeof row.revision !== "string" || !row.revision.trim()) {
    return { ok: false, reason: "Persisted configuration revision is missing or invalid." };
  }
  if (
    !Number.isFinite(row.startingCapital) ||
    !Number.isFinite(row.maxDailyLoss) ||
    !Number.isFinite(row.maxCumulativeLoss) ||
    row.startingCapital < 0 ||
    row.maxDailyLoss < 0 ||
    row.maxCumulativeLoss < 0
  ) {
    return { ok: false, reason: "Persisted capital or loss limit values are non-finite or negative." };
  }

  const allZero = row.startingCapital === 0 && row.maxDailyLoss === 0 && row.maxCumulativeLoss === 0;
  const allPositive =
    row.startingCapital >= 0.01 && row.maxDailyLoss >= 0.01 && row.maxCumulativeLoss >= 0.01;
  if (!allZero && !allPositive) {
    return { ok: false, reason: "Persisted account budget is partially configured or below minimum thresholds." };
  }
  if (
    allPositive &&
    (row.maxDailyLoss > row.maxCumulativeLoss || row.maxCumulativeLoss > row.startingCapital)
  ) {
    return { ok: false, reason: "Persisted loss limits violate ordering (daily <= cumulative <= starting capital)." };
  }

  let parsedRiskLimitsRaw: unknown;
  try {
    parsedRiskLimitsRaw = JSON.parse(row.riskLimitsJson);
  } catch {
    return { ok: false, reason: "Persisted riskLimitsJson is malformed JSON." };
  }
  if (!isPlainObject(parsedRiskLimitsRaw)) {
    return { ok: false, reason: "Persisted riskLimitsJson must be a JSON object." };
  }

  let parsedCircuitBreakerRaw: unknown;
  try {
    parsedCircuitBreakerRaw = JSON.parse(row.circuitBreakerJson);
  } catch {
    return { ok: false, reason: "Persisted circuitBreakerJson is malformed JSON." };
  }
  if (!isPlainObject(parsedCircuitBreakerRaw)) {
    return { ok: false, reason: "Persisted circuitBreakerJson must be a JSON object." };
  }
  const consecutiveLosses = Number(parsedCircuitBreakerRaw.consecutiveLosses ?? 0);
  if (!Number.isFinite(consecutiveLosses) || consecutiveLosses < 0) {
    return { ok: false, reason: "Persisted circuitBreakerJson consecutiveLosses is invalid." };
  }

  const riskLimits = validatePortfolioRiskLimits(parsedRiskLimitsRaw as Partial<PortfolioRiskLimits>);
  const circuitBreaker = {
    consecutiveLosses,
    trippedAt: typeof parsedCircuitBreakerRaw.trippedAt === "string" ? parsedCircuitBreakerRaw.trippedAt : null,
    reason: typeof parsedCircuitBreakerRaw.reason === "string" ? parsedCircuitBreakerRaw.reason : null,
  };

  return {
    ok: true,
    config: {
      budgetConfigured: allPositive,
      startingCapital: row.startingCapital,
      maxDailyLoss: row.maxDailyLoss,
      maxCumulativeLoss: row.maxCumulativeLoss,
      autonomousEnabled: row.autonomousEnabled,
      mode: row.mode as PersistedAutonomousMode,
      emergencyStop: row.emergencyStop,
      requiresReArm: row.requiresReArm,
      revision: row.revision,
      riskLimits,
      circuitBreaker,
      lastReconciledAt: row.lastReconciledAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    },
  };
}

export async function readPersistedAccountConfigWithDiagnostics(options?: {
  timeoutMs?: number;
}): Promise<AccountConfigLoadResult> {
  if (!process.env.DATABASE_URL) return { status: "NO_DATABASE" };
  const timeoutMs = Math.max(
    50,
    Math.min(30_000, Math.trunc(options?.timeoutMs ?? readIntEnv("RECOVERY_QUERY_TIMEOUT_MS", 5_000, 50, 30_000)))
  );
  const pgTimeoutStr = `${timeoutMs}ms`;
  try {
    const db = await withBoundedDbTimeout(getDb(), timeoutMs, "Database connection");
    // Enforce server-side PostgreSQL lock_timeout and statement_timeout so locked reads abort cleanly on the server.
    const row = await withBoundedDbTimeout(
      db.$transaction(
        async (tx) => {
          await tx.$queryRaw`
            SELECT
              set_config('lock_timeout', ${pgTimeoutStr}, true),
              set_config('statement_timeout', ${pgTimeoutStr}, true)
          `;
          return tx.autonomousAccountConfig.findUnique({ where: { id: ACCOUNT_CONFIG_ID } });
        },
        { maxWait: timeoutMs, timeout: timeoutMs + 300 }
      ),
      timeoutMs + 500,
      "Account configuration lookup"
    );
    if (!row) return { status: "NOT_FOUND" };

    const validated = validateAndParseAccountConfigRow(row);
    if (!validated.ok) {
      return {
        status: "ERROR",
        errorCode: "MALFORMED_CONFIG",
        message: validated.reason,
      };
    }
    return { status: "FOUND", config: validated.config };
  } catch (error) {
    const isTimeout = isDatabaseTimeoutError(error);
    return {
      status: "ERROR",
      errorCode: isTimeout ? "DB_TIMEOUT" : "DB_READ_FAILED",
      message: sanitizePersistenceErrorMessage(
        error,
        isTimeout
          ? "Account configuration query timed out."
          : "Could not read persisted autonomous account configuration."
      ),
    };
  }
}

export async function loadPersistedAccountConfig(options?: {
  timeoutMs?: number;
}): Promise<PersistedAccountConfig | null> {
  const result = await readPersistedAccountConfigWithDiagnostics(options);
  if (result.status === "NO_DATABASE" || result.status === "NOT_FOUND") return null;
  if (result.status === "ERROR") {
    throw new AccountConfigLoadError(result.errorCode, result.message);
  }
  return result.config;
}

export async function savePersistedAccountConfig(
  input: SaveAccountConfigInput
): Promise<PersistedAccountConfig | null> {
  if (!process.env.DATABASE_URL) return null;
  const dbTimeoutMs = Math.max(
    50,
    Math.min(30_000, Math.trunc(input.timeoutMs ?? readIntEnv("CONFIG_PERSIST_TIMEOUT_MS", 5_000, 50, 30_000)))
  );
  const pgTimeoutStr = `${dbTimeoutMs}ms`;
  const db = await withBoundedDbTimeout(getDb(), Math.max(dbTimeoutMs, 2_000), "Database connection");
  const now = new Date();
  const limits = validatePortfolioRiskLimits(input.riskLimits);
  const circuitBreaker = input.circuitBreaker ?? {
    consecutiveLosses: 0,
    trippedAt: null,
    reason: null,
  };
  const budgetConfigured = Boolean(
    input.budget &&
      input.budget.capital >= 0.01 &&
      input.budget.dailyLoss >= 0.01 &&
      input.budget.totalLoss >= 0.01
  );
  const startingCapital = budgetConfigured ? input.budget!.capital : 0;
  const maxDailyLoss = budgetConfigured ? input.budget!.dailyLoss : 0;
  const maxCumulativeLoss = budgetConfigured ? input.budget!.totalLoss : 0;
  const autonomousEnabled =
    budgetConfigured && input.mode === "automatic" && !input.emergencyStop && !input.requiresReArm;
  const riskLimitsJson = JSON.stringify(limits);
  const circuitBreakerJson = JSON.stringify(circuitBreaker);
  const lastReconciledAtProvided = input.lastReconciledAt !== undefined;
  const lastReconciledAtValue = input.lastReconciledAt ?? null;

  await withBoundedDbTimeout(
    db.$transaction(
      async (tx) => {
        // Server-side lock_timeout and statement_timeout guarantee PostgreSQL itself
        // aborts and rolls back locked/stalled writes so abandoned writes can NEVER commit later.
        await tx.$queryRaw`
          SELECT
            set_config('lock_timeout', ${pgTimeoutStr}, true),
            set_config('statement_timeout', ${pgTimeoutStr}, true)
        `;

        if (input.expectedRevision === null) {
          // Expect brand-new row: fail if another writer (e.g. Emergency Stop) created the row first.
          const inserted = await tx.$queryRaw<Array<{ id: string }>>`
            INSERT INTO "AutonomousAccountConfig" (
              "id", "startingCapital", "maxDailyLoss", "maxCumulativeLoss",
              "autonomousEnabled", "mode", "emergencyStop", "requiresReArm",
              "revision", "riskLimitsJson", "circuitBreakerJson", "lastReconciledAt", "updatedAt"
            ) VALUES (
              ${ACCOUNT_CONFIG_ID}, ${startingCapital}, ${maxDailyLoss}, ${maxCumulativeLoss},
              ${autonomousEnabled}, ${input.mode}, ${input.emergencyStop}, ${input.requiresReArm},
              ${input.revision}, ${riskLimitsJson}, ${circuitBreakerJson}, ${lastReconciledAtValue}, ${now}
            )
            ON CONFLICT ("id") DO NOTHING
            RETURNING "id"
          `;
          if (inserted.length !== 1) {
            throw new StaleRevisionConflictError(
              "Persisted account configuration was created concurrently by a newer decision."
            );
          }
          return;
        }

        if (typeof input.expectedRevision === "string") {
          // Durable revision-based optimistic concurrency control (CAS) at the PostgreSQL row level.
          let updatedRows: Array<{ id: string }>;
          if (input.forbidClearEmergencyStop) {
            updatedRows = lastReconciledAtProvided
              ? await tx.$queryRaw<Array<{ id: string }>>`
                  UPDATE "AutonomousAccountConfig"
                  SET
                    "startingCapital" = ${startingCapital},
                    "maxDailyLoss" = ${maxDailyLoss},
                    "maxCumulativeLoss" = ${maxCumulativeLoss},
                    "autonomousEnabled" = ${autonomousEnabled},
                    "mode" = ${input.mode},
                    "emergencyStop" = ${input.emergencyStop},
                    "requiresReArm" = ${input.requiresReArm},
                    "revision" = ${input.revision},
                    "riskLimitsJson" = ${riskLimitsJson},
                    "circuitBreakerJson" = ${circuitBreakerJson},
                    "lastReconciledAt" = ${lastReconciledAtValue},
                    "updatedAt" = ${now}
                  WHERE "id" = ${ACCOUNT_CONFIG_ID}
                    AND "revision" = ${input.expectedRevision}
                    AND "emergencyStop" = false
                  RETURNING "id"
                `
              : await tx.$queryRaw<Array<{ id: string }>>`
                  UPDATE "AutonomousAccountConfig"
                  SET
                    "startingCapital" = ${startingCapital},
                    "maxDailyLoss" = ${maxDailyLoss},
                    "maxCumulativeLoss" = ${maxCumulativeLoss},
                    "autonomousEnabled" = ${autonomousEnabled},
                    "mode" = ${input.mode},
                    "emergencyStop" = ${input.emergencyStop},
                    "requiresReArm" = ${input.requiresReArm},
                    "revision" = ${input.revision},
                    "riskLimitsJson" = ${riskLimitsJson},
                    "circuitBreakerJson" = ${circuitBreakerJson},
                    "updatedAt" = ${now}
                  WHERE "id" = ${ACCOUNT_CONFIG_ID}
                    AND "revision" = ${input.expectedRevision}
                    AND "emergencyStop" = false
                  RETURNING "id"
                `;
          } else {
            updatedRows = lastReconciledAtProvided
              ? await tx.$queryRaw<Array<{ id: string }>>`
                  UPDATE "AutonomousAccountConfig"
                  SET
                    "startingCapital" = ${startingCapital},
                    "maxDailyLoss" = ${maxDailyLoss},
                    "maxCumulativeLoss" = ${maxCumulativeLoss},
                    "autonomousEnabled" = ${autonomousEnabled},
                    "mode" = ${input.mode},
                    "emergencyStop" = ${input.emergencyStop},
                    "requiresReArm" = ${input.requiresReArm},
                    "revision" = ${input.revision},
                    "riskLimitsJson" = ${riskLimitsJson},
                    "circuitBreakerJson" = ${circuitBreakerJson},
                    "lastReconciledAt" = ${lastReconciledAtValue},
                    "updatedAt" = ${now}
                  WHERE "id" = ${ACCOUNT_CONFIG_ID}
                    AND "revision" = ${input.expectedRevision}
                  RETURNING "id"
                `
              : await tx.$queryRaw<Array<{ id: string }>>`
                  UPDATE "AutonomousAccountConfig"
                  SET
                    "startingCapital" = ${startingCapital},
                    "maxDailyLoss" = ${maxDailyLoss},
                    "maxCumulativeLoss" = ${maxCumulativeLoss},
                    "autonomousEnabled" = ${autonomousEnabled},
                    "mode" = ${input.mode},
                    "emergencyStop" = ${input.emergencyStop},
                    "requiresReArm" = ${input.requiresReArm},
                    "revision" = ${input.revision},
                    "riskLimitsJson" = ${riskLimitsJson},
                    "circuitBreakerJson" = ${circuitBreakerJson},
                    "updatedAt" = ${now}
                  WHERE "id" = ${ACCOUNT_CONFIG_ID}
                    AND "revision" = ${input.expectedRevision}
                  RETURNING "id"
                `;
          }
          if (updatedRows.length !== 1) {
            throw new StaleRevisionConflictError(
              "Persisted account configuration changed concurrently (stale revision or active Emergency Stop)."
            );
          }
          return;
        }

        // Unconditional high-priority write (Emergency Stop or direct test setup), still bounded by server lock/statement timeout.
        if (lastReconciledAtProvided) {
          await tx.$executeRaw`
            INSERT INTO "AutonomousAccountConfig" (
              "id", "startingCapital", "maxDailyLoss", "maxCumulativeLoss",
              "autonomousEnabled", "mode", "emergencyStop", "requiresReArm",
              "revision", "riskLimitsJson", "circuitBreakerJson", "lastReconciledAt", "updatedAt"
            ) VALUES (
              ${ACCOUNT_CONFIG_ID}, ${startingCapital}, ${maxDailyLoss}, ${maxCumulativeLoss},
              ${autonomousEnabled}, ${input.mode}, ${input.emergencyStop}, ${input.requiresReArm},
              ${input.revision}, ${riskLimitsJson}, ${circuitBreakerJson}, ${lastReconciledAtValue}, ${now}
            )
            ON CONFLICT ("id") DO UPDATE SET
              "startingCapital" = EXCLUDED."startingCapital",
              "maxDailyLoss" = EXCLUDED."maxDailyLoss",
              "maxCumulativeLoss" = EXCLUDED."maxCumulativeLoss",
              "autonomousEnabled" = EXCLUDED."autonomousEnabled",
              "mode" = EXCLUDED."mode",
              "emergencyStop" = EXCLUDED."emergencyStop",
              "requiresReArm" = EXCLUDED."requiresReArm",
              "revision" = EXCLUDED."revision",
              "riskLimitsJson" = EXCLUDED."riskLimitsJson",
              "circuitBreakerJson" = EXCLUDED."circuitBreakerJson",
              "lastReconciledAt" = EXCLUDED."lastReconciledAt",
              "updatedAt" = EXCLUDED."updatedAt"
          `;
        } else {
          await tx.$executeRaw`
            INSERT INTO "AutonomousAccountConfig" (
              "id", "startingCapital", "maxDailyLoss", "maxCumulativeLoss",
              "autonomousEnabled", "mode", "emergencyStop", "requiresReArm",
              "revision", "riskLimitsJson", "circuitBreakerJson", "lastReconciledAt", "updatedAt"
            ) VALUES (
              ${ACCOUNT_CONFIG_ID}, ${startingCapital}, ${maxDailyLoss}, ${maxCumulativeLoss},
              ${autonomousEnabled}, ${input.mode}, ${input.emergencyStop}, ${input.requiresReArm},
              ${input.revision}, ${riskLimitsJson}, ${circuitBreakerJson}, NULL, ${now}
            )
            ON CONFLICT ("id") DO UPDATE SET
              "startingCapital" = EXCLUDED."startingCapital",
              "maxDailyLoss" = EXCLUDED."maxDailyLoss",
              "maxCumulativeLoss" = EXCLUDED."maxCumulativeLoss",
              "autonomousEnabled" = EXCLUDED."autonomousEnabled",
              "mode" = EXCLUDED."mode",
              "emergencyStop" = EXCLUDED."emergencyStop",
              "requiresReArm" = EXCLUDED."requiresReArm",
              "revision" = EXCLUDED."revision",
              "riskLimitsJson" = EXCLUDED."riskLimitsJson",
              "circuitBreakerJson" = EXCLUDED."circuitBreakerJson",
              "updatedAt" = EXCLUDED."updatedAt"
          `;
        }
      },
      { maxWait: dbTimeoutMs, timeout: dbTimeoutMs + 300 }
    ),
    dbTimeoutMs + 500,
    "Persist autonomous account configuration"
  );

  return {
    budgetConfigured,
    startingCapital,
    maxDailyLoss,
    maxCumulativeLoss,
    autonomousEnabled,
    mode: input.mode,
    emergencyStop: input.emergencyStop,
    requiresReArm: input.requiresReArm,
    revision: input.revision,
    riskLimits: limits,
    circuitBreaker,
    lastReconciledAt: input.lastReconciledAt?.toISOString() ?? null,
    updatedAt: now.toISOString(),
  };
}

/**
 * Ensures any legacy closed trades in TradeLifecycleEntry (from before Phase 2)
 * are durably recorded in TradeIntelligenceRecord with skipDuplicates=true so
 * deleting display ledger rows can never erase historical losses or cooldowns.
 */
export async function backfillLegacyClosedLedgerToIntelligence(): Promise<number> {
  if (!process.env.DATABASE_URL) return 0;
  const db = await getDb();
  const ledgerRows = await db.tradeLifecycleEntry.findMany({
    where: { kind: "LEDGER" },
    select: { id: true, payloadJson: true },
  });
  let backfilled = 0;
  for (const row of ledgerRows) {
    if (row.id.startsWith("proof-")) continue;
    const parsed = safeParseJsonPayload<LedgerEntry>("TradeLifecycleEntry", row.id, row.payloadJson, "LEDGER");
    if (!parsed || parsed.recordType !== "Closed Trade" || parsed.proofKind) continue;
    await recordTradeExitIntelligence(parsed);
    backfilled += 1;
  }
  return backfilled;
}

/**
 * Executed on API startup / scheduler init:
 * - Backfills any legacy closed ledger rows into immutable TradeIntelligenceRecord.
 * - Restores persisted account config (starting capital, daily/cumulative loss limits, risk settings).
 * - Preserves Emergency Stop state across restarts even when no account budget was saved.
 * - Never silently restarts autonomous entries: if mode was "automatic", disarms to "review" with requiresReArm=true.
 * - Reconciles open paper positions & reconstructs authoritative balances.
 * - Records an immutable equity snapshot and RESTART_RECOVERED learning activity event.
 */
export async function recoverAutonomousStateOnStartup(
  options?: StartupRecoveryOptions
): Promise<RestartRecoveryResult> {
  const warnings: string[] = [];
  const maxAttempts = Math.max(
    1,
    options?.maxAttempts ?? readIntEnv("RECOVERY_MAX_ATTEMPTS", 3, 1, 10)
  );
  const baseDelayMs = Math.max(
    0,
    options?.baseDelayMs ?? readIntEnv("RECOVERY_RETRY_BASE_DELAY_MS", 150, 0, 5_000)
  );
  const timeoutMs = options?.timeoutMs ?? readIntEnv("RECOVERY_QUERY_TIMEOUT_MS", 5_000, 50, 30_000);

  await backfillLegacyClosedLedgerToIntelligence().catch((error) => {
    warnings.push(
      `Legacy ledger backfill warning: ${sanitizePersistenceErrorMessage(error, "unknown error")}`
    );
  });

  let attempts = 0;
  let loadResult: AccountConfigLoadResult = { status: "NO_DATABASE" };

  while (attempts < maxAttempts) {
    if (options?.isCancelled?.()) {
      return {
        failed: false,
        failureCode: null,
        failureReason: null,
        attempts,
        restoredConfig: null,
        reconciledOpenPositions: 0,
        portfolioSnapshot: null,
        requiresReArm: true,
        emergencyStopPreserved: true,
        warnings,
      };
    }
    attempts += 1;
    loadResult = await readPersistedAccountConfigWithDiagnostics({ timeoutMs });
    if (loadResult.status !== "ERROR") break;
    // Malformed persisted configuration cannot self-heal via immediate retries.
    if (loadResult.errorCode === "MALFORMED_CONFIG" || attempts >= maxAttempts) break;
    const delayMs = baseDelayMs * 2 ** (attempts - 1);
    if (delayMs > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
  }

  if (options?.isCancelled?.()) {
    return {
      failed: false,
      failureCode: null,
      failureReason: null,
      attempts,
      restoredConfig: null,
      reconciledOpenPositions: 0,
      portfolioSnapshot: null,
      requiresReArm: true,
      emergencyStopPreserved: true,
      warnings,
    };
  }

  if (loadResult.status === "ERROR") {
    const failureReason = loadResult.message;
    logger.error("automation.recovery_failed", {
      failureCode: loadResult.errorCode,
      attempts,
      message: failureReason,
    });
    const auditPayload: PendingAuditEntry = {
      eventType: "RECOVERY_FAILED",
      severity: "CRITICAL",
      title: "Startup safety recovery failed — automation halted fail-closed",
      detail: `Failed to verify persisted account safety settings after ${attempts} attempt(s) (${loadResult.errorCode}): ${failureReason}. Emergency Stop enforced until recovery succeeds and user explicitly re-arms.`,
      metadata: {
        failureCode: loadResult.errorCode,
        attempts,
        warnings,
      },
      recordedAt: new Date().toISOString(),
    };
    enqueuePendingRecoveryAudit(auditPayload);
    await flushPendingRecoveryAudits().catch(() => undefined);

    return {
      failed: true,
      failureCode: loadResult.errorCode,
      failureReason,
      attempts,
      restoredConfig: null,
      reconciledOpenPositions: 0,
      portfolioSnapshot: null,
      requiresReArm: true,
      emergencyStopPreserved: true,
      warnings,
    };
  }

  if (loadResult.status === "NO_DATABASE" || loadResult.status === "NOT_FOUND") {
    if (options?.forceEmergencyStop && loadResult.status === "NOT_FOUND") {
      // Latched Emergency Stop exists even though no DB row existed yet -> persist stopped row now!
      const stopRevision = options.forcedEmergencyStopRevision ?? randomUUID();
      const now = new Date();
      try {
        const updated = await savePersistedAccountConfig({
          budget: options.forcedEmergencyStopBudget ?? null,
          mode: "stopped",
          emergencyStop: true,
          requiresReArm: true,
          revision: stopRevision,
          lastReconciledAt: now,
          timeoutMs,
        });
        await flushPendingRecoveryAudits().catch(() => 0);
        return {
          failed: false,
          failureCode: null,
          failureReason: null,
          attempts,
          restoredConfig: updated,
          reconciledOpenPositions: 0,
          portfolioSnapshot: null,
          requiresReArm: true,
          emergencyStopPreserved: true,
          warnings,
        };
      } catch (error) {
        const failureReason = sanitizePersistenceErrorMessage(
          error,
          "Failed to persist latched Emergency Stop during recovery."
        );
        return {
          failed: true,
          failureCode: isDatabaseTimeoutError(error) ? "DB_TIMEOUT" : "DB_WRITE_FAILED",
          failureReason,
          attempts,
          restoredConfig: null,
          reconciledOpenPositions: 0,
          portfolioSnapshot: null,
          requiresReArm: true,
          emergencyStopPreserved: true,
          warnings,
        };
      }
    }
    const flushed = await flushPendingRecoveryAudits().catch(() => 0);
    if (options?.requireReArmAfterOutage && loadResult.status === "NOT_FOUND") {
      await recordOptimizationActivity({
        eventType: "RECOVERY_RESTORED",
        severity: "WARN",
        title: "Storage recovered — explicit re-arm required",
        detail: `Account storage became readable after a prior recovery failure (flushed ${flushed} queued audit event(s)). No prior account row existed; explicit configuration and re-arm required before automatic trading.`,
        metadata: { flushedAudits: flushed, attempts },
      });
    }
    return {
      failed: false,
      failureCode: null,
      failureReason: null,
      attempts,
      restoredConfig: null,
      reconciledOpenPositions: 0,
      portfolioSnapshot: null,
      requiresReArm: Boolean(options?.requireReArmAfterOutage || options?.forceEmergencyStop),
      emergencyStopPreserved: Boolean(options?.forceEmergencyStop),
      warnings,
    };
  }

  const config = loadResult.config;
  const budget: Budget | null = config.budgetConfigured
    ? {
        capital: config.startingCapital,
        dailyLoss: config.maxDailyLoss,
        totalLoss: config.maxCumulativeLoss,
      }
    : (options?.forcedEmergencyStopBudget ?? null);

  let portfolioSnapshot: PortfolioRiskSnapshot | null = null;
  let openPositionCount = 0;
  try {
    const db = await withBoundedDbTimeout(getDb(), timeoutMs, "Portfolio reconciliation DB connection");
    if (budget) {
      portfolioSnapshot = await withBoundedDbTimeout(
        loadTamperProofPortfolioRisk(db, budget, config.riskLimits),
        timeoutMs,
        "Portfolio reconciliation"
      );
      openPositionCount = portfolioSnapshot.openPositionCount;
    } else {
      openPositionCount = await withBoundedDbTimeout(
        db.tradeLifecycleEntry.count({
          where: { kind: "PAPER_TRADE", status: { in: ["Triggered", "Closing"] } },
        }),
        timeoutMs,
        "Open paper position count"
      );
    }
  } catch (error) {
    warnings.push(
      `Portfolio reconciliation warning on startup: ${sanitizePersistenceErrorMessage(error, "unknown error")}`
    );
  }

  if (options?.isCancelled?.()) {
    return {
      failed: false,
      failureCode: null,
      failureReason: null,
      attempts,
      restoredConfig: null,
      reconciledOpenPositions: openPositionCount,
      portfolioSnapshot,
      requiresReArm: true,
      emergencyStopPreserved: true,
      warnings,
    };
  }

  const wasAutomatic = config.mode === "automatic" || config.autonomousEnabled;
  const emergencyStopPreserved =
    Boolean(options?.forceEmergencyStop) || config.emergencyStop || config.mode === "stopped";
  const nextMode: PersistedAutonomousMode = emergencyStopPreserved ? "stopped" : "review";
  const requiresReArm =
    emergencyStopPreserved ||
    Boolean(options?.requireReArmAfterOutage) ||
    ((wasAutomatic || config.requiresReArm) && Boolean(budget));
  const nextRevision =
    options?.forceEmergencyStop && options.forcedEmergencyStopRevision
      ? options.forcedEmergencyStopRevision
      : randomUUID();
  const now = new Date();

  let updated: PersistedAccountConfig | null = null;
  try {
    updated = await savePersistedAccountConfig({
      budget,
      mode: nextMode,
      emergencyStop: emergencyStopPreserved,
      requiresReArm,
      revision: nextRevision,
      // When NOT forcing Emergency Stop, fence on the exact revision we read AND forbid clearing a newer Emergency Stop!
      expectedRevision: options?.forceEmergencyStop ? undefined : config.revision,
      forbidClearEmergencyStop: !emergencyStopPreserved,
      timeoutMs,
      riskLimits: config.riskLimits,
      circuitBreaker: portfolioSnapshot
        ? {
            consecutiveLosses: portfolioSnapshot.consecutiveLosses,
            trippedAt: portfolioSnapshot.circuitBreakerTripped ? now.toISOString() : null,
            reason: portfolioSnapshot.circuitBreakerReasons[0] ?? null,
          }
        : config.circuitBreaker,
      lastReconciledAt: now,
    });
  } catch (error) {
    if (error instanceof StaleRevisionConflictError && options?.isCancelled?.()) {
      return {
        failed: false,
        failureCode: null,
        failureReason: null,
        attempts,
        restoredConfig: null,
        reconciledOpenPositions: openPositionCount,
        portfolioSnapshot,
        requiresReArm: true,
        emergencyStopPreserved: true,
        warnings,
      };
    }
    const failureReason = sanitizePersistenceErrorMessage(
      error,
      "Failed to persist recovered startup safety state."
    );
    const failureCode: AccountConfigErrorCode = isDatabaseTimeoutError(error)
      ? "DB_TIMEOUT"
      : "DB_WRITE_FAILED";
    logger.error("automation.recovery_write_failed", {
      failureCode,
      attempts,
      message: failureReason,
    });
    enqueuePendingRecoveryAudit({
      eventType: "RECOVERY_FAILED",
      severity: "CRITICAL",
      title: "Startup recovery write failed — automation halted fail-closed",
      detail: `Read persisted config but failed to persist reconciled startup state: ${failureReason}.`,
      metadata: { failureCode, attempts },
      recordedAt: now.toISOString(),
    });
    return {
      failed: true,
      failureCode,
      failureReason,
      attempts,
      restoredConfig: null,
      reconciledOpenPositions: openPositionCount,
      portfolioSnapshot,
      requiresReArm: true,
      emergencyStopPreserved: true,
      warnings,
    };
  }

  const flushedAudits = await flushPendingRecoveryAudits().catch(() => 0);

  if (portfolioSnapshot) {
    await recordPortfolioEquitySnapshot(portfolioSnapshot);
  }

  await recordOptimizationActivity({
    eventType: options?.requireReArmAfterOutage ? "RECOVERY_RESTORED" : "RESTART_RECOVERED",
    severity: emergencyStopPreserved || options?.requireReArmAfterOutage ? "WARN" : "INFO",
    title: emergencyStopPreserved
      ? "Restart recovered — Emergency Stop preserved"
      : requiresReArm
        ? "Restart recovered — explicit re-arm required"
        : "Restart recovered — paper monitoring ready",
    detail:
      (budget
        ? `Restored capital $${budget.capital.toFixed(2)}, daily loss limit $${budget.dailyLoss.toFixed(2)}, cumulative loss limit $${budget.totalLoss.toFixed(2)}. `
        : "No account budget configured yet. ") +
      `Reconciled ${openPositionCount} open paper position(s). ` +
      (emergencyStopPreserved
        ? "Emergency stop remains active."
        : requiresReArm
          ? "Automatic entries disarmed after restart; confirm to re-arm."
          : "Protective monitoring active."),
    metadata: {
      reconciledOpenPositions: openPositionCount,
      budgetConfigured: Boolean(budget),
      requiresReArm,
      emergencyStopPreserved,
      flushedAudits,
      attempts,
      warnings,
    },
  });

  return {
    failed: false,
    failureCode: null,
    failureReason: null,
    attempts,
    restoredConfig: updated,
    reconciledOpenPositions: openPositionCount,
    portfolioSnapshot,
    requiresReArm,
    emergencyStopPreserved,
    warnings,
  };
}

export async function recordOptimizationActivity(input: {
  eventType: ActivityEventType;
  severity?: "INFO" | "WARN" | "CRITICAL";
  symbol?: string | null;
  strategyId?: string | null;
  title: string;
  detail: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  try {
    const db = await getDb();
    await db.optimizationActivityEvent.create({
      data: {
        id: randomUUID(),
        eventType: input.eventType,
        severity: input.severity ?? "INFO",
        symbol: input.symbol ? input.symbol.toUpperCase() : null,
        strategyId: input.strategyId ?? null,
        title: input.title,
        detail: input.detail,
        metadataJson: JSON.stringify(input.metadata ?? {}),
        createdAt: new Date(),
      },
    });
  } catch {
    // Best-effort audit logging
  }
}

export async function listOptimizationActivity(limit = 50) {
  if (!process.env.DATABASE_URL) return [];
  const db = await getDb();
  const rows = await db.optimizationActivityEvent.findMany({
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(limit, 1), 200),
  });
  return rows.map((r) => {
    let metadata: Record<string, unknown> = {};
    try {
      metadata = JSON.parse(r.metadataJson) as Record<string, unknown>;
    } catch {
      metadata = {};
    }
    return {
      id: r.id,
      eventType: r.eventType as ActivityEventType,
      severity: r.severity as "INFO" | "WARN" | "CRITICAL",
      symbol: r.symbol,
      strategyId: r.strategyId,
      title: r.title,
      detail: r.detail,
      metadata,
      createdAt: r.createdAt.toISOString(),
    };
  });
}

export async function recordDecisionAudit(input: {
  cycleId?: string | null;
  tradeId?: string | null;
  symbol: string;
  assetClass?: string | null;
  strategyId?: string | null;
  strategyVersion?: string | null;
  marketRegime?: string | null;
  dataFreshnessMs?: number | null;
  strategyScore?: number | null;
  gatekeeperResult?: "APPROVED" | "REJECTED" | "SKIPPED" | null;
  decisionOutcome: DecisionOutcome;
  explanation: string;
  executionResult?: string | null;
  failureReason?: string | null;
  riskBudgetBefore?: Record<string, unknown> | null;
  riskBudgetAfter?: Record<string, unknown> | null;
  details?: Record<string, unknown>;
}): Promise<string> {
  const id = randomUUID();
  if (!process.env.DATABASE_URL) return id;
  try {
    const db = await getDb();
    await db.autonomousDecisionAudit.create({
      data: {
        id,
        requestId: getRequestId() ?? null,
        cycleId: input.cycleId ?? null,
        tradeId: input.tradeId ?? null,
        symbol: input.symbol.toUpperCase(),
        assetClass: input.assetClass ?? null,
        strategyId: input.strategyId ?? null,
        strategyVersion: input.strategyVersion ?? null,
        marketRegime: input.marketRegime ?? null,
        dataFreshnessMs:
          typeof input.dataFreshnessMs === "number" && Number.isFinite(input.dataFreshnessMs)
            ? input.dataFreshnessMs
            : null,
        strategyScore:
          typeof input.strategyScore === "number" && Number.isFinite(input.strategyScore)
            ? input.strategyScore
            : null,
        gatekeeperResult: input.gatekeeperResult ?? null,
        decisionOutcome: input.decisionOutcome,
        explanation: input.explanation,
        executionResult: input.executionResult ?? null,
        failureReason: input.failureReason ?? null,
        riskBudgetBeforeJson: input.riskBudgetBefore ? JSON.stringify(input.riskBudgetBefore) : null,
        riskBudgetAfterJson: input.riskBudgetAfter ? JSON.stringify(input.riskBudgetAfter) : null,
        detailsJson: JSON.stringify(input.details ?? {}),
        createdAt: new Date(),
      },
    });
  } catch {
    // Best-effort audit persistence
  }
  return id;
}

export async function listDecisionAudits(options?: {
  symbol?: string;
  tradeId?: string;
  cycleId?: string;
  outcome?: DecisionOutcome;
  limit?: number;
}) {
  if (!process.env.DATABASE_URL) return [];
  const db = await getDb();
  const rows = await db.autonomousDecisionAudit.findMany({
    where: {
      ...(options?.symbol ? { symbol: options.symbol.toUpperCase() } : {}),
      ...(options?.tradeId ? { tradeId: options.tradeId } : {}),
      ...(options?.cycleId ? { cycleId: options.cycleId } : {}),
      ...(options?.outcome ? { decisionOutcome: options.outcome } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(options?.limit ?? 50, 1), 250),
  });

  return rows.map((r) => {
    const parseJson = (raw: string | null) => {
      if (!raw) return null;
      try {
        return JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return null;
      }
    };
    return {
      id: r.id,
      requestId: r.requestId,
      cycleId: r.cycleId,
      tradeId: r.tradeId,
      symbol: r.symbol,
      assetClass: r.assetClass,
      strategyId: r.strategyId,
      strategyVersion: r.strategyVersion,
      marketRegime: r.marketRegime,
      dataFreshnessMs: r.dataFreshnessMs,
      strategyScore: r.strategyScore,
      gatekeeperResult: r.gatekeeperResult,
      decisionOutcome: r.decisionOutcome as DecisionOutcome,
      explanation: r.explanation,
      executionResult: r.executionResult,
      failureReason: r.failureReason,
      riskBudgetBefore: parseJson(r.riskBudgetBeforeJson),
      riskBudgetAfter: parseJson(r.riskBudgetAfterJson),
      details: parseJson(r.detailsJson) ?? {},
      createdAt: r.createdAt.toISOString(),
    };
  });
}

export async function recordPortfolioEquitySnapshot(snapshot: PortfolioRiskSnapshot): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  try {
    const db = await getDb();
    await db.portfolioEquitySnapshot.create({
      data: {
        id: randomUUID(),
        timestamp: new Date(),
        startingCapital: snapshot.startingCapital,
        equity: snapshot.currentEquity,
        availableCapital: snapshot.availableCapital,
        reservedCapital: snapshot.reservedCapital,
        reservedRisk: snapshot.reservedRisk,
        realizedPnl: snapshot.realizedPnl,
        unrealizedPnl: snapshot.unrealizedPnl,
        drawdown: snapshot.currentDrawdown,
        drawdownPct: snapshot.currentDrawdownPct,
        openPositions: snapshot.openPositionCount,
        dailyLossUsed: snapshot.dailyLossUsed,
        cumulativeLossUsed: snapshot.cumulativeLossUsed,
      },
    });
  } catch {
    // Best-effort snapshot
  }
}

export async function listPortfolioEquitySnapshots(limit = 200) {
  if (!process.env.DATABASE_URL) return [];
  const db = await getDb();
  const rows = await db.portfolioEquitySnapshot.findMany({
    orderBy: { timestamp: "asc" },
    take: Math.min(Math.max(limit, 1), 500),
  });
  return rows.map((r) => ({
    id: r.id,
    timestamp: r.timestamp.toISOString(),
    startingCapital: r.startingCapital,
    equity: r.equity,
    availableCapital: r.availableCapital,
    reservedCapital: r.reservedCapital,
    reservedRisk: r.reservedRisk,
    realizedPnl: r.realizedPnl,
    unrealizedPnl: r.unrealizedPnl,
    drawdown: r.drawdown,
    drawdownPct: r.drawdownPct,
    openPositions: r.openPositions,
    dailyLossUsed: r.dailyLossUsed,
    cumulativeLossUsed: r.cumulativeLossUsed,
  }));
}

/**
 * Records an isolated shadow trade for a SUSPENDED strategy so it continues
 * gathering recovery evidence without opening account-level positions.
 */
export async function openShadowTradeEvaluation(input: {
  strategyId: StrategyId;
  symbol: string;
  assetClass: "stock" | "crypto";
  direction: "LONG" | "SHORT";
  marketRegime: MarketRegime;
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  metadata?: Record<string, unknown>;
}): Promise<string | null> {
  if (!process.env.DATABASE_URL) return null;
  const db = await getDb();
  // Avoid duplicate open shadow trades for the same strategy+symbol
  const existing = await db.shadowTradeEvaluation.findFirst({
    where: {
      strategyId: input.strategyId,
      symbol: input.symbol.toUpperCase(),
      status: "OPEN",
    },
  });
  if (existing) return existing.id;

  const id = randomUUID();
  await db.shadowTradeEvaluation.create({
    data: {
      id,
      strategyId: input.strategyId,
      strategyVersion: STRATEGY_CATALOG[input.strategyId].version,
      symbol: input.symbol.toUpperCase(),
      assetClass: input.assetClass,
      direction: input.direction,
      marketRegime: input.marketRegime,
      entryPrice: input.entryPrice,
      stopLoss: input.stopLoss,
      takeProfit: input.takeProfit,
      currentPrice: input.entryPrice,
      status: "OPEN",
      openedAt: new Date(),
      metadataJson: JSON.stringify(input.metadata ?? {}),
    },
  });
  return id;
}

/**
 * Evaluates open shadow trades against a fresh market price and closes them
 * when stop loss or take profit is touched — strictly isolated from real/paper account equity.
 */
export async function updateShadowTradesForSymbol(symbol: string, currentPrice: number): Promise<number> {
  if (!process.env.DATABASE_URL || !Number.isFinite(currentPrice) || currentPrice <= 0) return 0;
  const db = await getDb();
  const openShadows = await db.shadowTradeEvaluation.findMany({
    where: { symbol: symbol.toUpperCase(), status: "OPEN" },
  });

  let closedCount = 0;
  for (const s of openShadows) {
    const isShort = s.direction === "SHORT";
    const hitStop = isShort ? currentPrice >= s.stopLoss : currentPrice <= s.stopLoss;
    const hitTarget = isShort ? currentPrice <= s.takeProfit : currentPrice >= s.takeProfit;

    if (!hitStop && !hitTarget) {
      await db.shadowTradeEvaluation.update({
        where: { id: s.id },
        data: { currentPrice },
      });
      continue;
    }

    const exitPrice = hitStop ? s.stopLoss : s.takeProfit;
    const riskDist = Math.abs(s.entryPrice - s.stopLoss);
    const dirMult = isShort ? -1 : 1;
    const pnlPerUnit = (exitPrice - s.entryPrice) * dirMult;
    const realizedR = riskDist > 0 ? Number((pnlPerUnit / riskDist).toFixed(4)) : 0;
    const realizedPnlPct = s.entryPrice > 0 ? Number(((pnlPerUnit / s.entryPrice) * 100).toFixed(4)) : 0;
    const outcome = Math.abs(pnlPerUnit) <= 1e-6 ? "BREAKEVEN" : pnlPerUnit > 0 ? "WIN" : "LOSS";

    await db.shadowTradeEvaluation.update({
      where: { id: s.id },
      data: {
        currentPrice: exitPrice,
        exitPrice,
        status: "CLOSED",
        outcome,
        realizedRMultiple: realizedR,
        realizedPnlPct,
        closedAt: new Date(),
      },
    });
    closedCount += 1;

    await recordOptimizationActivity({
      eventType: "SHADOW_TRADE_EVALUATED",
      severity: "INFO",
      symbol: s.symbol,
      strategyId: s.strategyId,
      title: `Shadow trade closed (${outcome}) for ${STRATEGY_CATALOG[s.strategyId as StrategyId]?.name ?? s.strategyId}`,
      detail: `Isolated recovery shadow trade on ${s.symbol} closed at $${exitPrice.toFixed(2)} (${realizedR >= 0 ? "+" : ""}${realizedR.toFixed(2)}R). Account balance unaffected.`,
      metadata: { shadowId: s.id, realizedR, outcome },
    });
  }

  return closedCount;
}

/**
 * Re-evaluates all catalog strategies from durable forward-tested trade intelligence
 * and shadow recovery records, updates `StrategyProfile` rows, and logs activity events.
 */
export async function evaluateAndPersistAllStrategies(options?: {
  startingCapital?: number;
  targetRegime?: MarketRegime | null;
}): Promise<PersistedStrategyProfile[]> {
  const configResult = await readPersistedAccountConfigWithDiagnostics();
  const config = configResult.status === "FOUND" ? configResult.config : null;
  const startingCapital =
    options?.startingCapital ??
    (config?.budgetConfigured ? config.startingCapital : undefined) ??
    10_000;
  // Strictly separate autonomous paper trades from manual human paper trades for optimization scoring
  const records = process.env.DATABASE_URL
    ? await listTradeIntelligenceRecords({ origins: AUTONOMOUS_OPTIMIZATION_ORIGINS })
    : [];
  const report = buildPerformanceReport(records, {
    startingCapital,
    origins: AUTONOMOUS_OPTIMIZATION_ORIGINS,
  });

  const db = process.env.DATABASE_URL ? await getDb() : null;
  const existingProfiles = db ? await db.strategyProfile.findMany() : [];
  const profileMap = new Map(existingProfiles.map((p) => [p.strategyId, p]));

  const results: PersistedStrategyProfile[] = [];
  const now = new Date();

  for (const strategyId of STRATEGY_IDS) {
    const prev = profileMap.get(strategyId);
    const metrics = report.byStrategy[strategyId] ?? buildPerformanceReport([], { startingCapital }).overall;
    const regimeMetricsMap = report.byStrategyAndRegime[strategyId] ?? {};
    const targetRegimeMetrics = options?.targetRegime ? regimeMetricsMap[options.targetRegime] ?? null : null;

    // Load shadow trade recovery evidence for suspended/recovery strategies
    let shadowRecovery: ShadowRecoveryEvidence = {
      closedShadowTrades: 0,
      shadowWinRate: null,
      shadowExpectancyR: null,
      recoveryForwardTrades: 0,
      recoveryForwardExpectancyR: null,
    };

    if (db) {
      const since = prev?.suspendedAt ?? new Date(0);
      const closedShadows = await db.shadowTradeEvaluation.findMany({
        where: {
          strategyId,
          status: "CLOSED",
          ...(prev?.suspendedAt ? { closedAt: { gte: since } } : {}),
        },
      });
      if (closedShadows.length > 0) {
        const wins = closedShadows.filter((s) => s.outcome === "WIN").length;
        const rVals = closedShadows
          .map((s) => s.realizedRMultiple)
          .filter((r): r is number => typeof r === "number" && Number.isFinite(r));
        shadowRecovery.closedShadowTrades = closedShadows.length;
        shadowRecovery.shadowWinRate = Number(((wins / closedShadows.length) * 100).toFixed(1));
        shadowRecovery.shadowExpectancyR =
          rVals.length > 0 ? Number((rVals.reduce((a, b) => a + b, 0) / rVals.length).toFixed(3)) : null;
      }

      if (prev?.state === "RECOVERY" && prev.updatedAt) {
        const recTrades = records.filter(
          (r) =>
            r.strategyId === strategyId &&
            r.status === "CLOSED" &&
            r.exitTimestamp &&
            new Date(r.exitTimestamp).getTime() >= prev.updatedAt.getTime()
        );
        const rVals = recTrades
          .map((r) => r.realizedRMultiple)
          .filter((r): r is number => typeof r === "number" && Number.isFinite(r));
        shadowRecovery.recoveryForwardTrades = recTrades.length;
        shadowRecovery.recoveryForwardExpectancyR =
          rVals.length > 0 ? Number((rVals.reduce((a, b) => a + b, 0) / rVals.length).toFixed(3)) : null;
      }
    }

    const evaluation = evaluateStrategyState({
      strategyId,
      metrics,
      previousState: (prev?.state as StrategyState | undefined) ?? "INSUFFICIENT_DATA",
      previousPendingTargetState: (prev?.pendingTargetState as StrategyState | null | undefined) ?? null,
      previousConsecutiveCycles: prev?.consecutiveStateCycles ?? 0,
      regimeMetrics: targetRegimeMetrics,
      targetRegime: options?.targetRegime ?? null,
      shadowRecovery,
      config: DEFAULT_SCORING_CONFIG,
    });

    const regimeScores: PersistedStrategyProfile["regimeScores"] = {};
    for (const [regimeKey, rMetrics] of Object.entries(regimeMetricsMap)) {
      const regEval = evaluateStrategyState({
        strategyId,
        metrics: rMetrics,
        config: DEFAULT_SCORING_CONFIG,
      });
      regimeScores[regimeKey] = {
        score: regEval.score,
        sampleSize: rMetrics.sampleSize,
        winRate: rMetrics.winRate,
        expectancyR: rMetrics.expectancyR,
      };
    }

    const degradationReason =
      evaluation.degradationSignals.length > 0
        ? evaluation.degradationSignals.map((s) => s.detail).join(" | ")
        : null;
    const suspendedAt =
      evaluation.nextState === "SUSPENDED"
        ? prev?.suspendedAt ?? now
        : null;

    if (db) {
      await db.strategyProfile.upsert({
        where: { strategyId },
        create: {
          strategyId,
          strategyVersion: evaluation.strategyVersion,
          state: evaluation.nextState,
          score: evaluation.score,
          allocationMultiplier: evaluation.allocationMultiplier,
          sampleSize: metrics.sampleSize,
          consecutiveStateCycles: evaluation.consecutiveStateCycles,
          pendingTargetState: evaluation.pendingTargetState,
          scoreBreakdownJson: JSON.stringify(evaluation.breakdown),
          metricsJson: JSON.stringify(metrics),
          regimeScoresJson: JSON.stringify(regimeScores),
          recoveryStatsJson: JSON.stringify(shadowRecovery),
          degradationReason,
          suspendedAt,
          lastEvaluatedAt: now,
          updatedAt: now,
        },
        update: {
          strategyVersion: evaluation.strategyVersion,
          state: evaluation.nextState,
          score: evaluation.score,
          allocationMultiplier: evaluation.allocationMultiplier,
          sampleSize: metrics.sampleSize,
          consecutiveStateCycles: evaluation.consecutiveStateCycles,
          pendingTargetState: evaluation.pendingTargetState,
          scoreBreakdownJson: JSON.stringify(evaluation.breakdown),
          metricsJson: JSON.stringify(metrics),
          regimeScoresJson: JSON.stringify(regimeScores),
          recoveryStatsJson: JSON.stringify(shadowRecovery),
          degradationReason,
          suspendedAt,
          lastEvaluatedAt: now,
          updatedAt: now,
        },
      });

      if (evaluation.stateChanged) {
        const eventType: ActivityEventType =
          evaluation.nextState === "SUSPENDED"
            ? "STRATEGY_SUSPENDED"
            : evaluation.nextState === "PREFERRED" || (evaluation.previousState === "RECOVERY" && evaluation.nextState === "ACTIVE")
              ? evaluation.previousState === "RECOVERY"
                ? "STRATEGY_RESTORED"
                : "STRATEGY_PROMOTED"
              : evaluation.nextState === "RECOVERY"
                ? "STRATEGY_RESTORED"
                : evaluation.nextState === "REDUCED_PRIORITY"
                  ? "STRATEGY_DOWNGRADED"
                  : "STRATEGY_EVALUATED";

        await recordOptimizationActivity({
          eventType,
          severity: evaluation.nextState === "SUSPENDED" ? "WARN" : "INFO",
          strategyId,
          title: `${STRATEGY_CATALOG[strategyId].name}: ${evaluation.previousState} → ${evaluation.nextState}`,
          detail: evaluation.stateReason,
          metadata: {
            previousState: evaluation.previousState,
            nextState: evaluation.nextState,
            score: evaluation.score,
            allocationMultiplier: evaluation.allocationMultiplier,
            sampleSize: metrics.sampleSize,
          },
        });
      }
    }

    results.push({
      strategyId,
      strategyVersion: evaluation.strategyVersion,
      name: STRATEGY_CATALOG[strategyId].name,
      state: evaluation.nextState,
      score: evaluation.score,
      allocationMultiplier: evaluation.allocationMultiplier,
      sampleSize: metrics.sampleSize,
      consecutiveStateCycles: evaluation.consecutiveStateCycles,
      pendingTargetState: evaluation.pendingTargetState,
      scoreBreakdown: evaluation.breakdown,
      metrics,
      regimeScores,
      recoveryStats: shadowRecovery,
      degradationReason,
      suspendedAt: suspendedAt?.toISOString() ?? null,
      lastEvaluatedAt: now.toISOString(),
      updatedAt: now.toISOString(),
    });
  }

  return results;
}

export async function loadPersistedStrategyProfiles(): Promise<PersistedStrategyProfile[]> {
  if (!process.env.DATABASE_URL) {
    return evaluateAndPersistAllStrategies();
  }
  const db = await getDb();
  const rows = await db.strategyProfile.findMany({ orderBy: { score: "desc" } });
  if (rows.length < STRATEGY_IDS.length) {
    return evaluateAndPersistAllStrategies();
  }
  return rows.map((r) => ({
    strategyId: r.strategyId as StrategyId,
    strategyVersion: r.strategyVersion,
    name: STRATEGY_CATALOG[r.strategyId as StrategyId]?.name ?? r.strategyId,
    state: r.state as StrategyState,
    score: r.score,
    allocationMultiplier: r.allocationMultiplier,
    sampleSize: r.sampleSize,
    consecutiveStateCycles: r.consecutiveStateCycles,
    pendingTargetState: (r.pendingTargetState as StrategyState | null) ?? null,
    scoreBreakdown: JSON.parse(r.scoreBreakdownJson),
    metrics: JSON.parse(r.metricsJson),
    regimeScores: JSON.parse(r.regimeScoresJson),
    recoveryStats: JSON.parse(r.recoveryStatsJson),
    degradationReason: r.degradationReason,
    suspendedAt: r.suspendedAt?.toISOString() ?? null,
    lastEvaluatedAt: r.lastEvaluatedAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}
