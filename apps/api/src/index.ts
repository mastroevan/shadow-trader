import "./loadEnv";
import { waitForActiveAutomation } from "./services/automation";
import { createApp } from "./app";
import { startAutomationScheduler, stopAutomationScheduler } from "./services/automationScheduler";
import { disconnectDb } from "./services/db";
import { closeAllMarketStreams } from "./services/marketStream";
import { startStartupScanner, stopStartupScanner } from "./services/startupScanner";
import { logger } from "./utils/logger";

const app = createApp();
const PORT = process.env.PORT || 3001;

const server = app.listen(PORT, () => {
  logger.info("service.started", {
    message: `Shadow Trader API running on port ${PORT}`,
    port: String(PORT),
  });
  startAutomationScheduler();
  startStartupScanner();
});

const SHUTDOWN_TIMEOUT_MS = (() => {
  const configured = Number(process.env.SHUTDOWN_TIMEOUT_MS);
  return Number.isFinite(configured) && configured >= 500 ? configured : 5_000;
})();

let shuttingDown = false;

async function gracefulShutdown(signal: NodeJS.Signals) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("service.shutdown_initiated", {
    signal,
    message: `Received ${signal}; shutting down Shadow Trader API cleanly...`,
  });

  const background = Promise.all([stopAutomationScheduler(), stopStartupScanner()]);
  closeAllMarketStreams();

  const forceTimer = setTimeout(() => {
    logger.warn("service.shutdown_timeout", {
      timeoutMs: SHUTDOWN_TIMEOUT_MS,
      message: `Graceful shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit.`,
    });
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  // Keep the deadline referenced even if only an unresolved background promise remains.

  try {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    await Promise.all([background, waitForActiveAutomation()]);
    await disconnectDb();
    clearTimeout(forceTimer);
    logger.info("service.shutdown_complete", {
      message: "Shadow Trader API shutdown complete.",
    });
    process.exit(0);
  } catch (error) {
    clearTimeout(forceTimer);
    logger.error("service.shutdown_failed", {
      error,
      message: "Error during graceful shutdown.",
    });
    process.exit(1);
  }
}

process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM");
});
process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT");
});
