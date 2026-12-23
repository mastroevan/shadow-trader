import {
  getFinnhubCompanyNews,
  getFinnhubQuote,
  getTechnicalIndicators,
  getYahooHistoricalCandles,
  getYahooHistoricalCandlesWithMeta,
  getYahooIntradayCandles,
} from "../finnhub";
import {
  getCryptoCandles,
  getCryptoDailyCandles,
  getCryptoHistoricalCandles,
  getCryptoNews,
  getCryptoQuote,
  getCryptoTechnicalIndicators,
} from "./crypto";
import type { Instrument, MarketCandle, MarketSnapshot, Timeframe } from "../../types/market";

export async function getMarketSnapshot(instrument: Instrument, signal?: AbortSignal): Promise<MarketSnapshot> {
  signal?.throwIfAborted();
  if (instrument.assetClass === "crypto") {
    // Fetch daily candles ONCE and reuse across quote, SMA20 technicals, and 1d candle views.
    const dailyCandles = await getCryptoDailyCandles(instrument, signal);
    signal?.throwIfAborted();
    const [quote, candles, news, technicals] = await Promise.all([
      getCryptoQuote(instrument, dailyCandles, signal),
      getCryptoCandles(instrument, dailyCandles, signal),
      getCryptoNews(instrument, signal).catch((error) => {
        signal?.throwIfAborted();
        console.warn(`Crypto news failed for ${instrument.symbol}; continuing without headlines:`, error);
        return [];
      }),
      getCryptoTechnicalIndicators(instrument, dailyCandles, signal),
    ]);

    return {
      instrument,
      quote,
      candles,
      news,
      technicals,
    };
  }

  const [quote, candles, news, technicals] = await Promise.all([
    getFinnhubQuote(instrument.symbol, signal),
    getYahooIntradayCandles(instrument.symbol, instrument.timeframe, signal),
    getFinnhubCompanyNews(instrument.symbol, signal).catch((error) => {
      signal?.throwIfAborted();
      console.warn(`Company news failed for ${instrument.symbol}; continuing without headlines:`, error);

      return [];
    }),
    getTechnicalIndicators(instrument.symbol, signal),
  ]);

  return {
    instrument,
    quote,
    candles,
    news,
    technicals,
  };
}

export type HistoricalCandlesWithMeta = {
  candles: MarketCandle[];
  provider: "coinbase-exchange" | "yahoo-chart-api";
  providerLabel: string;
  exchange: string;
  retrievedAt: string;
};

export async function getHistoricalCandlesWithMeta(
  instrument: Instrument,
  lookbackDays: number,
  timeframe: Timeframe = "1d"
): Promise<HistoricalCandlesWithMeta> {
  if (instrument.assetClass === "crypto") {
    const candles = await getCryptoHistoricalCandles(instrument, lookbackDays, timeframe);
    const rawExchange = instrument.exchange?.trim();
    const exchange =
      !rawExchange || rawExchange.toLowerCase() === "coinbase"
        ? "Coinbase Exchange"
        : rawExchange;
    return {
      candles,
      provider: "coinbase-exchange",
      providerLabel: "Coinbase Exchange",
      exchange,
      retrievedAt: new Date().toISOString(),
    };
  }
  return getYahooHistoricalCandlesWithMeta(instrument.symbol, lookbackDays, timeframe);
}

export async function getHistoricalCandles(
  instrument: Instrument,
  lookbackDays: number,
  timeframe: Timeframe = "1d"
): Promise<MarketCandle[]> {
  if (instrument.assetClass === "crypto") {
    return getCryptoHistoricalCandles(instrument, lookbackDays, timeframe);
  }
  return getYahooHistoricalCandles(instrument.symbol, lookbackDays, timeframe);
}

export function getCandleSource(instrument: Instrument): "coinbase-exchange" | "yahoo-chart-api" {
  return instrument.assetClass === "crypto" ? "coinbase-exchange" : "yahoo-chart-api";
}

export function isValidMarketQuote(
  quote: MarketSnapshot["quote"] | null | undefined
): quote is MarketSnapshot["quote"] {
  return Boolean(
    quote &&
      quote.price > 0 &&
      quote.previousClose > 0 &&
      quote.timestamp > 0
  );
}
