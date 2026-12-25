import os
import sys
from unittest.mock import patch
import pytest

# Ensure apps/agent is in PYTHONPATH so server can be imported
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from server import (
    AnalyzeRequest,
    build_question_prompt,
    build_structured_prompt,
    compact_text,
    get_mode_and_model,
    get_openai_timeout_seconds,
    health_check,
    is_structured_app_request,
    parse_agent_json,
    require_confidence,
    require_string_list,
    root,
    validate_thesis_payload,
)
from fastapi import HTTPException


def test_root():
    data = root()
    assert data["status"] == "running"
    assert "Shadow Trader" in data["service"]


def test_health_check_defaults():
    with patch.dict(os.environ, {"SHADOW_TRADER_MODE": "fast"}, clear=False):
        data = health_check()
        assert data["status"] == "ok"
        assert data["mode"] == "fast"
        assert data["model"] == "gpt-4o-mini"


def test_get_mode_and_model_fast_and_deep():
    mode, model = get_mode_and_model("fast")
    assert mode == "fast"
    assert model == "gpt-4o-mini"

    mode, model = get_mode_and_model("deep")
    assert mode == "deep"
    assert model == "gpt-4o"


def test_get_mode_and_model_invalid():
    with pytest.raises(HTTPException) as exc_info:
        get_mode_and_model("super_deep")
    assert exc_info.value.status_code == 400
    assert "mode must be either 'fast' or 'deep'" in str(exc_info.value.detail)


def test_get_openai_timeout_seconds():
    with patch.dict(os.environ, {"OPENAI_TIMEOUT_MS": "30000"}):
        assert get_openai_timeout_seconds() == 30.0

    # Minimum bound enforced (5.0s)
    with patch.dict(os.environ, {"OPENAI_TIMEOUT_MS": "1000"}):
        assert get_openai_timeout_seconds() == 5.0

    # Non-numeric fallback
    with patch.dict(os.environ, {"OPENAI_TIMEOUT_MS": "invalid"}):
        assert get_openai_timeout_seconds() == 60.0


def test_is_structured_app_request():
    assert is_structured_app_request(AnalyzeRequest(symbol="BTC/USD")) is True
    assert is_structured_app_request(AnalyzeRequest(quote={"price": 100})) is True
    assert is_structured_app_request(AnalyzeRequest(candles=[{"close": 100}])) is True
    assert is_structured_app_request(AnalyzeRequest(signals=["RSI_OVERSOLD"])) is True
    assert is_structured_app_request(AnalyzeRequest(question="What is the trend?")) is False


def test_build_question_prompt():
    req1 = AnalyzeRequest(ticker="NVDA", question="What is the setup?")
    assert build_question_prompt(req1) == "Analyze NVDA. User request: What is the setup?"

    req2 = AnalyzeRequest(question="General market summary")
    assert build_question_prompt(req2) == "General market summary"

    req3 = AnalyzeRequest(ticker="AAPL")
    assert build_question_prompt(req3) == "Analyze AAPL."

    req4 = AnalyzeRequest()
    with pytest.raises(HTTPException) as exc_info:
        build_question_prompt(req4)
    assert exc_info.value.status_code == 422


def test_build_structured_prompt():
    req = AnalyzeRequest(
        symbol="BTC/USD",
        quote={"price": 65000, "source": "finnhub"},
        candles=[{"timestamp": 1700000000, "close": 65000}],
        signals=["VOLUME_SPIKE"],
        news=[{"headline": "Bitcoin hits support", "source": "Reuters", "summary": "Crypto overview"}],
    )
    prompt = build_structured_prompt(req)
    assert "BTC/USD" in prompt
    assert "65000" in prompt
    assert "VOLUME_SPIKE" in prompt
    assert "Bitcoin hits support" in prompt


def test_parse_agent_json():
    # Plain JSON
    raw = '{"symbol": "NVDA", "direction": "BULLISH"}'
    assert parse_agent_json(raw) == {"symbol": "NVDA", "direction": "BULLISH"}

    # Fenced JSON with ```json ... ```
    fenced = '```json\n{"symbol": "TSLA", "direction": "BEARISH"}\n```'
    assert parse_agent_json(fenced) == {"symbol": "TSLA", "direction": "BEARISH"}

    # Invalid JSON string
    with pytest.raises(HTTPException) as exc_info:
        parse_agent_json("not valid json")
    assert exc_info.value.status_code == 502

    # Non-dict JSON
    with pytest.raises(HTTPException) as exc_info:
        parse_agent_json('["an", "array"]')
    assert exc_info.value.status_code == 502


