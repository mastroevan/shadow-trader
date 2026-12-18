import { asyncHandler } from "../middleware/asyncHandler";
import { Router, type ErrorRequestHandler } from "express";
import { z } from "zod";
import { triggerDemoEntry } from "../services/automation";
import {
  clearLedgerEntries,
  deleteProofEntry,
  deleteLedgerEntry,
  deleteWatchlistEntry,
  evaluateWatchlistRiskGate,
  listLedgerEntries,
  listTradeEntries,
  listWatchlistEntries,
  moveWatchlistEntry,
  openPaperTradeEntry,
  proofEntryId,
  skipPendingWatchlistConfirmation,
  updatePaperTradeEntry,
  upsertWatchlistEntry,
  WatchlistConflictError,
} from "../services/watchlist";
import { BrokerRejectionError } from "../services/brokers/types";
import {
  normalizeTimeHorizon,
  normalizeWatchlistStatus,
  parseTradeQuantity,
  isWatchlistStatus,
} from "../services/watchlistFields";
import {
  createWatchlistBodySchema,
  formatZodError,
  openPaperTradeBodySchema,
  updatePaperTradeBodySchema,
} from "../utils/validation";
import { handleCloseTradeRequest } from "./tradeClose";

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

const proofToken = z.string().uuid();

const saveSetup = (proofKind?: "analysis" | "demo") => asyncHandler(async (req, res) => {
  const proof = proofKind && { kind: proofKind, token: proofToken.parse(req.get("x-proof-token")) };
  const body = req.body ?? {};
  const rawSymbol = String(body.symbol ?? "").trim().toUpperCase();

  if (!rawSymbol) {
    return res.status(400).json({
      error: "MISSING_SYMBOL",
      message: "A symbol is required to add a watchlist entry.",
    });
  }

  const parsed = createWatchlistBodySchema.safeParse({
    ...body,
    symbol: rawSymbol,
  });
  if (!parsed.success) {
    const symbolIssue = parsed.error.issues.find((i) => i.path[0] === "symbol");
    if (symbolIssue) {
      return res.status(400).json({ error: "INVALID_SYMBOL", message: symbolIssue.message });
    }
    return res.status(400).json(formatZodError(parsed.error));
  }

  const data = parsed.data;
  const { entry, created } = await upsertWatchlistEntry({
    symbol: data.symbol.toUpperCase(),
    direction: data.direction ?? "NEUTRAL",
    suggestedAction: data.suggestedAction ?? "WATCH",
    confidenceScore: data.confidenceScore ?? null,
    startPrice: data.startPrice ?? null,
    entryPrice: data.entryPrice ?? null,
    stopLoss: data.stopLoss ?? undefined,
    takeProfit: data.takeProfit ?? undefined,
    thesis: data.thesis ?? "",
    entryTrigger: data.entryTrigger ?? "Watch for signal confirmation.",
    invalidation: data.invalidation ?? "Reassess if the original thesis breaks.",
    entryZone: data.entryZone,
    stopLossTrigger: data.stopLossTrigger,
    takeProfitTrigger: data.takeProfitTrigger,
    watchConditions: (data.watchConditions ?? []).slice(0, 5),
    riskExplanation: data.riskExplanation,
    news: (data.news ?? []).slice(0, 5).map((item) => ({
      headline: item.headline,
      source: item.source,
      url: item.url || undefined,
    })),
    traceId: data.traceId,
    volumeConfirmation: data.volumeConfirmation ?? null,
    volumeRatio: data.volumeRatio ?? null,
    trendStrength: data.trendStrength ?? null,
    marketCondition: data.marketCondition,
    triggerType: data.triggerType,
    timeHorizon: normalizeTimeHorizon(data.timeHorizon),
    status: "Watching",
  }, proof);

  return res.status(created ? 201 : 200).json({ entry });
});

router.post("/watchlist", saveSetup());
// Separate routes ensure older servers fail closed instead of silently upserting.
router.post("/proofs/watchlist", saveSetup("analysis"));
router.post("/proofs/demo", saveSetup("demo"));
router.post("/proofs/trigger", asyncHandler(async (req, res) => {
  const token = proofToken.parse(req.get("x-proof-token"));
  const entry = await triggerDemoEntry(proofEntryId(token));
  return res.json({ entry });
}));
router.delete("/proofs/current", asyncHandler(async (req, res) => {
  const token = proofToken.parse(req.get("x-proof-token"));
  return res.json({ deletedKind: await deleteProofEntry(token) });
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
  const body = req.body ?? {};
  const quantity = parseTradeQuantity(body.quantity);
  if (quantity === null) {
    return res.status(400).json({ error: "INVALID_QUANTITY", message: "Quantity must be a finite number." });
  }
  const parsed = openPaperTradeBodySchema.safeParse(body);
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }
  const move = await openPaperTradeEntry(req.params.id, {
    entryPrice: parsed.data.entryPrice ?? null,
    quantity,
    stopLoss: parsed.data.stopLoss ?? null,
    takeProfit: parsed.data.takeProfit ?? null,
    fees: parsed.data.fees ?? null,
    slippage: parsed.data.slippage ?? null,
    notes: parsed.data.notes,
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
  const parsed = updatePaperTradeBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }

  const entry = await updatePaperTradeEntry(req.params.id, {
    currentPrice: parsed.data.currentPrice,
    stopLoss: parsed.data.stopLoss,
    takeProfit: parsed.data.takeProfit,
    notes: parsed.data.notes,
  });

  if (!entry) {
    return res.status(404).json({
      error: "PAPER_TRADE_NOT_FOUND",
      message: "No active paper trade was found for that id.",
    });
  }

  return res.json({ entry });
}));

router.patch("/trade-list/:id/close", asyncHandler(handleCloseTradeRequest));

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
