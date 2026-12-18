import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { logger, runWithRequestContext, sanitizeRequestId } from "../utils/logger";

export const REQUEST_ID_HEADER = "x-request-id";

export function requestLoggerMiddleware(req: Request, res: Response, next: NextFunction) {
  const requestId = sanitizeRequestId(req.header(REQUEST_ID_HEADER)) ?? randomUUID();
  const startedAt = process.hrtime.bigint();

  res.locals.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);

  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const rawPath = req.originalUrl || req.url || "/";
    const pathOnly = rawPath.split("?")[0] || "/";
    const statusCode = res.statusCode;
    const level = statusCode >= 500 ? "error" : statusCode >= 400 ? "warn" : "info";

    runWithRequestContext(requestId, () => {
      logger[level]("http.request", {
        method: req.method,
        path: pathOnly,
        statusCode,
        durationMs: Number(durationMs.toFixed(2)),
      });
    });
  });

  runWithRequestContext(requestId, () => {
    next();
  });
}
