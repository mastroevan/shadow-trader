import type { ErrorRequestHandler } from "express";

export const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  console.error("Unhandled API route error:", error);
  res.status(500).json({
    error: "INTERNAL_SERVER_ERROR",
    message: "The request could not be completed.",
  });
};
