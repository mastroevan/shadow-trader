import { asyncHandler } from "../middleware/asyncHandler";
import { Router } from "express";
import {
  closeBrokerTrade,
  executeBrokerTrade,
  getBrokerStatus,
  previewBrokerTrade,
  syncBrokerTrade,
} from "../services/brokers/brokerManager";
import { BrokerRejectionError } from "../services/brokers/types";
import { WatchlistConflictError } from "../services/watchlist";
import { parseNullableNumber, parseTradeQuantity } from "../services/watchlistFields";

const router = Router();

router.get("/brokers/status", asyncHandler(async (_req, res) => {
  try {
    const status = await getBrokerStatus();
    return res.json(status);
  } catch (error) {
    console.error("Broker status check failed:", error);
    return res.status(500).json({
      error: "BROKER_STATUS_FAILED",
      message: error instanceof Error ? error.message : "Failed to retrieve broker status",
    });
  }
}));

router.get("/watchlist/:id/broker-preview", asyncHandler(async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const preview = await previewBrokerTrade(req.params.id);
    if (!preview) return res.status(404).json({ message: "Setup no longer available." });
    if ("rejected" in preview) return res.status(422).json({ message: preview.reasons.join(", ") });
    return res.json(preview);
  } catch (error) {
    if (error instanceof WatchlistConflictError) return res.status(409).json({ message: error.message });
    throw error;
  }
}));

router.post("/watchlist/:id/broker-execute", asyncHandler(async (req, res) => {
  try {
    const body = req.body ?? {};
    const quantity = parseTradeQuantity(body.quantity);
    if (quantity === null) {
      return res.status(400).json({ error: "INVALID_QUANTITY", message: "Quantity must be a finite number." });
    }
    if (["broker", "entryPrice", "stopLoss", "takeProfit", "side"].some(key => Object.prototype.hasOwnProperty.call(body, key))) {
      return res.status(400).json({ message: "Order terms are set by the broker preview. Review the setup again." });
    }
    const result = await executeBrokerTrade(req.params.id, {
      confirmationId: typeof body.confirmationId === "string" ? body.confirmationId : "",
      executionMode: body.executionMode,
      quantity,
      notes: typeof body.notes === "string" ? body.notes : undefined,
    });

    if (!result) {
      return res.status(404).json({
        error: "WATCHLIST_ENTRY_NOT_FOUND",
        message: "No watchlist entry was found for that id.",
      });
    }

    if ("rejected" in result && result.rejected) {
      return res.status(422).json({
        error: "RISK_GATE_REJECTED",
        message: "This setup did not pass the risk gate.",
        reasons: result.reasons,
        checklist: result.checklist,
      });
    }

    return res.status(201).json(result);
  } catch (error) {
    if (error instanceof WatchlistConflictError) {
      return res.status(409).json({
        error: error.code,
        message: error.message,
      });
    }
    if (error instanceof BrokerRejectionError) {
      return res.status(400).json({
        error: error.code,
        message: error.message,
      });
    }
    console.error("Broker trade execution failed:", error);
    return res.status(500).json({
      error: "BROKER_EXECUTION_FAILED",
      message: error instanceof Error ? error.message : "Failed to execute broker trade",
    });
  }
}));

router.post("/trade-list/:id/broker-sync", asyncHandler(async (req, res) => {
  try {
    const trade = await syncBrokerTrade(req.params.id);
    if (!trade) {
      return res.status(404).json({
        error: "TRADE_NOT_FOUND",
        message: "Active broker trade not found.",
      });
    }
    return res.json({ entry: trade });
  } catch (error) {
    if (error instanceof WatchlistConflictError) {
      return res.status(409).json({
        error: error.code,
        message: error.message,
      });
    }
    if (error instanceof BrokerRejectionError) {
      return res.status(400).json({
        error: error.code,
        message: error.message,
      });
    }
    console.error("Broker trade sync failed:", error);
    return res.status(500).json({
      error: "BROKER_SYNC_FAILED",
      message: error instanceof Error ? error.message : "Failed to sync broker trade",
    });
  }
}));

router.post("/trade-list/:id/broker-close", asyncHandler(async (req, res) => {
  try {
    const outcome = String(req.body.outcome ?? "");
    if (outcome !== "Win" && outcome !== "Loss") {
      return res.status(400).json({
        error: "INVALID_OUTCOME",
        message: "Outcome must be Win or Loss.",
      });
    }

    const entry = await closeBrokerTrade(
      req.params.id,
      outcome,
      { exitPrice: parseNullableNumber(req.body.exitPrice) }
    );

    if (!entry) {
      return res.status(404).json({
        error: "TRADE_NOT_FOUND",
        message: "Trade not found.",
      });
    }

    if (!("recordType" in entry)) return res.status(202).json({ entry, pending: true });
    return res.json({ entry });
  } catch (error) {
    if (error instanceof WatchlistConflictError) {
      return res.status(409).json({
        error: error.code,
        message: error.message,
      });
    }
    if (error instanceof BrokerRejectionError) {
      return res.status(400).json({
        error: error.code,
        message: error.message,
      });
    }
    console.error("Broker close failed:", error);
    return res.status(500).json({
      error: "BROKER_CLOSE_FAILED",
      message: error instanceof Error ? error.message : "Failed to close broker trade",
    });
  }
}));

export default router;
