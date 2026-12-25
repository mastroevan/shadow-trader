import { randomUUID } from "node:crypto";
import { tradeRiskConfig } from "./tradeRiskConfig";
import { getCandleSource, getMarketSnapshot, isValidMarketQuote } from "./marketSnapshot";
import { createThesisRecord } from "./theses";
import { fetchJsonWithTimeout, fetchTextWithTimeout, RequestTimeoutError } from "../utils/fetchWithTimeout";
import { deriveAgentEndpointUrl, resolveAgentAnalyzeUrl } from "../utils/agentUrl";
import { getRequestId } from "../utils/logger";
import { generateSignals } from "../utils/signals";
import { reconcileThesisRiskReward, type RiskRewardMetrics } from "../utils/riskReward";
import { getAliasSuggestion, isValidTickerFormat, resolveInstrument } from "../utils/symbols";
import { agentThesisResponseSchema } from "../utils/validation";
import type {
  Instrument,
  MarketNewsItem,
  MarketQuote,
  MarketSnapshot,
  TechnicalIndicators,
} from "../types/market";

const AGENT_TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS ?? 95000);

function agentHeaders(): Record<string, string> {
  const key = process.env.AGENT_INTERNAL_KEY?.trim() ?? "";
  const requestId = getRequestId();
  return {
    ...(key ? { "x-agent-key": key } : {}),
    ...(requestId ? { "x-request-id": requestId } : {}),
  };
}

export type SetupAnalysisInput = {
  symbol: string;
  assetClass?: unknown;
  exchange?: unknown;
  timeframe?: unknown;
  provider?: string;
  model?: string;
  preferredStrategy?: string;
  marketRegime?: string;
  strategyContext?: {
    strategyId: string;
    strategyName: string;
    state: string;
    score: number;
    marketRegime: string;
  };
};

export type ModelComparisonItem = {
  provider: string;
  model: string;
  success: boolean;
  thesis?: Record<string, unknown>;
  riskFields?: DerivedTradeRiskFields;
  riskRewardMetrics?: RiskRewardMetrics;
  error?: string;
};

export type ModelConsensus = {
  symbol: string;
  majorityBias: string;
  majorityDirection: string;
  agreementScore: number | null;
  averageConfidence: number;
  modelsCompared: number;
  totalTargets?: number;
  failedTargets?: number;
  divergenceDetected: boolean;
};

export type SetupComparisonResult = {
  symbol: string;
  consensus: ModelConsensus;
  comparisons: ModelComparisonItem[];
  quote: MarketQuote;
  candles: MarketSnapshot["candles"];
  signalDetails?: ReturnType<typeof generateSignals>;
  signals?: string[];
  news?: MarketNewsItem[];
  instrument?: Instrument;
  candleSource: ReturnType<typeof getCandleSource>;
};

export type DerivedTradeRiskFields = {
  volumeConfirmation: boolean;
  volumeRatio: number | null;
  trendStrength: number | null;
  marketCondition: string;
  triggerType?: string;
};

export type SetupAnalysisResult = {
  thesis: Record<string, unknown>;
  traceId: string;
  thesisRecord: Awaited<ReturnType<typeof createThesisRecord>>;
  thesisRecordId: string;
  agentStatus: "AI_AGENT" | "RULE_BASED_FALLBACK";
  agentFailure?: {
    reason: string;
    message: string;
  };
  quote: MarketQuote;
  candles: MarketSnapshot["candles"];
  signals: string[];
  signalDetails: ReturnType<typeof generateSignals>;
  riskFields: DerivedTradeRiskFields;
  riskRewardMetrics: RiskRewardMetrics;
  news: MarketNewsItem[];
  technicals: TechnicalIndicators | null;
  meta: {
    symbol: string;
    instrument: Instrument;
    originalInput: string;
    analyzedAt: string;
    quoteSource: MarketQuote["source"];
    candleSource: ReturnType<typeof getCandleSource>;
    candleCount: number;
  };
};

export class SetupAnalysisError extends Error {
  statusCode: number;
  payload: Record<string, unknown>;

  constructor(statusCode: number, payload: Record<string, unknown>) {
    super(String(payload.message ?? payload.error ?? "Setup analysis failed."));
    this.statusCode = statusCode;
    this.payload = payload;
  }
}

