import math
from typing import Any, Optional
from langchain_core.tools import tool
import yfinance as yf


def _safe_float(value: Any, fallback: Optional[float] = None) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return fallback
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return fallback
    return parsed if math.isfinite(parsed) else fallback


def _safe_int(value: Any, fallback: int = 0) -> int:
    parsed = _safe_float(value)
    return int(parsed) if parsed is not None else fallback


@tool
def get_market_data(ticker: str) -> dict:
    """
    Get recent market data for a stock ticker.

    Use this when analyzing price, volume, support, resistance,
    recent daily candles, or short-term trading direction.

    Args:
        ticker: Stock ticker symbol such as TSLA, NVDA, AAPL, META, or AMZN.

    Returns:
        Dictionary containing current price, previous close, day high,
        day low, volume, and recent daily candles.
    """
    clean_ticker = str(ticker or "").upper().strip()
    if not clean_ticker:
        return {"ticker": "", "error": "A valid ticker symbol is required."}

    try:
        stock = yf.Ticker(clean_ticker)
        history = stock.history(period="3mo", interval="1d", timeout=10)
    except Exception as exc:
        return {
            "ticker": clean_ticker,
            "error": f"Failed to fetch market data: {type(exc).__name__}",
        }

    if history is None or history.empty:
        return {
            "ticker": clean_ticker,
            "error": "No market data found for this ticker.",
        }

    try:
        info = stock.fast_info or {}
    except Exception:
        info = {}

    recent_candles = []
    for date, row in history.tail(10).iterrows():
        open_px = _safe_float(row.get("Open"))
        high_px = _safe_float(row.get("High"))
        low_px = _safe_float(row.get("Low"))
        close_px = _safe_float(row.get("Close"))
        if None in (open_px, high_px, low_px, close_px):
            continue
        recent_candles.append(
            {
                "date": str(date.date()) if hasattr(date, "date") else str(date),
                "open": round(open_px, 4),
                "high": round(high_px, 4),
                "low": round(low_px, 4),
                "close": round(close_px, 4),
                "volume": _safe_int(row.get("Volume"), 0),
            }
        )

    if not recent_candles:
        return {
            "ticker": clean_ticker,
            "error": "Market history contained no valid numeric candles.",
        }

    latest = history.iloc[-1]
    latest_close = _safe_float(latest.get("Close"), recent_candles[-1]["close"])
    latest_high = _safe_float(latest.get("High"), recent_candles[-1]["high"])
    latest_low = _safe_float(latest.get("Low"), recent_candles[-1]["low"])
    prev_bar_close = (
        _safe_float(history.iloc[-2].get("Close")) if len(history) >= 2 else None
    )

    def _info_get(key: str) -> Any:
        try:
            return info.get(key) if hasattr(info, "get") else getattr(info, key, None)
        except Exception:
            return None

    current_price = _safe_float(_info_get("last_price"), latest_close)
    previous_close = _safe_float(_info_get("previous_close"), prev_bar_close)
    day_high = _safe_float(_info_get("day_high"), latest_high)
    day_low = _safe_float(_info_get("day_low"), latest_low)

    return {
        "ticker": clean_ticker,
        "current_price": round(current_price, 4) if current_price is not None else None,
        "previous_close": round(previous_close, 4) if previous_close is not None else None,
        "day_high": round(day_high, 4) if day_high is not None else None,
        "day_low": round(day_low, 4) if day_low is not None else None,
        "volume": _safe_int(latest.get("Volume"), 0),
        "recent_candles": recent_candles,
        "note": "Market data is from yfinance and may be delayed.",
    }
