import type { MarketCandle as Candle, Timeframe } from '../types/market';
import { isCryptoInstrument, isValidTickerFormat, resolveInstrument } from '../utils/symbols';
import { getHistoricalCandlesWithMeta } from './marketSnapshot';

export const BACKTEST_STRATEGIES = [
  'BREAKOUT_MOMENTUM',
  'VWAP_PULLBACK',
  'MEAN_REVERSION',
] as const;

export type BacktestStrategy = (typeof BACKTEST_STRATEGIES)[number];

export const BACKTEST_INITIAL_CAPITAL_MIN = 100;
export const BACKTEST_INITIAL_CAPITAL_MAX = 100_000_000;
export const BACKTEST_INITIAL_CAPITAL_DEFAULT = 10_000;
export const BACKTEST_LOOKBACK_DAYS_MIN = 7;
export const BACKTEST_LOOKBACK_DAYS_MAX = 365;
export const BACKTEST_LOOKBACK_DAYS_DEFAULT = 60;

const ALLOWED_TIMEFRAMES = new Set<Timeframe>(['1m', '5m', '15m', '1h', '1d']);
const MIN_BACKTEST_BARS = 30;
const WARMUP_BARS = 20;

export class BacktestValidationError extends Error {
  statusCode: number;
  code: string;
  payload: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    extra: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'BacktestValidationError';
    this.statusCode = statusCode;
    this.code = code;
    this.payload = {
      error: code,
      message,
      ...extra,
    };
  }
}

export type BacktestRequest = {
  symbol: string;
  assetClass?: string;
  strategy?: BacktestStrategy;
  lookbackDays?: number;
  timeframe?: string;
  initialCapital?: number;
  riskPerTradePercent?: number;
  minRiskReward?: number;
  feePercent?: number;
  slippagePercent?: number;
  allowSynthetic?: boolean;
  candles?: Candle[];
};

export type BacktestTrade = {
  id: string;
  symbol: string;
  entryDate: string;
  exitDate: string;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  fees: number;
  outcome: 'Win' | 'Loss';
  pnl: number;
  pnlPercent: number;
  holdingBars: number;
  exitReason: 'STOP_LOSS' | 'TAKE_PROFIT' | 'TIMEOUT' | 'END_OF_DATA';
};

export type BacktestEquityPoint = {
  barIndex: number;
  date: string;
  equity: number;
  drawdown: number;
  drawdownPercent: number;
};

export type BacktestCoverage = {
  requestedLookbackDays: number;
  actualSpanDays: number;
  expectedBars: number;
  receivedBars: number;
  completenessRatio: number;
  isPartialCoverage: boolean;
  coverageNote: string;
};

export type BacktestDiagnosticCondition = {
  code: string;
  label: string;
  passedBars: number;
  failedBars: number;
  detail: string;
};

export type BacktestDiagnostics = {
  candleCount: number;
  warmupBars: number;
  eligibleEntryBars: number;
  opportunitiesEvaluated: number;
  signalsTriggered: number;
  tradesOpened: number;
  insufficientCapitalRejections: number;
  invalidRiskGeometryRejections: number;
  primaryReason:
    | 'TRADES_EXECUTED'
    | 'INSUFFICIENT_ELIGIBLE_BARS'
    | 'STRATEGY_CONDITIONS_UNMET'
    | 'INSUFFICIENT_CAPITAL'
    | 'INVALID_RISK_GEOMETRY';
  summary: string;
  failedConditions: BacktestDiagnosticCondition[];
  suggestions: string[];
};

export type BacktestDataProvider =
  | 'yahoo-chart-api'
  | 'coinbase-exchange'
  | 'custom-candles'
  | 'synthetic-demo';

export type BacktestResult = {
  symbol: string;
  assetClass: 'stock' | 'crypto';
  dataSource: 'MARKET' | 'SYNTHETIC';
  dataClassification: 'HISTORICAL_MARKET_DATA' | 'SYNTHETIC_DEMO_DATA';
  dataProvider: BacktestDataProvider;
  dataProviderLabel: string;
  exchange: string;
  retrievedAt: string;
  timeframe: Timeframe;
  strategy: BacktestStrategy;
  lookbackDays: number;
  candleCount: number;
  firstCandleAt: string;
  lastCandleAt: string;
  coverage: BacktestCoverage;
  diagnostics: BacktestDiagnostics;
  initialCapital: number;
  endingCapital: number;
  feePercent: number;
  slippagePercent: number;
  netProfit: number;
  netReturnPercent: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  profitFactor: number | null;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  averageHoldingBars: number | null;
  equityCurve: BacktestEquityPoint[];
  trades: BacktestTrade[];
};

export function normalizeTimestampMs(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return 0;
  }
  return timestamp < 1_000_000_000_000 ? timestamp * 1000 : timestamp;
}

function toIsoDate(timestamp: number): string {
  const ms = normalizeTimestampMs(timestamp);
  return new Date(ms).toISOString().split('T')[0];
}

function parseFiniteParam(
  value: unknown,
  defaultValue: number,
  fieldName: string,
  code: string,
  min: number,
  max: number,
  exclusiveMin = false
): number {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  if (typeof value === 'boolean' || Array.isArray(value) || typeof value === 'object') {
    throw new BacktestValidationError(400, code, `${fieldName} must be a finite number.`);
  }
  if (typeof value === 'string' && !value.trim()) {
    throw new BacktestValidationError(400, code, `${fieldName} must be a finite number.`);
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw new BacktestValidationError(400, code, `${fieldName} must be a finite number.`);
  }
  const belowMin = exclusiveMin ? parsed <= min : parsed < min;
  if (belowMin || parsed > max) {
    const lowerBound = exclusiveMin ? `greater than ${min}` : `at least ${min}`;
    throw new BacktestValidationError(
      400,
      code,
      `${fieldName} must be ${lowerBound} and at most ${max}.`
    );
  }
  return parsed;
}

