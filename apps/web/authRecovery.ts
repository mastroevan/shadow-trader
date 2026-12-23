import type { NextRequest } from "next/server";

/**
 * Transient Auth.js OAuth flow cookies that can become unparseable if
 * AUTH_SECRET changed, cookies were left over from another local app,
 * or sign-in started on a different host (e.g., 127.0.0.1 vs localhost).
 * Clearing only these transient check cookies AFTER a failed callback
 * preserves PKCE/state verification during the callback while letting the
 * user immediately retry sign-in cleanly.
 */
export const TRANSIENT_OAUTH_COOKIES = [
  "authjs.pkce.code_verifier",
  "__Secure-authjs.pkce.code_verifier",
  "authjs.state",
  "__Secure-authjs.state",
  "authjs.nonce",
  "__Secure-authjs.nonce",
  "authjs.callback-url",
  "__Secure-authjs.callback-url",
] as const;

const RECOVERABLE_CALLBACK_ERRORS = new Set([
  "Configuration",
  "InvalidCheck",
  "OAuthCallback",
  "OAuthCallbackError",
  "OAuthSignin",
  "Verification",
]);

function isOAuthCallbackPath(pathname: string): boolean {
  return /^\/api\/auth\/callback\/[^/]+/i.test(pathname);
}

function buildCookieClearHeaders(isSecureRequest: boolean): string[] {
  return TRANSIENT_OAUTH_COOKIES.filter(
    (name) => isSecureRequest || !name.startsWith("__Secure-")
  ).map((name) => {
    const secureFlag = name.startsWith("__Secure-") || isSecureRequest ? "; Secure" : "";
    return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax${secureFlag}`;
  });
}

/**
 * Post-processes an Auth.js route response without modifying verification logic.
 * Clear transient cookies for recovery. Only explicit check failures identify
 * a state error. Auth.js can report many unrelated failures as Configuration.
 */
export function applyAuthCallbackRecovery(
  requestUrl: string,
  response: Response
): Response {
  let parsedRequestUrl: URL;
  try {
    parsedRequestUrl = new URL(requestUrl);
  } catch {
    return response;
  }

  if (!isOAuthCallbackPath(parsedRequestUrl.pathname)) {
    return response;
  }

  if (response.status < 300 || response.status >= 400) {
    return response;
  }

  const location = response.headers.get("location");
  if (!location) {
    return response;
  }

  let redirectUrl: URL;
  try {
    redirectUrl = new URL(location, parsedRequestUrl.origin);
  } catch {
    return response;
  }

  const errorCode = redirectUrl.searchParams.get("error");
  if (!errorCode || !RECOVERABLE_CALLBACK_ERRORS.has(errorCode)) {
    return response;
  }

  const headers = new Headers(response.headers);
  if (errorCode === "InvalidCheck") {
    redirectUrl.searchParams.set("error", "OAuthStateError");
    headers.set("location", redirectUrl.toString());
  }

  const isSecure =
    parsedRequestUrl.protocol === "https:" || redirectUrl.protocol === "https:";
  for (const cookieHeader of buildCookieClearHeaders(isSecure)) {
    headers.append("set-cookie", cookieHeader);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function wrapAuthHandler(
  handler: (req: NextRequest) => Promise<Response>
): (req: NextRequest) => Promise<Response> {
  return async (req: NextRequest) => {
    const response = await handler(req);
    return applyAuthCallbackRecovery(req.url, response);
  };
}
