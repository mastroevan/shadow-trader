import { randomUUID } from "node:crypto";
import { logger } from "../utils/logger";
import { research, researchInterval } from "./paperResearch";
import { validBudget, type Budget } from "./paperBudget";
import { runTriggerAutomation, waitForActiveAutomation, type AutomationRunResult } from "./automation";
import {
  DEFAULT_PORTFOLIO_RISK_LIMITS,
  validatePortfolioRiskLimits,
  type PortfolioRiskLimits,
} from "./intelligence/portfolioRisk";
import {
  clearEmergencyStopLatchSync,
  readEmergencyStopLatch,
  writeEmergencyStopLatchSync,
} from "./intelligence/emergencyStopLatch";
import {
  classifyPersistenceFailure,
  flushPendingRecoveryAudits,
  readPersistedAccountConfigWithDiagnostics,
  recordOptimizationActivity,
  recoverAutonomousStateOnStartup,
  sanitizePersistenceErrorMessage,
  savePersistedAccountConfig,
  type AccountConfigErrorCode,
  type PersistedAccountConfig,
  type RestartRecoveryResult,
  type StartupRecoveryOptions,
} from "./intelligence/persistenceRecovery";

type Mode = "review" | "automatic" | "stopped";

export type AutomationTransitionErrorCode =
  | "INVALID_BUDGET"
  | "ACCOUNT_BUDGET_REQUIRED"
  | "PAPER_ONLY_REQUIRED"
  | "STALE_REVISION"
  | "STALE_REVISION_CONFLICT"
  | "AUTOMATION_UNAVAILABLE_OR_CHANGED"
  | "RECOVERY_PENDING"
  | "RECOVERY_FAILED"
  | "RECONCILIATION_REQUIRED"
  | "CONFIG_PERSISTENCE_FAILED"
  | "EMERGENCY_STOP_PREEMPTED"
  | "EMERGENCY_STOP_ACTIVE"
  | "EMERGENCY_STOP_PERSISTENCE_PENDING";

