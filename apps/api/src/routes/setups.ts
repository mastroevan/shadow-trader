import { asyncHandler } from "../middleware/asyncHandler";
import { Router } from "express";
import { safeInternalErrorMessage } from "../middleware/errorHandler";
import { getCandleSource, getMarketSnapshot, isValidMarketQuote } from "../services/marketSnapshot";
import { startMarketSnapshotStream } from "../services/marketStream";
import {
  analyzeSetup,
  compareSetups,
  getAgentModelRegistry,
  SetupAnalysisError,
} from "../services/setupAnalysis";
import { isValidTickerFormat, resolveInstrument } from "../utils/symbols";
import { BacktestValidationError, runBacktest } from "../services/backtesting";
import {
  analyzeSetupBodySchema,
  backtestRunBodySchema,
  compareSetupsBodySchema,
  formatZodError,
  marketSnapshotBodySchema,
} from "../utils/validation";

const router = Router();

router.post("/market/snapshot", asyncHandler(async (req, res) => {
  try {
    const body = req.body ?? {};
    const rawSymbol = String(body.symbol ?? "").trim();
    if (!rawSymbol) {
      return res.status(400).json({
        error: "MISSING_SYMBOL",
        message: "Please enter a symbol.",
      });
    }

    const parsed = marketSnapshotBodySchema.safeParse(body);
    if (!parsed.success) {
      const symbolIssue = parsed.error.issues.find((i) => i.path[0] === "symbol");
      if (symbolIssue) {
        return res.status(400).json({ error: "INVALID_SYMBOL", message: symbolIssue.message });
      }
      return res.status(400).json(formatZodError(parsed.error));
    }

    const originalInput = parsed.data.symbol;
    const instrument = resolveInstrument({
      symbol: originalInput,
      assetClass: parsed.data.assetClass,
      exchange: parsed.data.exchange,
      timeframe: parsed.data.timeframe,
    });
    const snapshot = await getMarketSnapshot(instrument);

    if (!isValidMarketQuote(snapshot.quote)) {
      return res.status(400).json({
        error: "NO_QUOTE_FOUND",
        message: `No quote found for ${originalInput}.`,
        originalInput,
        instrument,
        quote: snapshot.quote,
      });
    }

    return res.json({
      quote: snapshot.quote,
      candles: snapshot.candles,
      technicals: snapshot.technicals,
      meta: {
        symbol: instrument.displaySymbol || instrument.symbol,
        instrument,
        originalInput,
        refreshedAt: new Date().toISOString(),
        quoteSource: snapshot.quote.source,
        candleSource: getCandleSource(instrument),
        candleCount: snapshot.candles.length,
      },
    });
  } catch (error) {
    console.error("Market snapshot route failed:", error);

    return res.status(500).json({
      error: "MARKET_SNAPSHOT_FAILED",
      message: safeInternalErrorMessage(error, "Market snapshot request failed."),
    });
  }
}));

router.get("/market/stream", asyncHandler(async (req, res) => {
  const originalInput = String(req.query.symbol ?? "").trim();

  if (!originalInput) {
    return res.status(400).json({
      error: "MISSING_SYMBOL",
      message: "Please provide a symbol query parameter.",
    });
  }

  if (!isValidTickerFormat(originalInput)) {
    return res.status(400).json({ error: "INVALID_SYMBOL", message: "Invalid ticker format." });
  }

  const instrument = resolveInstrument({
    symbol: originalInput,
    assetClass: typeof req.query.assetClass === "string" ? req.query.assetClass : undefined,
    exchange: typeof req.query.exchange === "string" ? req.query.exchange : undefined,
    timeframe: typeof req.query.timeframe === "string" ? req.query.timeframe : undefined,
  });

  const intervalMs = Math.max(5000, Math.min(60000, Number(req.query.intervalMs) || 10000));

  await startMarketSnapshotStream({
    req,
    res,
    originalInput,
    instrument,
    intervalMs,
    fetchSnapshot: getMarketSnapshot,
    isValidQuote: isValidMarketQuote,
    getCandleSource,
  });
}));

