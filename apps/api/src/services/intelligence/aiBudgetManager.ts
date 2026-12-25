import { randomUUID } from "node:crypto";
import type { MarketSnapshot } from "../../types/market";
import { logger } from "../../utils/logger";
import { getDb } from "../db";
import {
  isDatabaseTimeoutError,
  sanitizePersistenceErrorMessage,
  withBoundedDbTimeout,
} from "./persistenceRecovery";

export type AiBudgetConfig = {
  dailyRequestLimit: number;
  maxConcurrentRequests: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  snapshotCacheTtlMs: number;
  duplicateAnalysisSuppressMs: number;
  providerCooldownMs: number;
};

export type AiBudgetBlockCode =
  | "OK"
  | "AI_BUDGET_EXHAUSTED"
  | "AI_BUDGET_UNAVAILABLE"
  | "AI_BUDGET_RESERVATION_FAILED"
  | "AI_BILLING_PAUSED";

export type AiUsageStatus = {
  dateKey: string;
  dailyLimit: number;
  requestsToday: number;
  remainingBudget: number;
  successCount: number;
  errorCount: number;
  fallbackCount: number;
  screenedCount: number;
  acceptedCount: number;
  rejectedCount: number;
  activeRequests: number;
  maxConcurrentRequests: number;
  lastSuccessAt: string | null;
  lastResearchCycleAt: string | null;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  providerErrors: Record<string, number>;
  billingPausedUntil: string | null;
  trackingAvailable: boolean;
  trackingError: string | null;
};

export type AiBudgetReservationResult =
  | {
      allowed: true;
      code: "OK";
      reservationId: string;
      dateKey: string;
      status: AiUsageStatus;
    }
  | {
      allowed: false;
      code: Exclude<AiBudgetBlockCode, "OK">;
      reason: string;
      status: AiUsageStatus;
    };

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

function budgetQueryTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 20) {
    return override;
  }
  return readIntEnv("AI_BUDGET_QUERY_TIMEOUT_MS", 5_000, 50, 30_000);
}

export function getAiBudgetConfig(): AiBudgetConfig {
  return {
    dailyRequestLimit: readIntEnv("AI_DAILY_REQUEST_LIMIT", 40, 1, 10_000),
    maxConcurrentRequests: readIntEnv("AI_MAX_CONCURRENT_REQUESTS", 2, 1, 10),
    maxRetries: readIntEnv("AI_MAX_RETRIES", 2, 0, 5),
    retryBaseDelayMs: readIntEnv("AI_RETRY_BASE_DELAY_MS", 500, 50, 10_000),
    snapshotCacheTtlMs: readIntEnv("MARKET_SNAPSHOT_CACHE_TTL_MS", 45_000, 1_000, 600_000),
    duplicateAnalysisSuppressMs: readIntEnv("DUPLICATE_ANALYSIS_SUPPRESS_MS", 600_000, 0, 86_400_000),
    providerCooldownMs: readIntEnv("AI_PROVIDER_COOLDOWN_MS", 900_000, 10_000, 86_400_000),
  };
}

export function utcDateKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

// Bounded in-memory caches & concurrency semaphore for local MacBook Air efficiency
const snapshotCache = new Map<string, { snapshot: MarketSnapshot; cachedAt: number }>();
const recentAnalysisCache = new Map<string, { analyzedAt: number; price: number }>();
const MAX_CACHE_ENTRIES = 128;

let activeAiRequests = 0;
const waitQueue: Array<() => void> = [];
let billingPausedUntilMs = 0;

// In-memory ledger used ONLY when DATABASE_URL is intentionally empty (isolated unit tests)
const memoryLedger = new Map<string, AiUsageStatus>();

// Last verified DB snapshot per UTC date so outages never visually reset exhausted counters to 0
const lastKnownDbUsage = new Map<string, AiUsageStatus>();

export function resetAiBudgetRuntimeState(): void {
  snapshotCache.clear();
  recentAnalysisCache.clear();
  activeAiRequests = 0;
  waitQueue.length = 0;
  billingPausedUntilMs = 0;
  memoryLedger.clear();
  lastKnownDbUsage.clear();
}