function resolveStrategy(raw: unknown): BacktestStrategy {
  if (raw === undefined || raw === null || raw === '') {
    return 'BREAKOUT_MOMENTUM';
  }
  if (
    typeof raw === 'string' &&
    (BACKTEST_STRATEGIES as readonly string[]).includes(raw)
  ) {
    return raw as BacktestStrategy;
  }
  throw new BacktestValidationError(
    400,
    'INVALID_STRATEGY',
    `Unsupported backtest strategy "${String(raw)}". Supported strategies: ${BACKTEST_STRATEGIES.join(', ')}.`
  );
}

export function resolveBacktestTimeframe(raw: unknown, lookbackDays: number): Timeframe {
  if (raw === undefined || raw === null || raw === '') {
    return lookbackDays >= 45 ? '1d' : '1h';
  }
  if (typeof raw === 'string' && ALLOWED_TIMEFRAMES.has(raw as Timeframe)) {
    return raw as Timeframe;
  }
  throw new BacktestValidationError(
    400,
    'INVALID_TIMEFRAME',
    `Unsupported timeframe "${String(raw)}". Supported timeframes: 1m, 5m, 15m, 1h, 1d.`
  );
}

/**
 * Validates OHLCV integrity, normalizes Unix timestamps to milliseconds,
 * deduplicates identical timestamps (retaining the latest bar), and sorts ascending.
 */
export function normalizeCandles(rawCandles: Candle[]): Candle[] {
  const byTimestamp = new Map<number, Candle>();
  for (const c of rawCandles) {
    if (
      !c ||
      !Number.isFinite(c.timestamp) ||
      c.timestamp <= 0 ||
      !Number.isFinite(c.open) ||
      c.open <= 0 ||
      !Number.isFinite(c.high) ||
      c.high <= 0 ||
      !Number.isFinite(c.low) ||
      c.low <= 0 ||
      !Number.isFinite(c.close) ||
      c.close <= 0 ||
      c.high < c.low ||
      !Number.isFinite(c.volume) ||
      c.volume < 0
    ) {
      continue;
    }
    const tsMs = normalizeTimestampMs(c.timestamp);
    if (tsMs <= 0) continue;
    byTimestamp.set(tsMs, {
      ...c,
      timestamp: tsMs,
    });
  }
  return Array.from(byTimestamp.values()).sort((a, b) => a.timestamp - b.timestamp);
}

function isIntradaySeries(candles: Candle[]): boolean {
  if (candles.length < 2) {
    return false;
  }
  const diffs: number[] = [];
  for (let i = 1; i < Math.min(candles.length, 30); i++) {
    const diff = candles[i].timestamp - candles[i - 1].timestamp;
    if (diff > 0) {
      diffs.push(diff);
    }
  }
  if (diffs.length === 0) {
    return false;
  }
  diffs.sort((a, b) => a - b);
  const medianDiffMs = diffs[Math.floor(diffs.length / 2)];
  return medianDiffMs < 12 * 60 * 60 * 1000;
}

/**
 * Computes real VWAP at bar index `index`:
 * - For intraday series: session-cumulative VWAP over the current UTC day up through `index - 1`
 *   (falling back to a 20-bar rolling VWAP at the start of a session to avoid single-bar noise).
 * - For daily series: 20-bar rolling volume-weighted typical price over `[index - 20, index)`.
 */
export function computeVwapSeries(candles: Candle[]): number[] {
  const intraday = isIntradaySeries(candles);
  const vwaps = new Array<number>(candles.length).fill(0);

  let currentDay = '';
  let sessionPv = 0;
  let sessionVol = 0;
  let sessionBars = 0;

  for (let i = 0; i < candles.length; i++) {
    const bar = candles[i];
    const barDay = toIsoDate(bar.timestamp);

    if (intraday && barDay !== currentDay) {
      currentDay = barDay;
      sessionPv = 0;
      sessionVol = 0;
      sessionBars = 0;
    }

    if (intraday && sessionBars >= 2 && sessionVol > 0) {
      vwaps[i] = sessionPv / sessionVol;
    } else if (i > 0) {
      const start = Math.max(0, i - 20);
      let pv = 0;
      let vol = 0;
      let tpSum = 0;
      for (let j = start; j < i; j++) {
        const c = candles[j];
        const tp = (c.high + c.low + c.close) / 3;
        tpSum += tp;
        if (c.volume > 0) {
          pv += tp * c.volume;
          vol += c.volume;
        }
      }
      vwaps[i] = vol > 0 ? pv / vol : tpSum / (i - start);
    } else {
      vwaps[i] = (bar.high + bar.low + bar.close) / 3;
    }

    if (intraday) {
      const tp = (bar.high + bar.low + bar.close) / 3;
      if (bar.volume > 0) {
        sessionPv += tp * bar.volume;
        sessionVol += bar.volume;
      }
      sessionBars += 1;
    }
  }

  return vwaps;
}

function roundPrice(value: number): number {
  if (Math.abs(value) < 1) {
    return Number(value.toFixed(6));
  }
  return Number(value.toFixed(2));
}