router.get("/agent/models", asyncHandler(async (_req, res) => {
  try {
    const registry = await getAgentModelRegistry();
    return res.json(registry);
  } catch (error) {
    console.error("Agent models route failed:", error);
    return res.status(500).json({
      error: "AGENT_MODELS_FAILED",
      message: safeInternalErrorMessage(error, "Failed to fetch model registry."),
    });
  }
}));

router.post("/setups/analyze", asyncHandler(async (req, res) => {
  try {
    const body = req.body ?? {};
    const rawSymbol = String(body.symbol ?? "").trim();
    if (!rawSymbol) {
      return res.status(400).json({
        error: "MISSING_SYMBOL",
        message: "Please enter a symbol to analyze.",
      });
    }

    const parsed = analyzeSetupBodySchema.safeParse(body);
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }

    const analysis = await analyzeSetup({
      symbol: parsed.data.symbol,
      assetClass: parsed.data.assetClass,
      exchange: parsed.data.exchange,
      timeframe: parsed.data.timeframe,
      provider: parsed.data.provider,
      model: parsed.data.model,
    });

    return res.json(analysis);
  } catch (error) {
    if (error instanceof SetupAnalysisError) {
      return res.status(error.statusCode).json(error.payload);
    }

    console.error("Setup analyze route failed:", error);

    return res.status(500).json({
      error: "SETUP_ANALYZE_FAILED",
      message: safeInternalErrorMessage(error, "Setup analysis failed."),
    });
  }
}));

router.post("/setups/compare", asyncHandler(async (req, res) => {
  try {
    const body = req.body ?? {};
    const rawSymbol = String(body.symbol ?? "").trim();
    if (!rawSymbol) {
      return res.status(400).json({
        error: "MISSING_SYMBOL",
        message: "Please enter a symbol for model comparison.",
      });
    }

    const parsed = compareSetupsBodySchema.safeParse(body);
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }

    const result = await compareSetups({
      symbol: parsed.data.symbol,
      targets: parsed.data.targets,
      assetClass: parsed.data.assetClass,
      exchange: parsed.data.exchange,
      timeframe: parsed.data.timeframe,
    });

    return res.json(result);
  } catch (error) {
    if (error instanceof SetupAnalysisError) {
      return res.status(error.statusCode).json(error.payload);
    }

    console.error("Setup compare route failed:", error);
    return res.status(500).json({
      error: "SETUP_COMPARE_FAILED",
      message: safeInternalErrorMessage(error, "Failed to compare setup models."),
    });
  }
}));

router.post("/backtest/run", asyncHandler(async (req, res) => {
  try {
    const body = req.body ?? {};
    const rawSymbol = String(body.symbol ?? "").trim();
    if (!rawSymbol) {
      return res.status(400).json({
        error: "MISSING_SYMBOL",
        message: "Please enter a symbol for the backtest.",
      });
    }

    const parsed = backtestRunBodySchema.safeParse(body);
    if (!parsed.success) {
      return res.status(400).json(formatZodError(parsed.error));
    }

    const result = await runBacktest({
      symbol: parsed.data.symbol,
      assetClass: parsed.data.assetClass,
      strategy: parsed.data.strategy,
      lookbackDays: parsed.data.lookbackDays,
      timeframe: parsed.data.timeframe,
      initialCapital: parsed.data.initialCapital,
      riskPerTradePercent: parsed.data.riskPerTradePercent,
      minRiskReward: parsed.data.minRiskReward,
      feePercent: parsed.data.feePercent,
      slippagePercent: parsed.data.slippagePercent,
      allowSynthetic: parsed.data.allowSynthetic === true,
    });

    return res.json(result);
  } catch (error) {
    if (error instanceof BacktestValidationError) {
      return res.status(error.statusCode).json(error.payload);
    }

    console.error("Backtest route failed:", error);
    return res.status(500).json({
      error: "BACKTEST_FAILED",
      message: safeInternalErrorMessage(error, "Backtest execution failed."),
    });
  }
}));

export default router;
