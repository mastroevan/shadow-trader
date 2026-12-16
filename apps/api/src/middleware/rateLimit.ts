import { rateLimit } from "express-rate-limit";
import type { RequestHandler } from "express";

function readRateLimitNumber(envVar: string, fallback: number): number {
  const raw = process.env[envVar]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : fallback;
}

function isRateLimitEnabled(): boolean {
  const configured = process.env.RATE_LIMIT_ENABLED?.trim().toLowerCase();
  if (configured === "true" || configured === "1") return true;
  if (configured === "false" || configured === "0") return false;
  return process.env.NODE_ENV !== "test";
}

function createTierLimiter(options: {
  windowMsEnv: string;
  defaultWindowMs: number;
  maxEnv: string;
  defaultMax: number;
  tierName: string;
}): RequestHandler {
  return rateLimit({
    windowMs: readRateLimitNumber(options.windowMsEnv, options.defaultWindowMs),
    limit: () => readRateLimitNumber(options.maxEnv, options.defaultMax),
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => !isRateLimitEnabled(),
    handler: (_req, res) => {
      res.status(429).json({
        error: "RATE_LIMIT_EXCEEDED",
        tier: options.tierName,
        message: "Too many requests. Please wait before trying again.",
      });
    },
  });
}

export function createRateLimiters() {
  return {
    general: createTierLimiter({
      windowMsEnv: "RATE_LIMIT_WINDOW_MS",
      defaultWindowMs: 60_000,
      maxEnv: "RATE_LIMIT_GENERAL_MAX",
      defaultMax: 120,
      tierName: "general",
    }),
    expensive: createTierLimiter({
      windowMsEnv: "RATE_LIMIT_WINDOW_MS",
      defaultWindowMs: 60_000,
      maxEnv: "RATE_LIMIT_EXPENSIVE_MAX",
      defaultMax: 20,
      tierName: "expensive",
    }),
    execution: createTierLimiter({
      windowMsEnv: "RATE_LIMIT_WINDOW_MS",
      defaultWindowMs: 60_000,
      maxEnv: "RATE_LIMIT_EXECUTION_MAX",
      defaultMax: 30,
      tierName: "execution",
    }),
  };
}
