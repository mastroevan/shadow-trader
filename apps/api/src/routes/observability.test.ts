import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createApp } from "../app";
import { resolveAgentAnalyzeUrl, resolveAgentHealthUrl, deriveAgentEndpointUrl } from "../utils/agentUrl";
import { formatLogEntry, redactSensitive, redactString, runWithRequestContext, sanitizeRequestId } from "../utils/logger";
import { checkAgentReadiness, checkDatabaseReadiness } from "./observability";

test("agentUrl resolves empty/whitespace AGENT_HEALTH_URL, AGENT_URL variants, and Render AGENT_HOSTPORT", () => {
  assert.equal(resolveAgentHealthUrl({}), "http://localhost:8000/health");
  assert.equal(resolveAgentHealthUrl({ AGENT_HEALTH_URL: "" }), "http://localhost:8000/health");
  assert.equal(resolveAgentHealthUrl({ AGENT_HEALTH_URL: "   " }), "http://localhost:8000/health");
  assert.equal(
    resolveAgentHealthUrl({ AGENT_HEALTH_URL: "  ", AGENT_URL: "https://agent.internal:8000/analyze/" }),
    "https://agent.internal:8000/health"
  );
  assert.equal(
    resolveAgentHealthUrl({ AGENT_URL: "http://agent:8000/analyze/compare?token=secret" }),
    "http://agent:8000/health"
  );
  assert.equal(
    resolveAgentHealthUrl({ AGENT_URL: "http://user:pass@agent:8000/analyze" }),
    "http://agent:8000/health"
  );
  assert.equal(
    resolveAgentHealthUrl({ AGENT_HOSTPORT: "shadow-trader-agent:8000" }),
    "http://shadow-trader-agent:8000/health"
  );
  assert.equal(
    resolveAgentAnalyzeUrl({ AGENT_HOSTPORT: "shadow-trader-agent:8000" }),
    "http://shadow-trader-agent:8000/analyze"
  );
  assert.equal(
    deriveAgentEndpointUrl("/models", { AGENT_HOSTPORT: "shadow-trader-agent:8000" }),
    "http://shadow-trader-agent:8000/models"
  );
  assert.equal(
    deriveAgentEndpointUrl("/analyze/compare", { AGENT_URL: "http://agent:8000/analyze" }),
    "http://agent:8000/analyze/compare"
  );
  assert.equal(resolveAgentHealthUrl({ AGENT_HEALTH_URL: "ftp://bad.example/health" }), null);
  assert.equal(resolveAgentHealthUrl({ AGENT_HEALTH_URL: "not a url" }), null);
});

test("checkAgentReadiness handles healthy, unhealthy, malformed, timeout, and unreachable responses without leaking URLs", async (t) => {
  const prevHealthUrl = process.env.AGENT_HEALTH_URL;
  const prevAgentUrl = process.env.AGENT_URL;
  process.env.AGENT_HEALTH_URL = "   ";
  process.env.AGENT_URL = "http://secret-agent.internal:8000/analyze";
  t.after(() => {
    if (prevHealthUrl === undefined) delete process.env.AGENT_HEALTH_URL;
    else process.env.AGENT_HEALTH_URL = prevHealthUrl;
    if (prevAgentUrl === undefined) delete process.env.AGENT_URL;
    else process.env.AGENT_URL = prevAgentUrl;
  });

  let mode: "ok" | "degraded" | "http500" | "nonjson" | "timeout" | "network" = "ok";
  let seenRequestId: string | null = null;

  t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
    assert.equal(String(input), "http://secret-agent.internal:8000/health");
    const hdrs = new Headers(init?.headers);
    seenRequestId = hdrs.get("x-request-id");
    if (mode === "ok") {
      return Response.json({ status: "ok", provider: "openai", mode: "fast", extraSecret: "do-not-echo" });
    }
    if (mode === "degraded") {
      return Response.json({ status: "error", detail: "bad" });
    }
    if (mode === "http500") {
      return new Response("internal stack trace", { status: 500 });
    }
    if (mode === "nonjson") {
      return new Response("<html>not json</html>", { status: 200 });
    }
    if (mode === "timeout") {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")));
      });
    }
    throw new TypeError("fetch failed: ECONNREFUSED 10.0.0.5:8000");
  });

  const healthy = await runWithRequestContext("req-corr-123", () => checkAgentReadiness(500));
  assert.deepEqual(healthy, { reachable: true, health: { status: "ok", provider: "openai", mode: "fast" } });
  assert.equal(seenRequestId, "req-corr-123");
  assert.doesNotMatch(JSON.stringify(healthy), /secret-agent|do-not-echo/);

  mode = "degraded";
  assert.deepEqual(await checkAgentReadiness(500), { reachable: false, reason: "AGENT_UNHEALTHY" });

  mode = "http500";
  assert.deepEqual(await checkAgentReadiness(500), { reachable: false, reason: "AGENT_UNHEALTHY" });

  mode = "nonjson";
  assert.deepEqual(await checkAgentReadiness(500), { reachable: false, reason: "AGENT_INVALID_RESPONSE" });

  mode = "timeout";
  assert.deepEqual(await checkAgentReadiness(100), { reachable: false, reason: "AGENT_TIMEOUT" });

  mode = "network";
  const netRes = await checkAgentReadiness(500);
  assert.deepEqual(netRes, { reachable: false, reason: "AGENT_UNREACHABLE" });
  assert.doesNotMatch(JSON.stringify(netRes), /10\.0\.0\.5|secret-agent/);
});

