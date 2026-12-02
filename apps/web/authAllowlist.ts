export function isAllowedEmail(email: string | null | undefined, configured = process.env.AUTH_ALLOWED_EMAILS): boolean {
  const allowed = new Set(
    (configured ?? "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
  );
  return Boolean(email && allowed.has(email.trim().toLowerCase()));
}
