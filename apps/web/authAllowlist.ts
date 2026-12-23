export function isAllowedEmail(
  email: string | null | undefined,
  configured = process.env.AUTH_ALLOWED_EMAILS
): boolean {
  const allowed = new Set(
    (configured ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
  );
  return Boolean(email && allowed.has(email.trim().toLowerCase()));
}

export function isAllowedSignIn(params: {
  provider?: string | null;
  email?: string | null;
  emailVerified?: unknown;
  configured?: string;
}): boolean {
  const provider = (params.provider ?? "").trim().toLowerCase();
  if (provider === "google" && params.emailVerified !== true) {
    return false;
  }
  return isAllowedEmail(params.email, params.configured);
}

export function sanitizeCallbackUrl(raw?: string | null): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/")) return "/";
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return "/";
  // Prevent protocol-like confusion or redirecting back into /login loops
  if (/^\/[a-z][a-z0-9+.-]*:/i.test(trimmed)) return "/";
  if (trimmed === "/login" || trimmed.startsWith("/login?") || trimmed.startsWith("/login/")) {
    return "/";
  }
  return trimmed;
}

const LOGIN_ERROR_MESSAGES: Record<string, string> = {
  AccessDenied:
    "Your account is not authorized to access this workspace. Ensure your email is verified and included in AUTH_ALLOWED_EMAILS.",
  OAuthStateError:
    "Your sign-in session could not be verified (stale or mismatched browser authentication cookies). Temporary sign-in cookies have been cleared—please try signing in again using the same host URL (for example, http://localhost:3000).",
  InvalidCheck:
    "Your sign-in verification check expired or could not be parsed. Temporary sign-in cookies have been cleared—please try signing in again.",
  SessionExpired:
    "Your session has expired. Please sign in again to continue.",
  OAuthSignin: "Could not start sign-in with the selected provider. Please try again.",
  OAuthCallback:
    "Authentication callback failed. Temporary sign-in cookies have been cleared—please try signing in again.",
  OAuthCallbackError:
    "Authentication callback failed. Temporary sign-in cookies have been cleared—please try signing in again.",
  OAuthAccountNotLinked:
    "This email is already linked to a different sign-in provider. Sign in with the original provider.",
  Configuration:
    "Authentication could not be completed due to a server configuration or stale cookie issue. Retry sign-in, or verify AUTH_SECRET, AUTH_URL, and OAuth credentials.",
  Verification: "The verification link has expired or has already been used.",
};

export function isRecoverableAuthError(errorCode?: string | null): boolean {
  if (!errorCode) return false;
  return new Set([
    "OAuthStateError",
    "InvalidCheck",
    "OAuthCallback",
    "OAuthCallbackError",
    "OAuthSignin",
    "SessionExpired",
    "Configuration",
  ]).has(errorCode.trim());
}

export function getLoginErrorMessage(errorCode?: string | null): string | null {
  if (!errorCode) return null;
  const key = errorCode.trim();
  if (!key) return null;
  return (
    LOGIN_ERROR_MESSAGES[key] ??
    "Sign-in could not be completed. Please try again."
  );
}
