import math
from typing import Any, Optional
from langchain_core.tools import tool
import yfinance as yf


def _safe_float(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


@tool
def get_technical_analysis(ticker: str) -> dict:
    """
    Get simple technical analysis for a stock ticker.

    Use this when the user asks about trend, moving averages,
    support, resistance, breakout, breakdown, or trading setup.

    Args:
        ticker: Stock ticker symbol such as TSLA, NVDA, AAPL, META, or AMZN.

    Returns:
        Dictionary containing SMA levels, recent trend, support,
        resistance, and basic momentum interpretation.
    """
    clean_ticker = str(ticker or "").upper().strip()
    if not clean_ticker:
        return {"ticker": "", "error": "A valid ticker symbol is required."}

    try:
        stock = yf.Ticker(clean_ticker)
        history = stock.history(period="6mo", interval="1d", timeout=10)
    except Exception as exc:
        return {
            "ticker": clean_ticker,
            "error": f"Failed to fetch historical prices: {type(exc).__name__}",
        }

    if history is None or history.empty or len(history) < 50:
        return {
            "ticker": clean_ticker,
            "error": "Not enough historical data for technical analysis.",
        }

    history = history.copy()
    history["SMA_20"] = history["Close"].rolling(window=20).mean()
    history["SMA_50"] = history["Close"].rolling(window=50).mean()

    latest = history.iloc[-1]
    previous = history.iloc[-2]

    current_price = _safe_float(latest.get("Close"))
    previous_close = _safe_float(previous.get("Close"))
    sma_20 = _safe_float(latest.get("SMA_20"))
    sma_50 = _safe_float(latest.get("SMA_50"))

    recent_20 = history.tail(20)
    support = _safe_float(recent_20["Low"].min())
    resistance = _safe_float(recent_20["High"].max())

    if None in (current_price, sma_20, sma_50, support, resistance):
        return {
            "ticker": clean_ticker,
            "error": "Historical data contained invalid or missing numeric values.",
        }

    assert current_price is not None and sma_20 is not None and sma_50 is not None
    assert support is not None and resistance is not None

    if current_price > sma_20 > sma_50:
        trend = "bullish"
    elif current_price < sma_20 < sma_50:
        trend = "bearish"
    elif current_price > sma_20 and sma_20 < sma_50:
        trend = "possible recovery"
    elif current_price < sma_20 and sma_20 > sma_50:
        trend = "possible weakness"
    else:
        trend = "neutral/choppy"

    if previous_close is not None and previous_close > 0:
        percent_change = round((current_price - previous_close) / previous_close * 100, 2)
    else:
        percent_change = None

    return {
        "ticker": clean_ticker,
        "current_price": round(current_price, 4),
        "sma_20": round(sma_20, 4),
        "sma_50": round(sma_50, 4),
        "support_20d": round(support, 4),
        "resistance_20d": round(resistance, 4),
        "daily_change_percent": percent_change,
        "trend": trend,
        "interpretation": (
            f"{clean_ticker} is currently {trend}. "
            f"Price is {'above' if current_price > sma_20 else 'below'} the 20-day SMA "
            f"and {'above' if current_price > sma_50 else 'below'} the 50-day SMA."
        ),
        "note": "Technical analysis is simplified and should not be treated as financial advice.",
    }
