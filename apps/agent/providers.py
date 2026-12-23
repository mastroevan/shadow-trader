import os
import re
import threading
from typing import Any, Optional
import requests

_HTTP_THREAD_LOCAL = threading.local()
_ORIGINAL_REQUESTS_POST = requests.post


def _get_thread_session() -> requests.Session:
    session = getattr(_HTTP_THREAD_LOCAL, "session", None)
    if session is None:
        session = requests.Session()
        _HTTP_THREAD_LOCAL.session = session
    return session


def _http_post(url: str, **kwargs: Any) -> requests.Response:
    # Preserve monkeypatching `providers.requests.post` in tests while reusing
    # thread-local HTTP connection pools during concurrent production calls.
    if requests.post is not _ORIGINAL_REQUESTS_POST:
        return requests.post(url, **kwargs)
    return _get_thread_session().post(url, **kwargs)


def _parse_json_response(response: requests.Response, provider: str) -> dict[str, Any]:
    try:
        payload = response.json()
    except ValueError as exc:
        raise RuntimeError(f"{provider} returned non-JSON response payload.") from exc
    if not isinstance(payload, dict):
        raise RuntimeError(f"{provider} returned an invalid response structure.")
    return payload

SUPPORTED_PROVIDERS: dict[str, dict[str, Any]] = {
    "openai": {
        "id": "openai",
        "name": "OpenAI",
        "env_key": "OPENAI_API_KEY",
        "models": [
            {"id": "gpt-4o-mini", "name": "GPT-4o Mini", "tier": "fast", "description": "High-speed, low-latency analysis"},
            {"id": "gpt-4o", "name": "GPT-4o", "tier": "deep", "description": "Frontier multimodal reasoning & thesis synthesis"},
        ],
        "default_fast": "gpt-4o-mini",
        "default_deep": "gpt-4o",
    },
    "anthropic": {
        "id": "anthropic",
        "name": "Anthropic Claude",
        "env_key": "ANTHROPIC_API_KEY",
        "models": [
            {"id": "claude-haiku-4-5-20251001", "name": "Claude Haiku 4.5", "tier": "fast", "description": "Ultra-fast technical setup scanner"},
            {"id": "claude-sonnet-4-5-20250929", "name": "Claude Sonnet 4.5", "tier": "deep", "description": "State-of-the-art market context & risk evaluation"},
        ],
        "default_fast": "claude-haiku-4-5-20251001",
        "default_deep": "claude-sonnet-4-5-20250929",
    },
    "google": {
        "id": "google",
        "name": "Google Gemini",
        "env_key": "GEMINI_API_KEY",
        "alt_env_key": "GOOGLE_API_KEY",
        "models": [
            {"id": "gemini-3.5-flash-lite", "name": "Gemini 3.5 Flash Lite", "tier": "fast", "description": "Next-gen low-latency multimodal reasoning"},
            {"id": "gemini-3.8-flash", "name": "Gemini 3.8 Flash", "tier": "deep", "description": "Deep contextual reasoning & long-window analysis"},
        ],
        "default_fast": "gemini-3.5-flash-lite",
        "default_deep": "gemini-3.8-flash",
    },
}


def provider_key(provider: str) -> str:
    config = SUPPORTED_PROVIDERS[provider]
    for field in ("env_key", "alt_env_key"):
        if field in config and (value := os.getenv(config[field], "").strip()):
            return value
    return ""


def get_available_providers() -> list[dict[str, Any]]:
    providers_list = []
    for pid, pdata in SUPPORTED_PROVIDERS.items():
        models = []
        defaults = {}
        for template in pdata["models"]:
            tier = template["tier"]
            try:
                _, model, _ = resolve_provider_and_model(pid, requested_mode=tier)
            except ValueError:
                # Keep other tiers and providers available without exposing invalid settings.
                defaults[f"default_{tier}"] = ""
                continue
            defaults[f"default_{tier}"] = model
            if not any(item["id"] == model for item in models):
                models.append(dict(template) if model == template["id"] else
                              {"id": model, "name": model, "tier": tier})

        providers_list.append({
            "id": pid,
            "name": pdata["name"],
            "is_configured": bool(provider_key(pid)),
            **defaults,
            "models": models,
        })
    return providers_list