test("readiness rejects invalid agent metadata without echoing dependency strings", async (t) => {
  let metadata: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async () => Response.json({ status: "ok", ...metadata }));
  for (metadata of [
    { mode: "https://private.invalid/health" },
    { provider: "unknown", mode: "fast" },
    { provider: "google", mode: null },
    { provider: ["openai"] },
  ]) {
    assert.deepEqual(await checkAgentReadiness(), { reachable: false, reason: "AGENT_INVALID_RESPONSE" });
  }
  for (metadata of [{}, { provider: "anthropic", mode: "deep" }, { provider: "google", mode: "fast" }]) {
    assert.deepEqual(await checkAgentReadiness(), { reachable: true, health: { status: "ok", ...metadata } });
  }
});

test("checkDatabaseReadiness reports DATABASE_UNCONFIGURED when DATABASE_URL is empty", async (t) => {
  const prevDb = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "";
  t.after(() => {
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
  });

  assert.deepEqual(await checkDatabaseReadiness(200), {
    reachable: false,
    reason: "DATABASE_UNCONFIGURED",
  });
});

test("structured logger redacts sensitive keys, auth headers, DB URLs, webhooks, and preserves correlation IDs", () => {
  assert.equal(sanitizeRequestId("req_abc-123.45"), "req_abc-123.45");
  assert.equal(sanitizeRequestId("bad id\r\nX-Injected: 1"), null);
  assert.equal(sanitizeRequestId(""), null);

  const redacted = redactSensitive({
    requestId: "req-42",
    traceId: "trace-99",
    authorization: "Bearer super-secret-jwt",
    "x-api-key": "internal-key-123",
    "x-agent-key": "agent-secret-456",
    cookie: "authjs.session-token=xyz",
    databaseUrl: "postgresql://admin:hunter2@db.internal:5432/prod",
    nested: {
      apiKey: "sk-proj-1234567890abcdef",
      safeCount: 3,
      message: "Failed calling https://discord.com/api/webhooks/123/secret-token with Bearer abcdef12345",
    },
  }) as Record<string, unknown>;

  assert.equal(redacted.requestId, "req-42");
  assert.equal(redacted.traceId, "trace-99");
  assert.equal(redacted.authorization, "[REDACTED]");
  assert.equal(redacted["x-api-key"], "[REDACTED]");
  assert.equal(redacted["x-agent-key"], "[REDACTED]");
  assert.equal(redacted.cookie, "[REDACTED]");
  assert.equal(redacted.databaseUrl, "[REDACTED]");
  const nested = redacted.nested as Record<string, unknown>;
  assert.equal(nested.apiKey, "[REDACTED]");
  assert.equal(nested.safeCount, 3);
  assert.doesNotMatch(String(nested.message), /secret-token|abcdef12345/);

  assert.doesNotMatch(
    redactString("Error connecting postgresql://user:pass123@host:5432/db?api_key=mysecret&foo=1 sk-ant-abcdef1234567890"),
    /pass123|mysecret|sk-ant-/
  );

  const line = runWithRequestContext("corr-xyz", () =>
    formatLogEntry("info", "test.event", { secret: "topsecret", symbol: "BTC/USD" })
  );
  const parsed = JSON.parse(line) as Record<string, unknown>;
  assert.equal(parsed.requestId, "corr-xyz");
  assert.equal(parsed.service, "shadow-trader-api");
  assert.equal(parsed.secret, "[REDACTED]");
  assert.equal(parsed.symbol, "BTC/USD");
});

test("HTTP middleware echoes valid X-Request-Id, replaces invalid ones, and keeps /health liveness distinct from readiness", async (t) => {
  const prevKey = process.env.INTERNAL_API_KEY;
  const prevRate = process.env.RATE_LIMIT_ENABLED;
  const prevDb = process.env.DATABASE_URL;
  process.env.INTERNAL_API_KEY = "obs-test-key";
  process.env.RATE_LIMIT_ENABLED = "false";
  process.env.DATABASE_URL = "";
  t.after(() => {
    if (prevKey === undefined) delete process.env.INTERNAL_API_KEY;
    else process.env.INTERNAL_API_KEY = prevKey;
    if (prevRate === undefined) delete process.env.RATE_LIMIT_ENABLED;
    else process.env.RATE_LIMIT_ENABLED = prevRate;
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
  });

  const app = createApp();
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  // Liveness stays 200 even without DB
  const live = await fetch(`${baseUrl}/health`, { headers: { "x-request-id": "client-trace-77" } });
  assert.equal(live.status, 200);
  assert.equal(live.headers.get("x-request-id"), "client-trace-77");

  // Invalid request ID gets replaced with a clean UUID
  const replaced = await fetch(`${baseUrl}/health`, { headers: { "x-request-id": "invalid space value!" } });
  assert.equal(replaced.status, 200);
  assert.match(replaced.headers.get("x-request-id") ?? "", /^[0-9a-f-]{36}$/i);

  // Readiness requires auth (401 without key)
  const unauth = await fetch(`${baseUrl}/api/observability/health`);
  assert.equal(unauth.status, 401);
});