export async function analyzeSetup(input: SetupAnalysisInput): Promise<SetupAnalysisResult> {
  const originalInput = input.symbol.trim();

  if (!originalInput) {
    throw new SetupAnalysisError(400, {
      error: "MISSING_SYMBOL",
      message: "Please enter a ticker symbol.",
    });
  }

  if (!isValidTickerFormat(originalInput)) {
    throw new SetupAnalysisError(400, { error: "INVALID_SYMBOL", message: "Invalid ticker format." });
  }
  const instrument = resolveInstrument({
    symbol: originalInput,
    assetClass: input.assetClass,
    exchange: input.exchange,
    timeframe: input.timeframe,
  });
  const snapshot = await getMarketSnapshot(instrument);
  const { quote, candles, news, technicals } = snapshot;
  const symbol = instrument.displaySymbol || instrument.symbol;

  if (!isValidMarketQuote(quote)) {
    const suggestion = getAliasSuggestion(originalInput);

    throw new SetupAnalysisError(400, {
      error: "NO_QUOTE_FOUND",
      message: suggestion
        ? `No quote found for ${originalInput}. Did you mean ${suggestion}?`
        : `No quote found for ${originalInput}. Try NVDA, AAPL, BTC, BTC/USD, or ETH-USD.`,
      originalInput,
      symbol: instrument.symbol,
      instrument,
      suggestion,
      quote,
    });
  }

  const signalDetails = generateSignals({
    instrument,
    quote,
    candles,
    news,
    technicals,
  });

  const newsSignals = news.slice(0, 5).map((item) => {
    return `News headline from ${item.source}: ${item.headline}. ${item.summary}`;
  });

  const signals = [
    ...signalDetails.map((signal) => {
      return `${signal.label}: ${signal.value}. ${signal.interpretation}`;
    }),
    ...newsSignals,
  ];
  const agentPayload = {
    symbol,
    originalInput,
    provider: input.provider,
    model: input.model,
    instrument,
    quote,
    candles,
    signals,
    signalDetails,
    technicals,
    news,
    news_context: newsSignals.join("\n"),
    ...(input.preferredStrategy ? { preferredStrategy: input.preferredStrategy } : {}),
    ...(input.marketRegime ? { marketRegime: input.marketRegime } : {}),
    ...(input.strategyContext ? { strategyContext: input.strategyContext } : {}),
  };

  const { thesis: rawThesis, traceId, agentStatus, agentFailure } = await getAgentThesis({
    symbol,
    instrument,
    quote,
    candles,
    signals: signalDetails,
    signalStrings: signals,
    news,
    technicals,
    agentPayload,
  });

  const { thesis, riskReward: riskRewardMetrics } = reconcileThesisRiskReward(rawThesis);

  const thesisRecord = await createThesisRecord({
    symbol,
    direction: getThesisString(thesis, "direction", "NEUTRAL"),
    suggestedAction: getThesisString(thesis, "suggestedAction", "WATCH"),
    confidenceScore: getThesisNumber(thesis, "confidenceScore"),
    thesis,
    evidence: {
      quote,
      candles,
      signals,
      signalDetails,
      news,
      technicals,
    },
    traceId,
    initialPrice: quote.price,
    timeHorizon: getThesisString(thesis, "timeHorizon", "1W"),
  });

  const riskFields = deriveTradeRiskFields(thesis, signalDetails);

  return {
    thesis,
    traceId,
    thesisRecord,
    thesisRecordId: thesisRecord.id,
    agentStatus,
    agentFailure,
    quote,
    candles,
    signals,
    signalDetails,
    riskFields,
    riskRewardMetrics,
    news,
    technicals,
    meta: {
      symbol,
      instrument,
      originalInput,
      analyzedAt: new Date().toISOString(),
      quoteSource: quote.source,
      candleSource: getCandleSource(instrument),
      candleCount: candles.length,
    },
  };
}