def test_validate_thesis_payload_valid():
    valid_payload = {
        "symbol": "nvda",
        "direction": "bullish",
        "thesis": "Strong continuation setup above VWAP.",
        "strategy": "Breakout Momentum",
        "tradingStyle": "Day Trading",
        "analysisTimeframe": "5m",
        "expectedHold": "1-3 hours",
        "analysisReason": "High volume with intraday breakout.",
        "confidenceScore": 0.82,
        "bullishFactors": ["Above VWAP", "Volume surge"],
        "bearishFactors": ["Overhead resistance", "Broad market chop"],
        "riskExplanation": "Risk capped at 1.5% below support.",
        "suggestedAction": "WATCH",
        "timeHorizon": "SHORT",
        "setup": {
            "bias": "LONG",
            "setupType": "BREAKOUT",
            "entryZone": "$125.00 - $125.50",
            "stopLoss": "$123.50",
            "takeProfit": "$130.00",
            "riskReward": "2.5:1",
            "maxHoldTime": "2 hours",
            "warnings": ["Monitor broader market"],
        },
        "tradePlan": {
            "entryTrigger": "Cross above $125.50",
            "invalidation": "Break below $123.50",
            "watchConditions": ["Volume remains above average"],
        },
        "watchlistEntry": {
            "symbol": "NVDA",
            "reason": "Breakout candidate",
            "direction": "BULLISH",
            "confidenceScore": 0.82,
        },
    }

    validated = validate_thesis_payload(valid_payload, fallback_symbol=None)
    assert validated["symbol"] == "NVDA"
    assert validated["direction"] == "BULLISH"
    assert validated["confidenceScore"] == 0.82
    assert validated["setup"]["bias"] == "LONG"
    assert validated["setup"]["setupType"] == "BREAKOUT"


def test_validate_thesis_payload_invalid_direction():
    payload = {
        "symbol": "NVDA",
        "direction": "INVALID_DIRECTION",
        "suggestedAction": "WATCH",
        "timeHorizon": "SHORT",
    }
    with pytest.raises(HTTPException) as exc_info:
        validate_thesis_payload(payload, fallback_symbol=None)
    assert exc_info.value.status_code == 502
    assert "direction must be one of" in exc_info.value.detail


def test_require_confidence():
    assert require_confidence(0.75) == 0.75
    assert require_confidence(1) == 1.0
    assert require_confidence(0) == 0.0

    with pytest.raises(HTTPException):
        require_confidence(-0.1)

    with pytest.raises(HTTPException):
        require_confidence(1.5)

    with pytest.raises(HTTPException):
        require_confidence("not_a_number")


def test_require_string_list():
    assert require_string_list(["a", "b"], "factors", exact_count=2) == ["a", "b"]

    with pytest.raises(HTTPException) as exc_info:
        require_string_list(["a"], "factors", exact_count=2)
    assert "must contain exactly 2 items" in exc_info.value.detail


def test_compact_text():
    assert compact_text("Short text", 20) == "Short text"
    assert compact_text("A very long text that exceeds the limit", 10) == "A very lon..."
    assert compact_text(None, 10) == ""


def test_get_models_endpoint():
    from server import get_models
    data = get_models()
    assert "providers" in data
    provider_ids = [p["id"] for p in data["providers"]]
    assert "openai" in provider_ids
    assert "anthropic" in provider_ids
    assert "google" in provider_ids


def test_resolve_provider_and_model_all_providers():
    from providers import resolve_provider_and_model

    p, m, mode = resolve_provider_and_model("openai", None, "fast")
    assert p == "openai"
    assert m == "gpt-4o-mini"
    assert mode == "fast"

    p, m, mode = resolve_provider_and_model("anthropic", None, "deep")
    assert p == "anthropic"
    assert m == "claude-sonnet-4-5-20250929"
    assert mode == "deep"

    p, m, mode = resolve_provider_and_model("google", None, "fast")
    assert p == "google"
    assert m == "gemini-3.5-flash-lite"
    assert mode == "fast"


