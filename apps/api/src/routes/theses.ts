import { asyncHandler } from "../middleware/asyncHandler";
import { Router } from "express";
import {
  getThesisRecord,
  listThesisRecordsPaginated,
  updateThesisOutcome,
} from "../services/theses";
import {
  formatZodError,
  listThesesQuerySchema,
  updateThesisOutcomeBodySchema,
} from "../utils/validation";

const router = Router();

router.get("/theses", asyncHandler(async (req, res) => {
  const parsedQuery = listThesesQuerySchema.safeParse({
    symbol: typeof req.query.symbol === "string" && req.query.symbol.trim() ? req.query.symbol : undefined,
    status: typeof req.query.status === "string" && req.query.status.trim() ? req.query.status : undefined,
    limit: req.query.limit !== undefined && req.query.limit !== "" ? req.query.limit : undefined,
    offset: req.query.offset !== undefined && req.query.offset !== "" ? req.query.offset : undefined,
  });

  if (!parsedQuery.success) {
    return res.status(400).json(formatZodError(parsedQuery.error));
  }

  const page = await listThesisRecordsPaginated(parsedQuery.data);

  return res.json({
    records: page.records.map((record) => ({
      id: record.id,
      symbol: record.symbol,
      direction: record.direction,
      suggestedAction: record.suggestedAction,
      confidenceScore: record.confidenceScore,
      status: record.status,
      generatedAt: record.generatedAt,
      updatedAt: record.updatedAt,
      expiresAt: record.expiresAt,
      initialPrice: record.initialPrice,
      traceId: record.traceId,
      outcome: record.outcome,
    })),
    pagination: {
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      hasMore: page.hasMore,
    },
  });
}));

router.get("/theses/:id", asyncHandler(async (req, res) => {
  const record = await getThesisRecord(req.params.id);

  if (!record) {
    return res.status(404).json({
      error: "THESIS_NOT_FOUND",
      message: "No thesis record was found for that id.",
    });
  }

  return res.json({ record });
}));

router.patch("/theses/:id/outcome", asyncHandler(async (req, res) => {
  const parsed = updateThesisOutcomeBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const statusIssue = parsed.error.issues.find((i) => i.path[0] === "status");
    if (statusIssue) {
      return res.status(400).json({
        error: "INVALID_OUTCOME_STATUS",
        message: "Outcome status must be TRIGGERED, INVALIDATED, or EXPIRED.",
      });
    }
    return res.status(400).json(formatZodError(parsed.error));
  }

  const record = await updateThesisOutcome(
    req.params.id,
    {
      status: parsed.data.status,
      finalPrice: parsed.data.finalPrice ?? null,
      notes: (parsed.data.notes ?? "").trim().slice(0, 1000),
    },
    {
      expectedUpdatedAt: parsed.data.expectedUpdatedAt,
    }
  );

  if (!record) {
    return res.status(404).json({
      error: "THESIS_NOT_FOUND",
      message: "No thesis record was found for that id.",
    });
  }

  return res.json({ record });
}));

export default router;