export class AutomationPersistenceError extends Error {
  readonly code: AutomationTransitionErrorCode;
  readonly statusCode: number;
  constructor(code: AutomationTransitionErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = "AutomationPersistenceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

let mode: Mode = "review";
let revision: string = randomUUID();
let timer: NodeJS.Timeout | null = null;
let running: Promise<AutomationRunResult> | null = null;
let stopping = false;
let lastScan: { at: string; actions: number; errors: number; blocked: number } | null = null;

let budget: Budget | null = null;
let researching: Promise<void> | null = null;
let nextResearch = 0;
let report: Awaited<ReturnType<typeof research>> | null = null;

let emergencyStop = false;
let requiresReArm = false;
let reconciledAt: string | null = null;
let riskLimits: PortfolioRiskLimits = { ...DEFAULT_PORTFOLIO_RISK_LIMITS };
let recoveredStateApplied = false;
let activeRecoveries = 0;
let recoveryFailed = false;
let hadRecoveryFailure = false;
let recoveryFailureCode: AccountConfigErrorCode | null = null;
let recoveryError: string | null = null;
let recoveryAttempts = 0;
let schedulerStartRequested = false;

// Durable database revision tracking & reconciliation state
// undefined = not yet verified against DB, null = verified absent row, string = verified row revision
let lastConfirmedDbRevision: string | null | undefined = undefined;
let reconciliationRequired = false;
let reconciliationReason: string | null = null;

let emergencyStopPersistencePending = false;
let emergencyStopPersistenceError: string | null = null;
let emergencyStopLocalLatchActive = false;
let emergencyStopDurabilityError: string | null = null;
let emergencyStopRetryTimer: NodeJS.Timeout | null = null;
let emergencyStopRetryAttempts = 0;

// Monotonic epoch incremented synchronously whenever Emergency Stop fires so it
// ALWAYS preempts any concurrent/in-flight activation, config update, or recovery.
let safetyEpoch = 0;

// Serializes non-stop configuration & mode transitions to guarantee atomicity.
let transitionQueue: Promise<void> = Promise.resolve();

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function persistenceTimeoutMs(): number {
  return readIntEnv("CONFIG_PERSIST_TIMEOUT_MS", 5_000, 50, 30_000);
}

function emergencyStopPersistTimeoutMs(): number {
  return readIntEnv("EMERGENCY_STOP_PERSIST_TIMEOUT_MS", 2_000, 50, 15_000);
}

function emergencyStopRetryBaseMs(): number {
  return readIntEnv("EMERGENCY_STOP_RETRY_BASE_MS", 1_000, 20, 30_000);
}

function maxEmergencyStopRetries(): number {
  return readIntEnv("EMERGENCY_STOP_MAX_RETRIES", 5, 1, 20);
}

function clearEmergencyStopRetryTimer(): void {
  if (emergencyStopRetryTimer) {
    clearTimeout(emergencyStopRetryTimer);
    emergencyStopRetryTimer = null;
  }
}

function enqueueTransition<T>(task: () => Promise<T>): Promise<T> {
  const run = transitionQueue.then(task, task);
  transitionQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function isRecovering(): boolean {
  return activeRecoveries > 0;
}

function beginResearch() {
  if (
    !budget ||
    mode !== "automatic" ||
    emergencyStop ||
    requiresReArm ||
    isRecovering() ||
    recoveryFailed ||
    reconciliationRequired ||
    researching ||
    Date.now() < nextResearch
  ) {
    return;
  }
  const token = revision;
  const epoch = safetyEpoch;
  const active = () =>
    revision === token &&
    safetyEpoch === epoch &&
    automationStatus().available &&
    !emergencyStop &&
    !recoveryFailed &&
    !reconciliationRequired &&
    !isRecovering();
  nextResearch = Date.now() + researchInterval;
  researching = research(budget, active)
    .then((result) => {
      if (active()) report = result;
    })
    .catch(() => {
      if (active()) {
        report = {
          cycleId: randomUUID(),
          screened: 0,
          analyzed: 0,
          added: [],
          rejected: 0,
          shadowLogged: 0,
          shadowClosed: 0,
          errors: 1,
          limited: true,
          regimesObserved: {},
        };
      }
    })
    .finally(() => {
      researching = null;
    });
}

function intervalMs() {
  const value = Number(process.env.AUTOMATION_INTERVAL_MS);
  return Number.isInteger(value) && value >= 60_000 && value <= 2147483647 ? value : 900_000;
}

export function isPaperOnlyExecutionEnforced() {
  return [process.env.ALPACA_EXECUTION_MODE, process.env.COINBASE_EXECUTION_MODE].every(
    (value) => (value ?? "paper").trim().toLowerCase() === "paper"
  );
}

function paperOnly() {
  return isPaperOnlyExecutionEnforced();
}

export function automationStatus() {
  return {
    budget,
    researching: Boolean(researching),
    report,
    nextResearch,
    mode,
    revision,
    intervalMs: intervalMs(),
    running: Boolean(running),
    stopping,
    lastScan,
    available: Boolean(
      timer &&
        paperOnly() &&
        process.env.AUTOMATION_ENABLED === "true" &&
        !recoveryFailed &&
        !reconciliationRequired &&
        !isRecovering()
    ),
    emergencyStop,
    requiresReArm,
    reconciledAt,
    recovering: isRecovering(),
    recoveryFailed,
    recoveryFailureCode,
    recoveryError,
    recoveryAttempts,
    reconciliationRequired,
    reconciliationReason,
    emergencyStopPersistencePending,
    emergencyStopPersistenceError,
    emergencyStopLocalLatchActive,
    emergencyStopDurabilityError,
    riskLimits,
  };
}

export type AutomationStatus = ReturnType<typeof automationStatus>;

export type AutomationTransitionResult =
  | { ok: true; status: AutomationStatus; config?: PersistedAccountConfig | null }
  | {
      ok: false;
      error: AutomationTransitionErrorCode;
      statusCode: number;
      message: string;
      status: AutomationStatus;
    };

function startSchedulerTimerInternal() {
  if (
    process.env.AUTOMATION_ENABLED !== "true" ||
    timer ||
    !paperOnly() ||
    recoveryFailed ||
    reconciliationRequired ||
    isRecovering()
  ) {
    return;
  }
  timer = setInterval(() => {
    if (
      running ||
      stopping ||
      isRecovering() ||
      recoveryFailed ||
      reconciliationRequired ||
      mode === "stopped" ||
      emergencyStop
    ) {
      return;
    }
    void runPaperScan()?.catch(() => console.warn("Paper scan failed."));
  }, intervalMs());
  timer.unref();
  console.log(`Paper monitoring every ${intervalMs()}ms. Automatic entries off.`);
}

// A single API process owns this local scheduler. Restart always disarms automatic entries.
export function startAutomationScheduler() {
  schedulerStartRequested = true;
  if (recoveryFailed || isRecovering() || reconciliationRequired) {
    return;
  }
  if (process.env.AUTOMATION_ENABLED !== "true" || timer || !paperOnly()) return;
  // Preserve already-recovered persisted state (including Emergency Stop) if recoverAutomationScheduler ran first.
  if (!recoveredStateApplied) {
    mode = "review";
    emergencyStop = false;
    requiresReArm = false;
    revision = randomUUID();
  }
  startSchedulerTimerInternal();
}

/**
 * Forces the scheduler into a fail-closed Emergency Stop state if an unexpected
 * recovery exception occurs during startup.
 */
export function markRecoveryFailedFailClosed(reason: string, code: AccountConfigErrorCode = "DB_READ_FAILED") {
  safetyEpoch += 1;
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  mode = "stopped";
  emergencyStop = true;
  requiresReArm = true;
  recoveryFailed = true;
  hadRecoveryFailure = true;
  recoveryFailureCode = code;
  recoveryError = sanitizePersistenceErrorMessage(reason, "Persisted safety configuration could not be recovered.");
  recoveredStateApplied = true;
  revision = randomUUID();
}

/**
 * Restores persisted autonomous configuration, reconciles open paper positions,
 * enforces any active or locally latched Emergency Stop across outages, crashes,
 * and restarts, fails closed whenever persisted safety settings cannot be read
 * or validated, and enforces explicit re-arming before autonomous entries can resume.
 *
 * CRITICAL INVARIANT: Recovery can NEVER clear an active, pending, or locally
 * latched Emergency Stop, nor cancel pending Emergency Stop persistence retries.
 */
export async function recoverAutomationScheduler(
  options?: StartupRecoveryOptions
): Promise<RestartRecoveryResult> {
  // 1. Inspect durable local Emergency Stop latch BEFORE touching PostgreSQL.
  const localLatch = readEmergencyStopLatch();
  if (localLatch.status === "ERROR") {
    emergencyStopDurabilityError = localLatch.message;
    markRecoveryFailedFailClosed(localLatch.message, "MALFORMED_CONFIG");
    return {
      failed: true,
      failureCode: "MALFORMED_CONFIG",
      failureReason: localLatch.message,
      attempts: 1,
      restoredConfig: null,
      reconciledOpenPositions: 0,
      portfolioSnapshot: null,
      requiresReArm: true,
      emergencyStopPreserved: true,
      warnings: [],
    };
  }

  // If a durable local Emergency Stop latch exists from before a crash/shutdown/outage,
  // enforce it in memory immediately so no research/scan/activation can ever slip past.
  if (localLatch.status === "ACTIVE") {
    emergencyStopLocalLatchActive = true;
    if (!emergencyStop) {
      safetyEpoch += 1;
      mode = "stopped";
      emergencyStop = true;
      requiresReArm = true;
      emergencyStopPersistencePending = true;
      revision = localLatch.latch.revision;
      if (!budget && localLatch.latch.budget) {
        budget = { ...localLatch.latch.budget };
      }
      recoveredStateApplied = true;
    }
  }

  // A latched Emergency Stop is active if in-memory stop is active, persistence is pending,
  // or the durable local latch file is present (and NOT solely a prior non-stop recoveryFailure).
  const latchedStopActive =
    emergencyStopLocalLatchActive ||
    emergencyStopPersistencePending ||
    (emergencyStop && !recoveryFailed);

  const recoveryEpoch = safetyEpoch;
  activeRecoveries += 1;

  try {
    const recovery = await recoverAutonomousStateOnStartup({
      ...options,
      requireReArmAfterOutage: options?.requireReArmAfterOutage ?? (hadRecoveryFailure || reconciliationRequired),
      forceEmergencyStop: latchedStopActive,
      forcedEmergencyStopRevision: latchedStopActive ? revision : undefined,
      forcedEmergencyStopBudget:
        budget ?? (localLatch.status === "ACTIVE" ? localLatch.latch.budget : null),
      isCancelled: () => !latchedStopActive && safetyEpoch !== recoveryEpoch,
    });
    recoveryAttempts = recovery.attempts;

    // 2. FENCE: Did an Emergency Stop fire concurrently while a non-stop recovery was in flight?
    if (!latchedStopActive && safetyEpoch !== recoveryEpoch) {
      // Discard stale recovery result completely; never overwrite the winning Emergency Stop
      // and never cancel pending Emergency Stop retries!
      if (process.env.DATABASE_URL && (emergencyStopPersistencePending || lastConfirmedDbRevision !== revision)) {
        void persistEmergencyStopState(safetyEpoch);
      }
      return {
        failed: false,
        failureCode: null,
        failureReason: null,
        attempts: recovery.attempts,
        restoredConfig: null,
        reconciledOpenPositions: recovery.reconciledOpenPositions,
        portfolioSnapshot: recovery.portfolioSnapshot,
        requiresReArm: true,
        emergencyStopPreserved: true,
        warnings: recovery.warnings,
      };
    }

    // 3. Reconciling a latched / pending Emergency Stop:
    if (latchedStopActive) {
      if (recovery.failed) {
        // Stay halted in Emergency Stop, preserve pending persistence flag, and ensure retries stay active!
        mode = "stopped";
        emergencyStop = true;
        requiresReArm = true;
        recoveryFailed = true;
        hadRecoveryFailure = true;
        recoveryFailureCode = recovery.failureCode ?? "DB_WRITE_FAILED";
        recoveryError =
          recovery.failureReason ?? "Could not reconcile Emergency Stop with PostgreSQL.";
        emergencyStopPersistencePending = true;
        emergencyStopPersistenceError = recoveryError;
        if (!emergencyStopRetryTimer && process.env.DATABASE_URL) {
          scheduleEmergencyStopPersistenceRetry(safetyEpoch);
        }
        return recovery;
      }

      // Emergency Stop was durably reconciled into PostgreSQL!
      // NEVER clear emergencyStop or move to review; keep stopped until explicit user action!
      recoveryFailed = false;
      recoveryFailureCode = null;
      recoveryError = null;
      reconciliationRequired = false;
      reconciliationReason = null;

      if (recovery.restoredConfig) {
        const cfg = recovery.restoredConfig;
        budget = cfg.budgetConfigured
          ? {
              capital: cfg.startingCapital,
              dailyLoss: cfg.maxDailyLoss,
              totalLoss: cfg.maxCumulativeLoss,
            }
          : budget;
        riskLimits = cfg.riskLimits;
        reconciledAt = cfg.lastReconciledAt;
        revision = cfg.revision;
        lastConfirmedDbRevision = cfg.revision;
      }

      mode = "stopped";
      emergencyStop = true;
      requiresReArm = true;
      recoveredStateApplied = true;
      emergencyStopPersistencePending = false;
      emergencyStopPersistenceError = null;
      clearEmergencyStopRetryTimer();

      if (schedulerStartRequested && !timer && activeRecoveries === 1) {
        activeRecoveries = 0;
        try {
          startSchedulerTimerInternal();
        } finally {
          activeRecoveries = 1;
        }
      }
      return recovery;
    }

    // 4. Standard non-latched recovery failure -> fail closed!
    if (recovery.failed) {
      markRecoveryFailedFailClosed(
        recovery.failureReason ?? "Could not recover persisted safety configuration.",
        recovery.failureCode ?? "DB_READ_FAILED"
      );
      return recovery;
    }

    // Final fence before applying recovered state
    if (safetyEpoch !== recoveryEpoch) {
      return {
        failed: false,
        failureCode: null,
        failureReason: null,
        attempts: recovery.attempts,
        restoredConfig: null,
        reconciledOpenPositions: recovery.reconciledOpenPositions,
        portfolioSnapshot: recovery.portfolioSnapshot,
        requiresReArm: true,
        emergencyStopPreserved: true,
        warnings: recovery.warnings,
      };
    }

    recoveryFailed = false;
    recoveryFailureCode = null;
    recoveryError = null;
    reconciliationRequired = false;
    reconciliationReason = null;

    if (recovery.restoredConfig) {
      const cfg = recovery.restoredConfig;
      budget = cfg.budgetConfigured
        ? {
            capital: cfg.startingCapital,
            dailyLoss: cfg.maxDailyLoss,
            totalLoss: cfg.maxCumulativeLoss,
          }
        : null;
      mode = cfg.emergencyStop ? "stopped" : "review";
      emergencyStop = cfg.emergencyStop;
      requiresReArm = cfg.requiresReArm || hadRecoveryFailure;
      revision = cfg.revision;
      lastConfirmedDbRevision = cfg.revision;
      riskLimits = cfg.riskLimits;
      reconciledAt = cfg.lastReconciledAt;
      recoveredStateApplied = true;
      if (cfg.emergencyStop) {
        const latchWrite = writeEmergencyStopLatchSync({
          revision: cfg.revision,
          reason: "Persisted Emergency Stop restored on recovery.",
          budget,
        });
        emergencyStopLocalLatchActive = latchWrite.ok;
        emergencyStopDurabilityError = latchWrite.ok ? null : latchWrite.message;
      } else {
        emergencyStopPersistencePending = false;
        emergencyStopPersistenceError = null;
        clearEmergencyStopRetryTimer();
      }
    } else {
      // Legitimate new account (NOT_FOUND) or no DATABASE_URL configured.
      budget = null;
      mode = "review";
      emergencyStop = false;
      requiresReArm = recovery.requiresReArm || hadRecoveryFailure;
      revision = randomUUID();
      lastConfirmedDbRevision = process.env.DATABASE_URL ? null : undefined;
      riskLimits = { ...DEFAULT_PORTFOLIO_RISK_LIMITS };
      reconciledAt = null;
      recoveredStateApplied = true;
      emergencyStopPersistencePending = false;
      emergencyStopPersistenceError = null;
      clearEmergencyStopRetryTimer();
    }

    // If startup had previously requested the scheduler, safely start monitoring
    // now (in review/stopped mode with requiresReArm enforced; never auto-arming).
    if (schedulerStartRequested && !timer && activeRecoveries === 1) {
      activeRecoveries = 0;
      try {
        startSchedulerTimerInternal();
      } finally {
        activeRecoveries = 1;
      }
    }
    return recovery;
  } catch (error) {
    const reason = sanitizePersistenceErrorMessage(
      error,
      "Unexpected startup recovery failure; automation halted fail-closed."
    );
    if (latchedStopActive) {
      mode = "stopped";
      emergencyStop = true;
      requiresReArm = true;
      recoveryFailed = true;
      hadRecoveryFailure = true;
      recoveryFailureCode = "DB_READ_FAILED";
      recoveryError = reason;
      emergencyStopPersistencePending = true;
      emergencyStopPersistenceError = reason;
      if (!emergencyStopRetryTimer && process.env.DATABASE_URL) {
        scheduleEmergencyStopPersistenceRetry(safetyEpoch);
      }
    } else {
      markRecoveryFailedFailClosed(reason, "DB_READ_FAILED");
    }
    return {
      failed: true,
      failureCode: "DB_READ_FAILED",
      failureReason: reason,
      attempts: Math.max(1, recoveryAttempts),
      restoredConfig: null,
      reconciledOpenPositions: 0,
      portfolioSnapshot: null,
      requiresReArm: true,
      emergencyStopPreserved: true,
      warnings: [],
    };
  } finally {
    activeRecoveries = Math.max(0, activeRecoveries - 1);
  }
}

async function persistEmergencyStopState(targetEpoch: number): Promise<boolean> {
  if (!process.env.DATABASE_URL) {
    emergencyStopPersistencePending = false;
    emergencyStopPersistenceError = null;
    clearEmergencyStopRetryTimer();
    return true;
  }
  if (safetyEpoch !== targetEpoch || !emergencyStop) {
    return false;
  }

  const timeoutMs = emergencyStopPersistTimeoutMs();
  try {
    let effectiveBudget: Budget | null = budget;
    if (!effectiveBudget) {
      const existing = await readPersistedAccountConfigWithDiagnostics({ timeoutMs });
      if (existing.status === "FOUND" && existing.config.budgetConfigured) {
        effectiveBudget = {
          capital: existing.config.startingCapital,
          dailyLoss: existing.config.maxDailyLoss,
          totalLoss: existing.config.maxCumulativeLoss,
        };
      }
    }

    if (safetyEpoch !== targetEpoch || !emergencyStop) return false;

    const stopRevision = revision;
    await savePersistedAccountConfig({
      budget: effectiveBudget,
      mode: "stopped",
      emergencyStop: true,
      requiresReArm: true,
      revision: stopRevision,
      timeoutMs,
      riskLimits,
    });

    if (safetyEpoch !== targetEpoch || !emergencyStop) return false;

    lastConfirmedDbRevision = stopRevision;
    emergencyStopPersistencePending = false;
    emergencyStopPersistenceError = null;
    emergencyStopRetryAttempts = 0;
    reconciliationRequired = false;
    reconciliationReason = null;
    clearEmergencyStopRetryTimer();

    await flushPendingRecoveryAudits().catch(() => undefined);
    await recordOptimizationActivity({
      eventType: "EMERGENCY_STOP_TRIGGERED",
      severity: "CRITICAL",
      title: "Emergency Stop activated",
      detail: "All autonomous research and paper scans halted immediately. Explicit resume required.",
      metadata: { revision: stopRevision, budgetConfigured: Boolean(effectiveBudget) },
    });
    return true;
  } catch (error) {
    if (safetyEpoch !== targetEpoch || !emergencyStop) return false;
    const sanitized = sanitizePersistenceErrorMessage(
      error,
      "Failed to persist Emergency Stop to PostgreSQL; Emergency Stop remains active and latched locally."
    );
    emergencyStopPersistencePending = true;
    emergencyStopPersistenceError = sanitized;
    logger.error("automation.emergency_stop_persistence_failed", {
      message: sanitized,
      attempt: emergencyStopRetryAttempts + 1,
    });
    scheduleEmergencyStopPersistenceRetry(targetEpoch);
    return false;
  }
}

function scheduleEmergencyStopPersistenceRetry(targetEpoch: number): void {
  clearEmergencyStopRetryTimer();
  if (safetyEpoch !== targetEpoch || !emergencyStop || !process.env.DATABASE_URL) return;
  if (emergencyStopRetryAttempts >= maxEmergencyStopRetries()) return;

  const delayMs = emergencyStopRetryBaseMs() * 2 ** emergencyStopRetryAttempts;
  emergencyStopRetryAttempts += 1;
  emergencyStopRetryTimer = setTimeout(() => {
    emergencyStopRetryTimer = null;
    if (safetyEpoch !== targetEpoch || !emergencyStop) return;
    void persistEmergencyStopState(targetEpoch);
  }, delayMs);
  emergencyStopRetryTimer.unref?.();
}

export async function retryEmergencyStopPersistenceNow(): Promise<boolean> {
  if (!emergencyStop) return false;
  emergencyStopRetryAttempts = 0;
  clearEmergencyStopRetryTimer();
  return persistEmergencyStopState(safetyEpoch);
}

/**
 * Resolves the authoritative expected PostgreSQL revision for a fenced write.
 * Returns either the revision to fence on (`null` for INSERT-only, `string` for CAS UPDATE)
 * or an error if PostgreSQL cannot be verified or already holds an unexpected Emergency Stop.
 */
async function resolveExpectedDbRevision(
  timeoutMs: number
): Promise<
  | { ok: true; expectedRevision: string | null; existingBudget: Budget | null }
  | { ok: false; error: AutomationTransitionErrorCode; statusCode: number; message: string }
> {
  if (lastConfirmedDbRevision !== undefined) {
    return { ok: true, expectedRevision: lastConfirmedDbRevision, existingBudget: budget };
  }
  const existingRes = await readPersistedAccountConfigWithDiagnostics({ timeoutMs });
  if (existingRes.status === "ERROR") {
    return {
      ok: false,
      error: "CONFIG_PERSISTENCE_FAILED",
      statusCode: 503,
      message: existingRes.message,
    };
  }
  if (existingRes.status === "NO_DATABASE" || existingRes.status === "NOT_FOUND") {
    lastConfirmedDbRevision = existingRes.status === "NOT_FOUND" ? null : undefined;
    return { ok: true, expectedRevision: null, existingBudget: budget };
  }
  // If PostgreSQL already holds an Emergency Stop that this runtime did not know about, fail closed!
  if (existingRes.config.emergencyStop && !emergencyStop) {
    safetyEpoch += 1;
    mode = "stopped";
    emergencyStop = true;
    requiresReArm = true;
    revision = existingRes.config.revision;
    lastConfirmedDbRevision = existingRes.config.revision;
    writeEmergencyStopLatchSync({
      revision: existingRes.config.revision,
      reason: "Detected persisted Emergency Stop in PostgreSQL.",
      budget: existingRes.config.budgetConfigured
        ? {
            capital: existingRes.config.startingCapital,
            dailyLoss: existingRes.config.maxDailyLoss,
            totalLoss: existingRes.config.maxCumulativeLoss,
          }
        : null,
    });
    emergencyStopLocalLatchActive = true;
    return {
      ok: false,
      error: "EMERGENCY_STOP_ACTIVE",
      statusCode: 409,
      message: "Persisted Emergency Stop is active; refresh and explicitly resume before enabling automation.",
    };
  }
  lastConfirmedDbRevision = existingRes.config.revision;
  const existingBudget = existingRes.config.budgetConfigured
    ? {
        capital: existingRes.config.startingCapital,
        dailyLoss: existingRes.config.maxDailyLoss,
        totalLoss: existingRes.config.maxCumulativeLoss,
      }
    : budget;
  return { ok: true, expectedRevision: existingRes.config.revision, existingBudget };
}

/**
 * Atomic, concurrency-safe mode transition returning a machine-readable result.
 * - Emergency Stop ("stopped") always executes IMMEDIATELY in memory, writes a
 *   durable local latch synchronously, preempts any concurrent activation or recovery,
 *   and retries PostgreSQL persistence safely if the DB is unavailable or locked.
 * - Non-stop transitions ("review" / "automatic") serialize through transitionQueue
 *   and MUST pass database-level lock_timeout + revision fencing BEFORE mutating runtime state.
 */
export async function setAutomationModeDetailed(
  next: Mode,
  expected: string,
  limits?: Budget,
  options?: { persist?: boolean; riskLimits?: Partial<PortfolioRiskLimits> }
): Promise<AutomationTransitionResult> {
  // 1. Emergency Stop: ALWAYS immediate in memory, never blocked by transitionQueue or DB outage.
  if (next === "stopped") {
    safetyEpoch += 1;
    const stopEpoch = safetyEpoch;
    const nextStopRevision = randomUUID();
    mode = "stopped";
    emergencyStop = true;
    requiresReArm = true;
    revision = nextStopRevision;

    // Synchronously write & fsync durable local Emergency Stop latch BEFORE returning
    // (skipped only when persist === false for clean API process shutdown).
    if (options?.persist !== false) {
      const latchRes = writeEmergencyStopLatchSync({
        revision: nextStopRevision,
        reason: "Emergency Stop triggered by user.",
        budget,
      });
      if (latchRes.ok) {
        emergencyStopLocalLatchActive = true;
        emergencyStopDurabilityError = null;
      } else {
        emergencyStopDurabilityError = latchRes.message;
        logger.error("automation.emergency_stop_latch_failed", {
          message: latchRes.message,
        });
      }
    }

    stopping = true;
    try {
      await waitForActiveAutomation();
    } finally {
      stopping = false;
    }

    if (options?.persist !== false && process.env.DATABASE_URL) {
      emergencyStopRetryAttempts = 0;
      clearEmergencyStopRetryTimer();
      await persistEmergencyStopState(stopEpoch);
    }

    return { ok: true, status: automationStatus() };
  }

  // 2. Non-stop transitions ("review" or "automatic"): serialize atomically.
  return enqueueTransition(async (): Promise<AutomationTransitionResult> => {
    const myEpoch = safetyEpoch;

    if (recoveryFailed) {
      return {
        ok: false,
        error: "RECOVERY_FAILED",
        statusCode: 503,
        message:
          recoveryError ??
          "Startup safety recovery failed; resolve database availability and re-verify recovery before enabling automation.",
        status: automationStatus(),
      };
    }

    if (isRecovering()) {
      return {
        ok: false,
        error: "RECOVERY_PENDING",
        statusCode: 409,
        message: "Startup safety recovery is still in progress.",
        status: automationStatus(),
      };
    }

    if (reconciliationRequired) {
      return {
        ok: false,
        error: "RECONCILIATION_REQUIRED",
        statusCode: 503,
        message:
          reconciliationReason ??
          "Durable account configuration requires reconciliation after an ambiguous write or concurrent conflict.",
        status: automationStatus(),
      };
    }

    if (emergencyStop && (emergencyStopPersistencePending || emergencyStopDurabilityError)) {
      return {
        ok: false,
        error: "EMERGENCY_STOP_PERSISTENCE_PENDING",
        statusCode: 409,
        message:
          "Emergency Stop durability must be confirmed in PostgreSQL before resuming. Run recovery/reconciliation once database connectivity is restored.",
        status: automationStatus(),
      };
    }

    if (limits !== undefined && (!validBudget(limits) || next !== "automatic" || mode !== "review")) {
      return {
        ok: false,
        error: "INVALID_BUDGET",
        statusCode: 400,
        message: "Invalid account budget limits for mode transition.",
        status: automationStatus(),
      };
    }

    // Never permit activating automatic trading without a valid configured account budget.
    if (next === "automatic" && !budget && !validBudget(limits)) {
      return {
        ok: false,
        error: "ACCOUNT_BUDGET_REQUIRED",
        statusCode: 409,
        message:
          "Configure starting capital, daily loss limit, and cumulative loss limit before enabling automatic trading.",
        status: automationStatus(),
      };
    }

    if (!paperOnly()) {
      return {
        ok: false,
        error: "PAPER_ONLY_REQUIRED",
        statusCode: 409,
        message: "Autonomous trading is strictly restricted to paper-only mode.",
        status: automationStatus(),
      };
    }

    // A stale tab may always stop, but must never re-arm or change modes after another tab changed revision.
    if (stopping || !automationStatus().available || expected !== revision) {
      return {
        ok: false,
        error: "AUTOMATION_UNAVAILABLE_OR_CHANGED",
        statusCode: 409,
        message: "Automation is unavailable or state changed concurrently; refresh and retry.",
        status: automationStatus(),
      };
    }

    if (next === mode && !stopping && limits === undefined && !options?.riskLimits && !requiresReArm) {
      return { ok: true, status: automationStatus() };
    }

    // Compute proposed state WITHOUT mutating runtime variables until fenced DB persistence succeeds!
    const wasStopped = emergencyStop;
    const nextBudget: Budget | null = limits
      ? { capital: limits.capital, dailyLoss: limits.dailyLoss, totalLoss: limits.totalLoss }
      : budget;
    const nextRiskLimits = options?.riskLimits
      ? validatePortfolioRiskLimits({ ...riskLimits, ...options.riskLimits })
      : riskLimits;
    const nextRevision = randomUUID();
    const nextEmergencyStop = false;
    const nextRequiresReArm = false;

    let persistedConfig: PersistedAccountConfig | null = null;
    if (options?.persist !== false && process.env.DATABASE_URL) {
      const timeoutMs = persistenceTimeoutMs();
      const expectedCheck = await resolveExpectedDbRevision(timeoutMs);
      if (!expectedCheck.ok) {
        return {
          ok: false,
          error: expectedCheck.error,
          statusCode: expectedCheck.statusCode,
          message: expectedCheck.message,
          status: automationStatus(),
        };
      }

      if (safetyEpoch !== myEpoch) {
        await persistEmergencyStopState(safetyEpoch);
        return {
          ok: false,
          error: "EMERGENCY_STOP_PREEMPTED",
          statusCode: 409,
          message: "Emergency Stop took precedence over pending mode change.",
          status: automationStatus(),
        };
      }

      const effectiveBudget = nextBudget ?? expectedCheck.existingBudget;
      try {
        persistedConfig = await savePersistedAccountConfig({
          budget: effectiveBudget,
          mode: next,
          emergencyStop: nextEmergencyStop,
          requiresReArm: nextRequiresReArm,
          revision: nextRevision,
          expectedRevision: expectedCheck.expectedRevision,
          // When NOT explicitly resuming from a confirmed Emergency Stop, forbid clearing emergencyStop at the SQL level!
          forbidClearEmergencyStop: !wasStopped,
          timeoutMs,
          riskLimits: nextRiskLimits,
        });
      } catch (error) {
        const failure = classifyPersistenceFailure(error);
        const reason = sanitizePersistenceErrorMessage(
          error,
          "Failed to persist automation mode change; runtime state preserved unchanged."
        );
        logger.error("automation.mode_persistence_failed", {
          requestedMode: next,
          classification: failure.classification,
          pgCode: failure.pgCode,
          message: reason,
        });

        if (failure.classification === "CONFLICT") {
          reconciliationRequired = true;
          reconciliationReason =
            "Persisted account configuration changed concurrently; reconcile durable state before activating automation.";
          if (mode === "automatic") {
            mode = "review";
            requiresReArm = true;
          }
          return {
            ok: false,
            error: "STALE_REVISION_CONFLICT",
            statusCode: 409,
            message: reason,
            status: automationStatus(),
          };
        }

        if (failure.classification === "AMBIGUOUS") {
          reconciliationRequired = true;
          reconciliationReason = `Ambiguous persistence outcome (${reason}); reconcile durable configuration before activating automation.`;
          requiresReArm = true;
          if (mode === "automatic") {
            mode = "review";
          }
          return {
            ok: false,
            error: "CONFIG_PERSISTENCE_FAILED",
            statusCode: 503,
            message: reconciliationReason,
            status: automationStatus(),
          };
        }

        // DEFINITIVE_ROLLBACK (PG lock_timeout 55P03, statement_timeout 57014, trigger error, missing table):
        // Transaction definitely rolled back on PostgreSQL; runtime remains cleanly synchronized with durable state!
        return {
          ok: false,
          error: "CONFIG_PERSISTENCE_FAILED",
          statusCode: 503,
          message: reason,
          status: automationStatus(),
        };
      }
    }

    // Re-check Emergency Stop precedence after async persistence!
    if (safetyEpoch !== myEpoch) {
      if (options?.persist !== false && process.env.DATABASE_URL) {
        await persistEmergencyStopState(safetyEpoch);
      }
      return {
        ok: false,
        error: "EMERGENCY_STOP_PREEMPTED",
        statusCode: 409,
        message: "Emergency Stop took precedence over pending mode change.",
        status: automationStatus(),
      };
    }

    stopping = true;
    try {
      await waitForActiveAutomation();
    } finally {
      stopping = false;
    }

    // Re-check Emergency Stop precedence again after draining active automation!
    if (safetyEpoch !== myEpoch) {
      if (options?.persist !== false && process.env.DATABASE_URL) {
        await persistEmergencyStopState(safetyEpoch);
      }
      return {
        ok: false,
        error: "EMERGENCY_STOP_PREEMPTED",
        statusCode: 409,
        message: "Emergency Stop took precedence over pending mode change.",
        status: automationStatus(),
      };
    }

    // Commit to runtime state ONLY after fenced DB persistence succeeded and no Emergency Stop preempted.
    if (limits) {
      budget = nextBudget;
      report = null;
    }
    riskLimits = nextRiskLimits;
    mode = next;
    emergencyStop = nextEmergencyStop;
    requiresReArm = nextRequiresReArm;
    revision = nextRevision;
    if (options?.persist !== false && process.env.DATABASE_URL) {
      lastConfirmedDbRevision = nextRevision;
    }
    emergencyStopPersistencePending = false;
    emergencyStopPersistenceError = null;
    clearEmergencyStopRetryTimer();

    // Clear the local Emergency Stop latch ONLY after explicit user resume succeeded durably in PostgreSQL.
    if (wasStopped && options?.persist !== false) {
      clearEmergencyStopLatchSync();
      emergencyStopLocalLatchActive = false;
      emergencyStopDurabilityError = null;
    }

    if (mode === "automatic") {
      beginResearch();
    }

    return { ok: true, status: automationStatus(), config: persistedConfig };
  });
}

export async function setAutomationMode(
  next: Mode,
  expected: string,
  limits?: Budget,
  options?: { persist?: boolean; riskLimits?: Partial<PortfolioRiskLimits> }
): Promise<AutomationStatus | null> {
  const result = await setAutomationModeDetailed(next, expected, limits, options);
  if (result.ok) return result.status;
  if (result.error === "CONFIG_PERSISTENCE_FAILED" || result.error === "RECONCILIATION_REQUIRED") {
    throw new AutomationPersistenceError(result.error, result.statusCode, result.message);
  }
  return null;
}

/**
 * Atomically validates and persists durable autonomous paper-trading settings
 * (starting capital, max daily loss, max cumulative loss, autonomousEnabled)
 * using database-level lock_timeout + revision fencing BEFORE mutating runtime state.
 * Never activates live trading; strictly enforces paper-only mode.
 */
export async function configureAutonomousAccount(input: {
  startingCapital: number;
  maxDailyLoss: number;
  maxCumulativeLoss: number;
  autonomousEnabled: boolean;
  revision?: string;
  riskLimits?: Partial<PortfolioRiskLimits>;
}): Promise<AutomationTransitionResult> {
  return enqueueTransition(async (): Promise<AutomationTransitionResult> => {
    const myEpoch = safetyEpoch;

    if (recoveryFailed) {
      return {
        ok: false,
        error: "RECOVERY_FAILED",
        statusCode: 503,
        message:
          recoveryError ??
          "Startup safety recovery failed; resolve database availability and re-verify recovery before updating account settings.",
        status: automationStatus(),
      };
    }

    if (isRecovering()) {
      return {
        ok: false,
        error: "RECOVERY_PENDING",
        statusCode: 409,
        message: "Startup safety recovery is still in progress.",
        status: automationStatus(),
      };
    }

    if (reconciliationRequired) {
      return {
        ok: false,
        error: "RECONCILIATION_REQUIRED",
        statusCode: 503,
        message:
          reconciliationReason ??
          "Durable account configuration requires reconciliation before modifying settings or enabling automation.",
        status: automationStatus(),
      };
    }

    if (input.revision !== undefined && input.revision !== revision) {
      return {
        ok: false,
        error: "STALE_REVISION",
        statusCode: 409,
        message: "Account configuration revision is stale; refresh state before saving.",
        status: automationStatus(),
      };
    }

    if (emergencyStop && input.autonomousEnabled) {
      return {
        ok: false,
        error: "EMERGENCY_STOP_ACTIVE",
        statusCode: 409,
        message: "Emergency Stop is active; explicitly resume review mode before enabling automatic trading.",
        status: automationStatus(),
      };
    }

    if (emergencyStop && emergencyStopPersistencePending) {
      return {
        ok: false,
        error: "EMERGENCY_STOP_PERSISTENCE_PENDING",
        statusCode: 409,
        message: "Emergency Stop persistence is still pending; reconcile before modifying account configuration.",
        status: automationStatus(),
      };
    }

    const nextBudget: Budget = {
      capital: input.startingCapital,
      dailyLoss: input.maxDailyLoss,
      totalLoss: input.maxCumulativeLoss,
    };
    if (!validBudget(nextBudget)) {
      return {
        ok: false,
        error: "INVALID_BUDGET",
        statusCode: 400,
        message: "Starting capital, daily loss, and cumulative loss must be positive ordered USD amounts.",
        status: automationStatus(),
      };
    }
    if (!paperOnly()) {
      return {
        ok: false,
        error: "PAPER_ONLY_REQUIRED",
        statusCode: 400,
        message: "Autonomous trading is strictly restricted to paper-only mode.",
        status: automationStatus(),
      };
    }

    const nextRiskLimits = input.riskLimits
      ? validatePortfolioRiskLimits({ ...riskLimits, ...input.riskLimits })
      : riskLimits;
    const canArmAutomatic =
      input.autonomousEnabled &&
      automationStatus().available &&
      !emergencyStop &&
      !isRecovering() &&
      !recoveryFailed &&
      !reconciliationRequired;
    const nextMode: Mode = emergencyStop ? "stopped" : canArmAutomatic ? "automatic" : "review";
    const nextRequiresReArm = emergencyStop ? true : false;
    const nextRevision = randomUUID();

    // Persist FIRST with DB-level lock_timeout + durable revision fencing before mutating runtime state!
    let persisted: PersistedAccountConfig | null = null;
    if (process.env.DATABASE_URL) {
      const timeoutMs = persistenceTimeoutMs();
      const expectedCheck = await resolveExpectedDbRevision(timeoutMs);
      if (!expectedCheck.ok) {
        return {
          ok: false,
          error: expectedCheck.error,
          statusCode: expectedCheck.statusCode,
          message: expectedCheck.message,
          status: automationStatus(),
        };
      }

      if (safetyEpoch !== myEpoch) {
        await persistEmergencyStopState(safetyEpoch);
        return {
          ok: false,
          error: "EMERGENCY_STOP_PREEMPTED",
          statusCode: 409,
          message: "Emergency Stop took precedence over pending account configuration update.",
          status: automationStatus(),
        };
      }

      try {
        persisted = await savePersistedAccountConfig({
          budget: nextBudget,
          mode: nextMode,
          emergencyStop,
          requiresReArm: nextRequiresReArm,
          revision: nextRevision,
          expectedRevision: expectedCheck.expectedRevision,
          forbidClearEmergencyStop: !emergencyStop,
          timeoutMs,
          riskLimits: nextRiskLimits,
        });
      } catch (error) {
        const failure = classifyPersistenceFailure(error);
        const reason = sanitizePersistenceErrorMessage(
          error,
          "Failed to persist autonomous account configuration; runtime state preserved unchanged."
        );
        logger.error("automation.config_persistence_failed", {
          requestedAutomatic: input.autonomousEnabled,
          classification: failure.classification,
          pgCode: failure.pgCode,
          message: reason,
        });

        if (failure.classification === "CONFLICT") {
          reconciliationRequired = true;
          reconciliationReason =
            "Persisted account configuration changed concurrently; reconcile durable state before updating settings.";
          if (mode === "automatic") {
            mode = "review";
            requiresReArm = true;
          }
          return {
            ok: false,
            error: "STALE_REVISION_CONFLICT",
            statusCode: 409,
            message: reason,
            status: automationStatus(),
          };
        }

        if (failure.classification === "AMBIGUOUS") {
          reconciliationRequired = true;
          reconciliationReason = `Ambiguous persistence outcome (${reason}); reconcile durable configuration before activating automation.`;
          requiresReArm = true;
          if (mode === "automatic") {
            mode = "review";
          }
          return {
            ok: false,
            error: "CONFIG_PERSISTENCE_FAILED",
            statusCode: 503,
            message: reconciliationReason,
            status: automationStatus(),
          };
        }

        return {
          ok: false,
          error: "CONFIG_PERSISTENCE_FAILED",
          statusCode: 503,
          message: reason,
          status: automationStatus(),
        };
      }
    }

    // Re-check Emergency Stop precedence after DB write completes!
    if (safetyEpoch !== myEpoch) {
      if (process.env.DATABASE_URL) {
        await persistEmergencyStopState(safetyEpoch);
      }
      return {
        ok: false,
        error: "EMERGENCY_STOP_PREEMPTED",
        statusCode: 409,
        message: "Emergency Stop took precedence over pending account configuration update.",
        status: automationStatus(),
      };
    }

    // Commit to runtime ONLY after fenced persistence succeeded and no Emergency Stop preempted.
    budget = nextBudget;
    riskLimits = nextRiskLimits;
    mode = nextMode;
    requiresReArm = nextRequiresReArm;
    revision = nextRevision;
    if (process.env.DATABASE_URL) {
      lastConfirmedDbRevision = nextRevision;
    }
    report = null;

    if (mode === "automatic") {
      beginResearch();
    }

    return {
      ok: true,
      config: persisted,
      status: automationStatus(),
    };
  });
}

export async function stopAutomationScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  clearEmergencyStopRetryTimer();
  // Pass persist: false so a clean server shutdown NEVER overwrites PostgreSQL OR deletes an active local Emergency Stop latch.
  await setAutomationModeDetailed("stopped", "", undefined, { persist: false });
  await researching;
  await transitionQueue;
  budget = null;
  report = null;
  nextResearch = 0;
  mode = "review";
  emergencyStop = false;
  requiresReArm = false;
  reconciledAt = null;
  recoveredStateApplied = false;
  activeRecoveries = 0;
  recoveryFailed = false;
  hadRecoveryFailure = false;
  recoveryFailureCode = null;
  recoveryError = null;
  recoveryAttempts = 0;
  schedulerStartRequested = false;
  lastConfirmedDbRevision = undefined;
  reconciliationRequired = false;
  reconciliationReason = null;
  emergencyStopPersistencePending = false;
  emergencyStopPersistenceError = null;
  emergencyStopLocalLatchActive = false;
  emergencyStopDurabilityError = null;
  emergencyStopRetryAttempts = 0;
  riskLimits = { ...DEFAULT_PORTFOLIO_RISK_LIMITS };
}

export function runPaperScan() {
  if (
    stopping ||
    isRecovering() ||
    recoveryFailed ||
    reconciliationRequired ||
    mode === "stopped" ||
    emergencyStop ||
    !paperOnly()
  ) {
    return null;
  }
  if (running) return running;
  const token = revision;
  const epoch = safetyEpoch;
  const automatic = mode === "automatic" && !requiresReArm && Boolean(budget);
  beginResearch();
  running = runTriggerAutomation({
    budget: budget ?? undefined,
    automatic,
    active: () =>
      token === revision &&
      epoch === safetyEpoch &&
      paperOnly() &&
      !emergencyStop &&
      !recoveryFailed &&
      !reconciliationRequired &&
      !isRecovering() &&
      (!automatic || automationStatus().available),
  })
    .then((result) => {
      lastScan = {
        at: result.ranAt,
        actions: result.actions.length,
        errors: result.errors.length,
        blocked: result.actions.filter((action) => action.type === "ENTRY_TRIGGER_INVALID").length,
      };
      return result;
    })
    .catch((error) => {
      lastScan = { at: new Date().toISOString(), actions: 0, errors: 1, blocked: 0 };
      throw error;
    })
    .finally(() => {
      running = null;
    });
  return running;
}