export function getCachedMarketSnapshot(cacheKey: string, ttlMs?: number, nowMs = Date.now()): MarketSnapshot | null {
  const entry = snapshotCache.get(cacheKey);
  if (!entry) return null;
  const maxAge = ttlMs ?? getAiBudgetConfig().snapshotCacheTtlMs;
  if (nowMs - entry.cachedAt > maxAge) {
    snapshotCache.delete(cacheKey);
    return null;
  }
  return entry.snapshot;
}

export function setCachedMarketSnapshot(cacheKey: string, snapshot: MarketSnapshot, nowMs = Date.now()): void {
  if (snapshotCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey) snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(cacheKey, { snapshot, cachedAt: nowMs });
}

export function isDuplicateAnalysisSuppressed(
  symbol: string,
  currentPrice: number,
  options?: { suppressMs?: number; materialMovePct?: number; nowMs?: number }
): { suppressed: boolean; reason?: string } {
  const key = symbol.toUpperCase();
  const prev = recentAnalysisCache.get(key);
  if (!prev) return { suppressed: false };

  const nowMs = options?.nowMs ?? Date.now();
  const suppressMs = options?.suppressMs ?? getAiBudgetConfig().duplicateAnalysisSuppressMs;
  if (suppressMs <= 0 || nowMs - prev.analyzedAt >= suppressMs) {
    recentAnalysisCache.delete(key);
    return { suppressed: false };
  }

  const movePct = prev.price > 0 ? Math.abs((currentPrice - prev.price) / prev.price) * 100 : 0;
  const materialMovePct = options?.materialMovePct ?? 1.5;
  if (movePct >= materialMovePct) {
    return { suppressed: false };
  }

  const remainingSec = Math.ceil((suppressMs - (nowMs - prev.analyzedAt)) / 1000);
  return {
    suppressed: true,
    reason: `Duplicate analysis suppressed for ${key} (analyzed ${Math.round((nowMs - prev.analyzedAt) / 1000)}s ago; price moved ${movePct.toFixed(2)}% < ${materialMovePct}%; ${remainingSec}s remaining).`,
  };
}

export function markSymbolAnalyzed(symbol: string, price: number, nowMs = Date.now()): void {
  if (recentAnalysisCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = recentAnalysisCache.keys().next().value;
    if (oldestKey) recentAnalysisCache.delete(oldestKey);
  }
  recentAnalysisCache.set(symbol.toUpperCase(), { analyzedAt: nowMs, price });
}

export async function acquireAiConcurrencySlot(maxConcurrent?: number): Promise<() => void> {
  const limit = maxConcurrent ?? getAiBudgetConfig().maxConcurrentRequests;
  if (activeAiRequests < limit) {
    activeAiRequests += 1;
    return releaseSlot;
  }
  await new Promise<void>((resolve) => {
    waitQueue.push(resolve);
  });
  activeAiRequests += 1;
  return releaseSlot;
}

function releaseSlot(): void {
  activeAiRequests = Math.max(0, activeAiRequests - 1);
  const next = waitQueue.shift();
  if (next) next();
}

export function isBillingOrQuotaFailure(reason?: string | null, message?: string | null): boolean {
  const text = `${reason ?? ""} ${message ?? ""}`.toLowerCase();
  return (
    text.includes("agent_quota") ||
    text.includes("quota") ||
    text.includes("billing") ||
    text.includes("credit") ||
    text.includes("insufficient_quota") ||
    text.includes("status 402")
  );
}

export function isRetryableProviderError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (isBillingOrQuotaFailure(null, msg)) return false;
  if (msg.includes("401") || msg.includes("403") || msg.includes("api key") || msg.includes("invalid")) {
    return false;
  }
  return (
    msg.includes("429") ||
    msg.includes("500") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("timeout") ||
    msg.includes("econnreset") ||
    msg.includes("rate limit")
  );
}

export class AiBudgetExhaustedError extends Error {
  readonly code: Exclude<AiBudgetBlockCode, "OK">;
  constructor(message: string, code: Exclude<AiBudgetBlockCode, "OK"> = "AI_BUDGET_EXHAUSTED") {
    super(message);
    this.name = "AiBudgetExhaustedError";
    this.code = code;
  }
}

