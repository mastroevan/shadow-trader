export const STRATEGY_IDS = [
  "BREAKOUT_MOMENTUM",
  "VWAP_PULLBACK",
  "MEAN_REVERSION",
  "TREND_CONTINUATION",
  "RANGE_REVERSAL",
] as const;

export type StrategyId = (typeof STRATEGY_IDS)[number];
export type KnownOrUnknownStrategyId = StrategyId | "UNKNOWN";

export const MARKET_REGIMES = [
  "STRONG_BULLISH_TREND",
  "STRONG_BEARISH_TREND",
  "SIDEWAYS_RANGING",
  "HIGH_VOLATILITY",
  "LOW_VOLATILITY",
  "BREAKOUT_CONDITIONS",
  "MEAN_REVERSION_CONDITIONS",
  "UNCERTAIN_INSUFFICIENT_DATA",
] as const;

export type MarketRegime = (typeof MARKET_REGIMES)[number];

export const STRATEGY_STATES = [
  "INSUFFICIENT_DATA",
  "OBSERVATION",
  "ACTIVE",
  "PREFERRED",
  "REDUCED_PRIORITY",
  "SUSPENDED",
  "RECOVERY",
] as const;

export type StrategyState = (typeof STRATEGY_STATES)[number];

export const TRADE_ORIGINS = [
  "AUTONOMOUS_PAPER",
  "MANUAL_PAPER",
  "SIMULATED_BROKER",
  "DEMO",
  "BACKTEST",
  "SYNTHETIC",
] as const;

export type TradeOrigin = (typeof TRADE_ORIGINS)[number];

export const OPTIMIZATION_POLICY_VERSION = "v1.0.0";

export type StrategyDefinition = {
  id: StrategyId;
  version: string;
  name: string;
  description: string;
  supportedAssetClasses: Array<"stock" | "crypto">;
  backtestMappedStrategy: "BREAKOUT_MOMENTUM" | "VWAP_PULLBACK" | "MEAN_REVERSION";
  /**
   * Structural setup compatibility (NOT a profitability claim — profitability
   * must be established by forward-tested evidence in the performance engine).
   */
  structuralRegimes: MarketRegime[];
};

export const STRATEGY_CATALOG: Record<StrategyId, StrategyDefinition> = {
  BREAKOUT_MOMENTUM: {
    id: "BREAKOUT_MOMENTUM",
    version: "v1",
    name: "Breakout Momentum",
    description: "Range expansion above/below recent resistance/support confirmed by relative volume.",
    supportedAssetClasses: ["stock", "crypto"],
    backtestMappedStrategy: "BREAKOUT_MOMENTUM",
    structuralRegimes: ["BREAKOUT_CONDITIONS", "STRONG_BULLISH_TREND", "STRONG_BEARISH_TREND"],
  },
  VWAP_PULLBACK: {
    id: "VWAP_PULLBACK",
    version: "v1",
    name: "VWAP Pullback",
    description: "Trend-aligned pullback and reclaim around intraday VWAP with confirming momentum.",
    supportedAssetClasses: ["stock", "crypto"],
    backtestMappedStrategy: "VWAP_PULLBACK",
    structuralRegimes: ["STRONG_BULLISH_TREND", "STRONG_BEARISH_TREND", "LOW_VOLATILITY"],
  },
  MEAN_REVERSION: {
    id: "MEAN_REVERSION",
    version: "v1",
    name: "Mean Reversion",
    description: "Stretched price deviations returning toward statistical mean in range-bound conditions.",
    supportedAssetClasses: ["stock", "crypto"],
    backtestMappedStrategy: "MEAN_REVERSION",
    structuralRegimes: ["MEAN_REVERSION_CONDITIONS", "SIDEWAYS_RANGING", "LOW_VOLATILITY"],
  },
  TREND_CONTINUATION: {
    id: "TREND_CONTINUATION",
    version: "v1",
    name: "Trend Continuation",
    description: "Directional follow-through aligned with EMA stack and sustained ADX trend strength.",
    supportedAssetClasses: ["stock", "crypto"],
    backtestMappedStrategy: "BREAKOUT_MOMENTUM",
    structuralRegimes: ["STRONG_BULLISH_TREND", "STRONG_BEARISH_TREND", "BREAKOUT_CONDITIONS"],
  },
  RANGE_REVERSAL: {
    id: "RANGE_REVERSAL",
    version: "v1",
    name: "Range Reversal",
    description: "Rejection near multi-bar support or resistance boundaries during sideways regimes.",
    supportedAssetClasses: ["stock", "crypto"],
    backtestMappedStrategy: "MEAN_REVERSION",
    structuralRegimes: ["SIDEWAYS_RANGING", "MEAN_REVERSION_CONDITIONS"],
  },
};

