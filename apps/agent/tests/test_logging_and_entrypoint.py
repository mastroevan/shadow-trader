import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

AGENT_DIR = Path(__file__).resolve().parents[1]
if str(AGENT_DIR) not in sys.path:
    sys.path.insert(0, str(AGENT_DIR))

from logging_utils import format_log_entry, redact_sensitive, sanitize_request_id  # noqa: E402
from run_server import resolve_bind_config  # noqa: E402
import server  # noqa: E402


def test_request_id_sanitization_and_redaction():
    assert sanitize_request_id("req-abc_123.9") == "req-abc_123.9"
    assert sanitize_request_id("invalid\r\nheader") is None
    assert sanitize_request_id("") is None

    redacted = redact_sensitive(
        {
            "requestId": "req-1",
            "x-agent-key": "super-secret-agent-key",
            "authorization": "Bearer eyJhbGciOiJIUzI1NiJ9.secret",
            "database_url": "postgresql://user:pass@host:5432/db",
            "nested": {
                "api_key": "sk-proj-1234567890abcdef",
                "note": "Failed with Bearer secret12345 and sk-ant-abcdef1234567890",
            },
        }
    )
    assert redacted["requestId"] == "req-1"
    assert redacted["x-agent-key"] == "[REDACTED]"
    assert redacted["authorization"] == "[REDACTED]"
    assert redacted["database_url"] == "[REDACTED]"
    assert redacted["nested"]["api_key"] == "[REDACTED]"
    assert "secret12345" not in redacted["nested"]["note"]
    assert "sk-ant-" not in redacted["nested"]["note"]

    parsed = json.loads(format_log_entry("info", "agent.test", {"token": "abc", "provider": "openai"}))
    assert parsed["service"] == "shadow-trader-agent"
    assert parsed["token"] == "[REDACTED]"
    assert parsed["provider"] == "openai"


def test_health_echoes_request_id_and_sets_no_store_cache_control():
    client = TestClient(server.app)
    res = client.get("/health", headers={"x-request-id": "corr-agent-77"})
    assert res.status_code == 200
    assert res.headers.get("x-request-id") == "corr-agent-77"
    assert "no-store" in (res.headers.get("cache-control") or "").lower()
    assert res.json()["status"] == "ok"

    bad = client.get("/health", headers={"x-request-id": "bad value!"})
    assert bad.status_code == 200
    generated = bad.headers.get("x-request-id") or ""
    assert len(generated) == 36 and generated != "bad value!"


def test_resolve_bind_config_validates_port():
    assert resolve_bind_config({}) == ("0.0.0.0", 8000)
    assert resolve_bind_config({"HOST": "127.0.0.1", "PORT": "9090"}) == ("127.0.0.1", 9090)
    with pytest.raises(ValueError):
        resolve_bind_config({"PORT": "not-a-port"})
    with pytest.raises(ValueError):
        resolve_bind_config({"PORT": "70000"})
