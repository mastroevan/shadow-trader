import { AsyncLocalStorage } from "node:async_hooks";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const SAFE_KEYS = new Set([
  "requestid",
  "correlationid",
  "traceid",
  "entryid",
  "ledgerid",
  "orderid",
  "clientorderid",
  "confirmationid",
  "thesisrecordid",
  "tokencount",
  "status",
  "statuscode",
  "method",
  "path",
  "durationms",
  "reason",
  "event",
  "service",
  "level",
  "timestamp",
  "message",
  "port",
  "signal",
  "provider",
  "mode",
  "reachable",
  "malformedpayloadcount",
  "symbol",
]);

const SENSITIVE_KEY_RE =
  /(^|[-_])(authorization|cookie|set[-_]?cookie|api[-_]?key|agent[-_]?key|proof[-_]?token|secret|token|password|passwd|credential|private[-_]?key|database[-_]?url|connection[-_]?string|webhook[-_]?url|auth[-_]?token|session[-_]?token|access[-_]?token|refresh[-_]?token)($|[-_])/i;

type RequestContext = {
  requestId: string;
};

const requestStorage = new AsyncLocalStorage<RequestContext>();

export function sanitizeRequestId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !REQUEST_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function runWithRequestContext<T>(requestId: string, fn: () => T): T {
  return requestStorage.run({ requestId }, fn);
}

export function getRequestId(): string | undefined {
  return requestStorage.getStore()?.requestId;
}

export function redactString(input: string): string {
  return input
    // Redact Bearer / Basic auth headers embedded in strings
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [REDACTED]")
    // Redact credentials embedded in postgres/http/https URLs
    .replace(/\b((?:postgres(?:ql)?|https?):\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]:[REDACTED]@")
    // Redact Discord webhook URLs
    .replace(/https?:\/\/(?:discord(?:app)?\.com)\/api\/webhooks\/[^\s"']+/gi, "[REDACTED_WEBHOOK_URL]")
    // Redact Twilio API account URLs
    .replace(/https?:\/\/api\.twilio\.com\/[^\s"']+/gi, "[REDACTED_TWILIO_URL]")
    // Redact sensitive query string parameters
    .replace(/([?&](?:api[_-]?key|token|secret|password|key|auth|access_token)=)[^&\s"']+/gi, "$1[REDACTED]")
    // Redact common API key prefixes (OpenAI, Anthropic, Google, GitHub)
    .replace(/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pou]_[A-Za-z0-9]{16,})\b/g, "[REDACTED_KEY]");
}

export function redactSensitive(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    };
  }
  if (depth >= 6) return "[TRUNCATED]";
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (!SAFE_KEYS.has(lower) && SENSITIVE_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    out[key] = redactSensitive(entryVal, depth + 1, seen);
  }
  return out;
}

function getConfiguredLogLevel(): LogLevel | "silent" {
  const raw = (process.env.LOG_LEVEL ?? "").trim().toLowerCase();
  if (raw === "silent" || raw === "off" || raw === "none") return "silent";
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  return "info";
}

export type LogWriter = (level: LogLevel, line: string) => void;

const defaultWriter: LogWriter = (level, line) => {
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
};

export function formatLogEntry(
  level: LogLevel,
  event: string,
  fields?: Record<string, unknown>
): string {
  const requestId = getRequestId();
  const payload: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: "shadow-trader-api",
    event,
    ...(requestId ? { requestId } : {}),
    ...(fields ? (redactSensitive(fields) as Record<string, unknown>) : {}),
  };
  return JSON.stringify(payload);
}

export function emitLog(
  level: LogLevel,
  event: string,
  fields?: Record<string, unknown>,
  writer: LogWriter = defaultWriter
): string | null {
  const configured = getConfiguredLogLevel();
  if (configured === "silent") return null;
  if (LEVEL_PRIORITY[level] < LEVEL_PRIORITY[configured]) return null;
  const line = formatLogEntry(level, event, fields);
  writer(level, line);
  return line;
}

export const logger = {
  debug: (event: string, fields?: Record<string, unknown>) => emitLog("debug", event, fields),
  info: (event: string, fields?: Record<string, unknown>) => emitLog("info", event, fields),
  warn: (event: string, fields?: Record<string, unknown>) => emitLog("warn", event, fields),
  error: (event: string, fields?: Record<string, unknown>) => emitLog("error", event, fields),
};
