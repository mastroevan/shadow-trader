const DEFAULT_AGENT_URL = "http://localhost:8000/analyze";

function parseHttpUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function normalizeHostport(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  const parsed = parseHttpUrl(candidate);
  if (!parsed) return null;
  return `${parsed.protocol}//${parsed.host}`;
}

/**
 * Resolves the configured Python agent `/analyze` endpoint.
 * Priority: non-empty AGENT_URL -> AGENT_HOSTPORT (Render private service) -> localhost default.
 */
export function resolveAgentAnalyzeUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.AGENT_URL?.trim();
  if (explicit) {
    return explicit;
  }

  const hostportBase = env.AGENT_HOSTPORT ? normalizeHostport(env.AGENT_HOSTPORT) : null;
  if (hostportBase) {
    return `${hostportBase}/analyze`;
  }

  return DEFAULT_AGENT_URL;
}

/**
 * Derives an agent endpoint path (e.g. "/health", "/models", "/analyze/compare")
 * from the configured agent URL while stripping credentials, query strings, and hashes.
 */
export function deriveAgentEndpointUrl(
  targetPath: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const analyzeUrl = resolveAgentAnalyzeUrl(env);
  const parsed = parseHttpUrl(analyzeUrl);
  if (!parsed) return null;

  const cleanTarget = targetPath.startsWith("/") ? targetPath : `/${targetPath}`;
  const currentPath = parsed.pathname.replace(/\/+$/, "");

  let nextPath: string;
  if (!currentPath || currentPath === "/") {
    nextPath = cleanTarget;
  } else if (currentPath.endsWith("/analyze/compare")) {
    nextPath = currentPath.replace(/\/analyze\/compare$/, cleanTarget);
  } else if (/\/(analyze|compare|models|health)$/.test(currentPath)) {
    nextPath = currentPath.replace(/\/(analyze|compare|models|health)$/, cleanTarget);
  } else {
    nextPath = `${currentPath}${cleanTarget}`;
  }

  return `${parsed.protocol}//${parsed.host}${nextPath}`;
}

/**
 * Resolves the agent health URL for readiness probing.
 * Empty or whitespace-only AGENT_HEALTH_URL falls back to deriving `/health` from AGENT_URL / AGENT_HOSTPORT.
 * Returns null if the resulting configured URL is invalid.
 */
export function resolveAgentHealthUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicitHealth = env.AGENT_HEALTH_URL?.trim();
  if (explicitHealth) {
    const parsed = parseHttpUrl(explicitHealth);
    if (!parsed) return null;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  }

  return deriveAgentEndpointUrl("/health", env);
}
