import { Router } from "express";
import { asyncHandler } from "../middleware/asyncHandler";
import { getDb } from "../services/db";
import { resolveAgentHealthUrl } from "../utils/agentUrl";
import { fetchTextWithTimeout, RequestTimeoutError } from "../utils/fetchWithTimeout";
import { getRequestId, logger } from "../utils/logger";
import { getMalformedPayloadStats } from "../utils/safePayload";

const router = Router();

const DEFAULT_DB_READINESS_TIMEOUT_MS = 3_000;
const DEFAULT_AGENT_READINESS_TIMEOUT_MS = 5_000;

export type DatabaseReadinessResult = {
  reachable: boolean;
  reason?: "DATABASE_UNCONFIGURED" | "DATABASE_TIMEOUT" | "DATABASE_UNAVAILABLE";
};

export type AgentHealthSummary = {
  status: "ok";
  provider?: "openai" | "anthropic" | "google";
  mode?: "fast" | "deep";
};

export type AgentReadinessResult = {
  reachable: boolean;
  reason?:
    | "AGENT_CONFIG_INVALID"
    | "AGENT_TIMEOUT"
    | "AGENT_UNREACHABLE"
    | "AGENT_UNHEALTHY"
    | "AGENT_INVALID_RESPONSE";
  health?: AgentHealthSummary;
};

function readTimeoutMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 100 && parsed <= 30_000 ? parsed : fallback;
}

export async function checkDatabaseReadiness(
  timeoutMs = readTimeoutMs("READINESS_DB_TIMEOUT_MS", DEFAULT_DB_READINESS_TIMEOUT_MS)
): Promise<DatabaseReadinessResult> {
  if (!process.env.DATABASE_URL?.trim()) {
    return { reachable: false, reason: "DATABASE_UNCONFIGURED" };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const db = await Promise.race([
      getDb(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RequestTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);

    if (timer) clearTimeout(timer);
    timer = undefined;

    await Promise.race([
      db.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RequestTimeoutError(timeoutMs)), timeoutMs);
      }),
    ]);

    return { reachable: true };
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      return { reachable: false, reason: "DATABASE_TIMEOUT" };
    }
    return { reachable: false, reason: "DATABASE_UNAVAILABLE" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function checkAgentReadiness(
  timeoutMs = readTimeoutMs("READINESS_AGENT_TIMEOUT_MS", DEFAULT_AGENT_READINESS_TIMEOUT_MS)
): Promise<AgentReadinessResult> {
  const healthUrl = resolveAgentHealthUrl(process.env);
  if (!healthUrl) {
    return { reachable: false, reason: "AGENT_CONFIG_INVALID" };
  }

  const requestId = getRequestId();
  const headers: Record<string, string> = requestId ? { "x-request-id": requestId } : {};

  try {
    const { response, text } = await fetchTextWithTimeout(healthUrl, { headers }, timeoutMs);
    if (!response.ok) {
      return { reachable: false, reason: "AGENT_UNHEALTHY" };
    }

    let data: unknown;
    try {
      data = text.trim() ? JSON.parse(text) : null;
    } catch {
      return { reachable: false, reason: "AGENT_INVALID_RESPONSE" };
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { reachable: false, reason: "AGENT_INVALID_RESPONSE" };
    }

    const record = data as Record<string, unknown>;
    if (record.status !== "ok") {
      return { reachable: false, reason: "AGENT_UNHEALTHY" };
    }

    // Metadata is optional, but never echo arbitrary strings from a dependency.
    const { provider, mode } = record;
    if (
      (provider !== undefined && provider !== "openai" && provider !== "anthropic" && provider !== "google") ||
      (mode !== undefined && mode !== "fast" && mode !== "deep")
    ) {
      return { reachable: false, reason: "AGENT_INVALID_RESPONSE" };
    }
    const summary: AgentHealthSummary = { status: "ok" };
    if (provider !== undefined) summary.provider = provider;
    if (mode !== undefined) summary.mode = mode;

    return { reachable: true, health: summary };
  } catch (error) {
    if (error instanceof RequestTimeoutError) {
      return { reachable: false, reason: "AGENT_TIMEOUT" };
    }
    return { reachable: false, reason: "AGENT_UNREACHABLE" };
  }
}

router.get("/observability/health", asyncHandler(async (_req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");

  const [database, agent] = await Promise.all([
    checkDatabaseReadiness(),
    checkAgentReadiness(),
  ]);

  const healthy = database.reachable && agent.reachable;
  const malformedPayloadCount = getMalformedPayloadStats().count;

  if (!healthy) {
    logger.warn("readiness.degraded", {
      databaseReachable: database.reachable,
      databaseReason: database.reason,
      agentReachable: agent.reachable,
      agentReason: agent.reason,
      malformedPayloadCount,
    });
  } else {
    logger.debug("readiness.ok", {
      databaseReachable: true,
      agentReachable: true,
      malformedPayloadCount,
    });
  }

  return res.status(healthy ? 200 : 503).json({
    status: healthy ? "ok" : "degraded",
    database,
    agent,
    storage: {
      malformedPayloadCount,
    },
  });
}));

export default router;
