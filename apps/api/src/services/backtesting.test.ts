import assert from 'node:assert/strict';
import test from 'node:test';
import { backtestRunBodySchema } from '../utils/validation';
import {
  BacktestValidationError,
  computeVwapSeries,
  generateSyntheticCandles,
  normalizeTimestampMs,
  runBacktest,
} from './backtesting';
import type { MarketCandle } from '../types/market';

function makeDailyBar(dayOffset: number, open: number, high: number, low: number, close: number, volume = 100_000): MarketCandle {
  return {
    // Unix SECONDS to prove normalization prevents 1970 dates
    timestamp: Math.floor(Date.UTC(2026, 0, 1 + dayOffset) / 1000),
    open,
    high,
    low,
    close,
    volume,
  };
}

test('runBacktest runs deterministic synthetic BREAKOUT_MOMENTUM when allowSynthetic is true', async () => {
  const first = await runBacktest({
    symbol: 'NVDA',
    strategy: 'BREAKOUT_MOMENTUM',
    lookbackDays: 30,
    initialCapital: 10_000,
    riskPerTradePercent: 1.0,
    minRiskReward: 2.0,
    candles: [],
    allowSynthetic: true,
  });
  const second = await runBacktest({
    symbol: 'NVDA',
    strategy: 'BREAKOUT_MOMENTUM',
    lookbackDays: 30,
    initialCapital: 10_000,
    riskPerTradePercent: 1.0,
    minRiskReward: 2.0,
    candles: [],
    allowSynthetic: true,
  });

  assert.equal(first.symbol, 'NVDA');
  assert.equal(first.strategy, 'BREAKOUT_MOMENTUM');
  assert.equal(first.dataSource, 'SYNTHETIC');
  assert.equal(first.initialCapital, 10_000);
  assert.ok(first.candleCount >= 30);
  assert.ok(first.equityCurve.length > 0);
  assert.deepEqual(first, second, 'deterministic synthetic generator must be reproducible');
  assert.ok(first.equityCurve[0].date.startsWith('2026-'));
});

test('runBacktest rejects insufficient market candles unless allowSynthetic is explicitly true', async () => {
  const tooFewCandles = Array.from({ length: 15 }, (_, index) =>
    makeDailyBar(index, 100, 102, 99, 101)
  );

  await assert.rejects(
    () => runBacktest({ symbol: 'NVDA', candles: tooFewCandles }),
    (error: unknown) => {
      assert.ok(error instanceof BacktestValidationError);
      assert.equal(error.statusCode, 422);
      assert.equal(error.code, 'INSUFFICIENT_MARKET_DATA');
      return true;
    }
  );
});

test('runBacktest rejects invalid strategy, NaN params, and malformed symbols', async () => {
  await assert.rejects(
    () => runBacktest({ symbol: 'NVDA', strategy: 'MAGIC_BOT' as never }),
    (error: unknown) => error instanceof BacktestValidationError && error.statusCode === 400 && error.code === 'INVALID_STRATEGY'
  );

  await assert.rejects(
    () => runBacktest({ symbol: 'NVDA', lookbackDays: Number.NaN }),
    (error: unknown) => error instanceof BacktestValidationError && error.statusCode === 400 && error.code === 'INVALID_LOOKBACK_DAYS'
  );

  await assert.rejects(
    () => runBacktest({ symbol: 'NVDA', initialCapital: -500 }),
    (error: unknown) => error instanceof BacktestValidationError && error.statusCode === 400 && error.code === 'INVALID_INITIAL_CAPITAL'
  );

  await assert.rejects(
    () => runBacktest({ symbol: 'BAD SYMBOL !!!' }),
    (error: unknown) => error instanceof BacktestValidationError && error.statusCode === 400 && error.code === 'INVALID_SYMBOL'
  );
});

