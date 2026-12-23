import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { NextRequest } from "next/server";
import {
  getLoginErrorMessage,
  isAllowedEmail,
  isAllowedSignIn,
  isRecoverableAuthError,
  sanitizeCallbackUrl,
} from "../authAllowlist";
import {
  applyAuthCallbackRecovery,
  TRANSIENT_OAUTH_COOKIES,
  wrapAuthHandler,
} from "../authRecovery";

describe("TASK-PRE-02 GitHub & Google authentication reliability", () => {
  it("passes successful OAuth callbacks through untouched without clearing cookies", async () => {
    const okHandler = wrapAuthHandler(async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "http://localhost:3000/",
          "set-cookie": "authjs.session-token=valid-session; Path=/; HttpOnly",
        },
      })
    );

    const res = await okHandler({
      url: "http://localhost:3000/api/auth/callback/github?code=abc&state=xyz",
    } as NextRequest);

    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "http://localhost:3000/");
    const cookies = res.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    assert.match(cookies[0], /^authjs\.session-token=valid-session/);
  });

  it("clears transient cookies and maps explicit InvalidCheck failures to OAuthStateError", async () => {
    const failedPkceHandler = wrapAuthHandler(async () =>
      new Response(null, {
        status: 302,
        headers: {
          location: "http://localhost:3000/login?error=InvalidCheck",
        },
      })
    );

    const res = await failedPkceHandler({
      url: "http://localhost:3000/api/auth/callback/github?code=abc&state=stale",
    } as NextRequest);

    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "http://localhost:3000/login?error=OAuthStateError");

    const setCookies = res.headers.getSetCookie();
    assert.ok(setCookies.some((c) => c.startsWith("authjs.pkce.code_verifier=; ") && c.includes("Max-Age=0")));
    assert.ok(setCookies.some((c) => c.startsWith("authjs.state=; ") && c.includes("Max-Age=0")));
    assert.ok(!setCookies.some((c) => c.startsWith("__Secure-")));

    // On HTTPS production requests, both standard and __Secure- transient cookies are cleared.
    const httpsRes = applyAuthCallbackRecovery(
      "https://shadow-trader-web.onrender.com/api/auth/callback/github?code=abc",
      new Response(null, {
        status: 302,
        headers: { location: "https://shadow-trader-web.onrender.com/login?error=InvalidCheck" },
      })
    );
    assert.equal(
      httpsRes.headers.get("location"),
      "https://shadow-trader-web.onrender.com/login?error=OAuthStateError"
    );
    const httpsCookies = httpsRes.headers.getSetCookie();
    for (const cookieName of TRANSIENT_OAUTH_COOKIES) {
      assert.ok(
        httpsCookies.some((c) => c.startsWith(`${cookieName}=; `) && c.includes("Secure")),
        `Expected ${cookieName} to be cleared with Secure flag on HTTPS`
      );
    }
  });

  it("retains callback Configuration errors while clearing transient cookies", () => {
    const location = "https://example.com/login?error=Configuration";
    const res = applyAuthCallbackRecovery("https://example.com/api/auth/callback/github",
      new Response(null, { status: 302, headers: { location } }));
    assert.equal(res.headers.get("location"), location);
    assert.ok(res.headers.getSetCookie().some(cookie => cookie.includes("pkce.code_verifier=;")));
    assert.match(getLoginErrorMessage("Configuration") ?? "", /server configuration/i);
  });

  it("preserves non-callback Configuration errors without rewriting them", () => {
    const res = applyAuthCallbackRecovery(
      "http://localhost:3000/api/auth/signin",
      new Response(null, {
        status: 302,
        headers: { location: "http://localhost:3000/login?error=Configuration" },
      })
    );

    assert.equal(res.headers.get("location"), "http://localhost:3000/login?error=Configuration");
    assert.equal(res.headers.getSetCookie().length, 0);
  });

  it("preserves AccessDenied for unauthorized accounts without clearing OAuth cookies", () => {
    const res = applyAuthCallbackRecovery(
      "http://localhost:3000/api/auth/callback/github?code=abc",
      new Response(null, {
        status: 302,
        headers: { location: "http://localhost:3000/login?error=AccessDenied" },
      })
    );

    assert.equal(res.headers.get("location"), "http://localhost:3000/login?error=AccessDenied");
    assert.equal(res.headers.getSetCookie().length, 0);
    assert.equal(isRecoverableAuthError("AccessDenied"), false);
  });

  it("handles invalid callback URLs, session expiration, and allowlist rules safely", () => {
    assert.equal(sanitizeCallbackUrl("/?symbol=BTC/USD"), "/?symbol=BTC/USD");
    assert.equal(sanitizeCallbackUrl("https://attacker.example/phish"), "/");
    assert.equal(sanitizeCallbackUrl("//attacker.example"), "/");
    assert.equal(sanitizeCallbackUrl("/login?error=OAuthStateError"), "/");
    assert.equal(sanitizeCallbackUrl("javascript:alert(1)"), "/");

    assert.match(getLoginErrorMessage("OAuthStateError") ?? "", /Temporary sign-in cookies have been cleared/i);
    assert.match(getLoginErrorMessage("SessionExpired") ?? "", /session has expired/i);
    assert.equal(isRecoverableAuthError("OAuthStateError"), true);
    assert.equal(isRecoverableAuthError("SessionExpired"), true);

    // Allowlist remains fail-closed for both GitHub and Google
    assert.equal(isAllowedEmail("trader@example.com", ""), false);
    assert.equal(
      isAllowedSignIn({ provider: "github", email: "trader@example.com", configured: "trader@example.com" }),
      true
    );
    assert.equal(
      isAllowedSignIn({ provider: "github", email: "other@example.com", configured: "trader@example.com" }),
      false
    );
    assert.equal(
      isAllowedSignIn({
        provider: "google",
        email: "trader@example.com",
        emailVerified: false,
        configured: "trader@example.com",
      }),
      false
    );
    assert.equal(
      isAllowedSignIn({
        provider: "google",
        email: "trader@example.com",
        emailVerified: true,
        configured: "trader@example.com",
      }),
      true
    );
  });
});