SAFE_MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
SECRET_QUERY_RE = re.compile(r"([?&](?:key|api_key|token)=)[^&\s'\"]+", re.IGNORECASE)
BEARER_TOKEN_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/\-=]+", re.IGNORECASE)
SECRET_HEADER_RE = re.compile(
    r"""(\b(?:x-goog-api-key|x-api-key|x-finnhub-token|x-agent-key|authorization)["']?\s*[:=]\s*["']?(?:(?:Bearer|Basic)\s+)?)[^"'\s,}]+""",
    re.IGNORECASE,
)


def validate_model_name(model: str) -> str:
    clean = model.strip()
    if not clean or ".." in clean or not SAFE_MODEL_NAME_RE.fullmatch(clean):
        raise ValueError(f"Invalid model name '{model}'.")
    return clean


def sanitize_error_text(text: str) -> str:
    keys = ("GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
            "FINNHUB_API_KEY", "AGENT_INTERNAL_KEY")
    for secret in sorted(filter(None, map(os.getenv, keys)), key=len, reverse=True):
        text = text.replace(secret, "[REDACTED]")
    redacted = SECRET_QUERY_RE.sub(r"\1[REDACTED]", text)
    redacted = SECRET_HEADER_RE.sub(r"\1[REDACTED]", redacted)
    redacted = BEARER_TOKEN_RE.sub(r"\1[REDACTED]", redacted)
    return redacted


def provider_http_error(provider: str, status: int) -> RuntimeError:
    # Provider bodies can echo credentials. Keep only safe fallback diagnostics.
    reason = {
        401: "invalid credentials",
        403: "access denied. Check project permissions and access to the selected model.",
        402: "billing required",
        429: "quota or rate limit exceeded",
    }.get(status, "upstream error")
    return RuntimeError(f"{provider} request failed ({status}): {reason}")


def resolve_provider_and_model(
    requested_provider: Optional[str] = None,
    requested_model: Optional[str] = None,
    requested_mode: Optional[str] = None,
) -> tuple[str, str, str]:
    mode = (requested_mode or os.getenv("SHADOW_TRADER_MODE", "fast")).lower()
    if mode not in {"fast", "deep"}:
        raise ValueError("mode must be either 'fast' or 'deep'")

    provider = (requested_provider or os.getenv("SHADOW_TRADER_PROVIDER", "openai")).lower()
    if provider not in SUPPORTED_PROVIDERS:
        raise ValueError(f"Unsupported provider '{provider}'. Must be one of: {', '.join(SUPPORTED_PROVIDERS.keys())}")

    pdata = SUPPORTED_PROVIDERS[provider]
    if requested_model is not None:
        model = validate_model_name(requested_model)
    else:
        if mode == "deep":
            env_value = os.getenv(f"{provider.upper()}_MODEL_DEEP")
            raw_model = env_value.strip() if env_value and env_value.strip() else pdata["default_deep"]
        else:
            env_value = os.getenv(f"{provider.upper()}_MODEL_FAST")
            raw_model = env_value.strip() if env_value and env_value.strip() else pdata["default_fast"]
        model = validate_model_name(raw_model)

    if provider == "google":
        # Retired aliases still occur in existing deployments and saved selections.
        model = {"gemini-2.5-flash": "gemini-3.5-flash-lite", "gemini-2.5-pro": "gemini-3.8-flash"}.get(model, model)
    return provider, model, mode