export function deriveTradeRiskFields(
  thesis: Record<string, unknown>,
  signals: ReturnType<typeof generateSignals>
): DerivedTradeRiskFields {
  const volumeSignal = signals.find((signal) => signal.type === "VOLUME_SPIKE");
  const volumeRatio = typeof volumeSignal?.value === "number" ? volumeSignal.value : null;
  // Measure directional coherence across signed trend signals so opposing signals cancel out.
  const signedTrendSignals = signals
    .filter((signal) =>
      ["INTRADAY_MOMENTUM", "EMA_ALIGNMENT", "VWAP_POSITION"].includes(signal.type ?? "")
    )
    .map((signal) =>
      typeof signal.value === "number" && Number.isFinite(signal.value)
        ? Math.max(-1, Math.min(1, signal.value / 2))
        : 0
    );
  const trendStrength =
    signedTrendSignals.length > 0
      ? Number(
          Math.abs(
            signedTrendSignals.reduce((sum, value) => sum + value, 0) / signedTrendSignals.length
          ).toFixed(2)
        )
      : null;

  const momentum = signals.find((signal) => signal.type === "INTRADAY_MOMENTUM");
  const momentumValue = typeof momentum?.value === "number" ? momentum.value : 0;
  const marketCondition =
    momentumValue > 0.75
      ? "Bullish momentum"
      : momentumValue < -0.75
        ? "Bearish momentum"
        : "Range-bound";

  const setup = thesis.setup as Record<string, unknown> | undefined;
  const setupType = typeof setup?.setupType === "string" ? setup.setupType : undefined;
  const triggerType = setupType && setupType !== "NO_TRADE" ? setupType : undefined;

  return {
    volumeConfirmation: volumeRatio !== null ? volumeRatio >= tradeRiskConfig.minVolumeRatio : false,
    volumeRatio,
    trendStrength,
    marketCondition,
    triggerType,
  };
}

type AgentThesisInput = {
  symbol: string;
  instrument: Instrument;
  quote: MarketQuote;
  candles: MarketSnapshot["candles"];
  signals: ReturnType<typeof generateSignals>;
  signalStrings: string[];
  news: MarketNewsItem[];
  technicals: TechnicalIndicators | null;
  agentPayload: Record<string, unknown>;
};

async function getAgentThesis(input: AgentThesisInput): Promise<{
  thesis: Record<string, unknown>;
  traceId: string;
  agentStatus: "AI_AGENT" | "RULE_BASED_FALLBACK";
  agentFailure?: {
    reason: string;
    message: string;
  };
}> {
  try {
    const { response: agentResponse, text: rawBody } = await fetchTextWithTimeout(
      resolveAgentAnalyzeUrl(),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...agentHeaders(),
        },
        body: JSON.stringify(input.agentPayload),
      },
      getSafeAgentTimeout()
    );

    if (!agentResponse.ok) {
      throw new Error(
        `The agent service failed to analyze the symbol. Status ${agentResponse.status}: ${rawBody}`
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      throw new Error("Agent returned non-JSON thesis payload.");
    }

    const validated = agentThesisResponseSchema.safeParse(parsedJson);
    if (!validated.success) {
      const summary = validated.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
        .join("; ");
      throw new Error(`Invalid thesis payload from agent: ${summary}`);
    }

    const thesis = validated.data as Record<string, unknown> & {
      traceId?: string;
    };

    return {
      thesis,
      // Per-analysis ID carried through the watchlist and shown in the UI.
      traceId: thesis.traceId ?? randomUUID(),
      agentStatus: "AI_AGENT",
    };
  } catch (error) {
    console.warn("Agent thesis failed; using rule-based fallback:", error);

    const traceId = `fallback-${randomUUID()}`;
    const agentFailure = describeAgentFailure(error);

    return {
      thesis: buildFallbackThesis(input, traceId),
      traceId,
      agentStatus: "RULE_BASED_FALLBACK",
      agentFailure,
    };
  }
}

function getSafeAgentTimeout() {
  return Number.isFinite(AGENT_TIMEOUT_MS) && AGENT_TIMEOUT_MS >= 5000
    ? AGENT_TIMEOUT_MS
    : 95000;
}

export function describeAgentFailure(error: unknown) {
  const errObj = error instanceof Error ? error : null;
  const cause = errObj && "cause" in errObj ? (errObj as Error & { cause?: unknown }).cause : undefined;
  const causeCode =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : errObj && "code" in errObj
        ? String((errObj as Error & { code?: unknown }).code ?? "")
        : "";
  const message = errObj ? errObj.message : String(error);
  const combined = `${message} ${cause instanceof Error ? cause.message : ""} ${causeCode}`.toLowerCase();

  if (
    error instanceof RequestTimeoutError ||
    errObj?.name === "TimeoutError" ||
    errObj?.name === "AbortError" ||
    causeCode === "ETIMEDOUT" ||
    causeCode === "UND_ERR_HEADERS_TIMEOUT" ||
    causeCode === "UND_ERR_BODY_TIMEOUT" ||
    combined.includes("timed out") ||
    combined.includes("timeout")
  ) {
    return {
      reason: "TIMEOUT",
      message,
    };
  }

  if (
    ["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"].includes(
      causeCode
    ) ||
    combined.includes("econnrefused") ||
    combined.includes("enotfound") ||
    combined.includes("econnreset") ||
    combined.includes("fetch failed") ||
    combined.includes("failed to fetch")
  ) {
    return {
      reason: "AGENT_UNREACHABLE",
      message,
    };
  }

  if (
    combined.includes("api key") ||
    combined.includes("credential") ||
    combined.includes("status 401") ||
    combined.includes("status 403")
  ) {
    return {
      reason: "AGENT_CONFIG",
      message,
    };
  }

  if (
    combined.includes("resource_exhausted") ||
    combined.includes("quota") ||
    combined.includes("prepayment credits") ||
    combined.includes("billing") ||
    combined.includes("status 402") ||
    combined.includes("status 429")
  ) {
    return {
      reason: "AGENT_QUOTA",
      message,
    };
  }

  if (
    combined.includes("non-json") ||
    combined.includes("invalid thesis payload") ||
    combined.includes("invalid json")
  ) {
    return {
      reason: "INVALID_AGENT_RESPONSE",
      message,
    };
  }

  return {
    reason: "AGENT_ERROR",
    message,
  };
}

