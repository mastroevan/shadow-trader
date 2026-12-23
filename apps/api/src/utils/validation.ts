import { z } from "zod";
import { isValidTickerFormat } from "./symbols";

const SAFE_HTTP_URL = z
  .string()
  .trim()
  .max(2048, "URL must be at most 2048 characters.")
  .refine(
    (value) => {
      if (!value) return true;
      try {
        const parsed = new URL(value);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "URL must use http:// or https://." }
  );

const finiteNumber = z
  .union([z.number(), z.string()])
  .transform((val, ctx) => {
    if (typeof val === "number") {
      if (!Number.isFinite(val)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Value must be a finite number." });
        return z.NEVER;
      }
      return val;
    }
    const trimmed = val.trim();
    if (!trimmed) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Value must be a finite number." });
      return z.NEVER;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Value must be a finite number." });
      return z.NEVER;
    }
    return parsed;
  });

const optionalNullablePositivePrice = finiteNumber
  .refine((val) => val > 0, {
    message: "Price must be a positive finite number.",
  })
  .nullable()
  .optional();

const optionalNullableNonNegative = finiteNumber
  .refine((val) => val >= 0, {
    message: "Value must be a non-negative finite number.",
  })
  .nullable()
  .optional();

const optionalNullableFinite = finiteNumber.nullable().optional();

const tickerSymbolSchema = z
  .string({ message: "Symbol must be a string." })
  .trim()
  .min(1, "Please enter a symbol.")
  .max(24, "Symbol must be at most 24 characters.")
  .refine((value) => isValidTickerFormat(value), {
    message: "Invalid ticker format.",
  });

const newsItemSchema = z.object({
  headline: z.string().trim().max(500).optional(),
  source: z.string().trim().max(120).optional(),
  url: SAFE_HTTP_URL.optional().or(z.literal("")),
});

export const marketSnapshotBodySchema = z.object({
  symbol: tickerSymbolSchema,
  assetClass: z.enum(["stock", "crypto"]).optional(),
  exchange: z.string().trim().max(64).optional(),
  timeframe: z.enum(["1m", "5m", "15m", "1h", "1d"]).optional(),
});

export const analyzeSetupBodySchema = z.object({
  symbol: tickerSymbolSchema,
  assetClass: z.enum(["stock", "crypto"]).optional(),
  exchange: z.string().trim().max(64).optional(),
  timeframe: z.enum(["1m", "5m", "15m", "1h", "1d"]).optional(),
  provider: z.string().trim().max(40).optional(),
  model: z.string().trim().max(80).optional(),
});

export const compareSetupsBodySchema = z.object({
  symbol: tickerSymbolSchema,
  assetClass: z.enum(["stock", "crypto"]).optional(),
  exchange: z.string().trim().max(64).optional(),
  timeframe: z.enum(["1m", "5m", "15m", "1h", "1d"]).optional(),
  targets: z
    .array(
      z.object({
        provider: z.string().trim().min(1).max(40),
        model: z.string().trim().min(1).max(80).optional(),
      })
    )
    .max(5, "A maximum of 5 model targets can be compared at once.")
    .optional(),
});

export const backtestRunBodySchema = z.object({
  symbol: tickerSymbolSchema,
  assetClass: z.enum(["stock", "crypto"]).optional(),
  strategy: z.enum(["BREAKOUT_MOMENTUM", "VWAP_PULLBACK", "MEAN_REVERSION"]).optional(),
  lookbackDays: finiteNumber
    .refine(Number.isInteger, { message: "lookbackDays must be a whole number." })
    .refine((v) => v >= 7 && v <= 365, {
      message: "lookbackDays must be between 7 and 365.",
    })
    .optional(),
  timeframe: z.enum(["1m", "5m", "15m", "1h", "1d"]).optional(),
  initialCapital: finiteNumber
    .refine((v) => Number(v.toFixed(2)) === v, { message: "initialCapital must have at most two decimal places." })
    .refine((v) => v >= 100 && v <= 100_000_000, {
      message: "initialCapital must be between 100 and 100,000,000.",
    })
    .optional(),
  riskPerTradePercent: finiteNumber
    .refine((v) => v > 0 && v <= 10, {
      message: "riskPerTradePercent must be greater than 0 and at most 10.",
    })
    .optional(),
  minRiskReward: finiteNumber
    .refine((v) => v >= 0.5 && v <= 20, {
      message: "minRiskReward must be between 0.5 and 20.",
    })
    .optional(),
  feePercent: finiteNumber
    .refine((v) => v >= 0 && v <= 5, {
      message: "feePercent must be between 0 and 5.",
    })
    .optional(),
  slippagePercent: finiteNumber
    .refine((v) => v >= 0 && v <= 5, {
      message: "slippagePercent must be between 0 and 5.",
    })
    .optional(),
  allowSynthetic: z.boolean().optional(),
});