test('runBacktest normalizes Unix-second timestamps and fetches real market history for lookbackDays', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';

  const baseSec = Math.floor(Date.UTC(2026, 0, 1) / 1000);
  const timestamps = Array.from({ length: 45 }, (_, i) => baseSec + i * 86400);
  const closes = timestamps.map((_, i) => 100 + (i % 5));

  globalThis.fetch = (async (input: string | URL | Request) => {
    requestedUrl = String(input);
    return new Response(
      JSON.stringify({
        chart: {
          result: [
            {
              timestamp: timestamps,
              indicators: {
                quote: [
                  {
                    open: closes,
                    high: closes.map((c) => c + 2),
                    low: closes.map((c) => c - 2),
                    close: closes,
                    volume: closes.map(() => 100_000),
                  },
                ],
              },
            },
          ],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const result = await runBacktest({
      symbol: 'NVDA',
      lookbackDays: 60,
      strategy: 'BREAKOUT_MOMENTUM',
    });

    assert.equal(result.dataSource, 'MARKET');
    assert.equal(result.candleCount, 45);
    assert.match(requestedUrl, /interval=1d/);
    const urlObj = new URL(requestedUrl);
    const period1 = Number(urlObj.searchParams.get('period1'));
    const period2 = Number(urlObj.searchParams.get('period2'));
    assert.equal(Math.round((period2 - period1) / 86400), 60);
    assert.equal(result.equityCurve[0].date, '2026-01-01');
    assert.equal(result.equityCurve[result.equityCurve.length - 1].date, '2026-02-14');
    assert.equal(normalizeTimestampMs(baseSec), baseSec * 1000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runBacktest models gap-down stops at bar.open, prevents same-bar re-entry, and closes open trade at END_OF_DATA', async () => {
  // 20 warm-up bars oscillating tightly between 98 and 102
  const candles: MarketCandle[] = Array.from({ length: 20 }, (_, i) =>
    makeDailyBar(i, 100, 102, 98, 100, 100_000)
  );
  // Bar 20: breakout above 102 with high volume -> entry at 105, stop=98, risk=7, tp=119
  candles.push(makeDailyBar(20, 101, 106, 101, 105, 200_000));
  // Bar 21: gaps down below stop=98 at open=90, then rallies above 110 (would also satisfy breakout if same-bar re-entry were allowed!)
  candles.push(makeDailyBar(21, 90, 112, 89, 111, 500_000));
  // Bars 22..28: flat range 100..103
  for (let i = 22; i <= 28; i++) {
    candles.push(makeDailyBar(i, 100, 103, 99, 101, 100_000));
  }
  // Bar 29: new breakout -> enters at 115, stop=89
  candles.push(makeDailyBar(29, 104, 116, 104, 115, 400_000));
  // Bar 30 (final bar): closes at 118 without hitting stop or TP -> must close as END_OF_DATA
  candles.push(makeDailyBar(30, 115, 119, 114, 118, 100_000));

  const result = await runBacktest({
    symbol: 'AAPL',
    strategy: 'BREAKOUT_MOMENTUM',
    initialCapital: 10_000,
    riskPerTradePercent: 1.0,
    minRiskReward: 2.0,
    candles,
  });

  assert.equal(result.dataSource, 'MARKET');
  assert.equal(result.trades.length, 2, 'must not re-enter on bar 21 after stopping out');

  // Trade 1: gapped down to 90 (below stop 98), filled at bar.open = 90
  const t1 = result.trades[0];
  assert.equal(t1.entryDate, '2026-01-21');
  assert.equal(t1.exitDate, '2026-01-22');
  assert.equal(t1.entryPrice, 105);
  assert.equal(t1.exitPrice, 90);
  assert.equal(t1.exitReason, 'STOP_LOSS');
  assert.equal(t1.outcome, 'Loss');

  // Trade 2: closed on final bar as END_OF_DATA
  const t2 = result.trades[1];
  assert.equal(t2.entryDate, '2026-01-30');
  assert.equal(t2.exitDate, '2026-01-31');
  assert.equal(t2.exitReason, 'END_OF_DATA');
  assert.equal(t2.exitPrice, 118);
  assert.equal(t2.outcome, 'Win');
});

test('runBacktest uses real volume-weighted VWAP for VWAP_PULLBACK rather than SMA20', async () => {
  // 20 warm-up bars: 19 low-volume bars at ~100, and 1 huge-volume bar at ~120.
  // SMA20 ~= 101, while rolling VWAP ~= 118.4!
  const candles: MarketCandle[] = [];
  for (let i = 0; i < 19; i++) {
    candles.push(makeDailyBar(i, 100, 101, 99, 100, 10_000));
  }
  candles.push(makeDailyBar(19, 119, 121, 119, 120, 2_000_000));

  // Bar 20: dips to 116 (below VWAP ~118.4, far ABOVE SMA20 ~101) and closes bullish at 119.5
  candles.push(makeDailyBar(20, 117, 120, 116, 119.5, 200_000));

  // Remaining bars reach TP cleanly
  for (let i = 21; i < 32; i++) {
    candles.push(makeDailyBar(i, 120, 132, 119, 131, 100_000));
  }

  const vwaps = computeVwapSeries(candles);
  assert.ok(vwaps[20] > 117, `expected rolling VWAP > 117, got ${vwaps[20]}`);

  const result = await runBacktest({
    symbol: 'MSFT',
    strategy: 'VWAP_PULLBACK',
    initialCapital: 10_000,
    riskPerTradePercent: 1.0,
    minRiskReward: 2.0,
    candles,
  });

  assert.ok(result.trades.length >= 1, 'should trigger VWAP pullback on bar 20 where low <= VWAP < close');
  assert.equal(result.trades[0].entryDate, '2026-01-21');
  assert.equal(result.trades[0].exitReason, 'TAKE_PROFIT');
});

test('runBacktest caps position size to available capital and applies fees/slippage accurately', async () => {
  // High-priced stock ($500) with $400 initial capital -> cannot afford 1 whole share -> 0 trades!
  const highPriceCandles: MarketCandle[] = Array.from({ length: 20 }, (_, i) =>
    makeDailyBar(i, 500, 502, 498, 500, 100_000)
  );
  highPriceCandles.push(makeDailyBar(20, 501, 506, 501, 505, 250_000));
  for (let i = 21; i < 31; i++) {
    highPriceCandles.push(makeDailyBar(i, 505, 525, 504, 520, 100_000));
  }

  const unaffordable = await runBacktest({
    symbol: 'BRK-B',
    strategy: 'BREAKOUT_MOMENTUM',
    initialCapital: 400,
    candles: highPriceCandles,
  });
  assert.equal(unaffordable.totalTrades, 0, 'stock backtest must not buy unaffordable shares');
  assert.equal(unaffordable.endingCapital, 400);

  // Affordable trade comparing 0 costs vs 0.1% fee + 0.1% slippage
  const noCost = await runBacktest({
    symbol: 'BRK-B',
    strategy: 'BREAKOUT_MOMENTUM',
    initialCapital: 10_000,
    feePercent: 0,
    slippagePercent: 0,
    candles: highPriceCandles,
  });
  const withCost = await runBacktest({
    symbol: 'BRK-B',
    strategy: 'BREAKOUT_MOMENTUM',
    initialCapital: 10_000,
    feePercent: 0.1,
    slippagePercent: 0.1,
    candles: highPriceCandles,
  });

  assert.equal(noCost.totalTrades, 1);
  assert.equal(withCost.totalTrades, 1);
  assert.ok(withCost.trades[0].fees > 0);
  assert.ok(withCost.netProfit < noCost.netProfit, 'fees and slippage must reduce net profit');
});

test('runBacktest calculates Sortino downside deviation over total N observations and accurate drawdown', async () => {
  // Construct 3 deterministic trades: +win, -loss, +win
  const candles: MarketCandle[] = Array.from({ length: 20 }, (_, i) =>
    makeDailyBar(i, 100, 102, 98, 100, 100_000)
  );
  // Trade 1 (bar 20 -> bar 21): entry 105, stop 98, tp 119 -> hits TP (+14/sh)
  candles.push(makeDailyBar(20, 101, 106, 101, 105, 200_000));
  candles.push(makeDailyBar(21, 106, 120, 105, 118, 100_000));
  // Cooldown/reset bars 22..41 in 100..102 range
  for (let i = 22; i < 42; i++) {
    candles.push(makeDailyBar(i, 100, 102, 98, 100, 100_000));
  }
  // Trade 2 (bar 42 -> bar 43): entry 105, stop 98 -> hits SL (-7/sh)
  candles.push(makeDailyBar(42, 101, 106, 101, 105, 200_000));
  candles.push(makeDailyBar(43, 104, 104, 97, 98, 100_000));
  // Cooldown/reset bars 44..63 in 100..102 range
  for (let i = 44; i < 64; i++) {
    candles.push(makeDailyBar(i, 100, 102, 98, 100, 100_000));
  }
  // Trade 3 (bar 64 -> bar 65): entry 105, stop 98, tp 119 -> hits TP (+14/sh)
  candles.push(makeDailyBar(64, 101, 106, 101, 105, 200_000));
  candles.push(makeDailyBar(65, 106, 120, 105, 118, 100_000));

  const result = await runBacktest({
    symbol: 'NVDA',
    strategy: 'BREAKOUT_MOMENTUM',
    initialCapital: 10_000,
    riskPerTradePercent: 1.0,
    minRiskReward: 2.0,
    candles,
  });

  assert.equal(result.totalTrades, 3);
  assert.equal(result.wins, 2);
  assert.equal(result.losses, 1);

  // Manually verify Sortino divides squared negative returns by N=3 (not 1)
  const r1 = result.trades[0].pnl / 10_000;
  const eq1 = 10_000 + result.trades[0].pnl;
  const r2 = result.trades[1].pnl / eq1;
  const eq2 = eq1 + result.trades[1].pnl;
  const r3 = result.trades[2].pnl / eq2;
  const returns = [r1, r2, r3];
  const mean = (r1 + r2 + r3) / 3;
  const downsideDevAllN = Math.sqrt((r2 * r2) / 3);
  const spanDays = 65;
  const annualFactor = Math.sqrt(Math.min(252, Math.max(1, (3 / spanDays) * 365)));
  const expectedSortino = Number(((mean / downsideDevAllN) * annualFactor).toFixed(2));

  assert.equal(result.sortinoRatio, expectedSortino);
  assert.equal(result.maxDrawdown, Number(Math.abs(result.trades[1].pnl).toFixed(2)));
  assert.ok(result.sharpeRatio !== null && result.sharpeRatio > 0);
});

test('runBacktest supports VWAP_PULLBACK and MEAN_REVERSION with explicit allowSynthetic', async () => {
  const vwapResult = await runBacktest({
    symbol: 'AAPL',
    strategy: 'VWAP_PULLBACK',
    lookbackDays: 30,
    candles: [],
    allowSynthetic: true,
  });

  assert.equal(vwapResult.strategy, 'VWAP_PULLBACK');
  assert.equal(vwapResult.dataSource, 'SYNTHETIC');
  assert.ok(vwapResult.equityCurve.length > 0);

  const meanRevResult = await runBacktest({
    symbol: 'BTC/USD',
    strategy: 'MEAN_REVERSION',
    lookbackDays: 30,
    candles: [],
    allowSynthetic: true,
  });

  assert.equal(meanRevResult.strategy, 'MEAN_REVERSION');
  assert.equal(meanRevResult.dataSource, 'SYNTHETIC');
  assert.ok(meanRevResult.equityCurve.length > 0);
  assert.ok(generateSyntheticCandles('BTC/USD', 30).length >= 30);
});

test('a gap above the target fills at the open before any later stop touch', async () => {
  const candles = Array.from({ length: 31 }, (_, i) => makeDailyBar(i, 100, 102, 98, 100));
  candles[20] = makeDailyBar(20, 101, 106, 101, 105, 200_000);
  candles[21] = makeDailyBar(21, 122, 123, 90, 101);
  const result = await runBacktest({ symbol: 'NVDA', candles, minRiskReward: 2 });
  assert.equal(result.trades[0].exitReason, 'TAKE_PROFIT');
  assert.equal(result.trades[0].exitPrice, 122);
  assert.ok(result.trades[0].pnl > 0);
});

test('crypto history loads all 30 days of 5m candles and rejects incomplete pages', async (t) => {
  let calls = 0;
  let failure: 'none' | 'empty' | 'error' = 'none';
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const params = new URL(input).searchParams;
    const start = Date.parse(params.get('start')!) / 1000;
    const end = Date.parse(params.get('end')!) / 1000;
    calls++;
    if (calls === 2 && failure === 'error') return new Response('', { status: 503 });
    if (calls === 2 && failure === 'empty') return Response.json([]);
    return Response.json(Array.from({ length: (end - start) / 300 }, (_, i) =>
      [start + 300 * i, 98, 102, 100, 101, 200]));
  });
  const request = { symbol: 'BTC/USD', timeframe: '5m', lookbackDays: 30 };
  const result = await runBacktest(request);
  assert.equal(calls, 29);
  assert.equal(result.candleCount, 8640);
  assert.equal(Date.parse(result.lastCandleAt) - Date.parse(result.firstCandleAt), 8639 * 300000);
  for (failure of ['empty', 'error'] as const) {
    calls = 0;
    await assert.rejects(runBacktest(request), /Incomplete Coinbase history|503/);
  }
  calls = 0;
  await assert.rejects(runBacktest({ ...request, lookbackDays: 365 }), /shorter lookback/);
  assert.equal(calls, 0);
});

test('demo timestamps and count match the advertised timeframe', async () => {
  const demo = await runBacktest({ symbol: 'NVDA', candles: [], allowSynthetic: true, lookbackDays: 60 });
  assert.equal(demo.timeframe, '1d');
  assert.equal(demo.candleCount, 60);
  assert.equal(Date.parse(demo.lastCandleAt) - Date.parse(demo.firstCandleAt), 59 * 86400000);
});

test('TASK-PRE-04: configurable initialCapital scales sizing, P&L, equity curve, and rejects invalid boundaries', async () => {
  const candles: MarketCandle[] = Array.from({ length: 20 }, (_, i) =>
    makeDailyBar(i, 100, 102, 98, 100, 100_000)
  );
  candles.push(makeDailyBar(20, 101, 106, 101, 105, 200_000)); // entry 105, stop 98, risk 7, tp 119
  for (let i = 21; i < 31; i++) {
    candles.push(makeDailyBar(i, 106, 120, 105, 118, 100_000)); // hits TP 119 (+14/sh)
  }

  for (const capital of [500, 1_000, 10_000, 25_000, 100_000, 1_250.75, 100, 100_000_000]) {
    const res = await runBacktest({
      symbol: 'NVDA',
      strategy: 'BREAKOUT_MOMENTUM',
      initialCapital: capital,
      riskPerTradePercent: 1.0,
      minRiskReward: 2.0,
      candles,
    });
    assert.equal(res.initialCapital, capital);
    assert.equal(res.equityCurve[0].equity, Number(capital.toFixed(2)));
    const expectedQty = Math.floor(Math.min((capital * 0.01) / 7, capital / 105));
    if (expectedQty > 0) {
      assert.equal(res.totalTrades, 1);
      assert.equal(res.trades[0].quantity, expectedQty);
      assert.equal(res.endingCapital, Number((capital + expectedQty * 14).toFixed(2)));
    } else {
      assert.equal(res.totalTrades, 0);
      assert.equal(res.diagnostics.primaryReason, 'INSUFFICIENT_CAPITAL');
      assert.equal(res.diagnostics.insufficientCapitalRejections, 1);
    }
  }

  // Omitted initialCapital defaults to $10,000
  const defaultRes = await runBacktest({ symbol: 'NVDA', strategy: 'BREAKOUT_MOMENTUM', candles });
  assert.equal(defaultRes.initialCapital, 10_000);

  // Invalid values rejected cleanly with 400 INVALID_INITIAL_CAPITAL
  for (const bad of [0, -1, 99.99, 100_000_001, Number.NaN, Number.POSITIVE_INFINITY, 'abc' as unknown as number]) {
    await assert.rejects(
      () => runBacktest({ symbol: 'NVDA', initialCapital: bad, candles }),
      (error: unknown) =>
        error instanceof BacktestValidationError &&
        error.statusCode === 400 &&
        error.code === 'INVALID_INITIAL_CAPITAL'
    );
  }
});

test('TASK-PRE-05 & PRE-07: supports 30/60/90/180/365d & custom lookbacks, Coinbase pagination, Yahoo exchange & partial coverage', async (t) => {
  // 1. Coinbase 365d daily uses 2 bounded pages (300 + 65) and attributes Coinbase Exchange
  let coinbasePages = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('api.exchange.coinbase.com')) {
      coinbasePages += 1;
      const params = new URL(url).searchParams;
      const start = Date.parse(params.get('start')!) / 1000;
      const end = Date.parse(params.get('end')!) / 1000;
      const gran = Number(params.get('granularity'));
      const count = Math.round((end - start) / gran);
      return Response.json(
        Array.from({ length: count }, (_, i) => [start + i * gran, 60000, 62000, 61000, 61500, 500])
      );
    }
    if (url.includes('query1.finance.yahoo.com')) {
      const parsed = new URL(url);
      const p1 = Number(parsed.searchParams.get('period1'));
      const p2 = Number(parsed.searchParams.get('period2'));
      const days = Math.round((p2 - p1) / 86400);
      // Simulate realistic US stock trading sessions (~42 bars for 60d; intentionally partial 45 bars for 365d)
      const bars = days >= 300 ? 45 : Math.max(32, Math.round(days * (252 / 365)));
      const timestamps = Array.from({ length: bars }, (_, i) => p1 + i * Math.floor((days * 86400) / Math.max(bars, 1)));
      // Inject a duplicate timestamp to verify deduplication
      timestamps.push(timestamps[timestamps.length - 1]);
      return Response.json({
        chart: {
          result: [
            {
              meta: { exchangeName: 'NMS' },
              timestamp: timestamps,
              indicators: {
                quote: [
                  {
                    open: timestamps.map(() => 125),
                    high: timestamps.map(() => 128),
                    low: timestamps.map(() => 123),
                    close: timestamps.map(() => 126),
                    volume: timestamps.map(() => 1_000_000),
                  },
                ],
              },
            },
          ],
        },
      });
    }
    return new Response('unexpected', { status: 404 });
  });

  const btc365 = await runBacktest({ symbol: 'BTC/USD', lookbackDays: 365 });
  assert.equal(coinbasePages, 2, '365d daily Coinbase history should take exactly 2 bounded pages');
  assert.equal(btc365.timeframe, '1d');
  assert.equal(btc365.candleCount, 365);
  assert.equal(btc365.dataProvider, 'coinbase-exchange');
  assert.equal(btc365.dataProviderLabel, 'Coinbase Exchange');
  assert.equal(btc365.exchange, 'Coinbase Exchange');
  assert.equal(btc365.coverage.isPartialCoverage, false);

  coinbasePages = 0;
  const btc180 = await runBacktest({ symbol: 'BTC/USD', lookbackDays: 180 });
  assert.equal(coinbasePages, 1);
  assert.equal(btc180.candleCount, 180);

  // Stock 60d with ~41 trading sessions is NOT falsely flagged as partial (weekends/holidays)
  const nvda60 = await runBacktest({ symbol: 'NVDA', lookbackDays: 60 });
  assert.equal(nvda60.dataProvider, 'yahoo-chart-api');
  assert.equal(nvda60.dataProviderLabel, 'Yahoo Finance Chart API');
  assert.equal(nvda60.exchange, 'NASDAQ');
  assert.equal(nvda60.coverage.isPartialCoverage, false);
  assert.match(nvda60.coverage.coverageNote, /Estimated trading-session/i);

  // Stock 365d returning only 45 bars IS explicitly flagged as partial coverage
  const nvda365Partial = await runBacktest({ symbol: 'NVDA', lookbackDays: 365 });
  assert.equal(nvda365Partial.candleCount, 45, 'duplicate timestamp should be deduplicated');
  assert.equal(nvda365Partial.coverage.isPartialCoverage, true);
  assert.match(nvda365Partial.coverage.coverageNote, /Partial historical coverage/i);

  // Custom lookback within 7..365 works
  const nvda120 = await runBacktest({ symbol: 'NVDA', lookbackDays: 120 });
  assert.equal(nvda120.lookbackDays, 120);
  assert.equal(nvda120.timeframe, '1d');
});

test('TASK-PRE-05: Yahoo provider error fails explicitly without silent synthetic substitution', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('rate limited', { status: 429 }));
  await assert.rejects(
    () => runBacktest({ symbol: 'NVDA', lookbackDays: 180 }),
    (error: unknown) =>
      error instanceof BacktestValidationError &&
      error.statusCode === 422 &&
      error.code === 'INSUFFICIENT_MARKET_DATA' &&
      /429/.test(error.message)
  );
});

