import os
import sys
from unittest.mock import MagicMock

import pytest
import requests

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import agent
import providers


def _fake_response(status_code: int, payload=None, text: str = ""):
    resp = MagicMock()
    resp.status_code = status_code
    resp.ok = 200 <= status_code < 300
    resp.text = text
    if isinstance(payload, Exception):
        resp.json.side_effect = payload
    else:
        resp.json.return_value = payload
    return resp


def test_execute_llm_completion_openai_anthropic_and_google_happy_paths(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-openai-secret")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-secret")
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-gemini-secret")

    seen = []

    def fake_post(url, *, headers=None, json=None, timeout=None):
        seen.append((url, headers, json, timeout))
        if "openai.com" in url:
            return _fake_response(200, {"choices": [{"message": {"content": '{"direction":"BULLISH"}'}}]})
        if "anthropic.com" in url:
            return _fake_response(
                200,
                {"content": [{"type": "text", "text": '{"direction":"BEARISH"}'}]},
            )
        if "generativelanguage.googleapis.com" in url:
            return _fake_response(
                200,
                {"candidates": [{"content": {"parts": [{"text": '{"direction":"NEUTRAL"}'}]}}]},
            )
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(providers.requests, "post", fake_post)

    oa = providers.execute_llm_completion("openai", "gpt-4o-mini", "usr", timeout_seconds=12, system_prompt="sys")
    ant = providers.execute_llm_completion("anthropic", "claude-haiku-4-5-20251001", "usr", timeout_seconds=15, system_prompt="sys")
    goog = providers.execute_llm_completion("google", "gemini-3.5-flash-lite", "usr", timeout_seconds=18, system_prompt="sys")

    assert oa == '{"direction":"BULLISH"}'
    assert ant == '{"direction":"BEARISH"}'
    assert goog == '{"direction":"NEUTRAL"}'

    assert seen[0][1]["Authorization"] == "Bearer sk-openai-secret"
    assert seen[1][1]["x-api-key"] == "sk-ant-secret"
    assert seen[2][1]["x-goog-api-key"] == "AIza-gemini-secret"
    assert "AIza-gemini-secret" not in seen[2][0]


@pytest.mark.parametrize(
    ("status_code", "expected_fragment"),
    [
        (401, "401"),
        (429, "429"),
        (503, "503"),
    ],
)
def test_provider_http_errors_classify_without_leaking_secrets(monkeypatch, status_code, expected_fragment):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-super-secret-value")

    def fake_post(*_args, **_kwargs):
        return _fake_response(
            status_code,
            text=f"raw body echoing Bearer sk-super-secret-value for status {status_code}",
        )

    monkeypatch.setattr(providers.requests, "post", fake_post)

    with pytest.raises(RuntimeError) as exc_info:
        providers.execute_llm_completion("openai", "gpt-4o-mini", "usr", timeout_seconds=10, system_prompt="sys")

    msg = str(exc_info.value)
    assert expected_fragment in msg
    assert "sk-super-secret-value" not in msg
    assert "raw body echoing" not in msg


def test_provider_timeout_raises_clean_error_without_secret(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-timeout-secret")

    def fake_post(*_args, **_kwargs):
        raise requests.Timeout("connect timed out with x-api-key: sk-ant-timeout-secret")

    monkeypatch.setattr(providers.requests, "post", fake_post)

    with pytest.raises(requests.Timeout):
        providers.execute_llm_completion("anthropic", "claude-haiku-4-5-20251001", "usr", timeout_seconds=5, system_prompt="sys")

    sanitized = providers.sanitize_error_text(
        "connect timed out with x-api-key: sk-ant-timeout-secret"
    )
    assert "sk-ant-timeout-secret" not in sanitized


def test_unsupported_provider_raises_value_error():
    with pytest.raises(ValueError, match="Unknown provider"):
        providers.execute_llm_completion("unknown-llm", "model-1", "usr")


def test_normalize_message_content_and_analyze_recursion_limit(monkeypatch):
    assert agent.normalize_message_content("plain text") == "plain text"
    assert (
        agent.normalize_message_content(
            [{"type": "text", "text": "line 1 "}, {"text": "line 2 "}, "line 3"]
        )
        == "line 1 line 2 line 3"
    )
    assert agent.normalize_message_content([]) == ""

    captured = {}

    class FakeGraph:
        def invoke(self, state, config=None):
            captured["state"] = state
            captured["config"] = config
            msg = MagicMock()
            msg.content = [{"type": "text", "text": "Structured summary"}]
            return {"messages": [msg]}

    monkeypatch.setenv("SHADOW_TRADER_PROVIDER", "openai")
    monkeypatch.setenv("SHADOW_TRADER_MODE", "fast")
    monkeypatch.setattr(
        agent,
        "build_agent",
        lambda **kwargs: (captured.update(kwargs), FakeGraph())[1],
    )

    answer = agent.analyze("Analyze NVDA", mode="deep")
    assert answer == "Structured summary"
    assert captured["config"] == {"recursion_limit": agent.LANGGRAPH_RECURSION_LIMIT}
    assert agent.LANGGRAPH_RECURSION_LIMIT == 8
    # Global env must stay untouched
    assert os.environ["SHADOW_TRADER_MODE"] == "fast"
