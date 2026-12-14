import { isAllowedEmail } from "../../../../authAllowlist";

export const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const DEFAULT_PROXY_TIMEOUT_MS = 100_000;
const MUTATING_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

export type ProxySession = {
  user?: {
    email?: string | null;
  } | null;
} | null;

export type ProxyDependencies = {
  getSession: () => Promise<ProxySession>;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
  internalApiKey?: string;
  allowedEmails?: string;
  timeoutMs?: number;
};

function hasUnsafeSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return true;
  if (segment.includes("/") || segment.includes("\\") || segment.includes("\0")) return true;

  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return true;
  }

  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0") ||
    /[\r\n]/.test(decoded)
  ) {
    return true;
  }

  return false;
}

export function buildBackendTargetUrl(
  path: string[],
  search: string,
  apiBaseUrl: string
): URL | null {
  if (!Array.isArray(path) || path.length === 0) return null;
  if (path.some((segment) => typeof segment !== "string" || hasUnsafeSegment(segment))) {
    return null;
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(apiBaseUrl);
  } catch {
    return null;
  }

  const encodedPath = path.map((segment) => encodeURIComponent(segment)).join("/");
  const targetUrl = new URL(`/api/${encodedPath}`, baseUrl);
  targetUrl.search = search;

  if (targetUrl.origin !== baseUrl.origin) return null;
  if (!targetUrl.pathname.startsWith("/api/")) return null;

  return targetUrl;
}

export function isSameOriginRequest(request: Request): boolean {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) {
    return true;
  }

  let requestOrigin: string;
  try {
    requestOrigin = new URL(request.url).origin;
  } catch {
    return false;
  }

  const originHeader = request.headers.get("origin");
  if (originHeader) {
    return originHeader === requestOrigin;
  }

  const refererHeader = request.headers.get("referer");
  if (refererHeader) {
    try {
      return new URL(refererHeader).origin === requestOrigin;
    } catch {
      return false;
    }
  }

  return true;
}

function createUpstreamSignal(
  requestSignal: AbortSignal | undefined,
  isStreamEndpoint: boolean,
  timeoutMs: number
): AbortSignal | undefined {
  if (isStreamEndpoint) {
    return requestSignal;
  }

  const timeoutSignal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(timeoutMs)
      : undefined;

  if (requestSignal && timeoutSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([requestSignal, timeoutSignal]);
  }

  return requestSignal ?? timeoutSignal;
}

export async function executeProxyRequest(
  request: Request,
  path: string[],
  deps: ProxyDependencies
): Promise<Response> {
  const session = await deps.getSession();

  if (!session?.user || !isAllowedEmail(session.user.email, deps.allowedEmails)) {
    return Response.json(
      { error: "UNAUTHORIZED", message: "Sign in required." },
      { status: 401 }
    );
  }

  if (!isSameOriginRequest(request)) {
    return Response.json(
      { error: "FORBIDDEN_ORIGIN", message: "Cross-origin state-changing requests are not allowed." },
      { status: 403 }
    );
  }

  const internalApiKey = (deps.internalApiKey ?? process.env.INTERNAL_API_KEY ?? "").trim();

  if (!internalApiKey) {
    return Response.json(
      {
        error: "MISSING_INTERNAL_API_KEY",
        message: "Server is missing INTERNAL_API_KEY.",
      },
      { status: 500 }
    );
  }

  const apiBaseUrl = deps.apiBaseUrl ?? process.env.API_INTERNAL_BASE_URL ?? "http://localhost:3001";
  const sourceUrl = new URL(request.url);
  const targetUrl = buildBackendTargetUrl(path, sourceUrl.search, apiBaseUrl);

  if (!targetUrl) {
    return Response.json(
      { error: "INVALID_BACKEND_PATH", message: "Invalid backend API path." },
      { status: 400 }
    );
  }

  const body =
    request.method === "GET" || request.method === "HEAD"
      ? undefined
      : await request.text();

  const isStreamEndpoint = targetUrl.pathname === "/api/market/stream";
  const signal = createUpstreamSignal(
    request.signal,
    isStreamEndpoint,
    deps.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS
  );
  const fetchImpl = deps.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await fetchImpl(targetUrl, {
      method: request.method,
      headers: {
        "Content-Type": request.headers.get("Content-Type") ?? "application/json",
        "x-api-key": internalApiKey,
      },
      body,
      cache: "no-store",
      signal,
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      return Response.json(
        { error: "UPSTREAM_TIMEOUT", message: "Backend API request timed out." },
        { status: 504 }
      );
    }

    if (request.signal?.aborted) {
      return new Response(null, { status: 499 });
    }

    return Response.json(
      { error: "UPSTREAM_UNAVAILABLE", message: "Could not reach backend API." },
      { status: 502 }
    );
  }

  if (NULL_BODY_STATUSES.has(response.status)) {
    return new Response(null, { status: response.status });
  }

  const contentType = response.headers.get("Content-Type") ?? "application/json";

  if (contentType.includes("text/event-stream") && response.body) {
    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  const responseBody = await response.text();

  return new Response(responseBody, {
    status: response.status,
    headers: {
      "Content-Type": contentType,
    },
  });
}