test('TASK-PRE-06: explains zero-trade backtests accurately for all three strategies', async () => {
  // 42 flat bars in [99..101] with uniform volume -> 20 warm-up, 21 eligible entry bars, 0 signals for BREAKOUT_MOMENTUM and MEAN_REVERSION
  const flat42 = Array.from({ length: 42 }, (_, i) =>
    makeDailyBar(i, 100, 101, 99, 100, 100_000)
  );

  const breakout = await runBacktest({ symbol: 'NVDA', strategy: 'BREAKOUT_MOMENTUM', lookbackDays: 60, candles: flat42 });
  assert.equal(breakout.totalTrades, 0);
  assert.equal(breakout.diagnostics.candleCount, 42);
  assert.equal(breakout.diagnostics.warmupBars, 20);
  assert.equal(breakout.diagnostics.eligibleEntryBars, 21);
  assert.equal(breakout.diagnostics.primaryReason, 'STRATEGY_CONDITIONS_UNMET');
  assert.equal(breakout.diagnostics.failedConditions[0].passedBars, 0);
  assert.equal(breakout.diagnostics.failedConditions[0].failedBars, 21);
  assert.ok(breakout.diagnostics.suggestions.length > 0);

  // Bearish candles with close <= open -> 0 VWAP pullback triggers
  const bearish42 = Array.from({ length: 42 }, (_, i) =>
    makeDailyBar(i, 101, 101.5, 99.5, 100, 100_000)
  );
  const vwap = await runBacktest({ symbol: 'NVDA', strategy: 'VWAP_PULLBACK', lookbackDays: 60, candles: bearish42 });
  assert.equal(vwap.totalTrades, 0);
  assert.equal(vwap.diagnostics.eligibleEntryBars, 21);
  assert.equal(vwap.diagnostics.primaryReason, 'STRATEGY_CONDITIONS_UNMET');
  assert.equal(vwap.diagnostics.failedConditions.find((c) => c.code === 'VWAP_BULLISH_CANDLE')?.passedBars, 0);

  // Gentle linear uptrend with tight volatility -> close never drops below SMA20 - 2*stdDev
  const uptrend42 = Array.from({ length: 42 }, (_, i) =>
    makeDailyBar(i, 100 + i, 101 + i, 99.5 + i, 100.5 + i, 100_000)
  );
  const meanRev = await runBacktest({ symbol: 'NVDA', strategy: 'MEAN_REVERSION', lookbackDays: 60, candles: uptrend42 });
  assert.equal(meanRev.totalTrades, 0);
  assert.equal(meanRev.diagnostics.eligibleEntryBars, 21);
  assert.equal(meanRev.diagnostics.primaryReason, 'STRATEGY_CONDITIONS_UNMET');
  assert.equal(meanRev.diagnostics.failedConditions[0].code, 'MEAN_REVERSION_LOWER_BAND');
  assert.equal(meanRev.diagnostics.failedConditions[0].passedBars, 0);
});

