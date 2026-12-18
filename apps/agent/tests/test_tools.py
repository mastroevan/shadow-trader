import os
import sys
from datetime import datetime
from unittest.mock import MagicMock, patch

import pandas as pd
import requests

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from tools.market_data import get_market_data
from tools.news import get_company_news
from tools.technicals import get_technical_analysis


def _make_ohlcv_df(closes, *, low_offset=2.0, high_offset=2.0, volume=1000):
    dates = pd.date_range(end=datetime(2026, 7, 1), periods=len(closes), freq="D")
    return pd.DataFrame(
        {
            "Open": [c - 0.5 for c in closes],
            "High": [c + high_offset for c in closes],
            "Low": [c - low_offset for c in closes],
            "Close": closes,
            "Volume": [volume] * len(closes),
        },
        index=dates,
    )


def test_get_market_data_valid_snapshot_and_candle_window():
    df = _make_ohlcv_df([100.0 + i for i in range(15)], volume=2500)
    mock_ticker = MagicMock()
    mock_ticker.history.return_value = df
    mock_ticker.fast_info = {
        "last_price": 114.25,
        "previous_close": 113.0,
        "day_high": 116.5,
        "day_low": 112.25,
    }

    with patch("tools.market_data.yf.Ticker", return_value=mock_ticker):
        result = get_market_data.invoke({"ticker": " nvda "})

    assert result["ticker"] == "NVDA"
    assert result["current_price"] == 114.25
    assert result["previous_close"] == 113.0
    assert result["day_high"] == 116.5
    assert result["day_low"] == 112.25
    assert result["volume"] == 2500
    assert len(result["recent_candles"]) == 10
    assert result["recent_candles"][-1]["close"] == 114.0


def test_get_market_data_rejects_empty_ticker_empty_history_and_exceptions():
    empty_ticker = get_market_data.invoke({"ticker": "   "})
    assert "error" in empty_ticker

    empty_df_ticker = MagicMock()
    empty_df_ticker.history.return_value = pd.DataFrame()
    with patch("tools.market_data.yf.Ticker", return_value=empty_df_ticker):
        no_data = get_market_data.invoke({"ticker": "UNKNOWN"})
    assert "No market data found" in no_data["error"]

    broken_ticker = MagicMock()
    broken_ticker.history.side_effect = RuntimeError("upstream socket reset")
    with patch("tools.market_data.yf.Ticker", return_value=broken_ticker):
        err = get_market_data.invoke({"ticker": "NVDA"})
    assert "RuntimeError" in err["error"]


def test_get_market_data_falls_back_when_fast_info_fails_and_rejects_all_nan_history():
    df = _make_ohlcv_df([50.0, 52.0, 55.0], volume=900)
    mock_ticker = MagicMock()
    mock_ticker.history.return_value = df
    type(mock_ticker).fast_info = property(lambda _self: (_ for _ in ()).throw(KeyError("missing")))

    with patch("tools.market_data.yf.Ticker", return_value=mock_ticker):
        result = get_market_data.invoke({"ticker": "AAPL"})

    assert result["current_price"] == 55.0
    assert result["previous_close"] == 52.0
    assert result["volume"] == 900

    nan_df = _make_ohlcv_df([float("nan"), float("inf")])
    nan_ticker = MagicMock()
    nan_ticker.history.return_value = nan_df
    with patch("tools.market_data.yf.Ticker", return_value=nan_ticker):
        nan_result = get_market_data.invoke({"ticker": "AAPL"})
    assert "no valid numeric candles" in nan_result["error"]


def test_get_technical_analysis_computes_bullish_and_bearish_trends():
    rising = _make_ohlcv_df([100.0 + i * 1.5 for i in range(60)])
    mock_up = MagicMock()
    mock_up.history.return_value = rising
    with patch("tools.technicals.yf.Ticker", return_value=mock_up):
        bull = get_technical_analysis.invoke({"ticker": "NVDA"})

    assert bull["ticker"] == "NVDA"
    assert bull["trend"] == "bullish"
    assert bull["current_price"] > bull["sma_20"] > bull["sma_50"]
    assert bull["support_20d"] < bull["resistance_20d"]
    assert bull["daily_change_percent"] > 0

    falling = _make_ohlcv_df([200.0 - i * 1.5 for i in range(60)])
    mock_down = MagicMock()
    mock_down.history.return_value = falling
    with patch("tools.technicals.yf.Ticker", return_value=mock_down):
        bear = get_technical_analysis.invoke({"ticker": "TSLA"})

    assert bear["trend"] == "bearish"
    assert bear["current_price"] < bear["sma_20"] < bear["sma_50"]
    assert bear["daily_change_percent"] < 0


