import type { ErrorRequestHandler } from "express";
import { ZodError } from "zod";
import { BacktestValidationError } from "../services/backtesting";
import { BrokerRejectionError } from "../services/brokers/types";
import { SetupAnalysisError } from "../services/setupAnalysis";
import { ThesisConflictError } from "../services/theses";
import { WatchlistConflictError } from "../services/watchlist";
import { formatZodError } from "../utils/validation";

type BodyParserError = Error & {
  type?: string;
  status?: number;
  statusCode?: number;
};

export function safeInternalErrorMessage(error: unknown, fallback: string): string {
  if (process.env.NODE_ENV === "production") {
    return fallback;
  }
  return error instanceof Error && error.message ? error.message : fallback;
}

export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  const bodyErr = error as BodyParserError | null | undefined;
  if (
    bodyErr &&
    (bodyErr.type === "entity.too.large" ||
      bodyErr.status === 413 ||
      bodyErr.statusCode === 413)
  ) {
    res.status(413).json({
      error: "PAYLOAD_TOO_LARGE",
      message: "Request payload exceeds the 256KB limit.",
    });
    return;
  }

  if (
    bodyErr &&
    (bodyErr.type === "entity.parse.failed" ||
      (bodyErr instanceof SyntaxError &&
        (bodyErr.status === 400 || bodyErr.statusCode === 400)))
  ) {
    res.status(400).json({
      error: "INVALID_JSON",
      message: "Request body contains malformed JSON.",
    });
    return;
  }

  if (error instanceof ZodError) {
    res.status(400).json(formatZodError(error));
    return;
  }

  if (error instanceof SetupAnalysisError) {
    res.status(error.statusCode).json(error.payload);
    return;
  }

  if (error instanceof BacktestValidationError) {
    res.status(error.statusCode).json(error.payload);
    return;
  }

  if (error instanceof WatchlistConflictError || error instanceof ThesisConflictError) {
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

  console.error("Unhandled API route error:", error);
  res.status(500).json({
    error: "INTERNAL_SERVER_ERROR",
    message: "The request could not be completed.",
  });
};