def test_resolve_provider_and_model_invalid():
    from providers import resolve_provider_and_model

    with pytest.raises(ValueError) as exc:
        resolve_provider_and_model("invalid_provider")
    assert "Unsupported provider" in str(exc.value)


def test_compare_models_endpoint_consensus():
    from server import compare_models, CompareRequest, CompareTarget

    valid_thesis_json = """{
        "symbol": "BTC/USD",
        "direction": "BULLISH",
        "thesis": "Strong upward momentum above VWAP and EMA alignment.",
        "strategy": "Intraday momentum",
        "tradingStyle": "Day Trading",
        "analysisTimeframe": "5m",
        "expectedHold": "1-3 hours",
        "analysisReason": "High volume breakout confirmed.",
        "confidenceScore": 0.85,
        "bullishFactors": ["Above VWAP", "Rising volume"],
        "bearishFactors": ["Near overhead resistance", "Short-term overbought"],
        "riskExplanation": "Standard stop loss below swing low.",
        "suggestedAction": "ALERT",
        "timeHorizon": "SHORT",
        "setup": {
            "bias": "LONG",
            "setupType": "BREAKOUT",
            "entryZone": "68000-68100",
            "stopLoss": "67500",
            "takeProfit": "69200",
            "riskReward": "2.0:1",
            "maxHoldTime": "2h",
            "warnings": ["Monitor volume continuation"]
        },
        "tradePlan": {
            "entryTrigger": "Cross above 68100",
            "invalidation": "Drop below 67500",
            "watchConditions": ["Volume surge"]
        },
        "watchlistEntry": {
            "symbol": "BTC/USD",
            "reason": "Breakout pattern",
            "direction": "BULLISH",
            "confidenceScore": 0.85,
            "createdAt": "2026-10-17T00:00:00Z"
        }
    }"""

    req = CompareRequest(
        targets=[
            CompareTarget(provider="openai", model="gpt-4o-mini"),
            CompareTarget(provider="anthropic", model="claude-haiku-4-5-20251001"),
        ],
        analysis=AnalyzeRequest(symbol="BTC/USD", quote={"price": 68000}),
    )

    with patch("server.analyze_structured_prompt", return_value=valid_thesis_json):
        result = compare_models(req)
        assert result["symbol"] == "BTC/USD"
        assert result["consensus"]["majorityBias"] == "LONG"
        assert result["consensus"]["majorityDirection"] == "BULLISH"
        assert result["consensus"]["agreementScore"] == 1.0
        assert result["consensus"]["averageConfidence"] == 0.85
        assert len(result["comparisons"]) == 2