function calculateCoverage(params: {
  candles: Candle[];
  lookbackDays: number;
  timeframe: Timeframe;
  isCrypto: boolean;
  dataSource: 'MARKET' | 'SYNTHETIC';
  isCustomFixture: boolean;
}): BacktestCoverage {
  const { candles, lookbackDays, timeframe, isCrypto, dataSource, isCustomFixture } = params;
  const firstMs = candles[0].timestamp;
  const lastMs = candles[candles.length - 1].timestamp;
  const actualSpanDays = Number(Math.max(0, (lastMs - firstMs) / (24 * 60 * 60 * 1000)).toFixed(1));
  const barSec = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400 }[timeframe];

  let expectedBars: number;
  if (isCrypto || dataSource === 'SYNTHETIC') {
    expectedBars = Math.max(1, Math.round((lookbackDays * 86400) / barSec));
  } else {
    // US equities trade ~252 sessions per 365 calendar days (~6.5 regular hours/day).
    const tradingDays = Math.max(1, lookbackDays * (252 / 365));
    if (timeframe === '1d') {
      expectedBars = Math.max(1, Math.round(tradingDays));
    } else {
      const regularSessionSec = 6.5 * 3600;
      expectedBars = Math.max(1, Math.round(tradingDays * (regularSessionSec / barSec)));
    }
  }

  const receivedBars = candles.length;
  const completenessRatio = Number(Math.min(1, receivedBars / expectedBars).toFixed(2));

  // Equity sessions are an estimate without an exchange calendar. Allow an
  // isolated weekday holiday, but flag longer gaps and missing intraday bars.
  const dayMs = 86_400_000;
  const hasGap = candles.some(({ timestamp }, i) => {
    if (!i) return false;
    const previous = candles[i - 1].timestamp;
    const elapsed = timestamp - previous;
    if (isCrypto) return elapsed !== barSec * 1000;
    const day = Math.floor(timestamp / dayMs);
    const prior = Math.floor(previous / dayMs);
    if (day === prior) return elapsed > barSec * 1000;
    let missing = 0;
    for (let d = prior + 1; d < day; d++) {
      const weekday = new Date(d * dayMs).getUTCDay();
      if (weekday >= 1 && weekday <= 5 && ++missing >= 2) return true;
    }
    return false;
  });
  const isPartialCoverage = !isCustomFixture && dataSource === 'MARKET' &&
    (hasGap || (isCrypto
      ? receivedBars < expectedBars
      : receivedBars < expectedBars * 0.95 || actualSpanDays < lookbackDays - 5));

  let coverageNote: string;
  if (dataSource === 'SYNTHETIC') {
    coverageNote = `Deterministic synthetic demo series (${receivedBars} ${timeframe} bars spanning ${actualSpanDays} days). Not historical market data.`;
  } else if (isCustomFixture) {
    coverageNote = `Supplied candle series (${receivedBars} ${timeframe} bars spanning ${actualSpanDays} days).`;
  } else if (isPartialCoverage) {
    coverageNote = `Partial historical coverage: provider returned ${receivedBars} of ~${expectedBars} expected ${timeframe} bars (${actualSpanDays}d span vs ${lookbackDays}d requested).`;
  } else if (!isCrypto) {
    coverageNote = `Estimated trading-session coverage for ${lookbackDays} calendar days (${receivedBars} ${timeframe} bars). Exchange holidays and session completeness are unverified.`;
  } else {
    coverageNote = `Complete 24/7 historical coverage (${receivedBars} ${timeframe} bars across ${lookbackDays} days).`;
  }

  return {
    requestedLookbackDays: lookbackDays,
    actualSpanDays,
    expectedBars,
    receivedBars,
    completenessRatio,
    isPartialCoverage,
    coverageNote,
  };
}

