import { isValidTickerFormat } from "../utils/symbols";
import { asyncHandler } from "../middleware/asyncHandler";
import { Router, type ErrorRequestHandler } from "express";
import {
  clearLedgerEntries,
  deleteLedgerEntry,
  deleteWatchlistEntry,
  evaluateWatchlistRiskGate,
  listLedgerEntries,
  listTradeEntries,
  listWatchlistEntries,
  moveWatchlistEntry,
  openPaperTradeEntry,
  skipPendingWatchlistConfirmation,
  updatePaperTradeEntry,
  upsertWatchlistEntry,
  WatchlistConflictError,
} from "../services/watchlist";
import { closeBrokerTrade } from "../services/brokers/brokerManager";
import { BrokerRejectionError } from "../services/brokers/types";
import {
  normalizeTimeHorizon,
  normalizeWatchlistStatus,
  parseNullableNumber,
  parseTradeQuantity,
  isWatchlistStatus,
} from "../services/watchlistFields";

const router = Router();

router.get("/watchlist", asyncHandler(async (_req, res) => {
  const entries = await listWatchlistEntries();

  return res.json({ entries });
}));

router.get("/trade-list", asyncHandler(async (_req, res) => {
  const entries = await listTradeEntries();

  return res.json({ entries });
}));

router.get("/trust-ledger", asyncHandler(async (_req, res) => {
  const entries = await listLedgerEntries();

  return res.json({ entries });
}));

router.post("/watchlist", asyncHandler(async (req, res) => {
  const symbol = String(req.body.symbol ?? "").trim().toUpperCase();

  if (!symbol) {
    return res.status(400).json({
      error: "MISSING_SYMBOL",
      message: "A symbol is required to add a watchlist entry.",
    });
  }

  if (!isValidTickerFormat(symbol)) {
    return res.status(400).json({ error: "INVALID_SYMBOL", message: "Invalid ticker format." });
  }
  const { entry, created } = await upsertWatchlistEntry({
    symbol,
    direction: typeof req.body.direction === "string" ? req.body.direction : "NEUTRAL",
    suggestedAction: String(req.body.suggestedAction ?? "WATCH"),
    confidenceScore:
      typeof req.body.confidenceScore === "number"
        ? req.body.confidenceScore
        : null,
    startPrice: parseNullableNumber(req.body.startPrice),
    entryPrice: parseNullableNumber(req.body.entryPrice),
    thesis: String(req.body.thesis ?? ""),
    entryTrigger: String(req.body.entryTrigger ?? "Watch for signal confirmation."),
    invalidation: String(req.body.invalidation ?? "Reassess if the original thesis breaks."),
    entryZone:
      typeof req.body.entryZone === "string" ? req.body.entryZone : undefined,
    stopLossTrigger:
      typeof req.body.stopLossTrigger === "string"
        ? req.body.stopLossTrigger
        : undefined,
    takeProfitTrigger:
      typeof req.body.takeProfitTrigger === "string"
        ? req.body.takeProfitTrigger
        : undefined,
    watchConditions: Array.isArray(req.body.watchConditions)
      ? req.body.watchConditions.map(String).slice(0, 5)
      : [],
    riskExplanation:
      typeof req.body.riskExplanation === "string"
        ? req.body.riskExplanation
        : undefined,
    news: Array.isArray(req.body.news)
      ? req.body.news.slice(0, 5).map((item: { headline?: unknown; source?: unknown; url?: unknown }) => ({
          headline: typeof item.headline === "string" ? item.headline : undefined,
          source: typeof item.source === "string" ? item.source : undefined,
          url: typeof item.url === "string" ? item.url : undefined,
        }))
      : [],
    traceId:
      typeof req.body.traceId === "string" ? req.body.traceId : undefined,
    volumeConfirmation:
      typeof req.body.volumeConfirmation === "boolean" ? req.body.volumeConfirmation : null,
    volumeRatio: parseNullableNumber(req.body.volumeRatio),
    trendStrength: parseNullableNumber(req.body.trendStrength),
    marketCondition:
      typeof req.body.marketCondition === "string" ? req.body.marketCondition : undefined,
    triggerType:
      typeof req.body.triggerType === "string" ? req.body.triggerType : undefined,
    timeHorizon: normalizeTimeHorizon(req.body.timeHorizon),
    status: "Watching",
  });

  return res.status(created ? 201 : 200).json({ entry });
}));

router.patch("/watchlist/:id/status", asyncHandler(async (req, res) => {
  const nextStatus = normalizeWatchlistStatus(req.body.status);
  if (
    !isWatchlistStatus(req.body.status) ||
    nextStatus === "Watching" ||
    nextStatus === "Triggered Review" ||
    nextStatus === "Pending Confirmation"
  ) {
    return res.status(400).json({
      error: "INVALID_WATCHLIST_STATUS",
      message: "Status must be Triggered, Invalidated, or Expired.",
    });
  }
  const move = await moveWatchlistEntry(req.params.id, nextStatus);

  if (move && "rejected" in move) {
    return res.status(422).json({
      error: "RISK_GATE_REJECTED",
      message: "This setup did not pass the risk gate.",
      reasons: move.reasons,
    });
  }

  if (!move) {
    return res.status(404).json({
      error: "WATCHLIST_ENTRY_NOT_FOUND",
      message: "No watchlist entry was found for that id.",
    });
  }

  return res.json({ entry: move.entry });
}));

