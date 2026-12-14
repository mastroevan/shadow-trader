import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBackendTargetUrl,
  executeProxyRequest,
  isSameOriginRequest,
} from "../app/api/backend/[...path]/proxyHelpers";

const ALLOWED_SESSION = async () => ({ user: { email: "owner@example.com" } });

describe("backend proxy helpers", () => {
  it("returns 204 with a null body without throwing when upstream returns 204", async () => {
    let seenUrl = "";
    let seenKey = "";
    const request = new Request("http://localhost:3000/api/backend/trust-ledger/entry-1", {
      method: "DELETE",
      headers: { origin: "http://localhost:3000" },
    });

    const response = await executeProxyRequest(request, ["trust-ledger", "entry-1"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
      fetchImpl: async (input, init) => {
        seenUrl = String(input);
        seenKey = (init?.headers as Record<string, string>)["x-api-key"];
        return new Response(null, { status: 204 });
      },
    });

    assert.equal(response.status, 204);
    assert.equal(response.body, null);
    assert.equal(seenUrl, "http://localhost:3001/api/trust-ledger/entry-1");
    assert.equal(seenKey, "secret-key");
  });

  it("rejects path traversal and encoded dot segments with 400 before calling upstream", async () => {
    let fetchCalled = false;
    const cases = [
      ["..", "health"],
      ["watchlist", "..", "..", "health"],
      ["%2e%2e", "health"],
      ["watchlist", "a/b"],
      ["watchlist", "a%2fb"],
      ["watchlist", "a\\b"],
      [],
    ];

    for (const segments of cases) {
      assert.equal(buildBackendTargetUrl(segments, "", "http://localhost:3001"), null);

      const request = new Request("http://localhost:3000/api/backend/test", { method: "GET" });
      const response = await executeProxyRequest(request, segments, {
        getSession: ALLOWED_SESSION,
        allowedEmails: "owner@example.com",
        apiBaseUrl: "http://localhost:3001",
        internalApiKey: "secret-key",
        fetchImpl: async () => {
          fetchCalled = true;
          return new Response("ok", { status: 200 });
        },
      });

      assert.equal(response.status, 400);
      const body = (await response.json()) as { error: string };
      assert.equal(body.error, "INVALID_BACKEND_PATH");
    }

    assert.equal(fetchCalled, false);
  });

  it("blocks cross-origin mutating requests with 403", async () => {
    const request = new Request("http://localhost:3000/api/backend/watchlist/1/broker-execute", {
      method: "POST",
      headers: { origin: "https://evil.example" },
      body: JSON.stringify({}),
    });

    assert.equal(isSameOriginRequest(request), false);

    let fetchCalled = false;
    const response = await executeProxyRequest(request, ["watchlist", "1", "broker-execute"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
      fetchImpl: async () => {
        fetchCalled = true;
        return Response.json({ ok: true });
      },
    });

    assert.equal(response.status, 403);
    assert.equal(fetchCalled, false);
  });

  it("returns structured JSON 502 when upstream fetch fails and 504 on timeout", async () => {
    const request = new Request("http://localhost:3000/api/backend/watchlist", { method: "GET" });

    const unavailable = await executeProxyRequest(request, ["watchlist"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
    });
    assert.equal(unavailable.status, 502);
    assert.equal(((await unavailable.json()) as { error: string }).error, "UPSTREAM_UNAVAILABLE");

    const timeout = await executeProxyRequest(request, ["watchlist"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
      fetchImpl: async () => {
        const err = new Error("timed out");
        err.name = "TimeoutError";
        throw err;
      },
    });
    assert.equal(timeout.status, 504);
    assert.equal(((await timeout.json()) as { error: string }).error, "UPSTREAM_TIMEOUT");
  });

  it("forwards request abort signal to SSE stream requests", async () => {
    const controller = new AbortController();
    let forwardedSignal: AbortSignal | null | undefined;
    const request = new Request("http://localhost:3000/api/backend/market/stream?symbol=NVDA", {
      method: "GET",
      signal: controller.signal,
    });

    const response = await executeProxyRequest(request, ["market", "stream"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
      fetchImpl: async (_input, init) => {
        forwardedSignal = init?.signal;
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("event: connected\ndata: {}\n\n"));
            c.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "text/event-stream");
    assert.equal(forwardedSignal, request.signal);
    assert.equal(forwardedSignal?.aborted, false);
    controller.abort();
    assert.equal(forwardedSignal?.aborted, true);
  });

  it("returns 401 for unauthenticated or non-allowlisted users", async () => {
    const request = new Request("http://localhost:3000/api/backend/watchlist", { method: "GET" });
    const response = await executeProxyRequest(request, ["watchlist"], {
      getSession: async () => ({ user: { email: "intruder@example.com" } }),
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
    });
    assert.equal(response.status, 401);
  });
});
