import type { AssetClass, MarketCandle } from "../../types/market";
import { closedCandles } from "../../utils/signals";
import type { MarketRegime } from "./strategyCatalog";

export type RegimeIndicators = {
  closedCandleCount: number;
  atr: number | null;
  atrPercent: number | null;
  realizedVolatilityPct: number | null;
  ema9: number | null;
  ema20: number | null;
  ema50: number | null;
  emaAlignment: "BULLISH" | "BEARISH" | "MIXED" | "UNKNOWN";
  emaSlopePct: number | null;
  rsi14: number | null;
  vwap: number | null;
  vwapDistancePct: number | null;
  relativeVolume: number | null;
  rangeExpansionRatio: number | null;
  channelBreakoutPct: number | null;
  trendStrength: number | null;
  adx14: number | null;
  zScore20: number | null;
};

export type MarketRegimeClassification = {
  regime: MarketRegime;
  secondaryRegimes: MarketRegime[];
  assetClass: AssetClass;
  confidence: number;
  dataQuality: "HIGH" | "MODERATE" | "LOW" | "INSUFFICIENT";
  decisionTimestamp: string;
  lastClosedCandleAt: string | null;
  indicators: RegimeIndicators;
  reasons: string[];
};

type RegimeThresholds = {
  highVolatilityAtrPct: number;
  lowVolatilityAtrPct: number;
  highRealizedVolPct: number;
  lowRealizedVolPct: number;
  strongTrendAdx: number;
  strongEmaSlopePct: number;
  rangingAdxMax: number;
  breakoutRangeExpansion: number;
  breakoutRelVolume: number;
  meanReversionZScore: number;
};

const STOCK_THRESHOLDS: RegimeThresholds = {
  highVolatilityAtrPct: 1.8,
  lowVolatilityAtrPct: 0.35,
  highRealizedVolPct: 1.5,
  lowRealizedVolPct: 0.25,
  strongTrendAdx: 25,
  strongEmaSlopePct: 0.25,
  rangingAdxMax: 18,
  breakoutRangeExpansion: 1.45,
  breakoutRelVolume: 1.35,
  meanReversionZScore: 1.75,
};

const CRYPTO_THRESHOLDS: RegimeThresholds = {
  highVolatilityAtrPct: 3.0,
  lowVolatilityAtrPct: 0.6,
  highRealizedVolPct: 2.5,
  lowRealizedVolPct: 0.4,
  strongTrendAdx: 25,
  strongEmaSlopePct: 0.4,
  rangingAdxMax: 18,
  breakoutRangeExpansion: 1.5,
  breakoutRelVolume: 1.4,
  meanReversionZScore: 1.85,
};

const MIN_REGIME_CANDLES = 20;

function normalizeCandleTimestampMs(ts: number): number {
  if (!Number.isFinite(ts) || ts <= 0) return 0;
  return ts < 1_000_000_000_000 ? ts * 1000 : ts;
}

function round(value: number | null, decimals = 4): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function computeEmaSeries(values: number[], period: number): number[] {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((s, v) => s + v, 0) / period;
  const series: number[] = [ema];
  for (let i = period; i < values.length; i++) {
    ema = (values[i] - ema) * k + ema;
    series.push(ema);
  }
  return series;
}

