import express from "express";
import cors from "cors";
import setupsRouter from "./routes/setups";
import watchlistRouter from "./routes/watchlist";
import thesesRouter from "./routes/theses";
import observabilityRouter from "./routes/observability";
import automationRouter from "./routes/automation";
import brokersRouter from "./routes/brokers";
import intelligenceRouter from "./routes/intelligence";
import { isDevResetAllowed, requireApiKey } from "./middleware/apiKeyAuth";
import { asyncHandler } from "./middleware/asyncHandler";
import { errorHandler } from "./middleware/errorHandler";
import { createRateLimiters } from "./middleware/rateLimit";
import { requestLoggerMiddleware } from "./middleware/requestLogger";
import { getDb } from "./services/db";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");

  const limiters = createRateLimiters();

  app.use(requestLoggerMiddleware);
  app.use(cors({ origin: process.env.NEXT_PUBLIC_FRONTEND_URL || "http://localhost:3000" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  app.use(express.json({ limit: "256kb" }));

  app.get("/", (_req, res) =>
    res.json({
      status: "ok",
      service: "shadow-trader-api",
      health: "/health",
      apiBase: "/api",
    })
  );

  if (isDevResetAllowed()) {
    app.post(
      "/api/dev/reset-demo-data",
      requireApiKey,
      limiters.execution,
      asyncHandler(async (_req, res) => {
        if (!isDevResetAllowed()) {
          return res.status(404).json({
            ok: false,
            error: "NOT_FOUND",
            message: "This endpoint is only available in development.",
          });
        }

        try {
          const prisma = await getDb();
          const [tradeLifecycleEntries, thesisRecords] = await prisma.$transaction([
            prisma.tradeLifecycleEntry.deleteMany({}),
            prisma.thesisRecord.deleteMany({}),
          ]);

          return res.json({
            ok: true,
            message: "Development data reset successfully.",
            deleted: {
              tradeLifecycleEntries: tradeLifecycleEntries.count,
              thesisRecords: thesisRecords.count,
            },
          });
        } catch (error) {
          console.error("Error resetting development data:", error);
          return res.status(500).json({
            ok: false,
            error: "RESET_FAILED",
            message: "Failed to reset development data.",
          });
        }
      })
    );
  }

  app.get("/.well-known/appspecific/com.chrome.devtools.json", (_req, res) => res.sendStatus(204));
  app.get("/health", (_req, res) => res.json({ status: "ok", service: "shadow-trader-api" }));

  app.use("/api", requireApiKey);
  app.use("/api", limiters.general);

  // Stricter rate limits on expensive AI/backtest/automation and broker execution endpoints
  app.post("/api/setups/analyze", limiters.expensive);
  app.post("/api/setups/compare", limiters.expensive);
  app.post("/api/backtest/run", limiters.expensive);
  app.post("/api/backtest/walk-forward", limiters.expensive);
  app.post("/api/intelligence/evaluate", limiters.expensive);
  app.post("/api/automation/run", limiters.expensive);
  app.post("/api/proofs/trigger", limiters.expensive);
  app.post("/api/watchlist/:id/broker-execute", limiters.execution);
  app.post("/api/trade-list/:id/broker-close", limiters.execution);
  app.patch("/api/trade-list/:id/close", limiters.execution);

  app.use("/api", setupsRouter);
  app.use("/api", watchlistRouter);
  app.use("/api", thesesRouter);
  app.use("/api", observabilityRouter);
  app.use("/api", automationRouter);
  app.use("/api", brokersRouter);
  app.use("/api", intelligenceRouter);
  app.use(errorHandler);

  return app;
}
