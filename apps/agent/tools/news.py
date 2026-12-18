from datetime import datetime, timedelta, timezone
from langchain_core.tools import tool
import os
import requests


@tool
def get_company_news(ticker: str) -> dict:
    """
    Get recent company news headlines for a ticker.

    Use this when the user asks about news, catalysts, sentiment,
    earnings, headlines, or why a stock may be moving.

    Args:
        ticker: Stock ticker symbol such as TSLA, NVDA, AAPL, META, or AMZN.

    Returns:
        Dictionary containing recent news headlines if a Finnhub API key is available.
    """
    ticker = ticker.upper().strip()
    api_key = os.getenv("FINNHUB_API_KEY")

    if not api_key:
        return {
            "ticker": ticker,
            "headlines": [],
            "note": "No FINNHUB_API_KEY found. Add one to .env to enable company news."
        }

    now_utc = datetime.now(timezone.utc)
    from_date = (now_utc - timedelta(days=14)).strftime("%Y-%m-%d")
    to_date = now_utc.strftime("%Y-%m-%d")

    url = "https://finnhub.io/api/v1/company-news"
    params = {
        "symbol": ticker,
        "from": from_date,
        "to": to_date,
    }
    headers = {
        "X-Finnhub-Token": api_key,
    }

    try:
        response = requests.get(url, params=params, headers=headers, timeout=10)
    except requests.RequestException:
        return {
            "ticker": ticker,
            "headlines": [],
            "error": "Finnhub news request failed due to a network error.",
        }

    if response.status_code != 200:
        return {
            "ticker": ticker,
            "headlines": [],
            "error": f"Finnhub request failed with status {response.status_code}",
        }

    try:
        raw_articles = response.json()
    except ValueError:
        return {
            "ticker": ticker,
            "headlines": [],
            "error": "Finnhub returned invalid JSON.",
        }

    if not isinstance(raw_articles, list):
        return {
            "ticker": ticker,
            "headlines": [],
            "error": "Finnhub returned an unexpected news payload.",
        }

    articles = [article for article in raw_articles if isinstance(article, dict)][:5]

    headlines = []

    for article in articles:
        raw_url = str(article.get("url") or "").strip()
        safe_url = raw_url if raw_url.startswith(("http://", "https://")) else None
        headlines.append(
            {
                "headline": str(article.get("headline") or "").strip()[:240] or None,
                "source": str(article.get("source") or "").strip()[:80] or None,
                "url": safe_url,
                "summary": str(article.get("summary") or "").strip()[:500] or None,
            }
        )

    return {
        "ticker": ticker,
        "headlines": headlines,
        "note": "News data comes from Finnhub if configured."
    }
