// apps/api/src/utils/signals.ts

import type { Instrument, MarketCandle, MarketQuote, TechnicalIndicators } from "../types/market";

export type MarketSignal = {
  type:
    | "INTRADAY_MOMENTUM"
    | "VWAP_POSITION"
    | "EMA_ALIGNMENT"
    | "SMA_20"
    | "RSI_14"
    | "VOLUME_SPIKE"
    | "RANGE_BREAKOUT"
    | "SPREAD_LIQUIDITY"
    | "QUOTE_HEALTH"
    | "NEWS_SENTIMENT";
  label: string;
  value: number | string;
  unit?: "percent" | "price" | "ratio" | "score" | "status";
  interpretation: string;
};

export type NewsItem = {
  headline?: string;
  summary?: string;
};

type GenerateSignalsInput = {
  instrument: Instrument;
  quote: MarketQuote;
  candles?: MarketCandle[];
  news?: NewsItem[];
  technicals?: TechnicalIndicators | null;
  /** Current time in ms; injectable for tests. */
  now?: number;
};

export function generateSignals({
  instrument,
  quote,
  candles = [],
  news = [],
  technicals = null,
  now = Date.now(),
}: GenerateSignalsInput): MarketSignal[] {
  const signals: MarketSignal[] = [];
  const completeCandles = candles.filter((candle) => candle.close > 0);
  const latestCandle = completeCandles[completeCandles.length - 1];
  const latestPrice = quote.price || latestCandle?.close || 0;

  if (completeCandles.length >= 2 && latestPrice > 0) {
    const firstClose = completeCandles[0].close;
    const momentumPct = firstClose > 0 ? ((latestPrice - firstClose) / firstClose) * 100 : 0;

    signals.push({
      type: "INTRADAY_MOMENTUM",
      label: `${instrument.timeframe} intraday momentum`,
      value: Number(momentumPct.toFixed(2)),
      unit: "percent",
      interpretation:
        momentumPct > 0.75
          ? "Price is showing bullish intraday follow-through from the session sample."
          : momentumPct < -0.75
            ? "Price is showing bearish intraday pressure from the session sample."
            : "Intraday price movement is contained and does not show strong directional follow-through.",
    });
  }

  const vwap = calculateVwap(completeCandles);
  if (vwap && latestPrice > 0) {
    const distancePct = ((latestPrice - vwap) / vwap) * 100;

    signals.push({
      type: "VWAP_POSITION",
      label: "Price vs intraday VWAP",
      value: Number(distancePct.toFixed(2)),
      unit: "percent",
      interpretation:
        distancePct > 0.25
          ? `Price is above VWAP (${vwap.toFixed(2)}), favoring long-biased intraday setups.`
          : distancePct < -0.25
            ? `Price is below VWAP (${vwap.toFixed(2)}), favoring short-biased intraday setups.`
            : `Price is near VWAP (${vwap.toFixed(2)}), suggesting a balanced tape.`,
    });
  }

  const closes = completeCandles.map((candle) => candle.close);
  const ema9 = calculateEma(closes, 9);
  const ema20 = calculateEma(closes, 20);
  if (ema9 && ema20) {
    const spreadPct = ((ema9 - ema20) / ema20) * 100;

    signals.push({
      type: "EMA_ALIGNMENT",
      label: "EMA 9/20 alignment",
      value: Number(spreadPct.toFixed(2)),
      unit: "percent",
      interpretation:
        spreadPct > 0.1
          ? `EMA 9 is above EMA 20, showing short-term bullish trend alignment.`
          : spreadPct < -0.1
            ? `EMA 9 is below EMA 20, showing short-term bearish trend alignment.`
            : "EMA 9 and EMA 20 are tightly aligned, suggesting no clear short-term trend edge.",
    });
  }

  if (technicals?.sma20 && technicals.sma20 > 0 && latestPrice > 0) {
    const smaDistancePct = ((latestPrice - technicals.sma20) / technicals.sma20) * 100;
    signals.push({
      type: "SMA_20",
      label: "Price vs 20-day SMA",
      value: Number(smaDistancePct.toFixed(2)),
      unit: "percent",
      interpretation:
        smaDistancePct > 0.5
          ? `Price is above its 20-day SMA (${technicals.sma20}), supporting a bullish daily trend bias.`
          : smaDistancePct < -0.5
            ? `Price is below its 20-day SMA (${technicals.sma20}), reflecting bearish daily trend pressure.`
            : `Price is near its 20-day SMA (${technicals.sma20}), indicating daily mean equilibrium.`,
    });
  }

  const rsi = calculateRsi(closes, 14);
  if (rsi !== null) {
    signals.push({
      type: "RSI_14",
      label: "RSI 14",
      value: Number(rsi.toFixed(2)),
      unit: "score",
      interpretation:
        rsi >= 70
          ? "RSI is elevated; momentum is strong but pullback risk is higher."
          : rsi <= 30
            ? "RSI is depressed; downside momentum is extended and reversal risk is higher."
            : "RSI is in a neutral range.",
    });
  }

  // Compare the last *closed* bar against the baseline. Yahoo and Coinbase both
  // include the still-forming bar, whose partial volume (often 0 right after it
  // opens) would make the ratio read far below 1 almost every time.
  const volumeCandles = closedCandles(completeCandles, now);
  if (volumeCandles.length >= 6) {
    const latestVolume = volumeCandles[volumeCandles.length - 1]?.volume ?? 0;
    const previousVolumes = volumeCandles.slice(-21, -1).map((candle) => candle.volume).filter((volume) => volume > 0);
    const averageVolume = average(previousVolumes);

    if (latestVolume > 0 && averageVolume > 0) {
      const ratio = latestVolume / averageVolume;

      signals.push({
        type: "VOLUME_SPIKE",
        label: "Latest candle volume spike",
        value: Number(ratio.toFixed(2)),
        unit: "ratio",
        interpretation:
          ratio >= 2
            ? "Latest candle volume is materially above the recent baseline."
            : ratio >= 1.25
              ? "Latest candle volume is moderately above the recent baseline."
              : "Latest candle volume is close to the recent baseline.",
      });
    }
  }

  if (completeCandles.length >= 6 && latestCandle) {
    const lookback = completeCandles.slice(-21, -1);
    const resistance = Math.max(...lookback.map((candle) => candle.high));
    const support = Math.min(...lookback.map((candle) => candle.low));

    if (Number.isFinite(resistance) && Number.isFinite(support)) {
      const breakoutPct = latestCandle.close > resistance
        ? ((latestCandle.close - resistance) / resistance) * 100
        : latestCandle.close < support
          ? ((latestCandle.close - support) / support) * 100
          : 0;

      signals.push({
        type: "RANGE_BREAKOUT",
        label: "Intraday range break",
        value: Number(breakoutPct.toFixed(2)),
        unit: "percent",
        interpretation:
          latestCandle.close > resistance
            ? "Latest close is breaking above the recent intraday range."
            : latestCandle.close < support
              ? "Latest close is breaking below the recent intraday range."
              : "Latest close remains inside the recent intraday range.",
      });
    }
  }

  if (quote.bid && quote.ask && latestPrice > 0) {
    const spreadPct = ((quote.ask - quote.bid) / latestPrice) * 100;

    signals.push({
      type: "SPREAD_LIQUIDITY",
      label: "Bid/ask spread",
      value: Number(spreadPct.toFixed(3)),
      unit: "percent",
      interpretation:
        spreadPct <= 0.05
          ? "Bid/ask spread is tight for intraday execution."
          : spreadPct <= 0.2
            ? "Bid/ask spread is moderate; account for execution friction."
            : "Bid/ask spread is wide; avoid assuming clean intraday fills.",
    });
  }

  const quoteTsMs =
    quote.timestamp > 0
      ? quote.timestamp > 1e12
        ? quote.timestamp
        : quote.timestamp * 1000
      : 0;
  const maxStaleMs = instrument.assetClass === "crypto" ? 15 * 60_000 : 5 * 86_400_000;
  const quoteAgeMs = quoteTsMs > 0 ? now - quoteTsMs : Number.POSITIVE_INFINITY;
  const isQuoteFresh =
    quoteTsMs > 0 && quoteAgeMs >= -5 * 60_000 && quoteAgeMs <= maxStaleMs;

  signals.push({
    type: "QUOTE_HEALTH",
    label: "Quote health",
    value: isQuoteFresh ? "valid" : "stale_or_missing",
    unit: "status",
    interpretation: isQuoteFresh
      ? `${quote.source} returned a fresh quote timestamp.`
      : quoteTsMs > 0
        ? `${quote.source} quote timestamp is stale (${Math.round(quoteAgeMs / 60_000)}m old).`
        : "Quote timestamp is missing or stale.",
  });

  if (news.length > 0) {
    const sentimentScore = scoreNewsSentiment(news);

    signals.push({
      type: "NEWS_SENTIMENT",
      label: "Recent news sentiment",
      value: sentimentScore,
      unit: "score",
      interpretation:
        sentimentScore > 0
          ? "Recent headlines skew positive."
          : sentimentScore < 0
            ? "Recent headlines skew negative."
            : "Recent headlines appear neutral.",
    });
  }

  return signals;
}

