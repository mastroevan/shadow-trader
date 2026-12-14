import type { ErrorRequestHandler } from "express";
import { BrokerRejectionError } from "../services/brokers/types";
import { WatchlistConflictError } from "../services/watchlist";

export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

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

  console.error("Unhandled API route error:", error);
  res.status(500).json({
    error: "INTERNAL_SERVER_ERROR",
    message: "The request could not be completed.",
  });
};
