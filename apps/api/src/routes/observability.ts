import { asyncHandler } from "../middleware/asyncHandler";
import { Router } from "express";
import { safeInternalErrorMessage } from "../middleware/errorHandler";
import { fetchJsonWithTimeout } from "../utils/fetchWithTimeout";
import { getMalformedPayloadStats } from "../utils/safePayload";

const router = Router();
const AGENT_HEALTH_URL =
  process.env.AGENT_HEALTH_URL ??
  (process.env.AGENT_URL ?? "http://localhost:8000/analyze").replace(
    /\/analyze\/?$/,
    "/health"
  );

router.get("/observability/health", asyncHandler(async (_req, res) => {
  let agent: unknown = null;
  let agentReachable = false;

  try {
    const { response, data } = await fetchJsonWithTimeout(AGENT_HEALTH_URL, undefined, 5000);
    agentReachable = response.ok;
    agent = data;
  } catch (error) {
    agent = {
      error: safeInternalErrorMessage(error, "Agent health check failed."),
    };
  }

  if (!agentReachable) {
    console.warn("Observability health degraded:", {
      agentReachable,
      agentHealthUrl: AGENT_HEALTH_URL,
    });
  }

  return res.status(agentReachable ? 200 : 503).json({
    status: agentReachable ? "ok" : "degraded",
    agent: {
      reachable: agentReachable,
      health: agent,
      healthUrl: AGENT_HEALTH_URL,
    },
    storage: {
      malformedPayloadCount: getMalformedPayloadStats().count,
    },
  });
}));

export default router;