test('TASK-PRE-07 & PRE-08: NVDA Mean Reversion reference scenario (39 shares, -$97.91, $9,902.09) and undefined vs zero metrics', async () => {
  // 20 warm-up bars around $130 (tight stdDev), then bar 20 closes at $125.53 (<= lowerBand)
  // Stop = 125.53 * 0.98 = 123.0194 -> risk/sh = 2.5106 -> $100 / 2.5106 = 39 shares!
  // Bar 21 hits stop at 123.0194 (displayed 123.02) -> P&L = -97.9134 -> -$97.91 -> ending $9,902.09!
  const candles: MarketCandle[] = Array.from({ length: 20 }, (_, i) =>
    makeDailyBar(i, 130, 130.5, 129.5, 130 + (i % 2 === 0 ? 0.2 : -0.2), 100_000)
  );
  candles.push(makeDailyBar(20, 129, 129.2, 125.4, 125.53, 150_000));
  candles.push(makeDailyBar(21, 125.0, 125.5, 122.5, 123.0, 150_000));
  for (let i = 22; i < 35; i++) {
    candles.push(makeDailyBar(i, 129.5, 130.5, 129.0, 130.0, 100_000));
  }

  const nvdaLoss = await runBacktest({
    symbol: 'NVDA',
    strategy: 'MEAN_REVERSION',
    initialCapital: 10_000,
    riskPerTradePercent: 1.0,
    candles,
  });

  assert.equal(nvdaLoss.totalTrades, 1);
  assert.equal(nvdaLoss.trades[0].quantity, 39);
  assert.equal(nvdaLoss.trades[0].entryPrice, 125.53);
  assert.equal(nvdaLoss.trades[0].exitPrice, 123.02);
  assert.equal(nvdaLoss.trades[0].pnl, -97.91);
  assert.equal(nvdaLoss.endingCapital, 9_902.09);
  assert.equal(nvdaLoss.netProfit, -97.91);
  // Single losing trade: legitimate zeros vs undefined ratios
  assert.equal(nvdaLoss.winRate, 0);
  assert.equal(nvdaLoss.profitFactor, 0);
  assert.equal(nvdaLoss.averageWin, null);
  assert.equal(nvdaLoss.averageLoss, -97.91);
  assert.equal(nvdaLoss.sharpeRatio, null);
  assert.equal(nvdaLoss.sortinoRatio, null);

  // Zero trades -> all trade-derived ratios undefined (null), drawdown is legitimate 0
  const zeroTrades = await runBacktest({
    symbol: 'NVDA',
    strategy: 'BREAKOUT_MOMENTUM',
    candles: Array.from({ length: 35 }, (_, i) => makeDailyBar(i, 100, 101, 99, 100, 100_000)),
  });
  assert.equal(zeroTrades.winRate, null);
  assert.equal(zeroTrades.profitFactor, null);
  assert.equal(zeroTrades.sharpeRatio, null);
  assert.equal(zeroTrades.sortinoRatio, null);
  assert.equal(zeroTrades.averageWin, null);
  assert.equal(zeroTrades.averageLoss, null);
  assert.equal(zeroTrades.averageHoldingBars, null);
  assert.equal(zeroTrades.maxDrawdown, 0);

  // Multiple winning trades with 0 losses -> profitFactor and sortinoRatio are null (no downside deviation)
  const twoWins: MarketCandle[] = Array.from({ length: 20 }, (_, i) =>
    makeDailyBar(i, 100, 102, 98, 100, 100_000)
  );
  twoWins.push(makeDailyBar(20, 101, 106, 101, 105, 200_000));
  twoWins.push(makeDailyBar(21, 106, 120, 105, 118, 100_000));
  for (let i = 22; i < 42; i++) {
    twoWins.push(makeDailyBar(i, 100, 102, 98, 100, 100_000));
  }
  twoWins.push(makeDailyBar(42, 101, 106, 101, 105, 200_000));
  twoWins.push(makeDailyBar(43, 106, 120, 105, 118, 100_000));

  const allWins = await runBacktest({
    symbol: 'NVDA',
    strategy: 'BREAKOUT_MOMENTUM',
    initialCapital: 10_000,
    candles: twoWins,
  });
  assert.equal(allWins.totalTrades, 2);
  assert.equal(allWins.wins, 2);
  assert.equal(allWins.losses, 0);
  assert.equal(allWins.winRate, 100);
  assert.equal(allWins.profitFactor, null);
  assert.equal(allWins.sortinoRatio, null);
  assert.equal(allWins.averageLoss, null);
});

