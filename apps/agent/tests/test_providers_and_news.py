from datetime import datetime, timedelta, timezone
import os
import sys
from unittest.mock import MagicMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
import requests

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import providers
import server
from tools.news import get_company_news


def test_google_gemini_sends_key_in_header_not_url():
    mock_resp = MagicMock()
    mock_resp.ok = True
    mock_resp.json.return_value = {
        "candidates": [{"content": {"parts": [{"text": '{"ok": true}'}]}}]
    }

    with patch.dict(os.environ, {"GEMINI_API_KEY": "super-secret-gemini-key"}, clear=False):
        with patch("providers.requests.post", return_value=mock_resp) as mock_post:
            result = providers._call_google_gemini("gemini-2.0-flash", "prompt", "system", 10.0)

    assert result == '{"ok": true}'
    called_url = mock_post.call_args.args[0]
    called_headers = mock_post.call_args.kwargs["headers"]
    assert "super-secret-gemini-key" not in called_url
    assert "?key=" not in called_url
    assert called_url == "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent"
    assert called_headers["x-goog-api-key"] == "super-secret-gemini-key"


@pytest.mark.parametrize(
    "bad_model",
    [
        "../other-endpoint",
        "gemini-2.0-flash?key=injected",
        "gemini-2.0-flash#fragment",
        "models/gemini",
        "bad model with spaces",
        "",
    ],
)
def test_resolve_provider_and_model_rejects_unsafe_model_names(bad_model):
    with pytest.raises(ValueError, match="Invalid model name"):
        providers.resolve_provider_and_model("google", bad_model, "fast")


def test_analyze_endpoint_returns_400_for_path_traversal_model():
    client = TestClient(server.app)
    with patch.dict(os.environ, {"AGENT_INTERNAL_KEY": "test-agent-key"}, clear=False):
        response = client.post(
            "/analyze",
            headers={"x-agent-key": "test-agent-key"},
            json={"symbol": "NVDA", "provider": "google", "model": "../../etc/passwd"},
        )
    assert response.status_code == 400
    assert "Invalid model name" in response.json()["detail"]


def test_error_sanitization_redacts_query_keys_and_bearer_tokens():
    err = requests.ConnectionError(
        "Failed to connect to https://example.com/v1?key=leaked-key&token=leaked-tok with Bearer sk-secret123"
    )
    with patch("server.execute_llm_completion", side_effect=err):
        with pytest.raises(HTTPException) as exc_info:
            server.analyze_structured_prompt("prompt", provider="google", model="gemini-2.0-flash")

    detail = str(exc_info.value.detail)
    assert exc_info.value.status_code == 502
    assert "leaked-key" not in detail
    assert "leaked-tok" not in detail
    assert "sk-secret123" not in detail
    assert "[REDACTED]" in detail


def test_transport_errors_redact_headers_and_unlabelled_configured_keys(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "configured-secret")
    monkeypatch.setenv("GOOGLE_API_KEY", "alternate-secret")
    error = requests.ConnectionError(
        "X-Goog-Api-Key: header-secret\n"
        "{'x-api-key': 'quoted-secret'} Authorization: Basic dXNlcjpwYXNz "
        "Authorization: raw-auth-secret configured-secret alternate-secret"
    )
    with patch("providers.requests.post", side_effect=error), pytest.raises(HTTPException) as exc:
        server.analyze_structured_prompt("prompt", provider="google", model="gemini-test")
    assert exc.value.status_code == 502
    assert "secret" not in exc.value.detail
    assert "dXNlcjpwYXNz" not in exc.value.detail
    assert "[REDACTED]" in exc.value.detail


@pytest.mark.parametrize("provider,env_name", [
    ("google", "GEMINI_API_KEY"),
    ("openai", "OPENAI_API_KEY"),
    ("anthropic", "ANTHROPIC_API_KEY"),
])
def test_provider_failure_never_forwards_upstream_body(provider, env_name, monkeypatch):
    monkeypatch.setenv(env_name, "configured-secret")
    response = MagicMock(ok=False, status_code=429, text="private body x-goog-api-key: configured-secret")
    with patch("providers.requests.post", return_value=response), pytest.raises(HTTPException) as exc:
        server.analyze_structured_prompt("prompt", provider=provider, model="test-model")
    assert exc.value.status_code == 502
    assert "429" in exc.value.detail and "quota" in exc.value.detail
    assert "private body" not in exc.value.detail
    assert "configured-secret" not in exc.value.detail


def test_get_company_news_uses_dynamic_utc_dates_and_header_auth():
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = [
        {"headline": "NVDA beats", "source": "Reuters", "url": "https://example.com/1", "summary": "Strong quarter"}
    ]

    with patch.dict(os.environ, {"FINNHUB_API_KEY": "secret-finnhub-key"}, clear=False):
        with patch("tools.news.requests.get", return_value=mock_resp) as mock_get:
            result = get_company_news.invoke({"ticker": "nvda"})

    assert result["ticker"] == "NVDA"
    assert len(result["headlines"]) == 1

    called_params = mock_get.call_args.kwargs["params"]
    called_headers = mock_get.call_args.kwargs["headers"]

    assert "token" not in called_params
    assert called_headers["X-Finnhub-Token"] == "secret-finnhub-key"

    now_utc = datetime.now(timezone.utc)
    expected_to = now_utc.strftime("%Y-%m-%d")
    expected_from = (now_utc - timedelta(days=14)).strftime("%Y-%m-%d")
    assert called_params["to"] == expected_to
    assert called_params["from"] == expected_from
    assert called_params["from"] != "2026-06-01"


def test_get_company_news_handles_network_error_and_non_list_json_safely():
    with patch.dict(os.environ, {"FINNHUB_API_KEY": "secret-finnhub-key"}, clear=False):
        with patch(
            "tools.news.requests.get",
            side_effect=requests.Timeout("timeout https://finnhub.io?token=secret-finnhub-key"),
        ):
            net_err = get_company_news.invoke({"ticker": "NVDA"})

    assert net_err["headlines"] == []
    assert "error" in net_err
    assert "secret-finnhub-key" not in net_err["error"]

    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {"error": "API limit reached"}
    with patch.dict(os.environ, {"FINNHUB_API_KEY": "secret-finnhub-key"}, clear=False):
        with patch("tools.news.requests.get", return_value=mock_resp):
            bad_payload = get_company_news.invoke({"ticker": "NVDA"})

    assert bad_payload["headlines"] == []
    assert "unexpected" in bad_payload["error"].lower()