def execute_llm_completion(
    provider: str,
    model: str,
    prompt: str,
    timeout_seconds: float = 60.0,
    system_prompt: Optional[str] = None,
) -> str:
    system_instruction = system_prompt or (
        "You are Shadow Trader's trading analysis agent. "
        "Return only valid JSON matching the requested schema. Do not wrap in markdown."
    )

    if provider == "openai":
        return _call_openai(model, prompt, system_instruction, timeout_seconds)
    elif provider == "anthropic":
        return _call_anthropic(model, prompt, system_instruction, timeout_seconds)
    elif provider == "google":
        return _call_google_gemini(model, prompt, system_instruction, timeout_seconds)
    else:
        raise ValueError(f"Unknown provider '{provider}'")


def _call_openai(model: str, prompt: str, system_prompt: str, timeout: float) -> str:
    api_key = provider_key("openai")
    if not api_key:
        raise RuntimeError("OPENAI_API_KEY is not configured.")

    response = _http_post(
        "https://api.openai.com/v1/chat/completions",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        json={
            "model": model,
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": prompt},
            ],
        },
        timeout=timeout,
    )
    if not response.ok:
        raise provider_http_error("OpenAI", response.status_code)

    payload = _parse_json_response(response, "OpenAI")
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise RuntimeError("OpenAI returned empty choices list.")
    message = choices[0].get("message")
    if not isinstance(message, dict):
        raise RuntimeError("OpenAI response missing message object.")
    content = message.get("content")
    if isinstance(content, list):
        content = "".join(
            block.get("text", "")
            for block in content
            if isinstance(block, dict) and isinstance(block.get("text"), str)
        )
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("OpenAI returned empty message content.")
    return content


def _call_anthropic(model: str, prompt: str, system_prompt: str, timeout: float) -> str:
    api_key = provider_key("anthropic")
    if not api_key:
        raise RuntimeError("ANTHROPIC_API_KEY is not configured.")

    response = _http_post(
        "https://api.anthropic.com/v1/messages",
        headers={
            "x-api-key": api_key,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
        },
        json={
            "model": model,
            "max_tokens": 4096,
            "temperature": 0,
            "system": system_prompt,
            "messages": [
                {"role": "user", "content": prompt},
            ],
        },
        timeout=timeout,
    )
    if not response.ok:
        raise provider_http_error("Anthropic", response.status_code)

    payload = _parse_json_response(response, "Anthropic")
    content_blocks = payload.get("content")
    if not isinstance(content_blocks, list) or not content_blocks:
        raise RuntimeError("Anthropic returned empty content blocks.")
    text_pieces = [
        b.get("text", "")
        for b in content_blocks
        if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str)
    ]
    combined = "".join(text_pieces)
    if not combined.strip():
        raise RuntimeError("Anthropic returned empty text content.")
    return combined


def _call_google_gemini(model: str, prompt: str, system_prompt: str, timeout: float) -> str:
    api_key = provider_key("google")
    if not api_key:
        raise RuntimeError("GEMINI_API_KEY or GOOGLE_API_KEY is not configured.")

    safe_model = validate_model_name(model)
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{safe_model}:generateContent"
    response = _http_post(
        url,
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        },
        json={
            "system_instruction": {
                "parts": [{"text": system_prompt}]
            },
            "contents": [
                {
                    "role": "user",
                    "parts": [{"text": prompt}],
                }
            ],
            "generationConfig": {
                "temperature": 0,
                "responseMimeType": "application/json",
            },
        },
        timeout=timeout,
    )
    if not response.ok:
        raise provider_http_error("Google Gemini", response.status_code)

    payload = _parse_json_response(response, "Google Gemini")
    candidates = payload.get("candidates")
    if not isinstance(candidates, list) or not candidates or not isinstance(candidates[0], dict):
        raise RuntimeError("Gemini returned empty candidate list.")

    content = candidates[0].get("content")
    parts = content.get("parts") if isinstance(content, dict) else None
    if not isinstance(parts, list) or not parts:
        raise RuntimeError("Gemini returned empty content parts.")
    text_pieces = [
        p.get("text", "")
        for p in parts
        if isinstance(p, dict) and isinstance(p.get("text"), str)
    ]
    combined = "".join(text_pieces)
    if not combined.strip():
        raise RuntimeError("Gemini returned empty text content.")
    return combined
