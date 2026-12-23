import { setTimeout as delay } from "node:timers/promises";
import { fetchTextWithTimeout } from "../utils/fetchWithTimeout";
import type { MarketCandle, MarketQuote, TechnicalIndicators, Timeframe } from "../types/market";

export type FinnhubQuote = MarketQuote;

export type FinnhubNewsItem = {
  headline: string;
  summary: string;
  source: string;
  url: string;
  datetime: number;
};

type FinnhubQuoteResponse = {
  c?: number;
  h?: number;
  l?: number;
  o?: number;
  pc?: number;
  t?: number;
};

const FINNHUB_BASE_URL = "https://finnhub.io/api/v1";
const MARKET_DATA_RETRIES = 2;
const YAHOO_HEADERS = {
  Accept: "application/json",
  "User-Agent": "shadow-trader-api/1.0",
};

class HttpStatusError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function finnhubHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/json",
    "X-Finnhub-Token": token,
  };
}

function isTransientMarketError(error: unknown): boolean {
  if (error instanceof HttpStatusError) {
    return error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error) {
    if (
      error.message.includes("Missing FINNHUB_API_KEY") ||
      error.message.includes("returned non-positive price")
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export async function getFinnhubQuote(symbol: string, signal?: AbortSignal): Promise<FinnhubQuote> {
  const cleanSymbol = symbol.trim().toUpperCase();

  try {
    return await withRetry(() => getFinnhubQuoteOnce(cleanSymbol, signal), {
      attempts: MARKET_DATA_RETRIES,
      signal,
      label: `Finnhub quote ${cleanSymbol}`,
    });
  } catch (error) {
    signal?.throwIfAborted();
    console.warn(
      `Finnhub quote failed for ${cleanSymbol}; trying Yahoo fallback:`,
      error
    );

    return getYahooQuoteFallback(cleanSymbol, signal);
  }
}

async function getFinnhubQuoteOnce(cleanSymbol: string, signal?: AbortSignal): Promise<FinnhubQuote> {
  const token = process.env.FINNHUB_API_KEY;

  if (!token) {
    throw new Error("Missing FINNHUB_API_KEY");
  }

  const url = `${FINNHUB_BASE_URL}/quote?symbol=${encodeURIComponent(cleanSymbol)}`;

  const { response, text } = await fetchTextWithTimeout(url, {
    signal,
    headers: finnhubHeaders(token),
  });

  if (!response.ok) {
    throw new HttpStatusError(`Finnhub quote request failed: ${response.status}`, response.status);
  }

  const data = JSON.parse(text) as FinnhubQuoteResponse;
  const price = Number(data.c ?? 0);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Finnhub quote returned non-positive price for ${cleanSymbol}`);
  }

  return {
    source: "finnhub",
    symbol: cleanSymbol,
    assetClass: "stock",
    price,
    high: Number(data.h ?? 0),
    low: Number(data.l ?? 0),
    open: Number(data.o ?? 0),
    previousClose: Number(data.pc ?? 0),
    timestamp: Number(data.t ?? 0),
    raw: data,
  };
}

export async function getFinnhubCompanyNews(
  symbol: string,
  signal?: AbortSignal
): Promise<FinnhubNewsItem[]> {
  const cleanSymbol = symbol.trim().toUpperCase();

  return withRetry(() => getFinnhubCompanyNewsOnce(cleanSymbol, signal), {
    attempts: MARKET_DATA_RETRIES,
    signal,
    label: `Finnhub company news ${cleanSymbol}`,
  });
}

const CRYPTO_NAMES: Record<string, string[]> = {
  BTC: ["bitcoin"], ETH: ["ethereum", "ether"], SOL: ["solana"],
  DOGE: ["dogecoin"], XRP: ["ripple"], ADA: ["cardano"], AVAX: ["avalanche"],
};

export async function getFinnhubCryptoNews(baseAsset: string, signal?: AbortSignal): Promise<FinnhubNewsItem[]> {
  const token = process.env.FINNHUB_API_KEY;
  if (!token) throw new Error("Missing FINNHUB_API_KEY");

  const { response, text } = await fetchTextWithTimeout(
    `${FINNHUB_BASE_URL}/news?category=crypto`,
    { signal, headers: finnhubHeaders(token) }
  );
  if (!response.ok) {
    throw new HttpStatusError(`Finnhub crypto news request failed: ${response.status}`, response.status);
  }
  const data = JSON.parse(text) as unknown;
  if (!Array.isArray(data)) return [];

  const symbol = baseAsset.trim().toUpperCase();
  const terms = [symbol, ...(CRYPTO_NAMES[symbol] ?? [])];
  const matchesAsset = (text: string) => terms.some((term) =>
    new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text)
  );
  const now = Math.floor(Date.now() / 1000);
  const recentCutoff = now - 7 * 86400;

  return data
    .filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item))
    .filter((item) => {
      const published = Number(item.datetime);
      return published >= recentCutoff && published <= now + 300 &&
        typeof item.headline === "string" && item.headline.trim().length > 0 &&
        typeof item.url === "string" && item.url.startsWith("https://") &&
        matchesAsset(`${item.headline} ${String(item.summary ?? "")} ${String(item.related ?? "")}`);
    })
    .slice(0, 10)
    .map((item) => ({
      headline: String(item.headline),
      summary: String(item.summary ?? ""),
      source: String(item.source ?? "Finnhub"),
      url: String(item.url),
      datetime: Number(item.datetime),
    }));
}

async function getFinnhubCompanyNewsOnce(
  cleanSymbol: string,
  signal?: AbortSignal
): Promise<FinnhubNewsItem[]> {
  const token = process.env.FINNHUB_API_KEY;

  if (!token) {
    throw new Error("Missing FINNHUB_API_KEY");
  }

  const today = new Date();
  const from = new Date(today);

  from.setDate(today.getDate() - 7);

  const fromDate = from.toISOString().split("T")[0];
  const toDate = today.toISOString().split("T")[0];

  const url =
    `${FINNHUB_BASE_URL}/company-news` +
    `?symbol=${encodeURIComponent(cleanSymbol)}` +
    `&from=${encodeURIComponent(fromDate)}` +
    `&to=${encodeURIComponent(toDate)}`;

  const { response, text } = await fetchTextWithTimeout(url, {
    signal,
    headers: finnhubHeaders(token),
  });

  if (!response.ok) {
    throw new HttpStatusError(
      `Finnhub company news request failed: ${response.status}`,
      response.status
    );
  }

  const data = JSON.parse(text) as unknown;

  if (!Array.isArray(data)) {
    return [];
  }

  return data.slice(0, 10).map((item) => {
    const record = item as Partial<FinnhubNewsItem>;

    return {
      headline: String(record.headline ?? ""),
      summary: String(record.summary ?? ""),
      source: String(record.source ?? ""),
      url: String(record.url ?? ""),
      datetime: Number(record.datetime ?? 0),
    };
  });
}

async function getYahooQuoteFallback(cleanSymbol: string, signal?: AbortSignal): Promise<FinnhubQuote> {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cleanSymbol)}` +
    "?range=5d&interval=1d";
  const { response, text } = await fetchTextWithTimeout(url, { signal, headers: YAHOO_HEADERS });

  if (!response.ok) {
    throw new HttpStatusError(`Yahoo quote fallback failed: ${response.status}`, response.status);
  }

  const data = JSON.parse(text) as {
    chart?: {
      result?: Array<{
        meta?: {
          regularMarketPrice?: number;
          regularMarketTime?: number;
          regularMarketDayHigh?: number;
          regularMarketDayLow?: number;
          regularMarketOpen?: number;
          chartPreviousClose?: number;
          previousClose?: number;
        };
        indicators?: {
          quote?: Array<{
            close?: Array<number | null>;
          }>;
        };
      }>;
    };
  };
  const result = data.chart?.result?.[0];
  const meta = result?.meta;
  const closes =
    result?.indicators?.quote?.[0]?.close?.filter(
      (c): c is number => typeof c === "number" && Number.isFinite(c) && c > 0
    ) ?? [];
  const secondLastClose = closes.length >= 2 ? closes[closes.length - 2] : undefined;
  const price = Number(meta?.regularMarketPrice ?? closes[closes.length - 1] ?? 0);
  // Prefer true prior session close (meta.previousClose or second-to-last daily bar) over chartPreviousClose (which is 5d ago).
  const previousClose = Number(
    meta?.previousClose ?? secondLastClose ?? meta?.chartPreviousClose ?? 0
  );

  return {
    source: "yahoo-chart-api",
    symbol: cleanSymbol,
    assetClass: "stock",
    price,
    high: Number(meta?.regularMarketDayHigh ?? price),
    low: Number(meta?.regularMarketDayLow ?? price),
    open: Number(meta?.regularMarketOpen ?? price),
    previousClose,
    timestamp: Number(meta?.regularMarketTime ?? 0),
    raw: {
      c: price,
      h: Number(meta?.regularMarketDayHigh ?? price),
      l: Number(meta?.regularMarketDayLow ?? price),
      o: Number(meta?.regularMarketOpen ?? price),
      pc: previousClose,
      t: Number(meta?.regularMarketTime ?? 0),
    },
  };
}

async function withRetry<T>(
  fn: () => Promise<T>,
  options: { attempts: number; label: string; signal?: AbortSignal }
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    try {
      options.signal?.throwIfAborted();
      return await fn();
    } catch (error) {
      options.signal?.throwIfAborted();
      lastError = error;

      if (attempt < options.attempts && isTransientMarketError(error)) {
        const delayMs = process.env.NODE_ENV === "test" ? 1 : 150 * 2 ** (attempt - 1);
        console.warn(
          `${options.label} failed on attempt ${attempt}; retrying in ${delayMs}ms:`,
          error
        );
        await delay(delayMs, undefined, { signal: options.signal });
      } else {
        break;
      }
    }
  }

  throw lastError;
}

export async function getTechnicalIndicators(
  symbol: string,
  signal?: AbortSignal
): Promise<TechnicalIndicators | null> {
  const cleanSymbol = symbol.trim().toUpperCase();
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cleanSymbol)}` +
    "?range=3mo&interval=1d";

  try {
    const { response, text } = await fetchTextWithTimeout(url, { signal, headers: YAHOO_HEADERS });

    if (!response.ok) {
      return null;
    }

    const data = JSON.parse(text) as {
      chart?: {
        result?: Array<{
          indicators?: {
            quote?: Array<{
              close?: Array<number | null>;
            }>;
          };
        }>;
      };
    };

    const closes =
      data.chart?.result?.[0]?.indicators?.quote?.[0]?.close?.filter(
        (close): close is number => typeof close === "number" && close > 0
      ) ?? [];

    const recentCloses = closes.slice(-20);

    if (recentCloses.length < 10) {
      return null;
    }

    const sma20 =
      recentCloses.reduce((sum, close) => sum + close, 0) / recentCloses.length;

    return {
      sma20: sma20 >= 1 ? Number(sma20.toFixed(2)) : Number(sma20.toPrecision(4)),
      closeCount: recentCloses.length,
      source: "yahoo-chart-api",
    };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export function getYahooRange(timeframe: Timeframe): string {
  if (timeframe === "1d") return "3mo";
  if (timeframe === "1h") return "1mo";
  if (timeframe === "15m" || timeframe === "5m") return "5d";
  return "1d";
}

export async function getYahooIntradayCandles(
  symbol: string,
  timeframe: Timeframe,
  signal?: AbortSignal
): Promise<MarketCandle[]> {
  const cleanSymbol = symbol.trim().toUpperCase();
  const interval = getYahooInterval(timeframe);
  const range = getYahooRange(timeframe);
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cleanSymbol)}` +
    `?range=${range}&interval=${interval}`;

  return fetchYahooChartCandles(url, signal);
}

