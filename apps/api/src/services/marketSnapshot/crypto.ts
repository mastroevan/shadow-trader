import { fetchTextWithTimeout } from "../../utils/fetchWithTimeout";
import { getFinnhubCryptoNews } from "../finnhub";
import type {
  Instrument,
  MarketCandle,
  MarketNewsItem,
  MarketQuote,
  TechnicalIndicators,
  Timeframe,
} from "../../types/market";

type CoinbaseTickerResponse = {
  price?: string;
  bid?: string;
  ask?: string;
  volume?: string;
  time?: string;
};

type CoinbaseStatsResponse = {
  open?: string;
  high?: string;
  low?: string;
  volume?: string;
  last?: string;
};

export type CoinbaseCandle = [
  time: number,
  low: number,
  high: number,
  open: number,
  close: number,
  volume: number
];

const COINBASE_EXCHANGE_BASE_URL = "https://api.exchange.coinbase.com";
const COINBASE_MAX_CANDLES_PER_REQUEST = 300;

export async function getCryptoDailyCandles(instrument: Instrument, signal?: AbortSignal): Promise<CoinbaseCandle[]> {
  if (!instrument.baseAsset || !instrument.quoteAsset) {
    return [];
  }
  try {
    return await getCoinbaseCandles(getCoinbaseProductId(instrument), 86400, { signal });
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

export async function getCryptoQuote(
  instrument: Instrument,
  prefetchedDailyCandles?: CoinbaseCandle[],
  signal?: AbortSignal
): Promise<MarketQuote> {
  if (!instrument.baseAsset || !instrument.quoteAsset) {
    throw new Error("Crypto instruments require baseAsset and quoteAsset.");
  }

  const productId = getCoinbaseProductId(instrument);
  const encodedId = encodeURIComponent(productId);
  const [ticker, stats, candles] = await Promise.all([
    getCoinbaseJson<CoinbaseTickerResponse>(`/products/${encodedId}/ticker`, signal),
    getCoinbaseJson<CoinbaseStatsResponse>(`/products/${encodedId}/stats`, signal),
    prefetchedDailyCandles !== undefined
      ? Promise.resolve(prefetchedDailyCandles)
      : getCoinbaseCandles(productId, 86400, { signal }),
  ]);
  const latestCandle = candles[0];
  const previousCandle = candles[1];
  const price = toNumber(ticker.price ?? stats.last);
  const previousClose = toNumber(previousCandle?.[4]) || toNumber(stats.open);
  const open = toNumber(latestCandle?.[3]) || toNumber(stats.open) || price;
  const high = toNumber(stats.high) || toNumber(latestCandle?.[2]) || price;
  const low = toNumber(stats.low) || toNumber(latestCandle?.[1]) || price;
  const parsedTickerTime = ticker.time ? Date.parse(ticker.time) : Number.NaN;
  const timestamp = Number.isFinite(parsedTickerTime)
    ? Math.floor(parsedTickerTime / 1000)
    : latestCandle?.[0] ?? 0;

  return {
    source: "coinbase-exchange",
    symbol: productId,
    assetClass: "crypto",
    price,
    high,
    low,
    open,
    previousClose,
    timestamp,
    bid: toNullableNumber(ticker.bid),
    ask: toNullableNumber(ticker.ask),
    volume: toNullableNumber(ticker.volume ?? stats.volume),
    currency: instrument.quoteAsset,
    raw: {
      ticker,
      stats,
      latestCandle,
      previousCandle,
    },
  };
}

export async function getCryptoNews(instrument: Instrument, signal?: AbortSignal): Promise<MarketNewsItem[]> {
  if (!instrument.baseAsset) return [];
  return getFinnhubCryptoNews(instrument.baseAsset, signal);
}

export async function getCryptoTechnicalIndicators(
  instrument: Instrument,
  prefetchedDailyCandles?: CoinbaseCandle[],
  signal?: AbortSignal
): Promise<TechnicalIndicators | null> {
  if (!instrument.baseAsset || !instrument.quoteAsset) {
    return null;
  }

  try {
    const candles =
      prefetchedDailyCandles !== undefined
        ? prefetchedDailyCandles
        : await getCoinbaseCandles(getCoinbaseProductId(instrument), 86400, { signal });
    const closes = candles
      .map((candle) => candle[4])
      .filter((close) => Number.isFinite(close) && close > 0)
      .slice(0, 20);

    if (closes.length < 10) {
      return null;
    }

    const sma20 = closes.reduce((sum, close) => sum + close, 0) / closes.length;

    return {
      sma20: sma20 >= 1 ? Number(sma20.toFixed(2)) : Number(sma20.toPrecision(4)),
      closeCount: closes.length,
      source: "coinbase-exchange",
    };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

export async function getCryptoCandles(
  instrument: Instrument,
  prefetchedDailyCandles?: CoinbaseCandle[],
  signal?: AbortSignal
): Promise<MarketCandle[]> {
  if (!instrument.baseAsset || !instrument.quoteAsset) {
    return [];
  }

  try {
    const candles =
      instrument.timeframe === "1d" && prefetchedDailyCandles !== undefined
        ? prefetchedDailyCandles
        : await getCoinbaseCandles(
            getCoinbaseProductId(instrument),
            getCoinbaseGranularity(instrument.timeframe),
            { signal }
          );

    return toMarketCandles(candles);
  } catch {
    signal?.throwIfAborted();
    return [];
  }
}

export async function getCryptoHistoricalCandles(
  instrument: Instrument,
  lookbackDays: number,
  timeframe: Timeframe = "1d"
): Promise<MarketCandle[]> {
  if (!instrument.baseAsset || !instrument.quoteAsset) {
    return [];
  }

  const productId = getCoinbaseProductId(instrument);
  const granularity = getCoinbaseGranularity(timeframe);
  const safeDays = Math.max(1, Math.min(365, Math.round(lookbackDays)));
  // Only completed candles, with half-open page boundaries. Reject expensive
  // requests up front instead of silently returning the last few pages.
  const expected = safeDays * 86400 / granularity;
  const maxPages = 36;
  if (expected > maxPages * COINBASE_MAX_CANDLES_PER_REQUEST) {
    throw new Error(`Coinbase history exceeds ${maxPages} pages. Choose a shorter lookback or longer timeframe.`);
  }
  const endSec = Math.floor(Date.now() / (1000 * granularity)) * granularity;
  const startSec = endSec - safeDays * 86400;
  const maxSpanSec = COINBASE_MAX_CANDLES_PER_REQUEST * granularity;
  const byTimestamp = new Map<number, CoinbaseCandle>();
  for (let end = endSec; end > startSec; end -= maxSpanSec) {
    const start = Math.max(startSec, end - maxSpanSec);
    const batch = await getCoinbaseCandles(productId, granularity, {
      start: new Date(start * 1000).toISOString(),
      end: new Date(end * 1000).toISOString(),
    });
    for (const candle of batch) {
      const timestamp = candle[0];
      if (timestamp >= start && timestamp < end && timestamp % granularity === 0) {
        byTimestamp.set(timestamp, candle);
      }
    }
  }
  if (byTimestamp.size !== expected) {
    throw new Error(`Incomplete Coinbase history: received ${byTimestamp.size} of ${expected} expected candles.`);
  }
  return toMarketCandles(Array.from(byTimestamp.values()));
}

function toMarketCandles(candles: CoinbaseCandle[]): MarketCandle[] {
  return candles
    .map((candle) => ({
      timestamp: candle[0],
      low: candle[1],
      high: candle[2],
      open: candle[3],
      close: candle[4],
      volume: candle[5],
    }))
    .sort((a, b) => a.timestamp - b.timestamp);
}

function getCoinbaseProductId(instrument: Instrument) {
  return `${instrument.baseAsset}-${instrument.quoteAsset}`;
}

function getCoinbaseGranularity(timeframe: Timeframe) {
  if (timeframe === "1m") return 60;
  if (timeframe === "15m") return 900;
  if (timeframe === "1h") return 3600;
  if (timeframe === "1d") return 86400;

  return 300;
}

async function getCoinbaseJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const { response, text } = await fetchTextWithTimeout(`${COINBASE_EXCHANGE_BASE_URL}${path}`, {
    signal,
    headers: {
      Accept: "application/json",
      "User-Agent": "shadow-trader-api",
    },
  });

  if (!response.ok) {
    throw new Error(`Coinbase Exchange request failed: ${response.status}`);
  }

  return JSON.parse(text) as T;
}

async function getCoinbaseCandles(
  productId: string,
  granularity: number,
  options?: { start?: string; end?: string; signal?: AbortSignal }
): Promise<CoinbaseCandle[]> {
  const params = new URLSearchParams({ granularity: String(granularity) });
  if (options?.start) params.set("start", options.start);
  if (options?.end) params.set("end", options.end);

  const candles = await getCoinbaseJson<unknown>(
    `/products/${encodeURIComponent(productId)}/candles?${params.toString()}`,
    options?.signal
  );

  if (!Array.isArray(candles)) {
    return [];
  }

  return candles
    .filter((item): item is CoinbaseCandle => {
      return (
        Array.isArray(item) &&
        item.length >= 6 &&
        item.every((value) => typeof value === "number" && Number.isFinite(value))
      );
    })
    .sort((a, b) => b[0] - a[0]);
}

function toNumber(value: unknown): number {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return 0;
  }
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : 0;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return null;
  }
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
}