test('API and service reject fractional days and sub-cent capital before fetching', async () => {
  for (const input of [{ lookbackDays: 60.4 }, { initialCapital: 1000.123 }]) {
    const request = { symbol: 'NVDA', ...input };
    assert.equal(backtestRunBodySchema.safeParse(request).success, false);
    await assert.rejects(runBacktest(request), /whole days|decimal places/);
  }
  assert.ok(backtestRunBodySchema.safeParse({ symbol: 'NVDA', initialCapital: 100.01, lookbackDays: 7 }).success);
});

test('missing seven weekdays inside a 60-day history flags partial coverage', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const start = Number(new URL(String(input)).searchParams.get('period1'));
    const timestamp = Array.from({ length: 60 }, (_, i) => start + 86400 * i)
      .filter(sec => ![0, 6].includes(new Date(sec * 1000).getUTCDay()))
      .filter((_, i) => i < 12 || i > 18);
    const q = (value: number) => timestamp.map(() => value);
    const quote = [{ open: q(10), close: q(11), low: q(9), high: q(12), volume: q(300) }];
    return Response.json({ chart: { result: [{ timestamp, indicators: { quote } }] } });
  });
  const result = await runBacktest({ symbol: 'NVDA', lookbackDays: 60 });
  assert.ok(result.coverage.isPartialCoverage);
  assert.match(result.coverage.coverageNote, /Partial historical coverage/);
});