def test_get_technical_analysis_handles_insufficient_history_and_exceptions():
    short_df = _make_ohlcv_df([100.0 + i for i in range(25)])
    short_ticker = MagicMock()
    short_ticker.history.return_value = short_df
    with patch("tools.technicals.yf.Ticker", return_value=short_ticker):
        short_res = get_technical_analysis.invoke({"ticker": "MSFT"})
    assert "Not enough historical data" in short_res["error"]

    empty_res = get_technical_analysis.invoke({"ticker": ""})
    assert "valid ticker" in empty_res["error"]

    failing_ticker = MagicMock()
    failing_ticker.history.side_effect = TimeoutError("timed out")
    with patch("tools.technicals.yf.Ticker", return_value=failing_ticker):
        err_res = get_technical_analysis.invoke({"ticker": "MSFT"})
    assert "TimeoutError" in err_res["error"]


def test_get_company_news_missing_key_sanitizes_urls_and_handles_http_errors():
    with patch.dict(os.environ, {}, clear=False):
        os.environ.pop("FINNHUB_API_KEY", None)
        no_key = get_company_news.invoke({"ticker": "NVDA"})
    assert no_key["headlines"] == []
    assert "No FINNHUB_API_KEY" in no_key["note"]

    mock_ok = MagicMock()
    mock_ok.status_code = 200
    mock_ok.json.return_value = [
        {
            "headline": "A" * 300,
            "source": "Bloomberg",
            "url": "https://example.com/news/1",
            "summary": "S" * 600,
        },
        {
            "headline": "Malicious link",
            "source": "Bad",
            "url": "javascript:alert(1)",
            "summary": "Ignored url",
        },
        "not-a-dict",
        {"headline": "Third", "source": "WSJ", "url": "http://example.com/3", "summary": "Ok"},
        {"headline": "Fourth", "source": "CNBC", "url": "https://example.com/4", "summary": "Ok"},
        {"headline": "Fifth", "source": "FT", "url": "https://example.com/5", "summary": "Ok"},
        {"headline": "Sixth capped", "source": "FT", "url": "https://example.com/6", "summary": "Ok"},
    ]

    with patch.dict(os.environ, {"FINNHUB_API_KEY": "test-finnhub-key"}), patch(
        "tools.news.requests.get", return_value=mock_ok
    ):
        ok_res = get_company_news.invoke({"ticker": "nvda"})

    assert ok_res["ticker"] == "NVDA"
    assert len(ok_res["headlines"]) == 5
    assert len(ok_res["headlines"][0]["headline"]) == 240
    assert len(ok_res["headlines"][0]["summary"]) == 500
    assert ok_res["headlines"][0]["url"] == "https://example.com/news/1"
    assert ok_res["headlines"][1]["url"] is None

    mock_429 = MagicMock(status_code=429)
    with patch.dict(os.environ, {"FINNHUB_API_KEY": "test-finnhub-key"}), patch(
        "tools.news.requests.get", return_value=mock_429
    ):
        rate_res = get_company_news.invoke({"ticker": "NVDA"})
    assert "status 429" in rate_res["error"]

    mock_bad_json = MagicMock(status_code=200)
    mock_bad_json.json.side_effect = ValueError("bad json")
    with patch.dict(os.environ, {"FINNHUB_API_KEY": "test-finnhub-key"}), patch(
        "tools.news.requests.get", return_value=mock_bad_json
    ):
        bad_json_res = get_company_news.invoke({"ticker": "NVDA"})
    assert "invalid JSON" in bad_json_res["error"]

    with patch.dict(os.environ, {"FINNHUB_API_KEY": "test-finnhub-key"}), patch(
        "tools.news.requests.get", side_effect=requests.Timeout("slow")
    ):
        net_res = get_company_news.invoke({"ticker": "NVDA"})
    assert "network error" in net_res["error"]
