import os

import uvicorn

try:
    from apps.agent.logging_utils import emit_log
except ModuleNotFoundError:
    from logging_utils import emit_log


OptionalEnv = dict[str, str] | None


def resolve_bind_config(env: OptionalEnv = None) -> tuple[str, int]:
    source = os.environ if env is None else env
    host = (source.get("HOST") or "0.0.0.0").strip() or "0.0.0.0"
    raw_port = (source.get("PORT") or "8000").strip()
    try:
        port = int(raw_port)
    except ValueError as err:
        raise ValueError(f"Invalid PORT value: {raw_port!r}") from err
    if port < 1 or port > 65535:
        raise ValueError(f"PORT must be between 1 and 65535, got {port}")
    return host, port


def main() -> None:
    host, port = resolve_bind_config()
    emit_log("info", "service.starting", {"host": host, "port": port})
    uvicorn.run(
        "server:app",
        host=host,
        port=port,
        access_log=False,
    )


if __name__ == "__main__":
    main()