export async function runWithBoundedBackoff<T>(
  fn: () => Promise<T>,
  options?: {
    maxRetries?: number;
    baseDelayMs?: number;
    active?: () => boolean;
    enforceBudget?: boolean;
    overrideDailyLimit?: number;
    timeoutMs?: number;
    now?: Date;
  }
): Promise<T> {
  const cfg = getAiBudgetConfig();
  const maxRetries = options?.maxRetries ?? cfg.maxRetries;
  const baseDelayMs = options?.baseDelayMs ?? cfg.retryBaseDelayMs;
  const enforceBudget = options?.enforceBudget ?? false;
  let attempt = 0;

  while (true) {
    if (enforceBudget) {
      // Durably reserve an allowance slot BEFORE every provider attempt (initial + retries).
      const reservation = await reserveAiRequestBudget({
        now: options?.now ?? new Date(),
        overrideDailyLimit: options?.overrideDailyLimit,
        timeoutMs: options?.timeoutMs,
      });
      if (!reservation.allowed) {
        throw new AiBudgetExhaustedError(reservation.reason, reservation.code);
      }
    }
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      const willRetry =
        attempt <= maxRetries &&
        isRetryableProviderError(err) &&
        (!options?.active || options.active());

      if (!willRetry) {
        throw err;
      }

      // Record error telemetry for the already-reserved failed attempt without double-counting requestCount.
      if (enforceBudget) {
        await recordAiRequestOutcome({
          outcome: "ERROR",
          errorCode: "RETRYABLE_PROVIDER_ERROR",
          errorMessage: err instanceof Error ? err.message : String(err),
          now: options?.now ?? new Date(),
          alreadyReserved: true,
        });
      }

      const delay = baseDelayMs * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export function sanitizeProviderError(message: string): string {
  return message
    .replace(/sk-[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .slice(0, 300);
}

function emptyUsageStatus(dateKey: string, dailyLimit: number, now = new Date()): AiUsageStatus {
  return {
    dateKey,
    dailyLimit,
    requestsToday: 0,
    remainingBudget: dailyLimit,
    successCount: 0,
    errorCount: 0,
    fallbackCount: 0,
    screenedCount: 0,
    acceptedCount: 0,
    rejectedCount: 0,
    activeRequests: activeAiRequests,
    maxConcurrentRequests: getAiBudgetConfig().maxConcurrentRequests,
    lastSuccessAt: null,
    lastResearchCycleAt: null,
    lastErrorAt: null,
    lastErrorMessage: null,
    providerErrors: {},
    billingPausedUntil: billingPausedUntilMs > now.getTime() ? new Date(billingPausedUntilMs).toISOString() : null,
    trackingAvailable: true,
    trackingError: null,
  };
}

function unavailableUsageStatus(
  dateKey: string,
  dailyLimit: number,
  trackingError: string,
  now = new Date()
): AiUsageStatus {
  const prev = lastKnownDbUsage.get(dateKey);
  const cfg = getAiBudgetConfig();
  return {
    dateKey,
    dailyLimit,
    // Preserve last known consumed count if available, or report dailyLimit so an exhausted budget NEVER appears replenished.
    requestsToday: prev ? prev.requestsToday : dailyLimit,
    remainingBudget: 0,
    successCount: prev?.successCount ?? 0,
    errorCount: prev?.errorCount ?? 0,
    fallbackCount: prev?.fallbackCount ?? 0,
    screenedCount: prev?.screenedCount ?? 0,
    acceptedCount: prev?.acceptedCount ?? 0,
    rejectedCount: prev?.rejectedCount ?? 0,
    activeRequests: activeAiRequests,
    maxConcurrentRequests: cfg.maxConcurrentRequests,
    lastSuccessAt: prev?.lastSuccessAt ?? null,
    lastResearchCycleAt: prev?.lastResearchCycleAt ?? null,
    lastErrorAt: prev?.lastErrorAt ?? null,
    lastErrorMessage: prev?.lastErrorMessage ?? trackingError,
    providerErrors: prev?.providerErrors ? { ...prev.providerErrors } : {},
    billingPausedUntil: billingPausedUntilMs > now.getTime() ? new Date(billingPausedUntilMs).toISOString() : null,
    trackingAvailable: false,
    trackingError,
  };
}

function rowToUsageStatus(
  row: {
    dateKey: string;
    requestCount: number;
    successCount: number;
    errorCount: number;
    fallbackCount: number;
    screenedCount: number;
    acceptedCount: number;
    rejectedCount: number;
    lastSuccessAt: Date | null;
    lastResearchCycleAt: Date | null;
    lastErrorAt: Date | null;
    lastErrorMessage: string | null;
    providerErrorsJson: string;
  },
  dailyLimit: number,
  now: Date
): AiUsageStatus {
  const cfg = getAiBudgetConfig();
  let providerErrors: Record<string, number> = {};
  try {
    const parsed = JSON.parse(row.providerErrorsJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      providerErrors = parsed as Record<string, number>;
    }
  } catch {
    providerErrors = {};
  }
  const status: AiUsageStatus = {
    dateKey: row.dateKey,
    dailyLimit,
    requestsToday: row.requestCount,
    remainingBudget: Math.max(0, dailyLimit - row.requestCount),
    successCount: row.successCount,
    errorCount: row.errorCount,
    fallbackCount: row.fallbackCount,
    screenedCount: row.screenedCount,
    acceptedCount: row.acceptedCount,
    rejectedCount: row.rejectedCount,
    activeRequests: activeAiRequests,
    maxConcurrentRequests: cfg.maxConcurrentRequests,
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    lastResearchCycleAt: row.lastResearchCycleAt?.toISOString() ?? null,
    lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
    lastErrorMessage: row.lastErrorMessage,
    providerErrors,
    billingPausedUntil: billingPausedUntilMs > now.getTime() ? new Date(billingPausedUntilMs).toISOString() : null,
    trackingAvailable: true,
    trackingError: null,
  };
  lastKnownDbUsage.set(row.dateKey, status);
  return status;
}

export async function getAiUsageStatus(
  now = new Date(),
  options?: { timeoutMs?: number }
): Promise<AiUsageStatus> {
  const cfg = getAiBudgetConfig();
  const dateKey = utcDateKey(now);

  if (!process.env.DATABASE_URL) {
    const cached = memoryLedger.get(dateKey) ?? emptyUsageStatus(dateKey, cfg.dailyRequestLimit, now);
    return {
      ...cached,
      dailyLimit: cfg.dailyRequestLimit,
      remainingBudget: Math.max(0, cfg.dailyRequestLimit - cached.requestsToday),
      activeRequests: activeAiRequests,
      maxConcurrentRequests: cfg.maxConcurrentRequests,
      billingPausedUntil: billingPausedUntilMs > now.getTime() ? new Date(billingPausedUntilMs).toISOString() : null,
      trackingAvailable: true,
      trackingError: null,
    };
  }

  const timeoutMs = budgetQueryTimeoutMs(options?.timeoutMs);
  try {
    const db = await withBoundedDbTimeout(getDb(), timeoutMs, "AI usage database connection");
    const row = await withBoundedDbTimeout(
      db.aiUsageLedger.findUnique({ where: { dateKey } }),
      timeoutMs,
      "AI usage ledger lookup"
    );
    if (!row) {
      const fresh = emptyUsageStatus(dateKey, cfg.dailyRequestLimit, now);
      lastKnownDbUsage.set(dateKey, fresh);
      return fresh;
    }
    return rowToUsageStatus(row, cfg.dailyRequestLimit, now);
  } catch (error) {
    const isTimeout = isDatabaseTimeoutError(error);
    const trackingError = sanitizePersistenceErrorMessage(
      error,
      isTimeout
        ? "AI usage ledger lookup timed out."
        : "AI usage ledger is unavailable; paid AI requests paused fail-closed."
    );
    logger.error("ai_budget.tracking_unavailable", {
      dateKey,
      timeout: isTimeout,
      message: trackingError,
    });
    return unavailableUsageStatus(dateKey, cfg.dailyRequestLimit, trackingError, now);
  }
}

export async function canConsumeAiBudget(
  now = new Date(),
  overrideDailyLimit?: number,
  options?: { timeoutMs?: number }
): Promise<{ allowed: boolean; code: AiBudgetBlockCode; reason?: string; status: AiUsageStatus }> {
  const status = await getAiUsageStatus(now, options);
  const limit = overrideDailyLimit ?? status.dailyLimit;

  if (!status.trackingAvailable) {
    return {
      allowed: false,
      code: "AI_BUDGET_UNAVAILABLE",
      reason: `AI usage tracking is unavailable; paid AI requests paused fail-closed (${status.trackingError ?? "database error"}).`,
      status,
    };
  }

  if (billingPausedUntilMs > now.getTime()) {
    return {
      allowed: false,
      code: "AI_BILLING_PAUSED",
      reason: `AI provider paused until ${new Date(billingPausedUntilMs).toISOString()} due to billing/quota exhaustion.`,
      status,
    };
  }

  if (status.requestsToday >= limit) {
    return {
      allowed: false,
      code: "AI_BUDGET_EXHAUSTED",
      reason: `Daily AI request budget reached (${status.requestsToday}/${limit}).`,
      status,
    };
  }

  return { allowed: true, code: "OK", status };
}

/**
 * Concurrency-safe, durable AI request reservation executed BEFORE invoking any paid AI provider.
 * Uses a PostgreSQL transaction + per-day advisory lock to serialize concurrent research cycles
 * and atomically increment `requestCount` only when below the configured daily allowance.
 * Fails closed whenever usage cannot be verified or reserved.
 */
export async function reserveAiRequestBudget(options?: {
  now?: Date;
  overrideDailyLimit?: number;
  timeoutMs?: number;
}): Promise<AiBudgetReservationResult> {
  const now = options?.now ?? new Date();
  const cfg = getAiBudgetConfig();
  const limit = options?.overrideDailyLimit ?? cfg.dailyRequestLimit;
  const dateKey = utcDateKey(now);

  if (billingPausedUntilMs > now.getTime()) {
    const status = await getAiUsageStatus(now, { timeoutMs: options?.timeoutMs });
    return {
      allowed: false,
      code: "AI_BILLING_PAUSED",
      reason: `AI provider paused until ${new Date(billingPausedUntilMs).toISOString()} due to billing/quota exhaustion.`,
      status,
    };
  }

  // Isolated in-memory mode (used only when DATABASE_URL is explicitly empty in unit tests)
  if (!process.env.DATABASE_URL) {
    const curr = memoryLedger.get(dateKey) ?? emptyUsageStatus(dateKey, cfg.dailyRequestLimit, now);
    if (curr.requestsToday >= limit) {
      const snapshot: AiUsageStatus = {
        ...curr,
        dailyLimit: cfg.dailyRequestLimit,
        remainingBudget: Math.max(0, limit - curr.requestsToday),
        activeRequests: activeAiRequests,
        maxConcurrentRequests: cfg.maxConcurrentRequests,
        trackingAvailable: true,
        trackingError: null,
      };
      return {
        allowed: false,
        code: "AI_BUDGET_EXHAUSTED",
        reason: `Daily AI request budget reached (${curr.requestsToday}/${limit}).`,
        status: snapshot,
      };
    }
    curr.requestsToday += 1;
    curr.remainingBudget = Math.max(0, cfg.dailyRequestLimit - curr.requestsToday);
    curr.trackingAvailable = true;
    curr.trackingError = null;
    memoryLedger.set(dateKey, curr);
    return {
      allowed: true,
      code: "OK",
      reservationId: randomUUID(),
      dateKey,
      status: {
        ...curr,
        dailyLimit: cfg.dailyRequestLimit,
        remainingBudget: Math.max(0, limit - curr.requestsToday),
        activeRequests: activeAiRequests,
        maxConcurrentRequests: cfg.maxConcurrentRequests,
      },
    };
  }

  // Authoritative PostgreSQL atomic reservation with per-UTC-day advisory lock
  const timeoutMs = budgetQueryTimeoutMs(options?.timeoutMs);
  try {
    const db = await withBoundedDbTimeout(getDb(), timeoutMs, "AI reservation database connection");
    const txResult = await withBoundedDbTimeout(
      db.$transaction(async (tx) => {
        const lockKey = `shadow-trader:ai-budget:${dateKey}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        const existing = await tx.aiUsageLedger.findUnique({ where: { dateKey } });
        const currentCount = existing?.requestCount ?? 0;
        if (currentCount >= limit) {
          return { reserved: false as const, row: existing, currentCount };
        }
        const updated = await tx.aiUsageLedger.upsert({
          where: { dateKey },
          create: {
            dateKey,
            requestCount: 1,
            updatedAt: now,
          },
          update: {
            requestCount: { increment: 1 },
            updatedAt: now,
          },
        });
        return { reserved: true as const, row: updated, currentCount: updated.requestCount };
      }),
      timeoutMs,
      "AI request budget reservation"
    );

    if (!txResult.reserved) {
      const status = txResult.row
        ? rowToUsageStatus(txResult.row, cfg.dailyRequestLimit, now)
        : emptyUsageStatus(dateKey, cfg.dailyRequestLimit, now);
      return {
        allowed: false,
        code: "AI_BUDGET_EXHAUSTED",
        reason: `Daily AI request budget reached (${txResult.currentCount}/${limit}).`,
        status: { ...status, remainingBudget: Math.max(0, limit - txResult.currentCount) },
      };
    }

    const status = rowToUsageStatus(txResult.row, cfg.dailyRequestLimit, now);
    return {
      allowed: true,
      code: "OK",
      reservationId: randomUUID(),
      dateKey,
      status: { ...status, remainingBudget: Math.max(0, limit - status.requestsToday) },
    };
  } catch (error) {
    const isTimeout = isDatabaseTimeoutError(error);
    const trackingError = sanitizePersistenceErrorMessage(
      error,
      isTimeout
        ? "AI usage reservation timed out; paid provider call blocked fail-closed."
        : "Failed to durably reserve AI request budget; paid provider call blocked fail-closed."
    );
    logger.error("ai_budget.reservation_failed", {
      dateKey,
      timeout: isTimeout,
      message: trackingError,
    });
    return {
      allowed: false,
      code: isTimeout ? "AI_BUDGET_UNAVAILABLE" : "AI_BUDGET_RESERVATION_FAILED",
      reason: trackingError,
      status: unavailableUsageStatus(dateKey, cfg.dailyRequestLimit, trackingError, now),
    };
  }
}

export async function recordAiRequestOutcome(params: {
  outcome: "SUCCESS" | "FALLBACK" | "ERROR";
  errorCode?: string | null;
  errorMessage?: string | null;
  now?: Date;
  alreadyReserved?: boolean;
}): Promise<AiUsageStatus> {
  const now = params.now ?? new Date();
  const cfg = getAiBudgetConfig();
  const dateKey = utcDateKey(now);
  const sanitizedMsg = params.errorMessage ? sanitizeProviderError(params.errorMessage) : null;
  const alreadyReserved = params.alreadyReserved === true;

  if (params.outcome !== "SUCCESS" && isBillingOrQuotaFailure(params.errorCode, sanitizedMsg)) {
    billingPausedUntilMs = now.getTime() + cfg.providerCooldownMs;
  }

  if (!process.env.DATABASE_URL) {
    const curr = memoryLedger.get(dateKey) ?? emptyUsageStatus(dateKey, cfg.dailyRequestLimit, now);
    if (!alreadyReserved) {
      curr.requestsToday += 1;
    }
    if (params.outcome === "SUCCESS") {
      curr.successCount += 1;
      curr.lastSuccessAt = now.toISOString();
    } else if (params.outcome === "FALLBACK") {
      curr.fallbackCount += 1;
      curr.errorCount += 1;
      curr.lastErrorAt = now.toISOString();
      curr.lastErrorMessage = sanitizedMsg;
      const key = params.errorCode || "FALLBACK";
      curr.providerErrors[key] = (curr.providerErrors[key] ?? 0) + 1;
    } else {
      curr.errorCount += 1;
      curr.lastErrorAt = now.toISOString();
      curr.lastErrorMessage = sanitizedMsg;
      const key = params.errorCode || "PROVIDER_ERROR";
      curr.providerErrors[key] = (curr.providerErrors[key] ?? 0) + 1;
    }
    curr.remainingBudget = Math.max(0, cfg.dailyRequestLimit - curr.requestsToday);
    curr.billingPausedUntil =
      billingPausedUntilMs > now.getTime() ? new Date(billingPausedUntilMs).toISOString() : null;
    memoryLedger.set(dateKey, curr);
    return { ...curr };
  }

  const timeoutMs = budgetQueryTimeoutMs();
  try {
    const db = await withBoundedDbTimeout(getDb(), timeoutMs, "AI outcome database connection");
    const updated = await withBoundedDbTimeout(
      db.$transaction(async (tx) => {
        const lockKey = `shadow-trader:ai-budget:${dateKey}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
        const existing = await tx.aiUsageLedger.findUnique({ where: { dateKey } });
        let providerErrors: Record<string, number> = {};
        if (existing) {
          try {
            providerErrors = JSON.parse(existing.providerErrorsJson) as Record<string, number>;
          } catch {
            providerErrors = {};
          }
        }
        if (params.outcome !== "SUCCESS") {
          const code = params.errorCode || params.outcome;
          providerErrors[code] = (providerErrors[code] ?? 0) + 1;
        }

        return tx.aiUsageLedger.upsert({
          where: { dateKey },
          create: {
            dateKey,
            requestCount: 1,
            successCount: params.outcome === "SUCCESS" ? 1 : 0,
            errorCount: params.outcome === "SUCCESS" ? 0 : 1,
            fallbackCount: params.outcome === "FALLBACK" ? 1 : 0,
            lastSuccessAt: params.outcome === "SUCCESS" ? now : null,
            lastErrorAt: params.outcome === "SUCCESS" ? null : now,
            lastErrorMessage: params.outcome === "SUCCESS" ? null : sanitizedMsg,
            providerErrorsJson: JSON.stringify(providerErrors),
            updatedAt: now,
          },
          update: {
            ...(!alreadyReserved ? { requestCount: { increment: 1 } } : {}),
            ...(params.outcome === "SUCCESS"
              ? { successCount: { increment: 1 }, lastSuccessAt: now }
              : {
                  errorCount: { increment: 1 },
                  ...(params.outcome === "FALLBACK" ? { fallbackCount: { increment: 1 } } : {}),
                  lastErrorAt: now,
                  lastErrorMessage: sanitizedMsg,
                  providerErrorsJson: JSON.stringify(providerErrors),
                }),
            updatedAt: now,
          },
        });
      }),
      timeoutMs,
      "Record AI request outcome"
    );
    return rowToUsageStatus(updated, cfg.dailyRequestLimit, now);
  } catch (error) {
    const trackingError = sanitizePersistenceErrorMessage(
      error,
      "Failed to update AI usage ledger; paid AI requests paused fail-closed."
    );
    logger.error("ai_budget.outcome_write_failed", {
      dateKey,
      alreadyReserved,
      message: trackingError,
    });
    return unavailableUsageStatus(dateKey, cfg.dailyRequestLimit, trackingError, now);
  }
}

export async function recordResearchCycleCounters(params: {
  screened: number;
  accepted: number;
  rejected: number;
  now?: Date;
}): Promise<void> {
  const now = params.now ?? new Date();
  const cfg = getAiBudgetConfig();
  const dateKey = utcDateKey(now);

  if (!process.env.DATABASE_URL) {
    const curr = memoryLedger.get(dateKey) ?? emptyUsageStatus(dateKey, cfg.dailyRequestLimit, now);
    curr.screenedCount += params.screened;
    curr.acceptedCount += params.accepted;
    curr.rejectedCount += params.rejected;
    curr.lastResearchCycleAt = now.toISOString();
    memoryLedger.set(dateKey, curr);
    return;
  }

  try {
    const db = await getDb();
    await db.aiUsageLedger.upsert({
      where: { dateKey },
      create: {
        dateKey,
        screenedCount: params.screened,
        acceptedCount: params.accepted,
        rejectedCount: params.rejected,
        lastResearchCycleAt: now,
        updatedAt: now,
      },
      update: {
        screenedCount: { increment: params.screened },
        acceptedCount: { increment: params.accepted },
        rejectedCount: { increment: params.rejected },
        lastResearchCycleAt: now,
        updatedAt: now,
      },
    });
  } catch {
    // Non-fatal counter update; never relaxes requestCount budget enforcement
  }
}