def test_compare_models_runs_in_parallel_caps_targets_and_reports_failures_honestly():
    import threading
    from fastapi import HTTPException
    from server import compare_models, CompareRequest, CompareTarget

    # 1. Cap targets at 5
    too_many = CompareRequest(
        targets=[CompareTarget(provider="openai", model="gpt-4o-mini") for _ in range(6)],
        analysis=AnalyzeRequest(symbol="NVDA", quote={"price": 120}),
    )
    with pytest.raises(HTTPException) as exc:
        compare_models(too_many)
    assert exc.value.status_code == 400

    # 2. Parallel execution + honest partial failure reporting
    barrier = threading.Barrier(3, timeout=2.0)
    valid_json = """{
        "symbol": "NVDA",
        "direction": "BULLISH",
        "thesis": "Breakout above VWAP.",
        "strategy": "Momentum",
        "tradingStyle": "Day Trading",
        "analysisTimeframe": "5m",
        "expectedHold": "1-2 hours",
        "analysisReason": "Momentum confirmation.",
        "confidenceScore": 0.8,
        "bullishFactors": ["Above VWAP", "Strong volume"],
        "bearishFactors": ["Extended intraday", "Resistance overhead"],
        "riskExplanation": "Stop below VWAP.",
        "suggestedAction": "WATCH",
        "timeHorizon": "SHORT",
        "setup": {
            "bias": "LONG",
            "setupType": "BREAKOUT",
            "entryZone": "120-121",
            "stopLoss": "118",
            "takeProfit": "125",
            "riskReward": "2.0:1",
            "maxHoldTime": "2h",
            "warnings": ["Watch volume"]
        },
        "tradePlan": {
            "entryTrigger": "Break above 121",
            "invalidation": "Drop below 118",
            "watchConditions": ["Hold above VWAP"]
        },
        "watchlistEntry": {
            "symbol": "NVDA",
            "reason": "Breakout",
            "direction": "BULLISH",
            "confidenceScore": 0.8,
            "createdAt": "2026-10-17T00:00:00Z"
        }
    }"""

    def fake_analyze(_prompt, provider, model):
        # All 3 threads must reach the barrier concurrently to prove parallel execution!
        barrier.wait()
        if provider == "anthropic":
            raise HTTPException(status_code=502, detail="ANTHROPIC_API_KEY is not configured.")
        return valid_json

    req = CompareRequest(
        targets=[
            CompareTarget(provider="openai", model="gpt-4o-mini"),
            CompareTarget(provider="anthropic", model="claude-haiku-4-5-20251001"),
            CompareTarget(provider="google", model="gemini-3.5-flash-lite"),
        ],
        analysis=AnalyzeRequest(symbol="NVDA", quote={"price": 120}),
    )

    with patch("server.analyze_structured_prompt", side_effect=fake_analyze):
        res = compare_models(req)
        assert [c["provider"] for c in res["comparisons"]] == ["openai", "anthropic", "google"]
        assert res["comparisons"][0]["success"] is True
        assert res["comparisons"][1]["success"] is False
        assert "ANTHROPIC_API_KEY" in res["comparisons"][1]["error"]
        assert "thesis" not in res["comparisons"][1]
        assert res["comparisons"][2]["success"] is True
        assert res["consensus"]["modelsCompared"] == 2
        assert res["consensus"]["failedTargets"] == 1
        assert res["consensus"]["totalTargets"] == 3


def test_parse_agent_json_handles_leading_prose_and_fenced_json():
    from server import parse_agent_json

    fenced_with_prose = 'Here is the thesis analysis:\n```json\n{"symbol": "NVDA", "direction": "BULLISH"}\n```\nLet me know if you need more.'
    assert parse_agent_json(fenced_with_prose) == {"symbol": "NVDA", "direction": "BULLISH"}

    bare_with_prose = 'Analysis complete: {"symbol": "BTC/USD", "direction": "BEARISH"} (end)'
    assert parse_agent_json(bare_with_prose) == {"symbol": "BTC/USD", "direction": "BEARISH"}



def test_comparison_tie_and_insufficient_responses_do_not_claim_consensus():
    from server import compare_models, CompareRequest, CompareTarget

    def analyze(_prompt, provider, _model):
        if provider == "anthropic":
            raise RuntimeError("Unavailable")
        return provider

    def thesis(provider, _symbol):
        long = provider == "openai"
        return {"direction": "BULLISH" if long else "BEARISH",
                "confidenceScore": 0.8, "setup": {"bias": "LONG" if long else "SHORT"}}

    def consensus(providers):
        request = CompareRequest(
            targets=[CompareTarget(provider=p) for p in providers],
            analysis=AnalyzeRequest(symbol="NVDA", quote={"price": 120}),
        )
        return compare_models(request)["consensus"]

    with patch("server.analyze_structured_prompt", side_effect=analyze), \
            patch("server.parse_agent_json", side_effect=lambda value: value), \
            patch("server.validate_thesis_payload", side_effect=thesis):
        for providers in [["openai", "google"], ["google", "openai"]]:
            tied = consensus(providers)
            assert tied["majorityBias"] == tied["majorityDirection"] == "SPLIT"
            assert tied["agreementScore"] == 0.5
        for providers in [["openai", "anthropic"], ["anthropic"]]:
            insufficient = consensus(providers)
            assert insufficient["majorityBias"] == insufficient["majorityDirection"] == "INSUFFICIENT"
            assert insufficient["agreementScore"] is None