router.post("/watchlist/:id/paper-trade", asyncHandler(async (req, res) => {
  const quantity = parseTradeQuantity(req.body.quantity);
  if (quantity === null) {
    return res.status(400).json({ error: "INVALID_QUANTITY", message: "Quantity must be a finite number." });
  }
  const move = await openPaperTradeEntry(req.params.id, {
    entryPrice: parseNullableNumber(req.body.entryPrice),
    quantity,
    stopLoss: parseNullableNumber(req.body.stopLoss),
    takeProfit: parseNullableNumber(req.body.takeProfit),
    fees: parseNullableNumber(req.body.fees),
    slippage: parseNullableNumber(req.body.slippage),
    notes: typeof req.body.notes === "string" ? req.body.notes : undefined,
  });

  if (move && "rejected" in move) {
    return res.status(422).json({
      error: "RISK_GATE_REJECTED",
      message: "This setup did not pass the risk gate.",
      reasons: move.reasons,
    });
  }

  if (!move) {
    return res.status(404).json({
      error: "WATCHLIST_ENTRY_NOT_FOUND",
      message: "No watchlist entry was found for that id.",
    });
  }

  return res.status(201).json({ entry: move.entry });
}));

router.post("/watchlist/:id/evaluate-gate", asyncHandler(async (req, res) => {
  const result = await evaluateWatchlistRiskGate(req.params.id);

  if (!result) {
    return res.status(404).json({
      error: "WATCHLIST_ENTRY_NOT_FOUND",
      message: "No watchlist entry was found for that id.",
    });
  }

  return res.json(result);
}));

router.post("/watchlist/:id/skip-confirmation", asyncHandler(async (req, res) => {
  const entry = await skipPendingWatchlistConfirmation(req.params.id);

  if (!entry) {
    return res.status(404).json({
      error: "WATCHLIST_ENTRY_NOT_FOUND",
      message: "No pending watchlist entry was found for that id.",
    });
  }

  return res.json({ entry });
}));

router.patch("/paper-trades/:id", asyncHandler(async (req, res) => {
  const entry = await updatePaperTradeEntry(req.params.id, {
    currentPrice: parseNullableNumber(req.body.currentPrice),
    stopLoss: parseNullableNumber(req.body.stopLoss),
    takeProfit: parseNullableNumber(req.body.takeProfit),
    notes: typeof req.body.notes === "string" ? req.body.notes : undefined,
  });

  if (!entry) {
    return res.status(404).json({
      error: "PAPER_TRADE_NOT_FOUND",
      message: "No active paper trade was found for that id.",
    });
  }

  return res.json({ entry });
}));

router.patch("/trade-list/:id/close", asyncHandler(async (req, res) => {
  const outcome = String(req.body.outcome ?? "");

  if (outcome !== "Win" && outcome !== "Loss") {
    return res.status(400).json({
      error: "INVALID_TRADE_OUTCOME",
      message: "Outcome must be Win or Loss.",
    });
  }

  const entry = await closeBrokerTrade(req.params.id, outcome, {
    exitPrice: parseNullableNumber(req.body.exitPrice),
    notes: typeof req.body.notes === "string" ? req.body.notes : undefined,
  });

  if (!entry) {
    return res.status(404).json({
      error: "TRADE_ENTRY_NOT_FOUND",
      message: "No trade entry was found for that id.",
    });
  }

  if (!("recordType" in entry)) return res.status(202).json({ entry, pending: true });
  return res.json({ entry });
}));

router.delete("/watchlist/:id", asyncHandler(async (req, res) => {
  const deleted = await deleteWatchlistEntry(req.params.id);

  if (!deleted) {
    return res.status(404).json({
      error: "WATCHLIST_ENTRY_NOT_FOUND",
      message: "No watchlist entry was found for that id.",
    });
  }

  return res.status(204).send();
}));

router.delete("/trust-ledger/:id", asyncHandler(async (req, res) => {
  const deleted = await deleteLedgerEntry(req.params.id);

  if (!deleted) {
    return res.status(404).json({
      error: "LEDGER_ENTRY_NOT_FOUND",
      message: "No trust ledger entry was found for that id.",
    });
  }

  return res.status(204).send();
}));

router.delete("/trust-ledger", asyncHandler(async (_req, res) => {
  const deletedCount = await clearLedgerEntries();

  return res.json({ deletedCount });
}));

const watchlistErrorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (error instanceof WatchlistConflictError) {
    res.status(409).json({
      error: error.code,
      message: error.message,
    });
    return;
  }
  if (error instanceof BrokerRejectionError) {
    res.status(400).json({
      error: error.code,
      message: error.message,
    });
    return;
  }
  next(error);
};

router.use(watchlistErrorHandler);

export default router;