function computeRsi14(closes: number[], period = 14): number | null {
  if (closes.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function computeAtrAndAdx(candles: MarketCandle[], period = 14): { atr: number | null; adx: number | null } {
  if (candles.length <= period) return { atr: null, adx: null };

  const trs: number[] = [];
  const plusDms: number[] = [];
  const minusDms: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close)
    );
    const upMove = curr.high - prev.high;
    const downMove = prev.low - curr.low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    trs.push(tr);
    plusDms.push(plusDm);
    minusDms.push(minusDm);
  }

  if (trs.length < period) return { atr: null, adx: null };

  let smoothTr = trs.slice(0, period).reduce((s, v) => s + v, 0);
  let smoothPlus = plusDms.slice(0, period).reduce((s, v) => s + v, 0);
  let smoothMinus = minusDms.slice(0, period).reduce((s, v) => s + v, 0);
  let atr = smoothTr / period;

  const dxValues: number[] = [];
  const pushDx = (trVal: number, pDm: number, mDm: number) => {
    if (trVal <= 0) {
      dxValues.push(0);
      return;
    }
    const pdi = (pDm / trVal) * 100;
    const mdi = (mDm / trVal) * 100;
    const denom = pdi + mdi;
    dxValues.push(denom > 0 ? (Math.abs(pdi - mdi) / denom) * 100 : 0);
  };
  pushDx(smoothTr, smoothPlus, smoothMinus);

  for (let i = period; i < trs.length; i++) {
    smoothTr = smoothTr - smoothTr / period + trs[i];
    smoothPlus = smoothPlus - smoothPlus / period + plusDms[i];
    smoothMinus = smoothMinus - smoothMinus / period + minusDms[i];
    atr = smoothTr / period;
    pushDx(smoothTr, smoothPlus, smoothMinus);
  }

  if (dxValues.length < period) {
    return { atr, adx: mean(dxValues) };
  }

  let adx = dxValues.slice(0, period).reduce((s, v) => s + v, 0) / period;
  for (let i = period; i < dxValues.length; i++) {
    adx = (adx * (period - 1) + dxValues[i]) / period;
  }

  return { atr, adx };
}

function computeVwap(candles: MarketCandle[]): number | null {
  let pv = 0;
  let vol = 0;
  for (const c of candles) {
    if (c.volume <= 0) continue;
    const tp = (c.high + c.low + c.close) / 3;
    pv += tp * c.volume;
    vol += c.volume;
  }
  return vol > 0 ? pv / vol : null;
}

/**
 * Deterministic market regime classifier using strictly closed historical candles
 * observed at or before `decisionTimestampMs` (zero look-ahead bias).
 */