export function isKnownStrategyId(value: unknown): value is StrategyId {
  return typeof value === "string" && (STRATEGY_IDS as readonly string[]).includes(value);
}

/**
 * Deterministic mapping from setup metadata/text to a canonical strategy ID.
 * Returns "UNKNOWN" when no reliable strategy label or setup cue is present.
 */
export function resolveStrategyId(input: {
  strategyId?: string | null;
  strategy?: string | null;
  setupType?: string | null;
  triggerType?: string | null;
  entryTrigger?: string | null;
}): { strategyId: KnownOrUnknownStrategyId; strategyVersion: string } {
  if (isKnownStrategyId(input.strategyId)) {
    return {
      strategyId: input.strategyId,
      strategyVersion: STRATEGY_CATALOG[input.strategyId].version,
    };
  }

  const combined = [
    input.strategyId ?? "",
    input.strategy ?? "",
    input.setupType ?? "",
    input.triggerType ?? "",
    input.entryTrigger ?? "",
  ]
    .join(" ")
    .toUpperCase();

  if (!combined.trim()) {
    return { strategyId: "UNKNOWN", strategyVersion: "unknown" };
  }

  if (combined.includes("VWAP") || combined.includes("PULLBACK") || combined.includes("RETEST") || combined.includes("DIP")) {
    return { strategyId: "VWAP_PULLBACK", strategyVersion: STRATEGY_CATALOG.VWAP_PULLBACK.version };
  }
  if (combined.includes("MEAN_REVERSION") || combined.includes("MEAN REVERSION") || combined.includes("BOLLINGER")) {
    return { strategyId: "MEAN_REVERSION", strategyVersion: STRATEGY_CATALOG.MEAN_REVERSION.version };
  }
  if (combined.includes("REVERSAL") || combined.includes("RANGE")) {
    return { strategyId: "RANGE_REVERSAL", strategyVersion: STRATEGY_CATALOG.RANGE_REVERSAL.version };
  }
  if (combined.includes("TREND") || combined.includes("CONTINUATION") || combined.includes("EMA")) {
    return { strategyId: "TREND_CONTINUATION", strategyVersion: STRATEGY_CATALOG.TREND_CONTINUATION.version };
  }
  if (combined.includes("BREAKOUT") || combined.includes("MOMENTUM") || combined.includes("SCALP")) {
    return { strategyId: "BREAKOUT_MOMENTUM", strategyVersion: STRATEGY_CATALOG.BREAKOUT_MOMENTUM.version };
  }

  return { strategyId: "UNKNOWN", strategyVersion: "unknown" };
}

export function getStrategyLabel(strategyId: string): string {
  if (isKnownStrategyId(strategyId)) {
    return STRATEGY_CATALOG[strategyId].name;
  }
  return strategyId === "UNKNOWN" ? "Unattributed / Legacy" : strategyId;
}

export function getMarketRegimeLabel(regime: string): string {
  switch (regime) {
    case "STRONG_BULLISH_TREND":
      return "Strong Bullish Trend";
    case "STRONG_BEARISH_TREND":
      return "Strong Bearish Trend";
    case "SIDEWAYS_RANGING":
      return "Sideways / Ranging";
    case "HIGH_VOLATILITY":
      return "High Volatility";
    case "LOW_VOLATILITY":
      return "Low Volatility";
    case "BREAKOUT_CONDITIONS":
      return "Breakout Conditions";
    case "MEAN_REVERSION_CONDITIONS":
      return "Mean-Reversion Conditions";
    default:
      return "Uncertain / Insufficient Data";
  }
}
