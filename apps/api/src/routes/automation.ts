import { asyncHandler } from "../middleware/asyncHandler";
import { Router } from "express";
import {
  automationStatus,
  recoverAutomationScheduler,
  runPaperScan,
  setAutomationModeDetailed,
} from "../services/automationScheduler";

const router = Router();

router.get("/automation/status", (_req, res) => {
  res.set("Cache-Control", "no-store").json(automationStatus());
});

router.post("/automation/mode", asyncHandler(async (req, res) => {
  const { mode, revision } = req.body ?? {};
  if (mode !== "stopped" && mode !== "review" && mode !== "automatic") {
    return res.status(400).json({ error: "INVALID_MODE", status: automationStatus() });
  }
  // Local development otherwise allows requests when no API key is configured.
  if (!process.env.INTERNAL_API_KEY?.trim() && !process.env.SHADOW_TRADER_API_KEY?.trim()) {
    return res.status(503).json({ error: "API_KEY_REQUIRED", status: automationStatus() });
  }
  const result = await setAutomationModeDetailed(mode, revision, req.body?.budget);
  if (!result.ok) {
    return res.status(result.statusCode).json({
      error: result.error,
      message: result.message,
      status: result.status,
    });
  }
  return res.json(result.status);
}));

router.post("/automation/recover", asyncHandler(async (_req, res) => {
  if (!process.env.INTERNAL_API_KEY?.trim() && !process.env.SHADOW_TRADER_API_KEY?.trim()) {
    return res.status(503).json({ error: "API_KEY_REQUIRED", status: automationStatus() });
  }
  const recovery = await recoverAutomationScheduler();
  if (recovery.failed) {
    return res.status(503).json({
      error: "RECOVERY_FAILED",
      code: recovery.failureCode,
      message: recovery.failureReason ?? "Failed to recover persisted safety configuration.",
      recovery,
      status: automationStatus(),
    });
  }
  return res.json({
    ok: true,
    recovery,
    status: automationStatus(),
  });
}));

router.post("/automation/run", asyncHandler(async (_req, res) => {
  const result = await runPaperScan();
  if (!result) return res.status(409).json({ error: "PAPER_AUTOMATION_STOPPED" });
  return res.json({ result });
}));

export default router;