function buildFallbackThesis(input: AgentThesisInput, traceId: string) {
  const priceChangePct =
    input.quote.price > 0 && input.quote.previousClose > 0
      ? ((input.quote.price - input.quote.previousClose) / input.quote.previousClose) * 100
      : 0;
  const vwapSignal = input.signals.find((signal) => signal.type === "VWAP_POSITION");
  const emaSignal = input.signals.find((signal) => signal.type === "EMA_ALIGNMENT");
  const momentumSignal = input.signals.find((signal) => signal.type === "INTRADAY_MOMENTUM");
  const newsSentiment = input.signals.find((signal) => signal.type === "NEWS_SENTIMENT");
  const direction =
    priceChangePct > 1
      ? "BULLISH"
      : priceChangePct < -1
        ? "BEARISH"
        : "NEUTRAL";
  const suggestedAction = direction === "NEUTRAL" ? "WATCH" : "ALERT";
  const headline = input.news[0]?.headline;

  return {
    symbol: input.symbol,
    direction,
    thesis:
      `Rule-based fallback thesis for ${input.symbol}: price is ${priceChangePct.toFixed(2)}% versus the previous close. ` +
      `${asSentence(vwapSignal?.interpretation ?? emaSignal?.interpretation ?? "Intraday trend context is limited.")} ` +
      `${headline ? `Latest headline reviewed: ${headline}` : "No recent headline was available."}`,
    strategy: direction === "NEUTRAL" ? "No-trade review" : "Intraday momentum",
    tradingStyle: "Day Trading",
    analysisTimeframe: input.instrument.timeframe,
    expectedHold: "Intraday only; reassess before the next session or major liquidity handoff.",
    analysisReason:
      "Fallback selected intraday analysis from the available chart because the AI agent did not complete a full timeframe and style decision.",
    confidenceScore: 0.35,
    bullishFactors: [
      priceChangePct > 0
        ? `Price is up ${priceChangePct.toFixed(2)}% versus the previous close.`
        : "The setup remains watchable while price action stabilizes.",
      vwapSignal?.interpretation ?? emaSignal?.interpretation ?? "Intraday indicator data was partially available.",
    ],
    bearishFactors: [
      priceChangePct < 0
        ? `Price is down ${Math.abs(priceChangePct).toFixed(2)}% versus the previous close.`
        : "The fallback thesis has lower confidence because the AI agent did not complete.",
      momentumSignal?.interpretation ?? newsSentiment?.interpretation ?? "Intraday momentum could not be fully evaluated.",
    ],
    riskExplanation:
      "This is a degraded rule-based fallback because the AI agent did not return in time. Treat it as a lower-confidence note, not a full AI thesis.",
    suggestedAction,
    timeHorizon: "1W",
    traceId,
    setup: {
      bias:
        direction === "BULLISH"
          ? "LONG"
          : direction === "BEARISH"
            ? "SHORT"
            : "NEUTRAL",
      setupType: direction === "NEUTRAL" ? "NO_TRADE" : "SCALP",
      entryZone: "Wait for confirmation around the current price before paper-trade entry.",
      stopLoss: "Use the nearest intraday invalidation level from VWAP, EMA, or range structure.",
      takeProfit: "Target the next intraday range boundary or a minimum 1.5R paper-trade exit.",
      riskReward: "At least 1.5:1 preferred before tracking as an active setup.",
      maxHoldTime: "Intraday only; reassess before the next session or major liquidity handoff.",
      warnings: [
        "Fallback setup generated without a completed AI agent response.",
        "Confirm liquidity, spread, and candle structure before treating this as tradable.",
      ],
    },
    tradePlan: {
      entryTrigger:
        direction === "BEARISH"
          ? "Watch for continued downside below the current price and confirmation from new signals."
          : "Watch for follow-through above the current price and confirmation from new signals.",
      invalidation:
        direction === "BEARISH"
          ? "Reassess if price recovers and signals turn positive."
          : "Reassess if price weakens or signals turn negative.",
      watchConditions: [
        "Re-run AI analysis when the agent service is responsive.",
        "Monitor price movement versus the thesis start price.",
        "Review new headlines before acting on this setup.",
      ],
    },
    watchlistEntry: {
      symbol: input.symbol,
      reason: "Fallback thesis generated after AI agent timeout or failure.",
      direction,
      confidenceScore: 0.35,
      createdAt: new Date().toISOString(),
    },
  };
}

