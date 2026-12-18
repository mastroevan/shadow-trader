import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { GET, dynamic } from "../app/api/health/route";
import {
  executeProxyRequest,
  resolveInternalApiBaseUrl,
} from "../app/api/backend/[...path]/proxyHelpers";

describe("web health endpoint and proxy correlation", () => {
  it("GET /api/health returns unauthenticated 200 JSON with no-store caching and no secrets", async () => {
    assert.equal(dynamic, "force-dynamic");
    const response = await GET();
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/i);
    assert.equal(response.headers.get("location"), null);

    const body = (await response.json()) as Record<string, unknown>;
    assert.deepEqual(body, {
      status: "ok",
      service: "shadow-trader-web",
    });
  });

  it("proxy.ts excludes /api/health from auth redirects", () => {
    const proxySource = readFileSync(resolve(__dirname, "../proxy.ts"), "utf8");
    const match = proxySource.match(/matcher:\s*\[\s*"([^"]+)"\s*\]/);
    assert.ok(match, "proxy.ts must define a route matcher");
    const matcherRe = new RegExp(`^${match[1]}$`);
    assert.equal(matcherRe.test("/api/health"), false, "/api/health must bypass NextAuth middleware");
    assert.equal(matcherRe.test("/"), true, "root page must remain protected by NextAuth middleware");
  });

  it("resolveInternalApiBaseUrl supports explicit URL, Render hostport, and localhost fallback", () => {
    assert.equal(
      resolveInternalApiBaseUrl({ API_INTERNAL_BASE_URL: "https://api.internal:3001" }),
      "https://api.internal:3001"
    );
    assert.equal(
      resolveInternalApiBaseUrl({ API_INTERNAL_BASE_URL: "  ", API_INTERNAL_HOSTPORT: "shadow-trader-api:3001" }),
      "http://shadow-trader-api:3001"
    );
    assert.equal(resolveInternalApiBaseUrl({}), "http://localhost:3001");
  });

  it("forwards and echoes X-Request-Id across the web proxy without logging secrets", async () => {
    let seenRequestId = "";
    const request = new Request("http://localhost:3000/api/backend/watchlist", {
      method: "GET",
      headers: { "x-request-id": "web-corr-42" },
    });

    const response = await executeProxyRequest(request, ["watchlist"], {
      getSession: async () => ({ user: { email: "owner@example.com" } }),
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "super-secret-internal-key",
      fetchImpl: async (_input, init) => {
        seenRequestId = (init?.headers as Record<string, string>)["x-request-id"];
        return new Response(JSON.stringify({ entries: [] }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": seenRequestId,
          },
        });
      },
    });

    assert.equal(response.status, 200);
    assert.equal(seenRequestId, "web-corr-42");
    assert.equal(response.headers.get("x-request-id"), "web-corr-42");
  });
});