def test_google_defaults_and_retired_overrides_resolve_to_the_actual_model():
    from providers import resolve_provider_and_model
    from agent import get_selected_model

    for mode, old, current in [("fast", "gemini-2.5-flash", "gemini-3.5-flash-lite"),
                               ("deep", "gemini-2.5-pro", "gemini-3.8-flash")]:
        with patch.dict(os.environ, {"SHADOW_TRADER_MODE": mode}, clear=True):
            assert resolve_provider_and_model("google")[1] == current
            os.environ[f"GOOGLE_MODEL_{mode.upper()}"] = old
            assert get_selected_model("google") == (mode, current)
            assert resolve_provider_and_model("google", old)[1] == current
            assert resolve_provider_and_model("google", "custom-model")[1] == "custom-model"


def test_comparison_registry_uses_resolved_models_and_deduplicates_tiers():
    from providers import get_available_providers

    with patch.dict(os.environ, {
        "OPENAI_API_KEY": "configured", "OPENAI_MODEL_FAST": "custom-fast",
        "OPENAI_MODEL_DEEP": "custom-deep", "ANTHROPIC_API_KEY": " ",
        "GOOGLE_API_KEY": "configured", "GOOGLE_MODEL_FAST": "custom-google",
        "GOOGLE_MODEL_DEEP": "custom-google",
    }, clear=True):
        registry = {p["id"]: p for p in get_available_providers()}
        assert registry["openai"]["default_fast"] == "custom-fast"
        assert registry["openai"]["default_deep"] == "custom-deep"
        assert [m["id"] for m in registry["openai"]["models"]] == ["custom-fast", "custom-deep"]
        assert not registry["anthropic"]["is_configured"]
        assert registry["google"]["is_configured"]
        assert [m["id"] for m in registry["google"]["models"]] == ["custom-google"]
        os.environ["OPENAI_MODEL_DEEP"] = "invalid/model"
        assert get_available_providers()[0]["default_deep"] == ""


def test_default_comparison_uses_only_configured_fast_model_and_reports_access_failure():
    from providers import provider_http_error
    from server import CompareRequest, compare_models

    with patch.dict(os.environ, {"OPENAI_API_KEY": "fake", "OPENAI_MODEL_FAST": "custom-fast"}, clear=True), \
            patch("server.execute_llm_completion", side_effect=provider_http_error("OpenAI", 403)) as call:
        result = compare_models(CompareRequest(analysis=AnalyzeRequest(symbol="NVDA", quote={"price": 120})))
        assert call.call_count == 1
        assert call.call_args.kwargs["model"] == "custom-fast"
        item, = result["comparisons"]
        assert not item["success"] and item["model"] == "custom-fast"
        assert "403" in item["error"] and "project permissions" in item["error"]


def test_blank_model_override_uses_default_and_invalid_config_does_not_break_health():
    from agent import get_selected_model
    from providers import resolve_provider_and_model

    with patch.dict(
        os.environ,
        {
            "OPENAI_API_KEY": "fake",
            "OPENAI_MODEL_FAST": "   ",
            "OPENAI_MODEL_DEEP": "gpt-5.4-mini",
        },
        clear=True,
    ):
        assert resolve_provider_and_model("openai", requested_mode="fast") == ("openai", "gpt-4o-mini", "fast")
        assert get_selected_model("openai", mode="deep") == ("deep", "gpt-5.4-mini")

    with patch.dict(
        os.environ,
        {
            "SHADOW_TRADER_PROVIDER": "openai",
            "OPENAI_MODEL_FAST": "invalid/model",
        },
        clear=True,
    ):
        data = health_check()
        assert data["status"] == "ok"
        assert data["provider"] == "openai"
        assert data["model"] == ""


def test_build_structured_prompt_includes_adaptive_strategy_context():
    req = AnalyzeRequest(
        symbol="NVDA",
        quote={"price": 120.5},
        preferredStrategy="VWAP_PULLBACK",
        marketRegime="STRONG_BULLISH_TREND",
        strategyContext={
            "strategyId": "VWAP_PULLBACK",
            "strategyName": "VWAP Pullback",
            "state": "ACTIVE",
            "score": 68.5,
            "marketRegime": "STRONG_BULLISH_TREND",
        },
    )
    prompt = build_structured_prompt(req)
    assert "ADAPTIVE STRATEGY CONTEXT" in prompt
    assert "VWAP Pullback (VWAP_PULLBACK)" in prompt
    assert "STRONG_BULLISH_TREND" in prompt
    assert "ACTIVE / 68.5" in prompt