export async function runBacktest(request: BacktestRequest): Promise<BacktestResult> {
  const rawSymbol = String(request.symbol ?? '').trim();
  if (!rawSymbol) {
    throw new BacktestValidationError(400, 'MISSING_SYMBOL', 'Please enter a symbol for the backtest.');
  }

  if (!isValidTickerFormat(rawSymbol)) {
    throw new BacktestValidationError(400, 'INVALID_SYMBOL', 'Invalid ticker format.');
  }
  const instrument = resolveInstrument({
    symbol: rawSymbol,
    assetClass: request.assetClass,
    timeframe: typeof request.timeframe === 'string' ? request.timeframe : undefined,
  });
  const symbol = instrument.displaySymbol || instrument.symbol;
  if (!isValidTickerFormat(symbol)) {
    throw new BacktestValidationError(
      400,
      'INVALID_SYMBOL',
      `Invalid ticker symbol "${rawSymbol}".`
    );
  }

  const strategy = resolveStrategy(request.strategy);
  const lookbackDays = parseFiniteParam(
    request.lookbackDays, BACKTEST_LOOKBACK_DAYS_DEFAULT, 'lookbackDays',
    'INVALID_LOOKBACK_DAYS', BACKTEST_LOOKBACK_DAYS_MIN, BACKTEST_LOOKBACK_DAYS_MAX
  );
  if (!Number.isInteger(lookbackDays)) {
    throw new BacktestValidationError(400, 'INVALID_LOOKBACK_DAYS', 'Use whole days for lookbackDays.');
  }
  const initialCapital = parseFiniteParam(
    request.initialCapital, BACKTEST_INITIAL_CAPITAL_DEFAULT, 'initialCapital',
    'INVALID_INITIAL_CAPITAL', BACKTEST_INITIAL_CAPITAL_MIN, BACKTEST_INITIAL_CAPITAL_MAX
  );
  if (Number(initialCapital.toFixed(2)) !== initialCapital) {
    throw new BacktestValidationError(400, 'INVALID_INITIAL_CAPITAL', 'Use at most two decimal places for initialCapital.');
  }
  const riskPercent = parseFiniteParam(
    request.riskPerTradePercent,
    1.0,
    'riskPerTradePercent',
    'INVALID_RISK_PERCENT',
    0,
    10,
    true
  );
  const minRR = parseFiniteParam(
    request.minRiskReward,
    2.0,
    'minRiskReward',
    'INVALID_MIN_RISK_REWARD',
    0.5,
    20
  );
  const feePercent = parseFiniteParam(
    request.feePercent,
    0,
    'feePercent',
    'INVALID_FEE_PERCENT',
    0,
    5
  );
  const slippagePercent = parseFiniteParam(
    request.slippagePercent,
    0,
    'slippagePercent',
    'INVALID_SLIPPAGE_PERCENT',
    0,
    5
  );
  let effectiveTimeframe = resolveBacktestTimeframe(request.timeframe, lookbackDays);
  const allowSynthetic = request.allowSynthetic === true;
  const isCrypto = isCryptoInstrument(instrument);
  const isCustomFixture = Array.isArray(request.candles);

  // 1. Obtain candle series with real provider provenance
  let candles: Candle[] = [];
  let dataSource: 'MARKET' | 'SYNTHETIC' = 'MARKET';
  let dataProvider: BacktestDataProvider = isCrypto ? 'coinbase-exchange' : 'yahoo-chart-api';
  let dataProviderLabel = isCrypto ? 'Coinbase Exchange' : 'Yahoo Finance Chart API';
  let exchange = isCrypto ? instrument.exchange || 'Coinbase Exchange' : instrument.exchange || 'US Equity';
  let retrievedAt = new Date().toISOString();
  let marketFetchError: string | null = null;

  if (isCustomFixture) {
    candles = normalizeCandles(request.candles!);
    dataProvider = 'custom-candles';
    dataProviderLabel = 'Supplied Historical Candles';
    exchange = instrument.exchange || (isCrypto ? 'Coinbase Exchange' : 'US Equity');
    retrievedAt = candles.length > 0 ? new Date(candles[candles.length - 1].timestamp).toISOString() : new Date().toISOString();
  } else {
    try {
      const fetched = await getHistoricalCandlesWithMeta(instrument, lookbackDays, effectiveTimeframe);
      candles = normalizeCandles(fetched.candles);
      dataProvider = fetched.provider;
      dataProviderLabel = fetched.providerLabel;
      exchange = fetched.exchange;
      retrievedAt = fetched.retrievedAt;

      // If daily bars produced fewer than 30 trading sessions on a short lookback and timeframe
      // was not explicitly locked to 1d, fall back to 1h market history before giving up.
      if (candles.length < MIN_BACKTEST_BARS && !request.timeframe && effectiveTimeframe === '1d') {
        const hourly = await getHistoricalCandlesWithMeta(instrument, lookbackDays, '1h');
        const normalizedHourly = normalizeCandles(hourly.candles);
        if (normalizedHourly.length >= MIN_BACKTEST_BARS) {
          candles = normalizedHourly;
          effectiveTimeframe = '1h';
          dataProvider = hourly.provider;
          dataProviderLabel = hourly.providerLabel;
          exchange = hourly.exchange;
          retrievedAt = hourly.retrievedAt;
        }
      }
    } catch (error) {
      marketFetchError = error instanceof Error ? error.message : 'Market history request failed.';
    }
  }

  if (candles.length < MIN_BACKTEST_BARS) {
    if (!allowSynthetic) {
      const detail = marketFetchError
        ? `Market history unavailable for ${symbol}: ${marketFetchError}`
        : `Insufficient market history for ${symbol}: received ${candles.length} bars, but at least ${MIN_BACKTEST_BARS} bars are required.`;
      throw new BacktestValidationError(
        422,
        'INSUFFICIENT_MARKET_DATA',
        `${detail} Pass allowSynthetic: true to run a deterministic synthetic demo backtest.`,
        {
          symbol,
          receivedBars: candles.length,
          requiredBars: MIN_BACKTEST_BARS,
          canUseSynthetic: true,
        }
      );
    }
    dataSource = 'SYNTHETIC';
    dataProvider = 'synthetic-demo';
    dataProviderLabel = 'Deterministic Synthetic Demo';
    exchange = 'Simulated';
    candles = generateSyntheticCandles(symbol, lookbackDays, effectiveTimeframe);
    retrievedAt = new Date(candles[candles.length - 1].timestamp).toISOString();
  }

  // 2. Run simulation over candles with diagnostic telemetry
  const vwapSeries = computeVwapSeries(candles);

  let currentCapital = initialCapital;
  let peakCapital = initialCapital;
  let maxDrawdown = 0;
  let maxDrawdownPercent = 0;

  const trades: BacktestTrade[] = [];
  const tradeEquityReturns: number[] = [];
  const equityCurve: BacktestEquityPoint[] = [
    {
      barIndex: 0,
      date: toIsoDate(candles[0].timestamp),
      equity: Number(initialCapital.toFixed(2)),
      drawdown: 0,
      drawdownPercent: 0,
    },
  ];

  const recordEquityPoint = (barIndex: number, timestamp: number) => {
    const dd = Math.max(0, peakCapital - currentCapital);
    const ddPct = peakCapital > 0 ? (dd / peakCapital) * 100 : 0;
    const point: BacktestEquityPoint = {
      barIndex,
      date: toIsoDate(timestamp),
      equity: Number(currentCapital.toFixed(2)),
      drawdown: Number(dd.toFixed(2)),
      drawdownPercent: Number(ddPct.toFixed(1)),
    };
    const lastPoint = equityCurve[equityCurve.length - 1];
    if (lastPoint && lastPoint.barIndex === barIndex) {
      equityCurve[equityCurve.length - 1] = point;
    } else {
      equityCurve.push(point);
    }
  };

  let inTrade = false;
  let activeTrade: {
    id: string;
    entryBar: number;
    entryDate: string;
    entryPrice: number;
    entryFee: number;
    equityAtEntry: number;
    stopLoss: number;
    takeProfit: number;
    quantity: number;
    direction: 'LONG' | 'SHORT';
  } | null = null;

  // Real simulation diagnostic counters
  let eligibleEntryBars = 0;
  let signalsTriggered = 0;
  let insufficientCapitalRejections = 0;
  let invalidRiskGeometryRejections = 0;

  // Strategy-specific condition counters
  let breakoutPricePassed = 0;
  let breakoutVolumePassed = 0;
  let breakoutPricePassedVolumeFailed = 0;

  let vwapTouchPassed = 0;
  let vwapReclaimPassed = 0;
  let vwapBullishCandlePassed = 0;

  let meanRevBandTouchPassed = 0;

  const maxHoldBars = 30;
  const slippageRate = slippagePercent / 100;
  const feeRate = feePercent / 100;

  for (let i = WARMUP_BARS; i < candles.length; i++) {
    const bar = candles[i];
    const prevSlice = candles.slice(i - WARMUP_BARS, i);
    const isLastBar = i === candles.length - 1;
    let closedOnThisBar = false;

    // If currently in a trade, check exit conditions first (never re-enter on the same bar).
    if (inTrade && activeTrade) {
      const holdingBars = i - activeTrade.entryBar;
      let rawExitPrice: number | null = null;
      let exitReason: BacktestTrade['exitReason'] | null = null;

      // The open is observed first. Only use stop-first ordering for ambiguous intrabar touches.
      if (bar.open <= activeTrade.stopLoss) {
        rawExitPrice = bar.open;
        exitReason = 'STOP_LOSS';
      } else if (bar.open >= activeTrade.takeProfit) {
        rawExitPrice = bar.open;
        exitReason = 'TAKE_PROFIT';
      } else if (bar.low <= activeTrade.stopLoss) {
        rawExitPrice = activeTrade.stopLoss;
        exitReason = 'STOP_LOSS';
      } else if (bar.high >= activeTrade.takeProfit) {
        rawExitPrice = activeTrade.takeProfit;
        exitReason = 'TAKE_PROFIT';
      } else if (holdingBars >= maxHoldBars) {
        rawExitPrice = bar.close;
        exitReason = 'TIMEOUT';
      } else if (isLastBar) {
        rawExitPrice = bar.close;
        exitReason = 'END_OF_DATA';
      }

      if (rawExitPrice !== null && exitReason !== null) {
        const effectiveExitPrice = Math.max(0.000001, rawExitPrice * (1 - slippageRate));
        const exitFee = effectiveExitPrice * activeTrade.quantity * feeRate;
        const totalFees = activeTrade.entryFee + exitFee;
        const grossPnl = (effectiveExitPrice - activeTrade.entryPrice) * activeTrade.quantity;
        const pnl = grossPnl - totalFees;
        const notionalAtEntry = activeTrade.entryPrice * activeTrade.quantity;
        const pnlPercent = notionalAtEntry > 0 ? pnl / notionalAtEntry : 0;
        const equityReturn =
          activeTrade.equityAtEntry > 0 ? pnl / activeTrade.equityAtEntry : 0;
        const outcome: 'Win' | 'Loss' = pnl >= 0 ? 'Win' : 'Loss';

        currentCapital += pnl;
        if (currentCapital > peakCapital) peakCapital = currentCapital;
        const dd = Math.max(0, peakCapital - currentCapital);
        const ddPct = peakCapital > 0 ? (dd / peakCapital) * 100 : 0;
        if (dd > maxDrawdown) maxDrawdown = dd;
        if (ddPct > maxDrawdownPercent) maxDrawdownPercent = ddPct;

        tradeEquityReturns.push(equityReturn);
        trades.push({
          id: activeTrade.id,
          symbol,
          entryDate: activeTrade.entryDate,
          exitDate: toIsoDate(bar.timestamp),
          direction: activeTrade.direction,
          entryPrice: roundPrice(activeTrade.entryPrice),
          exitPrice: roundPrice(effectiveExitPrice),
          quantity: activeTrade.quantity,
          fees: Number(totalFees.toFixed(2)),
          outcome,
          pnl: Number(pnl.toFixed(2)),
          pnlPercent: Number((pnlPercent * 100).toFixed(2)),
          holdingBars,
          exitReason,
        });

        inTrade = false;
        activeTrade = null;
        closedOnThisBar = true;
      }
    } else if (currentCapital > 0 && !isLastBar) {
      // Check entry signal only when flat, solvent, and not on the final bar.
      eligibleEntryBars += 1;
      const highestHigh = Math.max(...prevSlice.map((c) => c.high));
      const lowestLow = Math.min(...prevSlice.map((c) => c.low));
      const avgVolume = prevSlice.reduce((sum, c) => sum + c.volume, 0) / prevSlice.length;
      const sma20 = prevSlice.reduce((sum, c) => sum + c.close, 0) / prevSlice.length;
      const stdDev = Math.sqrt(
        prevSlice.reduce((sum, c) => sum + Math.pow(c.close - sma20, 2), 0) / prevSlice.length
      );
      const lowerBand = sma20 - 2 * stdDev;
      const vwap = vwapSeries[i];

      let triggered = false;
      let stopLoss = 0;
      let takeProfit = 0;

      if (strategy === 'BREAKOUT_MOMENTUM') {
        const priceBreakout = bar.close > highestHigh;
        const volumeOk = avgVolume <= 0 || bar.volume >= avgVolume * 1.15;
        if (priceBreakout) breakoutPricePassed += 1;
        if (volumeOk) breakoutVolumePassed += 1;
        if (priceBreakout && !volumeOk) breakoutPricePassedVolumeFailed += 1;

        if (priceBreakout && volumeOk) {
          triggered = true;
          stopLoss = lowestLow;
          const risk = bar.close - stopLoss;
          if (risk > 0) {
            takeProfit = bar.close + risk * minRR;
          } else {
            triggered = false;
            invalidRiskGeometryRejections += 1;
          }
        }
      } else if (strategy === 'VWAP_PULLBACK') {
        const touchedVwap = vwap > 0 && bar.low <= vwap;
        const reclaimedVwap = vwap > 0 && bar.close > vwap;
        const bullishBar = bar.close > bar.open;
        if (touchedVwap) vwapTouchPassed += 1;
        if (reclaimedVwap) vwapReclaimPassed += 1;
        if (bullishBar) vwapBullishCandlePassed += 1;

        if (touchedVwap && reclaimedVwap && bullishBar) {
          triggered = true;
          stopLoss = bar.low * 0.99;
          const risk = bar.close - stopLoss;
          if (risk > 0) {
            takeProfit = bar.close + risk * minRR;
          } else {
            triggered = false;
            invalidRiskGeometryRejections += 1;
          }
        }
      } else if (strategy === 'MEAN_REVERSION') {
        const belowLowerBand = bar.close <= lowerBand;
        if (belowLowerBand) {
          meanRevBandTouchPassed += 1;
          triggered = true;
          stopLoss = bar.close * 0.98;
          const risk = bar.close - stopLoss;
          takeProfit = sma20 > bar.close ? sma20 : bar.close + risk * minRR;
        }
      }

      if (triggered) {
        signalsTriggered += 1;
        if (bar.close > 0 && stopLoss > 0 && takeProfit > bar.close) {
          const effectiveEntryPrice = bar.close * (1 + slippageRate);
          const dollarRisk = (currentCapital * riskPercent) / 100;
          const riskPerShare = effectiveEntryPrice - stopLoss;
          const maxAffordableQuantity =
            currentCapital / (effectiveEntryPrice * (1 + feeRate));

          let quantity = 0;
          if (riskPerShare > 0 && maxAffordableQuantity > 0) {
            const rawQuantity = Math.min(dollarRisk / riskPerShare, maxAffordableQuantity);
            quantity = isCrypto
              ? Math.floor(rawQuantity * 10_000) / 10_000
              : Math.floor(rawQuantity);
          } else if (riskPerShare <= 0) {
            invalidRiskGeometryRejections += 1;
          }

          if (quantity > 0 && effectiveEntryPrice * quantity * (1 + feeRate) <= currentCapital + 1e-6) {
            inTrade = true;
            activeTrade = {
              id: `trade-${trades.length + 1}`,
              entryBar: i,
              entryDate: toIsoDate(bar.timestamp),
              entryPrice: effectiveEntryPrice,
              entryFee: effectiveEntryPrice * quantity * feeRate,
              equityAtEntry: currentCapital,
              stopLoss,
              takeProfit,
              quantity,
              direction: 'LONG',
            };
          } else if (riskPerShare > 0) {
            insufficientCapitalRejections += 1;
          }
        } else {
          invalidRiskGeometryRejections += 1;
        }
      }
    }

    if (closedOnThisBar || i % 5 === 0 || isLastBar) {
      recordEquityPoint(i, bar.timestamp);
    }
  }

  // 3. Build real simulation diagnostics
  const failedConditions: BacktestDiagnosticCondition[] = [];
  if (strategy === 'BREAKOUT_MOMENTUM') {
    failedConditions.push(
      {
        code: 'BREAKOUT_CLOSE_ABOVE_20BAR_HIGH',
        label: 'Close above 20-bar high',
        passedBars: breakoutPricePassed,
        failedBars: Math.max(0, eligibleEntryBars - breakoutPricePassed),
        detail: `${breakoutPricePassed} of ${eligibleEntryBars} eligible bars closed above the prior 20-bar high.`,
      },
      {
        code: 'BREAKOUT_VOLUME_CONFIRMATION',
        label: 'Volume >= 1.15x 20-bar average',
        passedBars: breakoutVolumePassed,
        failedBars: Math.max(0, eligibleEntryBars - breakoutVolumePassed),
        detail:
          breakoutPricePassedVolumeFailed > 0
            ? `${breakoutVolumePassed} of ${eligibleEntryBars} bars met volume threshold (${breakoutPricePassedVolumeFailed} breakout bar${breakoutPricePassedVolumeFailed === 1 ? '' : 's'} rejected for low volume).`
            : `${breakoutVolumePassed} of ${eligibleEntryBars} eligible bars met the 1.15x volume filter.`,
      }
    );
  } else if (strategy === 'VWAP_PULLBACK') {
    failedConditions.push(
      {
        code: 'VWAP_LOW_TOUCH',
        label: 'Bar low touches or dips below VWAP',
        passedBars: vwapTouchPassed,
        failedBars: Math.max(0, eligibleEntryBars - vwapTouchPassed),
        detail: `${vwapTouchPassed} of ${eligibleEntryBars} eligible bars pulled back to or below VWAP.`,
      },
      {
        code: 'VWAP_RECLAIM_CLOSE',
        label: 'Bar closes above VWAP',
        passedBars: vwapReclaimPassed,
        failedBars: Math.max(0, eligibleEntryBars - vwapReclaimPassed),
        detail: `${vwapReclaimPassed} of ${eligibleEntryBars} eligible bars closed above VWAP.`,
      },
      {
        code: 'VWAP_BULLISH_CANDLE',
        label: 'Bullish candle (close > open)',
        passedBars: vwapBullishCandlePassed,
        failedBars: Math.max(0, eligibleEntryBars - vwapBullishCandlePassed),
        detail: `${vwapBullishCandlePassed} of ${eligibleEntryBars} eligible bars closed above their open.`,
      }
    );
  } else if (strategy === 'MEAN_REVERSION') {
    failedConditions.push({
      code: 'MEAN_REVERSION_LOWER_BAND',
      label: 'Close at or below lower Bollinger band (SMA20 - 2σ)',
      passedBars: meanRevBandTouchPassed,
      failedBars: Math.max(0, eligibleEntryBars - meanRevBandTouchPassed),
      detail: `${meanRevBandTouchPassed} of ${eligibleEntryBars} eligible bars closed at or below the 2-sigma lower band.`,
    });
  }

  let primaryReason: BacktestDiagnostics['primaryReason'] = 'TRADES_EXECUTED';
  let summary = `Executed ${trades.length} ${trades.length === 1 ? 'trade' : 'trades'} across ${candles.length} candles (${WARMUP_BARS} warm-up bars, ${eligibleEntryBars} eligible entry bars evaluated).`;
  const suggestions: string[] = [];

  if (trades.length === 0) {
    if (eligibleEntryBars <= 0) {
      primaryReason = 'INSUFFICIENT_ELIGIBLE_BARS';
      summary = `No trades executed: ${candles.length} candles provided, leaving 0 eligible entry bars after the ${WARMUP_BARS}-bar indicator warm-up.`;
      suggestions.push('Extend the lookback period (for example, 180d or 365d) so enough bars remain after warm-up.');
    } else if (signalsTriggered > 0 && insufficientCapitalRejections > 0) {
      primaryReason = 'INSUFFICIENT_CAPITAL';
      summary = `No trades executed: ${signalsTriggered} strategy ${signalsTriggered === 1 ? 'signal triggered' : 'signals triggered'}, but ${insufficientCapitalRejections} ${insufficientCapitalRejections === 1 ? 'was' : 'were'} skipped because $${initialCapital.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} initial capital and ${riskPercent}% risk could not size at least ${isCrypto ? '0.0001 units' : '1 whole share'}.`;
      suggestions.push('Increase Initial Capital or Risk Per Trade so position sizing can afford at least one tradable unit.');
      suggestions.push('Try a lower-priced instrument or test a crypto pair that supports fractional sizing.');
    } else if (signalsTriggered > 0 && invalidRiskGeometryRejections > 0) {
      primaryReason = 'INVALID_RISK_GEOMETRY';
      summary = `No trades executed: ${signalsTriggered} strategy ${signalsTriggered === 1 ? 'signal triggered' : 'signals triggered'}, but entry/stop/target risk geometry was invalid (zero or negative stop distance).`;
      suggestions.push('Try extending the lookback period or switching strategies.');
    } else {
      primaryReason = 'STRATEGY_CONDITIONS_UNMET';
      const strategyName =
        strategy === 'BREAKOUT_MOMENTUM'
          ? 'Breakout Momentum'
          : strategy === 'VWAP_PULLBACK'
            ? 'VWAP Pullback'
            : 'Mean Reversion';
      summary = `0 trades executed across ${candles.length} candles (${WARMUP_BARS} warm-up bars, ${eligibleEntryBars} eligible entry bars evaluated). No candle met all ${strategyName} entry conditions simultaneously.`;
      if (lookbackDays < 180) {
        suggestions.push('Extend the lookback period to 180d or 365d to cover more market regimes.');
      }
      const altStrategies = BACKTEST_STRATEGIES.filter((s) => s !== strategy).map((s) =>
        s === 'BREAKOUT_MOMENTUM'
          ? 'Breakout Momentum'
          : s === 'VWAP_PULLBACK'
            ? 'VWAP Pullback'
            : 'Mean Reversion'
      );
      suggestions.push(`Try switching to ${altStrategies.join(' or ')} to test different entry triggers.`);
    }
  }

  const diagnostics: BacktestDiagnostics = {
    candleCount: candles.length,
    warmupBars: WARMUP_BARS,
    eligibleEntryBars,
    opportunitiesEvaluated: eligibleEntryBars,
    signalsTriggered,
    tradesOpened: trades.length,
    insufficientCapitalRejections,
    invalidRiskGeometryRejections,
    primaryReason,
    summary,
    failedConditions,
    suggestions,
  };

  // 4. Aggregate results (distinguish statistically undefined metrics as null vs legitimate zeros)
  const wins = trades.filter((t) => t.outcome === 'Win');
  const losses = trades.filter((t) => t.outcome === 'Loss');
  const grossProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnl, 0));
  const profitFactor =
    trades.length === 0
      ? null
      : grossLoss > 0
        ? Number((grossProfit / grossLoss).toFixed(2))
        : null;
  const netProfit = Number((currentCapital - initialCapital).toFixed(2));
  const netReturnPercent = Number(((netProfit / initialCapital) * 100).toFixed(2));
  const winRate =
    trades.length > 0 ? Number(((wins.length / trades.length) * 100).toFixed(1)) : null;

  // Sharpe and Sortino ratios computed on portfolio percentage returns per trade
  const nReturns = tradeEquityReturns.length;
  const meanReturn =
    nReturns > 0
      ? tradeEquityReturns.reduce((s, v) => s + v, 0) / nReturns
      : 0;
  const variance =
    nReturns > 1
      ? tradeEquityReturns.reduce((s, v) => s + Math.pow(v - meanReturn, 2), 0) / (nReturns - 1)
      : 0;
  const stdDev = Math.sqrt(variance);

  const spanDays = Math.max(
    1,
    (candles[candles.length - 1].timestamp - candles[0].timestamp) / (24 * 60 * 60 * 1000)
  );
  const periodsPerYearCap = isCrypto ? 365 : 252;
  const annualizedTrades = Math.min(
    periodsPerYearCap,
    Math.max(1, (nReturns / spanDays) * 365)
  );
  const annualFactor = Math.sqrt(annualizedTrades);
  const sharpeRatio =
    nReturns > 1 && stdDev > 0
      ? Number(((meanReturn / stdDev) * annualFactor).toFixed(2))
      : null;

  // Sortino downside deviation divides squared negative returns by total N (all observations)
  const downsideVariance =
    nReturns > 0
      ? tradeEquityReturns.reduce((s, v) => s + (v < 0 ? v * v : 0), 0) / nReturns
      : 0;
  const downsideStdDev = Math.sqrt(downsideVariance);
  const sortinoRatio =
    nReturns > 1 && downsideStdDev > 0
      ? Number(((meanReturn / downsideStdDev) * annualFactor).toFixed(2))
      : null;

  const averageWin = wins.length > 0 ? Number((grossProfit / wins.length).toFixed(2)) : null;
  const averageLoss = losses.length > 0 ? Number((-grossLoss / losses.length).toFixed(2)) : null;
  const averageHoldingBars =
    trades.length > 0
      ? Math.round(trades.reduce((s, t) => s + t.holdingBars, 0) / trades.length)
      : null;

  const coverage = calculateCoverage({
    candles,
    lookbackDays,
    timeframe: effectiveTimeframe,
    isCrypto,
    dataSource,
    isCustomFixture,
  });

  return {
    symbol,
    assetClass: isCrypto ? 'crypto' : 'stock',
    dataSource,
    dataClassification:
      dataSource === 'SYNTHETIC' ? 'SYNTHETIC_DEMO_DATA' : 'HISTORICAL_MARKET_DATA',
    dataProvider,
    dataProviderLabel,
    exchange,
    retrievedAt,
    timeframe: effectiveTimeframe,
    strategy,
    lookbackDays,
    candleCount: candles.length,
    firstCandleAt: new Date(candles[0].timestamp).toISOString(),
    lastCandleAt: new Date(candles[candles.length - 1].timestamp).toISOString(),
    coverage,
    diagnostics,
    initialCapital,
    endingCapital: Number(currentCapital.toFixed(2)),
    feePercent,
    slippagePercent,
    netProfit,
    netReturnPercent,
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate,
    profitFactor,
    maxDrawdown: Number(maxDrawdown.toFixed(2)),
    maxDrawdownPercent: Number(maxDrawdownPercent.toFixed(1)),
    sharpeRatio,
    sortinoRatio,
    averageWin,
    averageLoss,
    averageHoldingBars,
    equityCurve,
    trades,
  };
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Deterministic, zero-drift synthetic candle generator for explicit demo/test use only.
 */