export const createWatchlistBodySchema = z.object({
  symbol: tickerSymbolSchema,
  direction: z.string().trim().max(32).optional(),
  suggestedAction: z.string().trim().max(64).optional(),
  confidenceScore: z
    .union([z.null(), z.undefined(), z.number().finite().min(0).max(1)])
    .optional(),
  startPrice: optionalNullablePositivePrice,
  entryPrice: optionalNullablePositivePrice,
  stopLoss: optionalNullablePositivePrice,
  takeProfit: optionalNullablePositivePrice,
  thesis: z.string().max(4000).optional(),
  entryTrigger: z.string().max(1000).optional(),
  invalidation: z.string().max(1000).optional(),
  entryZone: z.string().max(500).optional(),
  stopLossTrigger: z.string().max(500).optional(),
  takeProfitTrigger: z.string().max(500).optional(),
  watchConditions: z.array(z.string().max(500)).max(10).optional(),
  riskExplanation: z.string().max(2000).optional(),
  news: z.array(newsItemSchema).max(10).optional(),
  traceId: z.string().max(128).optional(),
  volumeConfirmation: z.boolean().nullable().optional(),
  volumeRatio: optionalNullableNonNegative,
  trendStrength: finiteNumber
    .refine((v) => v >= 0 && v <= 1, {
      message: "trendStrength must be between 0 and 1.",
    })
    .nullable()
    .optional(),
  marketCondition: z.string().max(120).optional(),
  triggerType: z.string().max(120).optional(),
  timeHorizon: z.string().max(64).optional(),
});

export const updatePaperTradeBodySchema = z.object({
  currentPrice: optionalNullablePositivePrice,
  stopLoss: optionalNullablePositivePrice,
  takeProfit: optionalNullablePositivePrice,
  notes: z.string().max(2000).optional(),
});

export const openPaperTradeBodySchema = z.object({
  entryPrice: optionalNullablePositivePrice,
  stopLoss: optionalNullablePositivePrice,
  takeProfit: optionalNullablePositivePrice,
  fees: optionalNullableFinite,
  slippage: optionalNullableFinite,
  notes: z.string().max(2000).optional(),
});

export const closeTradeBodySchema = z.object({
  outcome: z.enum(["Win", "Loss"], {
    message: "Outcome must be Win or Loss.",
  }),
  exitPrice: optionalNullablePositivePrice,
  notes: z.string().max(2000).optional(),
});

export const executeBrokerBodySchema = z.object({
  confirmationId: z.string().max(128).optional(),
  executionMode: z.enum(["PAPER", "LIVE"]).optional(),
  notes: z.string().max(2000).optional(),
});

export const listThesesQuerySchema = z.object({
  symbol: z
    .string()
    .trim()
    .max(24)
    .refine((v) => v === "" || isValidTickerFormat(v), {
      message: "Symbol filter must be a valid ticker format.",
    })
    .optional(),
  status: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .pipe(
      z.enum(["ACTIVE", "TRIGGERED", "INVALIDATED", "EXPIRED"], {
        message: "Status filter must be ACTIVE, TRIGGERED, INVALIDATED, or EXPIRED.",
      })
    )
    .optional(),
  limit: z.coerce.number().int().min(1).max(250).optional(),
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
});

export const updateThesisOutcomeBodySchema = z.object({
  status: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .pipe(
      z.enum(["TRIGGERED", "INVALIDATED", "EXPIRED"], {
        message: "Outcome status must be TRIGGERED, INVALIDATED, or EXPIRED.",
      })
    ),
  finalPrice: optionalNullablePositivePrice,
  notes: z.string().max(1000).optional(),
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
});

export const agentThesisResponseSchema = z
  .object({
    symbol: z.string().trim().min(1),
    direction: z.enum(["BULLISH", "BEARISH", "NEUTRAL"]),
    thesis: z.string().trim().min(1),
    confidenceScore: z.number().finite().min(0).max(1),
    suggestedAction: z.string().trim().min(1),
    setup: z
      .object({
        bias: z.enum(["LONG", "SHORT", "NEUTRAL"]),
        setupType: z.string().trim().min(1),
      })
      .passthrough(),
    traceId: z.string().trim().min(1).max(128).optional(),
  })
  .passthrough();

export function formatZodError(error: z.ZodError): {
  error: "VALIDATION_ERROR";
  message: string;
  details: Array<{ path: string; message: string }>;
} {
  const details = error.issues.map((issue) => ({
    path: issue.path.join(".") || "body",
    message: issue.message,
  }));
  const first = details[0];
  const message = first
    ? first.path === "body"
      ? first.message
      : `${first.path}: ${first.message}`
    : "Invalid request payload.";
  return {
    error: "VALIDATION_ERROR",
    message,
    details,
  };
}

export function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
