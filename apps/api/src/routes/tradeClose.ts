import type { Request, Response } from "express";
import { closeBrokerTrade } from "../services/brokers/brokerManager";
import { closeTradeBodySchema, formatZodError } from "../utils/validation";

/**
 * Shared handler for both `PATCH /api/trade-list/:id/close` and
 * `POST /api/trade-list/:id/broker-close`, preserving both paper-trade and
 * broker-backed reconciliation behavior.
 */
export async function handleCloseTradeRequest(req: Request, res: Response) {
  const parsed = closeTradeBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json(formatZodError(parsed.error));
  }

  const entry = await closeBrokerTrade(req.params.id, parsed.data.outcome, {
    exitPrice: parsed.data.exitPrice ?? null,
    notes: parsed.data.notes,
  });

  if (!entry) {
    return res.status(404).json({
      error: "TRADE_ENTRY_NOT_FOUND",
      message: "No trade entry was found for that id.",
    });
  }

  if (!("recordType" in entry)) {
    return res.status(202).json({ entry, pending: true });
  }
  return res.json({ entry });
}
