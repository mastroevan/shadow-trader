import json
import os
import re
import sys
from datetime import datetime, timezone
from typing import Any, Optional

REQUEST_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")

SAFE_KEYS = {
    "requestid",
    "correlationid",
    "traceid",
    "status",
    "statuscode",
    "method",
    "path",
    "durationms",
    "event",
    "service",
    "level",
    "timestamp",
    "message",
    "provider",
    "mode",
    "model",
    "port",
    "host",
    "symbol",
}

SENSITIVE_KEY_RE = re.compile(
    r"(^|[-_])(authorization|cookie|set[-_]?cookie|api[-_]?key|agent[-_]?key|"
    r"secret|token|password|passwd|credential|private[-_]?key|database[-_]?url|"
    r"connection[-_]?string|webhook[-_]?url|auth[-_]?token|access[-_]?token|refresh[-_]?token)($|[-_])",
    re.IGNORECASE,
)

LEVEL_PRIORITY = {"debug": 10, "info": 20, "warn": 30, "error": 40}


def sanitize_request_id(raw: Optional[str]) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    if not trimmed or not REQUEST_ID_RE.match(trimmed):
        return None
    return trimmed


def redact_string(value: str) -> str:
    redacted = re.sub(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}", r"\1 [REDACTED]", value, flags=re.IGNORECASE)
    redacted = re.sub(
        r"\b((?:postgres(?:ql)?|https?)://)([^:@/\s]+):([^@/\s]+)@",
        r"\1[REDACTED]:[REDACTED]@",
        redacted,
        flags=re.IGNORECASE,
    )
    redacted = re.sub(
        r"([?&](?:api[_-]?key|token|secret|password|key|auth|access_token)=)[^&\s\"']+",
        r"\1[REDACTED]",
        redacted,
        flags=re.IGNORECASE,
    )
    redacted = re.sub(
        r"\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pou]_[A-Za-z0-9]{16,})\b",
        "[REDACTED_KEY]",
        redacted,
    )
    return redacted


def redact_sensitive(value: Any, depth: int = 0) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return redact_string(value)
    if depth >= 6:
        return "[TRUNCATED]"
    if isinstance(value, list):
        return [redact_sensitive(item, depth + 1) for item in value]
    if isinstance(value, dict):
        result: dict[str, Any] = {}
        for key, item in value.items():
            key_str = str(key)
            if key_str.lower() not in SAFE_KEYS and SENSITIVE_KEY_RE.search(key_str):
                result[key_str] = "[REDACTED]"
            else:
                result[key_str] = redact_sensitive(item, depth + 1)
        return result
    return redact_string(str(value))


def _configured_level() -> str:
    raw = os.getenv("LOG_LEVEL", "info").strip().lower()
    if raw in ("silent", "off", "none"):
        return "silent"
    return raw if raw in LEVEL_PRIORITY else "info"


def format_log_entry(level: str, event: str, fields: Optional[dict[str, Any]] = None) -> str:
    payload: dict[str, Any] = {
        "timestamp": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "level": level,
        "service": "shadow-trader-agent",
        "event": event,
    }
    if fields:
        sanitized = redact_sensitive(fields)
        if isinstance(sanitized, dict):
            payload.update(sanitized)
    return json.dumps(payload, separators=(",", ":"))


def emit_log(level: str, event: str, fields: Optional[dict[str, Any]] = None) -> Optional[str]:
    configured = _configured_level()
    if configured == "silent":
        return None
    if LEVEL_PRIORITY.get(level, 20) < LEVEL_PRIORITY[configured]:
        return None
    line = format_log_entry(level, event, fields)
    stream = sys.stderr if level in ("warn", "error") else sys.stdout
    print(line, file=stream, flush=True)
    return line