function asSentence(text: string) {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

export function getThesisString(
  thesis: unknown,
  key: string,
  fallback: string
): string {
  if (!thesis || typeof thesis !== "object" || !(key in thesis)) {
    return fallback;
  }

  const value = (thesis as Record<string, unknown>)[key];

  return typeof value === "string" && value.trim() ? value : fallback;
}

export function getThesisNumber(thesis: unknown, key: string): number | null {
  if (!thesis || typeof thesis !== "object" || !(key in thesis)) {
    return null;
  }

  const value = (thesis as Record<string, unknown>)[key];

  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export async function getAgentModelRegistry() {
  const modelsUrl = deriveAgentEndpointUrl("/models") ?? "http://localhost:8000/models";
  try {
    const { response: res, data } = await fetchJsonWithTimeout(modelsUrl, { headers: agentHeaders() }, 5000);
    if (res.ok && data && typeof data === "object" && "providers" in data &&
        Array.isArray(data.providers) && data.providers.length > 0) {
      return { source: "agent" as const, providers: data.providers };
    }
  } catch {
    // Fallback to static registry if agent service is down or in standalone mode
  }

  return {
    source: "fallback" as const,
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        is_configured: false,
        default_fast: "gpt-4o-mini",
        default_deep: "gpt-4o",
        models: [
          { id: "gpt-4o-mini", name: "GPT-4o Mini", tier: "fast" },
          { id: "gpt-4o", name: "GPT-4o", tier: "deep" },
        ],
      },
      {
        id: "anthropic",
        name: "Anthropic Claude",
        is_configured: false,
        default_fast: "claude-haiku-4-5-20251001",
        default_deep: "claude-sonnet-4-5-20250929",
        models: [
          { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", tier: "fast" },
          { id: "claude-sonnet-4-5-20250929", name: "Claude Sonnet 4.5", tier: "deep" },
        ],
      },
      {
        id: "google",
        name: "Google Gemini",
        is_configured: false,
        default_fast: "gemini-3.5-flash-lite",
        default_deep: "gemini-3.8-flash",
        models: [
          { id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite", tier: "fast" },
          { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", tier: "deep" },
        ],
      },
    ],
  };
}

export const MAX_COMPARE_TARGETS = 5;

export async function compareSetups(input: {
  symbol: string;
  targets?: Array<{ provider: string; model?: string }>;
  assetClass?: unknown;
  exchange?: unknown;
  timeframe?: unknown;
  preferredStrategy?: string;
  marketRegime?: string;
  strategyContext?: SetupAnalysisInput["strategyContext"];
}): Promise<SetupComparisonResult> {
  const originalInput = input.symbol.trim();
  if (!originalInput) {
    throw new SetupAnalysisError(400, {
      error: "MISSING_SYMBOL",
      message: "Please enter a ticker symbol.",
    });
  }

  // The agent owns provider credentials and configured model defaults.
  const requestedTargets = input.targets ?? [];

  if (requestedTargets.length > MAX_COMPARE_TARGETS) {
    throw new SetupAnalysisError(400, {
      error: "TOO_MANY_TARGETS",
      message: `At most ${MAX_COMPARE_TARGETS} models can be compared at once.`,
    });
  }

  const targets = requestedTargets.map((target) => {
    const provider = typeof target?.provider === "string" ? target.provider.trim().toLowerCase() : "";
    const model = typeof target?.model === "string" && target.model.trim() ? target.model.trim() : undefined;
    if (!provider) {
      throw new SetupAnalysisError(400, {
        error: "INVALID_COMPARE_TARGET",
        message: "Each comparison target must specify a provider.",
      });
    }
    return { provider, ...(model ? { model } : {}) };
  });

  if (!isValidTickerFormat(originalInput)) {
    throw new SetupAnalysisError(400, { error: "INVALID_SYMBOL", message: "Invalid ticker format." });
  }
  const instrument = resolveInstrument({
    symbol: originalInput,
    assetClass: input.assetClass,
    exchange: input.exchange,
    timeframe: input.timeframe,
  });
  const snapshot = await getMarketSnapshot(instrument);
  const { quote, candles, news, technicals } = snapshot;
  const symbol = instrument.displaySymbol || instrument.symbol;

  if (!isValidMarketQuote(quote)) {
    throw new SetupAnalysisError(400, {
      error: "NO_QUOTE_FOUND",
      message: `No quote found for ${originalInput}.`,
      symbol,
    });
  }

  const signalDetails = generateSignals({ instrument, quote, candles, news, technicals });
  const newsSignals = news.slice(0, 5).map((item) => `Headline from ${item.source}: ${item.headline}. ${item.summary}`);
  const signals = [
    ...signalDetails.map((signal) => `${signal.label}: ${signal.value}. ${signal.interpretation}`),
    ...newsSignals,
  ];

  const analysisPayload = {
    symbol,
    originalInput,
    instrument,
    quote,
    candles,
    signals,
    signalDetails,
    technicals,
    news,
    news_context: newsSignals.join("\n"),
    ...(input.preferredStrategy ? { preferredStrategy: input.preferredStrategy } : {}),
    ...(input.marketRegime ? { marketRegime: input.marketRegime } : {}),
    ...(input.strategyContext ? { strategyContext: input.strategyContext } : {}),
  };

  const compareUrl = deriveAgentEndpointUrl("/analyze/compare") ?? "http://localhost:8000/analyze/compare";

  let res: Response;
  let rawCompareText: string;
  try {
    const fetched = await fetchTextWithTimeout(
      compareUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...agentHeaders() },
        body: JSON.stringify({
          targets,
          analysis: analysisPayload,
        }),
      },
      getSafeAgentTimeout()
    );
    res = fetched.response;
    rawCompareText = fetched.text;
  } catch (err) {
    throw new SetupAnalysisError(502, {
      error: "AGENT_COMPARE_UNREACHABLE",
      message:
        err instanceof Error
          ? `AI agent comparison service could not be reached: ${err.message}`
          : "AI agent comparison service could not be reached.",
      symbol,
    });
  }

  let parsedBody: Record<string, unknown> = {};
  try {
    parsedBody = rawCompareText.trim()
      ? (JSON.parse(rawCompareText) as Record<string, unknown>)
      : {};
  } catch {
    if (res.ok) {
      throw new SetupAnalysisError(502, {
        error: "INVALID_AGENT_COMPARE_RESPONSE",
        message: "AI agent returned non-JSON comparison output.",
        symbol,
      });
    }
  }

  if (!res.ok) {
    const detail =
      typeof parsedBody.detail === "string"
        ? parsedBody.detail
        : typeof parsedBody.message === "string"
          ? parsedBody.message
          : `Agent comparison failed with status ${res.status}.`;
    throw new SetupAnalysisError(res.status >= 400 && res.status < 500 ? res.status : 502, {
      error: "AGENT_COMPARE_FAILED",
      message: detail,
      symbol,
    });
  }

  const data = parsedBody as {
    symbol?: string;
    consensus?: ModelConsensus;
    comparisons?: ModelComparisonItem[];
  };

  if (!data || !data.consensus || !Array.isArray(data.comparisons)) {
    throw new SetupAnalysisError(502, {
      error: "INVALID_AGENT_COMPARE_RESPONSE",
      message: "AI agent returned an invalid model comparison payload.",
      symbol,
    });
  }

  return {
    symbol,
    consensus: data.consensus,
    comparisons: data.comparisons.map(item => {
      if (!item.success || !item.thesis) return item;
      const { thesis: reconciledThesis, riskReward } = reconcileThesisRiskReward(item.thesis);
      return {
        ...item,
        thesis: { ...reconciledThesis, traceId: randomUUID() },
        riskFields: deriveTradeRiskFields(reconciledThesis, signalDetails),
        riskRewardMetrics: riskReward,
      };
    }),
    quote,
    candles,
    signalDetails,
    signals,
    news,
    candleSource: getCandleSource(instrument),
    instrument,
  };
}