export function generateSyntheticCandles(symbol: string, days: number, timeframe: Timeframe = '1h'): Candle[] {
  const rng = createMulberry32(hashSeed(`${symbol.toUpperCase()}:${days}`));
  const candles: Candle[] = [];
  const barMs = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400 }[timeframe] * 1000;
  const barCount = days * 86400000 / barMs;
  if (barCount < MIN_BACKTEST_BARS || barCount > 10800) {
    throw new BacktestValidationError(422, 'INVALID_DEMO_RANGE', 'Choose a demo range with 30 to 10,800 candles.');
  }
  const anchorMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  let price = symbol.includes('BTC') ? 65000 : symbol.includes('ETH') ? 3500 : 150;

  let trend = 0;
  for (let i = 0; i < barCount; i++) {
    const timestamp = anchorMs + i * barMs;
    if (i % 24 === 0) {
      trend = (rng() - 0.5) * 0.004;
    }

    const noise = (rng() - 0.5) * 0.015;
    const change = price * (trend + noise);
    const open = price;
    const close = Math.max(1, price + change);
    const high = Math.max(open, close) + rng() * price * 0.008;
    const low = Math.max(0.5, Math.min(open, close) - rng() * price * 0.008);
    const volume = Math.floor(100_000 + rng() * 500_000);

    candles.push({
      timestamp,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume,
    });

    price = close;
  }

  return candles;
}