export function classifyMarketRegime(input: {
  candles: MarketCandle[];
  assetClass: AssetClass;
  decisionTimestampMs?: number;
  assumeAllClosed?: boolean;
}): MarketRegimeClassification {
  const decisionMs = input.decisionTimestampMs ?? Date.now();
  const decisionTimestamp = new Date(decisionMs).toISOString();

  // Filter strictly to valid candles whose timestamp does not exceed decisionMs.
  const validOrdered = input.candles
    .filter(
      (c) =>
        c &&
        Number.isFinite(c.timestamp) &&
        c.timestamp > 0 &&
        Number.isFinite(c.open) &&
        c.open > 0 &&
        Number.isFinite(c.high) &&
        c.high > 0 &&
        Number.isFinite(c.low) &&
        c.low > 0 &&
        c.high >= c.low &&
        Number.isFinite(c.close) &&
        c.close > 0 &&
        Number.isFinite(c.volume) &&
        c.volume >= 0 &&
        normalizeCandleTimestampMs(c.timestamp) <= decisionMs
    )
    .sort((a, b) => normalizeCandleTimestampMs(a.timestamp) - normalizeCandleTimestampMs(b.timestamp));

  // Prevent incomplete forming-candle leakage unless caller explicitly passed strictly closed backtest bars.
  const confirmed = input.assumeAllClosed
    ? validOrdered
    : closedCandles(validOrdered, decisionMs);

  const lastCandle = confirmed[confirmed.length - 1];
  const lastClosedCandleAt = lastCandle
    ? new Date(normalizeCandleTimestampMs(lastCandle.timestamp)).toISOString()
    : null;

  if (confirmed.length < MIN_REGIME_CANDLES || !lastCandle) {
    return {
      regime: "UNCERTAIN_INSUFFICIENT_DATA",
      secondaryRegimes: [],
      assetClass: input.assetClass,
      confidence: 0,
      dataQuality: "INSUFFICIENT",
      decisionTimestamp,
      lastClosedCandleAt,
      indicators: {
        closedCandleCount: confirmed.length,
        atr: null,
        atrPercent: null,
        realizedVolatilityPct: null,
        ema9: null,
        ema20: null,
        ema50: null,
        emaAlignment: "UNKNOWN",
        emaSlopePct: null,
        rsi14: null,
        vwap: null,
        vwapDistancePct: null,
        relativeVolume: null,
        rangeExpansionRatio: null,
        channelBreakoutPct: null,
        trendStrength: null,
        adx14: null,
        zScore20: null,
      },
      reasons: [
        `Only ${confirmed.length} confirmed closed candles available; at least ${MIN_REGIME_CANDLES} are required for reliable regime classification.`,
      ],
    };
  }

  const thresholds = input.assetClass === "crypto" ? CRYPTO_THRESHOLDS : STOCK_THRESHOLDS;
  const closes = confirmed.map((c) => c.close);
  const latestClose = lastCandle.close;

  // ATR & ADX
  const { atr, adx } = computeAtrAndAdx(confirmed, 14);
  const atrPercent = atr !== null && latestClose > 0 ? (atr / latestClose) * 100 : null;

  // Realized volatility (sample std dev of last 20 log returns, expressed in %)
  const recentCloses = closes.slice(-21);
  const logReturns: number[] = [];
  for (let i = 1; i < recentCloses.length; i++) {
    if (recentCloses[i - 1] > 0 && recentCloses[i] > 0) {
      logReturns.push(Math.log(recentCloses[i] / recentCloses[i - 1]));
    }
  }
  let realizedVolatilityPct: number | null = null;
  if (logReturns.length >= 5) {
    const avgRet = logReturns.reduce((s, r) => s + r, 0) / logReturns.length;
    const variance =
      logReturns.reduce((s, r) => s + (r - avgRet) ** 2, 0) / (logReturns.length - 1);
    realizedVolatilityPct = Math.sqrt(variance) * 100;
  }

  // EMAs & slope
  const ema9Series = computeEmaSeries(closes, 9);
  const ema20Series = computeEmaSeries(closes, 20);
  const ema50Series = computeEmaSeries(closes, 50);
  const ema9 = ema9Series.length > 0 ? ema9Series[ema9Series.length - 1] : null;
  const ema20 = ema20Series.length > 0 ? ema20Series[ema20Series.length - 1] : null;
  const ema50 = ema50Series.length > 0 ? ema50Series[ema50Series.length - 1] : null;

  let emaAlignment: RegimeIndicators["emaAlignment"] = "UNKNOWN";
  if (ema9 !== null && ema20 !== null) {
    const spreadPct = ((ema9 - ema20) / ema20) * 100;
    const above50 = ema50 === null || ema20 >= ema50;
    const below50 = ema50 === null || ema20 <= ema50;
    if (spreadPct > 0.1 && above50) emaAlignment = "BULLISH";
    else if (spreadPct < -0.1 && below50) emaAlignment = "BEARISH";
    else emaAlignment = "MIXED";
  }

  let emaSlopePct: number | null = null;
  if (ema20Series.length >= 6) {
    const prevEma20 = ema20Series[ema20Series.length - 6];
    if (prevEma20 > 0 && ema20 !== null) {
      emaSlopePct = ((ema20 - prevEma20) / prevEma20) * 100;
    }
  } else if (ema9Series.length >= 6 && ema9 !== null) {
    const prevEma9 = ema9Series[ema9Series.length - 6];
    if (prevEma9 > 0) {
      emaSlopePct = ((ema9 - prevEma9) / prevEma9) * 100;
    }
  }

  // RSI(14)
  const rsi14 = computeRsi14(closes, 14);

  // VWAP & distance
  const vwap = computeVwap(confirmed.slice(-30));
  const vwapDistancePct = vwap && vwap > 0 ? ((latestClose - vwap) / vwap) * 100 : null;

  // Relative volume (latest closed candle vs prior 20 closed candles)
  const prior20 = confirmed.slice(-21, -1);
  const priorVols = prior20.map((c) => c.volume).filter((v) => v > 0);
  const avgVol = mean(priorVols);
  const relativeVolume =
    avgVol && avgVol > 0 && lastCandle.volume > 0 ? lastCandle.volume / avgVol : null;

  // Range expansion & channel breakout
  const priorRanges = prior20.map((c) => c.high - c.low).filter((r) => r > 0);
  const avgRange = mean(priorRanges);
  const latestRange = lastCandle.high - lastCandle.low;
  const rangeExpansionRatio = avgRange && avgRange > 0 ? latestRange / avgRange : null;

  const priorHigh = prior20.length > 0 ? Math.max(...prior20.map((c) => c.high)) : null;
  const priorLow = prior20.length > 0 ? Math.min(...prior20.map((c) => c.low)) : null;
  let channelBreakoutPct: number | null = null;
  if (priorHigh !== null && priorLow !== null && priorHigh > 0 && priorLow > 0) {
    if (latestClose > priorHigh) {
      channelBreakoutPct = ((latestClose - priorHigh) / priorHigh) * 100;
    } else if (latestClose < priorLow) {
      channelBreakoutPct = ((latestClose - priorLow) / priorLow) * 100;
    } else {
      channelBreakoutPct = 0;
    }
  }

  // 20-bar z-score for mean reversion detection
  const last20Closes = closes.slice(-20);
  const sma20 = mean(last20Closes);
  let zScore20: number | null = null;
  if (sma20 !== null && last20Closes.length >= 20) {
    const std20 = Math.sqrt(
      last20Closes.reduce((s, v) => s + (v - sma20) ** 2, 0) / last20Closes.length
    );
    zScore20 = std20 > 0 ? (latestClose - sma20) / std20 : 0;
  }

  // Normalized directional trend strength in [0, 1]
  const trendComponents: number[] = [];
  if (ema9 !== null && ema20 !== null && ema20 > 0) {
    const spread = ((ema9 - ema20) / ema20) * 100;
    trendComponents.push(Math.max(-1, Math.min(1, spread / 1.5)));
  }
  if (emaSlopePct !== null) {
    trendComponents.push(Math.max(-1, Math.min(1, emaSlopePct / (thresholds.strongEmaSlopePct * 2))));
  }
  if (vwapDistancePct !== null) {
    trendComponents.push(Math.max(-1, Math.min(1, vwapDistancePct / 2)));
  }
  const signedTrend =
    trendComponents.length > 0
      ? trendComponents.reduce((s, v) => s + v, 0) / trendComponents.length
      : 0;
  const trendStrength = trendComponents.length > 0 ? Math.abs(signedTrend) : null;

  // Deterministic classification precedence with secondary tags
  const secondaryRegimes: MarketRegime[] = [];
  const reasons: string[] = [];

  const isHighVol =
    (atrPercent !== null && atrPercent >= thresholds.highVolatilityAtrPct) ||
    (realizedVolatilityPct !== null && realizedVolatilityPct >= thresholds.highRealizedVolPct);
  const isLowVol =
    !isHighVol &&
    atrPercent !== null &&
    atrPercent <= thresholds.lowVolatilityAtrPct &&
    (realizedVolatilityPct === null || realizedVolatilityPct <= thresholds.lowRealizedVolPct);

  const isBreakout =
    channelBreakoutPct !== null &&
    Math.abs(channelBreakoutPct) > 0.05 &&
    ((rangeExpansionRatio !== null && rangeExpansionRatio >= thresholds.breakoutRangeExpansion) ||
      (relativeVolume !== null && relativeVolume >= thresholds.breakoutRelVolume));

  const isStrongBullish =
    emaAlignment === "BULLISH" &&
    signedTrend >= 0.35 &&
    ((adx !== null && adx >= thresholds.strongTrendAdx) ||
      (emaSlopePct !== null && emaSlopePct >= thresholds.strongEmaSlopePct));

  const isStrongBearish =
    emaAlignment === "BEARISH" &&
    signedTrend <= -0.35 &&
    ((adx !== null && adx >= thresholds.strongTrendAdx) ||
      (emaSlopePct !== null && emaSlopePct <= -thresholds.strongEmaSlopePct));

  const isMeanReversion =
    zScore20 !== null &&
    Math.abs(zScore20) >= thresholds.meanReversionZScore &&
    ((rsi14 !== null && (rsi14 <= 32 || rsi14 >= 68)) || (adx !== null && adx < thresholds.strongTrendAdx));

  const isSideways =
    (adx !== null && adx <= thresholds.rangingAdxMax) ||
    (emaAlignment === "MIXED" && (trendStrength === null || trendStrength < 0.25));

  if (isHighVol) secondaryRegimes.push("HIGH_VOLATILITY");
  if (isLowVol) secondaryRegimes.push("LOW_VOLATILITY");
  if (isBreakout) secondaryRegimes.push("BREAKOUT_CONDITIONS");
  if (isStrongBullish) secondaryRegimes.push("STRONG_BULLISH_TREND");
  if (isStrongBearish) secondaryRegimes.push("STRONG_BEARISH_TREND");
  if (isMeanReversion) secondaryRegimes.push("MEAN_REVERSION_CONDITIONS");
  if (isSideways) secondaryRegimes.push("SIDEWAYS_RANGING");

  let regime: MarketRegime = "SIDEWAYS_RANGING";
  if (isBreakout) {
    regime = "BREAKOUT_CONDITIONS";
    reasons.push(
      `Confirmed close broke ${channelBreakoutPct! > 0 ? "above" : "below"} 20-bar range by ${Math.abs(channelBreakoutPct!).toFixed(2)}% with range/volume expansion.`
    );
  } else if (isStrongBullish) {
    regime = "STRONG_BULLISH_TREND";
    reasons.push(
      `Bullish EMA alignment with positive slope (${emaSlopePct?.toFixed(2) ?? "N/A"}%) and ADX ${adx?.toFixed(1) ?? "N/A"}.`
    );
  } else if (isStrongBearish) {
    regime = "STRONG_BEARISH_TREND";
    reasons.push(
      `Bearish EMA alignment with negative slope (${emaSlopePct?.toFixed(2) ?? "N/A"}%) and ADX ${adx?.toFixed(1) ?? "N/A"}.`
    );
  } else if (isMeanReversion) {
    regime = "MEAN_REVERSION_CONDITIONS";
    reasons.push(
      `Price stretched ${zScore20!.toFixed(2)}σ from 20-bar mean (RSI ${rsi14?.toFixed(1) ?? "N/A"}) without runaway trend.`
    );
  } else if (isHighVol) {
    regime = "HIGH_VOLATILITY";
    reasons.push(
      `Elevated volatility: ATR ${atrPercent?.toFixed(2) ?? "N/A"}% and realized vol ${realizedVolatilityPct?.toFixed(2) ?? "N/A"}%.`
    );
  } else if (isLowVol) {
    regime = "LOW_VOLATILITY";
    reasons.push(
      `Compressed volatility: ATR ${atrPercent?.toFixed(2) ?? "N/A"}% and realized vol ${realizedVolatilityPct?.toFixed(2) ?? "N/A"}%.`
    );
  } else if (isSideways) {
    regime = "SIDEWAYS_RANGING";
    reasons.push(
      `Balanced range-bound tape (ADX ${adx?.toFixed(1) ?? "N/A"}, trend strength ${trendStrength?.toFixed(2) ?? "N/A"}).`
    );
  } else {
    regime = "UNCERTAIN_INSUFFICIENT_DATA";
    reasons.push("Mixed technical signals did not establish a clear directional or volatility regime.");
  }

  const dedupedSecondary = secondaryRegimes.filter((r) => r !== regime);

  const dataQuality: MarketRegimeClassification["dataQuality"] =
    confirmed.length >= 50 && adx !== null && vwap !== null && relativeVolume !== null
      ? "HIGH"
      : confirmed.length >= 25
        ? "MODERATE"
        : "LOW";

  const baseConfidence =
    dataQuality === "HIGH" ? 0.85 : dataQuality === "MODERATE" ? 0.7 : 0.55;
  const confidence =
    regime === "UNCERTAIN_INSUFFICIENT_DATA"
      ? 0.3
      : Number(Math.min(0.95, baseConfidence + (dedupedSecondary.length > 0 ? 0.05 : 0)).toFixed(2));

  return {
    regime,
    secondaryRegimes: dedupedSecondary,
    assetClass: input.assetClass,
    confidence,
    dataQuality,
    decisionTimestamp,
    lastClosedCandleAt,
    indicators: {
      closedCandleCount: confirmed.length,
      atr: round(atr, 6),
      atrPercent: round(atrPercent, 3),
      realizedVolatilityPct: round(realizedVolatilityPct, 3),
      ema9: round(ema9, 4),
      ema20: round(ema20, 4),
      ema50: round(ema50, 4),
      emaAlignment,
      emaSlopePct: round(emaSlopePct, 3),
      rsi14: round(rsi14, 2),
      vwap: round(vwap, 4),
      vwapDistancePct: round(vwapDistancePct, 3),
      relativeVolume: round(relativeVolume, 2),
      rangeExpansionRatio: round(rangeExpansionRatio, 2),
      channelBreakoutPct: round(channelBreakoutPct, 3),
      trendStrength: round(trendStrength, 3),
      adx14: round(adx, 2),
      zScore20: round(zScore20, 2),
    },
    reasons,
  };
}