export type HistoricalCandlesFetchResult = {
  candles: MarketCandle[];
  provider: "yahoo-chart-api";
  providerLabel: string;
  exchange: string;
  retrievedAt: string;
};

const YAHOO_EXCHANGE_LABELS: Record<string, string> = {
  NMS: "NASDAQ",
  NGM: "NASDAQ",
  NCM: "NASDAQ",
  NAS: "NASDAQ",
  NYQ: "NYSE",
  ASE: "NYSE American",
  PCX: "NYSE Arca",
  BTS: "Cboe BZX",
};

function formatYahooExchange(raw?: string): string {
  if (!raw || !raw.trim()) return "US Equity";
  const upper = raw.trim().toUpperCase();
  return YAHOO_EXCHANGE_LABELS[upper] ?? raw.trim();
}

export async function getYahooHistoricalCandlesWithMeta(
  symbol: string,
  lookbackDays: number,
  timeframe: Timeframe = "1d"
): Promise<HistoricalCandlesFetchResult> {
  const cleanSymbol = symbol.trim().toUpperCase();
  const safeDays = Math.max(1, Math.min(365, Math.round(lookbackDays)));
  const interval = getYahooInterval(timeframe);
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - safeDays * 86400;
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(cleanSymbol)}` +
    `?period1=${period1}&period2=${period2}&interval=${interval}`;

  const { response, text } = await fetchTextWithTimeout(url, { headers: YAHOO_HEADERS });
  if (!response.ok) {
    throw new HttpStatusError(
      `Yahoo Finance historical candles request failed: HTTP ${response.status}`,
      response.status
    );
  }

  let data: {
    chart?: {
      error?: { description?: string; code?: string } | null;
      result?: Array<{
        meta?: { exchangeName?: string; fullExchangeName?: string };
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            open?: Array<number | null>;
            high?: Array<number | null>;
            low?: Array<number | null>;
            close?: Array<number | null>;
            volume?: Array<number | null>;
          }>;
        };
      }>;
    };
  };
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Yahoo Finance returned non-JSON historical candle payload.");
  }

  if (data.chart?.error) {
    throw new Error(
      `Yahoo Finance error: ${data.chart.error.description ?? data.chart.error.code ?? "Unknown error"}`
    );
  }

  const result = data.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0];
  const exchange = formatYahooExchange(
    result?.meta?.fullExchangeName ?? result?.meta?.exchangeName
  );
  const retrievedAt = new Date().toISOString();

  if (!quote || timestamps.length === 0) {
    return {
      candles: [],
      provider: "yahoo-chart-api",
      providerLabel: "Yahoo Finance Chart API",
      exchange,
      retrievedAt,
    };
  }

  const byTimestamp = new Map<number, MarketCandle>();
  for (let index = 0; index < timestamps.length; index += 1) {
    const timestamp = timestamps[index];
    const open = quote.open?.[index];
    const high = quote.high?.[index];
    const low = quote.low?.[index];
    const close = quote.close?.[index];
    const volume = quote.volume?.[index];

    if (
      typeof timestamp !== "number" ||
      !Number.isFinite(timestamp) ||
      timestamp <= 0 ||
      typeof open !== "number" ||
      typeof high !== "number" ||
      typeof low !== "number" ||
      typeof close !== "number" ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0 ||
      high < low
    ) {
      continue;
    }

    byTimestamp.set(timestamp, {
      timestamp,
      open,
      high,
      low,
      close,
      volume: typeof volume === "number" && Number.isFinite(volume) && volume >= 0 ? volume : 0,
    });
  }

  const candles = Array.from(byTimestamp.values()).sort((a, b) => a.timestamp - b.timestamp);

  return {
    candles,
    provider: "yahoo-chart-api",
    providerLabel: "Yahoo Finance Chart API",
    exchange,
    retrievedAt,
  };
}

export async function getYahooHistoricalCandles(
  symbol: string,
  lookbackDays: number,
  timeframe: Timeframe = "1d"
): Promise<MarketCandle[]> {
  try {
    const result = await getYahooHistoricalCandlesWithMeta(symbol, lookbackDays, timeframe);
    return result.candles;
  } catch {
    return [];
  }
}

async function fetchYahooChartCandles(url: string, signal?: AbortSignal): Promise<MarketCandle[]> {
  try {
    const { response, text } = await fetchTextWithTimeout(url, { signal, headers: YAHOO_HEADERS });

    if (!response.ok) {
      return [];
    }

    const data = JSON.parse(text) as {
      chart?: {
        result?: Array<{
          timestamp?: number[];
          indicators?: {
            quote?: Array<{
              open?: Array<number | null>;
              high?: Array<number | null>;
              low?: Array<number | null>;
              close?: Array<number | null>;
              volume?: Array<number | null>;
            }>;
          };
        }>;
      };
    };
    const result = data.chart?.result?.[0];
    const timestamps = result?.timestamp ?? [];
    const quote = result?.indicators?.quote?.[0];

    if (!quote || timestamps.length === 0) {
      return [];
    }

    return timestamps
      .map((timestamp, index) => {
        const open = quote.open?.[index];
        const high = quote.high?.[index];
        const low = quote.low?.[index];
        const close = quote.close?.[index];
        const volume = quote.volume?.[index];

        if (
          typeof open !== "number" ||
          typeof high !== "number" ||
          typeof low !== "number" ||
          typeof close !== "number"
        ) {
          return null;
        }

        return {
          timestamp,
          open,
          high,
          low,
          close,
          volume: typeof volume === "number" ? volume : 0,
        };
      })
      .filter((candle): candle is MarketCandle => candle !== null);
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

function getYahooInterval(timeframe: Timeframe) {
  if (timeframe === "1m") return "1m";
  if (timeframe === "15m") return "15m";
  if (timeframe === "1h") return "60m";
  if (timeframe === "1d") return "1d";

  return "5m";
}