function calculateVwap(candles: MarketCandle[]): number | null {
  let weightedPriceVolume = 0;
  let totalVolume = 0;

  for (const candle of candles) {
    if (candle.volume <= 0) continue;

    const typicalPrice = (candle.high + candle.low + candle.close) / 3;
    weightedPriceVolume += typicalPrice * candle.volume;
    totalVolume += candle.volume;
  }

  return totalVolume > 0 ? weightedPriceVolume / totalVolume : null;
}

function calculateEma(values: number[], period: number): number | null {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let ema = average(values.slice(0, period));

  for (const value of values.slice(period)) {
    ema = (value - ema) * multiplier + ema;
  }

  return ema;
}

function calculateRsi(values: number[], period: number): number | null {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let index = 1; index <= period; index += 1) {
    const change = values[index] - values[index - 1];
    if (change >= 0) gains += change;
    else losses += Math.abs(change);
  }

  let averageGain = gains / period;
  let averageLoss = losses / period;

  for (let index = period + 1; index < values.length; index += 1) {
    const change = values[index] - values[index - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? Math.abs(change) : 0;

    averageGain = (averageGain * (period - 1) + gain) / period;
    averageLoss = (averageLoss * (period - 1) + loss) / period;
  }

  if (averageLoss === 0) {
    return averageGain === 0 ? 50 : 100;
  }

  const relativeStrength = averageGain / averageLoss;

  return 100 - 100 / (1 + relativeStrength);
}

