import {
  getFinnhubCompanyNews,
  getFinnhubQuote,
  getTechnicalIndicators,
  getYahooHistoricalCandles,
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

export async function getMarketSnapshot(instrument: Instrument): Promise<MarketSnapshot> {
  if (instrument.assetClass === "crypto") {
    // Fetch daily candles ONCE and reuse across quote, SMA20 technicals, and 1d candle views.
    const dailyCandles = await getCryptoDailyCandles(instrument);
    const [quote, candles, news, technicals] = await Promise.all([
      getCryptoQuote(instrument, dailyCandles),
      getCryptoCandles(instrument, dailyCandles),
      getCryptoNews(instrument).catch((error) => {
        console.warn(`Crypto news failed for ${instrument.symbol}; continuing without headlines:`, error);
        return [];
      }),
      getCryptoTechnicalIndicators(instrument, dailyCandles),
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
    getFinnhubQuote(instrument.symbol),
    getYahooIntradayCandles(instrument.symbol, instrument.timeframe),
    getFinnhubCompanyNews(instrument.symbol).catch((error) => {
      console.warn(`Company news failed for ${instrument.symbol}; continuing without headlines:`, error);

      return [];
    }),
    getTechnicalIndicators(instrument.symbol),
  ]);

  return {
    instrument,
    quote,
    candles,
    news,
    technicals,
  };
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
