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

    const noSession = await executeProxyRequest(request, ["watchlist"], {
      getSession: async () => null,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
    });
    assert.equal(noSession.status, 401);

    // Fail-closed when allowlist is empty
    const emptyAllowlist = await executeProxyRequest(request, ["watchlist"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
    });
    assert.equal(emptyAllowlist.status, 401);
  });

  it("returns 500 MISSING_INTERNAL_API_KEY without calling upstream when internal key is absent", async () => {
    let fetchCalled = false;
    const prevKey = process.env.INTERNAL_API_KEY;
    delete process.env.INTERNAL_API_KEY;
    try {
      const request = new Request("http://localhost:3000/api/backend/watchlist", { method: "GET" });
      const response = await executeProxyRequest(request, ["watchlist"], {
        getSession: ALLOWED_SESSION,
        allowedEmails: "owner@example.com",
        apiBaseUrl: "http://localhost:3001",
        internalApiKey: "",
        fetchImpl: async () => {
          fetchCalled = true;
          return Response.json({});
        },
      });
      assert.equal(response.status, 500);
      assert.equal(((await response.json()) as { error: string }).error, "MISSING_INTERNAL_API_KEY");
      assert.equal(fetchCalled, false);
    } finally {
      if (prevKey !== undefined) process.env.INTERNAL_API_KEY = prevKey;
    }
  });

  it("preserves query strings, forwards request bodies and Content-Type, and keeps INTERNAL_API_KEY server-only", async () => {
    let capturedUrl = "";
    let capturedMethod = "";
    let capturedBody = "";
    let capturedHeaders: Record<string, string> = {};

    const payload = JSON.stringify({ status: "TRIGGERED", finalPrice: 125.5 });
    const request = new Request(
      "http://localhost:3000/api/backend/theses/abc-123/outcome?symbol=NVDA&limit=25&offset=5",
      {
        method: "PATCH",
        headers: {
          origin: "http://localhost:3000",
          "Content-Type": "application/json",
        },
        body: payload,
      }
    );

    const response = await executeProxyRequest(request, ["theses", "abc-123", "outcome"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "super-secret-internal-key",
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedMethod = String(init?.method ?? "");
        capturedBody = String(init?.body ?? "");
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        return Response.json({ record: { id: "abc-123", status: "TRIGGERED" } }, { status: 200 });
      },
    });

    assert.equal(response.status, 200);
    assert.equal(
      capturedUrl,
      "http://localhost:3001/api/theses/abc-123/outcome?symbol=NVDA&limit=25&offset=5"
    );
    assert.equal(capturedMethod, "PATCH");
    assert.equal(capturedBody, payload);
    assert.equal(capturedHeaders["x-api-key"], "super-secret-internal-key");
    assert.equal(capturedHeaders["Content-Type"], "application/json");

    // Ensure response returned to browser never echoes the internal API key
    assert.equal(response.headers.get("x-api-key"), null);
    const bodyText = await response.text();
    assert.doesNotMatch(bodyText, /super-secret-internal-key/);
  });

  it("validates referer fallback on mutating requests and propagates upstream 4xx/5xx payloads cleanly", async () => {
    const crossReferer = new Request("http://localhost:3000/api/backend/watchlist", {
      method: "POST",
      headers: { referer: "https://attacker.example/page" },
      body: JSON.stringify({ symbol: "NVDA" }),
    });
    assert.equal(isSameOriginRequest(crossReferer), false);

    const sameReferer = new Request("http://localhost:3000/api/backend/watchlist", {
      method: "POST",
      headers: { referer: "http://localhost:3000/dashboard" },
      body: JSON.stringify({ symbol: "NVDA" }),
    });
    assert.equal(isSameOriginRequest(sameReferer), true);

    const conflictResponse = await executeProxyRequest(sameReferer, ["watchlist"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
      fetchImpl: async () =>
        Response.json(
          { error: "WATCHLIST_EXECUTION_CONFLICT", message: "Broker execution in progress." },
          { status: 409 }
        ),
    });
    assert.equal(conflictResponse.status, 409);
    const body = (await conflictResponse.json()) as { error: string };
    assert.equal(body.error, "WATCHLIST_EXECUTION_CONFLICT");

    // Client-aborted request returns 499 cleanly
    const abortCtrl = new AbortController();
    const abortedReq = new Request("http://localhost:3000/api/backend/watchlist", {
      method: "GET",
      signal: abortCtrl.signal,
    });
    const abortedRes = await executeProxyRequest(abortedReq, ["watchlist"], {
      getSession: ALLOWED_SESSION,
      allowedEmails: "owner@example.com",
      apiBaseUrl: "http://localhost:3001",
      internalApiKey: "secret-key",
      fetchImpl: async () => {
        abortCtrl.abort();
        throw new DOMException("Aborted", "AbortError");
      },
    });
    assert.equal(abortedRes.status, 499);
  });
});
