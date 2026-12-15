import type { MarketCandle as Candle, Timeframe } from '../types/market';
import { isCryptoInstrument, isValidTickerFormat, resolveInstrument } from '../utils/symbols';
import { getHistoricalCandles } from './marketSnapshot';

export const BACKTEST_STRATEGIES = [
  'BREAKOUT_MOMENTUM',
  'VWAP_PULLBACK',
  'MEAN_REVERSION',
] as const;

export type BacktestStrategy = (typeof BACKTEST_STRATEGIES)[number];

const ALLOWED_TIMEFRAMES = new Set<Timeframe>(['1m', '5m', '15m', '1h', '1d']);
const MIN_BACKTEST_BARS = 30;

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

export type BacktestResult = {
  symbol: string;
  dataSource: 'MARKET' | 'SYNTHETIC';
  timeframe: Timeframe;
  strategy: BacktestStrategy;
  lookbackDays: number;
  candleCount: number;
  firstCandleAt: string;
  lastCandleAt: string;
  initialCapital: number;
  endingCapital: number;
  feePercent: number;
  slippagePercent: number;
  netProfit: number;
  netReturnPercent: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  sharpeRatio: number;
  sortinoRatio: number;
  averageWin: number;
  averageLoss: number;
  averageHoldingBars: number;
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

function resolveTimeframe(raw: unknown, lookbackDays: number): Timeframe {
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

function normalizeCandles(rawCandles: Candle[]): Candle[] {
  return rawCandles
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
        Number.isFinite(c.close) &&
        c.close > 0 &&
        Number.isFinite(c.volume) &&
        c.volume >= 0
    )
    .map((c) => ({
      ...c,
      timestamp: normalizeTimestampMs(c.timestamp),
    }))
    .sort((a, b) => a.timestamp - b.timestamp);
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
  const lookbackDays = Math.round(
    parseFiniteParam(request.lookbackDays, 60, 'lookbackDays', 'INVALID_LOOKBACK_DAYS', 7, 365)
  );
  const initialCapital = parseFiniteParam(
    request.initialCapital,
    10_000,
    'initialCapital',
    'INVALID_INITIAL_CAPITAL',
    100,
    100_000_000
  );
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
  let effectiveTimeframe = resolveTimeframe(request.timeframe, lookbackDays);
  const allowSynthetic = request.allowSynthetic === true;

  // 1. Obtain candle series
  let candles: Candle[] = [];
  let dataSource: 'MARKET' | 'SYNTHETIC' = 'MARKET';
  let marketFetchError: string | null = null;

  if (Array.isArray(request.candles)) {
    candles = normalizeCandles(request.candles);
  } else {
    try {
      const fetched = await getHistoricalCandles(instrument, lookbackDays, effectiveTimeframe);
      candles = normalizeCandles(fetched);

      // If daily bars produced fewer than 30 trading sessions on a short lookback and timeframe
      // was not explicitly locked to 1d, fall back to 1h market history before giving up.
      if (candles.length < MIN_BACKTEST_BARS && !request.timeframe && effectiveTimeframe === '1d') {
        const hourly = normalizeCandles(await getHistoricalCandles(instrument, lookbackDays, '1h'));
        if (hourly.length >= MIN_BACKTEST_BARS) {
          candles = hourly;
          effectiveTimeframe = '1h';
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
    candles = generateSyntheticCandles(symbol, lookbackDays, effectiveTimeframe);
  }

  // 2. Run simulation over candles
  const isCrypto = isCryptoInstrument(instrument);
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

  const maxHoldBars = 30;
  const slippageRate = slippagePercent / 100;
  const feeRate = feePercent / 100;

  for (let i = 20; i < candles.length; i++) {
    const bar = candles[i];
    const prevSlice = candles.slice(i - 20, i);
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
        const volumeOk = avgVolume <= 0 || bar.volume >= avgVolume * 1.15;
        if (bar.close > highestHigh && volumeOk) {
          triggered = true;
          stopLoss = lowestLow;
          const risk = bar.close - stopLoss;
          if (risk > 0) {
            takeProfit = bar.close + risk * minRR;
          } else {
            triggered = false;
          }
        }
      } else if (strategy === 'VWAP_PULLBACK') {
        if (vwap > 0 && bar.low <= vwap && bar.close > vwap && bar.close > bar.open) {
          triggered = true;
          stopLoss = bar.low * 0.99;
          const risk = bar.close - stopLoss;
          if (risk > 0) {
            takeProfit = bar.close + risk * minRR;
          } else {
            triggered = false;
          }
        }
      } else if (strategy === 'MEAN_REVERSION') {
        if (bar.close <= lowerBand) {
          triggered = true;
          stopLoss = bar.close * 0.98;
          const risk = bar.close - stopLoss;
          takeProfit = sma20 > bar.close ? sma20 : bar.close + risk * minRR;
        }
      }

      if (triggered && bar.close > 0 && stopLoss > 0 && takeProfit > bar.close) {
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
        }
      }
    }

    if (closedOnThisBar || i % 5 === 0 || isLastBar) {
      recordEquityPoint(i, bar.timestamp);
    }
  }

  // 3. Aggregate results
  const wins = trades.filter((t) => t.outcome === 'Win');
  const losses = trades.filter((t) => t.outcome === 'Loss');
  const grossProfit = wins.reduce((sum, t) => sum + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnl, 0));
  const profitFactor =
    grossLoss > 0
      ? Number((grossProfit / grossLoss).toFixed(2))
      : grossProfit > 0
        ? 99.9
        : 0;
  const netProfit = Number((currentCapital - initialCapital).toFixed(2));
  const netReturnPercent = Number(((netProfit / initialCapital) * 100).toFixed(2));
  const winRate =
    trades.length > 0 ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0;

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
      : 0;

  // Sortino downside deviation divides squared negative returns by total N (all observations)
  const downsideVariance =
    nReturns > 0
      ? tradeEquityReturns.reduce((s, v) => s + (v < 0 ? v * v : 0), 0) / nReturns
      : 0;
  const downsideStdDev = Math.sqrt(downsideVariance);
  const sortinoRatio =
    nReturns > 1 && downsideStdDev > 0
      ? Number(((meanReturn / downsideStdDev) * annualFactor).toFixed(2))
      : 0;

  const averageWin = wins.length > 0 ? Number((grossProfit / wins.length).toFixed(2)) : 0;
  const averageLoss = losses.length > 0 ? Number((-grossLoss / losses.length).toFixed(2)) : 0;
  const averageHoldingBars =
    trades.length > 0
      ? Math.round(trades.reduce((s, t) => s + t.holdingBars, 0) / trades.length)
      : 0;

  return {
    symbol,
    dataSource,
    timeframe: effectiveTimeframe,
    strategy,
    lookbackDays,
    candleCount: candles.length,
    firstCandleAt: new Date(candles[0].timestamp).toISOString(),
    lastCandleAt: new Date(candles[candles.length - 1].timestamp).toISOString(),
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