/**
 * Drops trailing candles that are still forming. Bar length is inferred from
 * the median spacing of recent timestamps (seconds or ms both work). Yahoo
 * appends a live price point stamped "now" after the forming bar, so this can
 * drop more than one candle.
 */
export function closedCandles(candles: MarketCandle[], now = Date.now()): MarketCandle[] {
  if (candles.length < 2) return candles;

  const recent = candles.slice(-11);
  const gaps = recent
    .slice(1)
    .map((candle, index) => candle.timestamp - recent[index].timestamp)
    .filter((gap) => gap > 0)
    .sort((a, b) => a - b);
  if (gaps.length === 0) return candles;

  const barLength = gaps[Math.floor(gaps.length / 2)];
  const nowInCandleUnits = candles[candles.length - 1].timestamp > 1e12 ? now : now / 1000;

  let end = candles.length;
  while (end > 0 && nowInCandleUnits < candles[end - 1].timestamp + barLength) {
    end -= 1;
  }

  return candles.slice(0, end);
}

function average(values: number[]): number {
  if (values.length === 0) return 0;

  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function scoreNewsSentiment(news: NewsItem[]): number {
  const positiveWords = [
    "beat",
    "beats",
    "record revenue",
    "record",
    "growth",
    "upgrade",
    "upgrades",
    "surge",
    "surges",
    "strong",
    "profit",
    "profits",
    "bullish",
    "raises",
    "raised guidance",
    "guidance raised",
    "partnership",
    "expansion",
    "ai demand",
    "demand",
    "outperform",
  ];

  const negativeWords = [
    "miss",
    "misses",
    "lawsuit",
    "investigation",
    "downgrade",
    "downgrades",
    "drop",
    "drops",
    "weak",
    "weak demand",
    "loss",
    "losses",
    "bearish",
    "cuts",
    "guidance cut",
    "cut guidance",
    "warning",
    "layoffs",
    "decline",
    "declines",
    "underperform",
  ];

  let score = 0;

  for (const item of news) {
    const text = `${item.headline ?? ""} ${item.summary ?? ""}`.toLowerCase();

    for (const word of positiveWords) {
      if (text.includes(word)) score += 1;
    }

    for (const word of negativeWords) {
      if (text.includes(word)) score -= 1;
    }
  }

  return score;
}
