import React, { useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BarChart2,
  Database,
  Info,
  Minus,
  Play,
  RotateCcw,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { API_BASE_URL } from '../constants';
import { AssetClass, BacktestResult, BacktestStrategy } from '../types';
import { apiFetch, apiHeaders, parseJsonSafe, UnauthorizedError } from '../utils/api';
import {
  BACKTEST_CAPITAL_DEFAULT,
  BACKTEST_LOOKBACK_DEFAULT,
  BACKTEST_LOOKBACK_MAX,
  BACKTEST_LOOKBACK_MIN,
  BACKTEST_LOOKBACK_PRESETS,
  formatCapitalInputValue,
  parseCustomLookbackInput,
  parseInitialCapitalInput,
} from '../utils/backtestValidation';
import {
  compactCurrency,
  formatCurrency,
  formatMetricRatio,
  formatPercentValue,
  formatSignedCurrency,
  formatSignedPercentValue,
  formatTradeQuantity,
  getEquityPerformanceTone,
  pluralize,
} from '../utils/formatters';
import { Modal } from './ui/Modal';

export function BacktestModal({
  symbol,
  assetClass,
  isOpen,
  onClose,
}: {
  symbol: string;
  assetClass?: AssetClass;
  isOpen: boolean;
  onClose: () => void;
}) {
  if (!isOpen) return null;
  return (
    <BacktestModalContent
      key={`${symbol}:${assetClass ?? ''}`}
      symbol={symbol}
      assetClass={assetClass}
      onClose={onClose}
    />
  );
}

function formatUtcTimestamp(iso?: string): string {
  if (!iso) return 'N/A';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function BacktestModalContent({
  symbol,
  assetClass,
  onClose,
}: {
  symbol: string;
  assetClass?: AssetClass;
  onClose: () => void;
}) {
  const gradientId = `backtestEquityGrad-${useId().replace(/:/g, '')}`;
  const [selectedSymbol, setSelectedSymbol] = useState(symbol || 'NVDA');
  const [strategy, setStrategy] = useState<BacktestStrategy>('BREAKOUT_MOMENTUM');
  const [lookbackDays, setLookbackDays] = useState<number>(BACKTEST_LOOKBACK_DEFAULT);
  const [customLookbackInput, setCustomLookbackInput] = useState('');
  const [customLookbackTouched, setCustomLookbackTouched] = useState(false);
  const [customLookbackError, setCustomLookbackError] = useState<string | null>(null);
  const [riskPercent, setRiskPercent] = useState(1.0);
  const [capitalInput, setCapitalInput] = useState(String(BACKTEST_CAPITAL_DEFAULT));
  const [capitalTouched, setCapitalTouched] = useState(false);
  const [capitalError, setCapitalError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canUseSynthetic, setCanUseSynthetic] = useState(false);

  const capitalInputRef = useRef<HTMLInputElement | null>(null);
  const customLookbackInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  function validateCapitalField(raw: string): number | null {
    const parsed = parseInitialCapitalInput(raw);
    if (!parsed.valid) {
      setCapitalError(parsed.error);
      return null;
    }
    setCapitalError(null);
    return parsed.value;
  }

  function validateLookbackField(): number | null {
    if (!customLookbackInput.trim()) {
      setCustomLookbackError(null);
      return lookbackDays;
    }
    const parsed = parseCustomLookbackInput(customLookbackInput);
    if (!parsed.valid) {
      setCustomLookbackError(parsed.error);
      return null;
    }
    setCustomLookbackError(null);
    setLookbackDays(parsed.value);
    return parsed.value;
  }

  async function handleRunBacktest(
    allowSynthetic = false,
    overrides?: { strategy?: BacktestStrategy; lookbackDays?: number }
  ) {
    setCapitalTouched(true);
    const validatedCapital = validateCapitalField(capitalInput);
    if (validatedCapital === null) {
      capitalInputRef.current?.focus();
      return;
    }

    let resolvedLookback = overrides?.lookbackDays;
    if (resolvedLookback === undefined) {
      if (customLookbackInput.trim()) {
        setCustomLookbackTouched(true);
      }
      const validatedLookback = validateLookbackField();
      if (validatedLookback === null) {
        customLookbackInputRef.current?.focus();
        return;
      }
      resolvedLookback = validatedLookback;
    }

    const effectiveStrategy = overrides?.strategy ?? strategy;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const requestId = ++requestIdRef.current;

    setRunning(true);
    setError(null);
    setCanUseSynthetic(false);

    try {
      const response = await apiFetch(`${API_BASE_URL}/backtest/run`, {
        method: 'POST',
        headers: apiHeaders(),
        signal: controller.signal,
        body: JSON.stringify({
          symbol: selectedSymbol,
          assetClass,
          strategy: effectiveStrategy,
          lookbackDays: resolvedLookback,
          initialCapital: validatedCapital,
          riskPerTradePercent: riskPercent,
          allowSynthetic,
        }),
      });

      if (requestId !== requestIdRef.current) return;

      const payload = await parseJsonSafe<BacktestResult & { message?: string; canUseSynthetic?: boolean }>(response);

      if (!response.ok) {
        if (payload?.canUseSynthetic) {
          setCanUseSynthetic(true);
        }
        throw new Error(payload?.message || 'Backtest failed to execute.');
      }

      if (!payload) {
        throw new Error('Empty backtest response from server.');
      }

      setResult(payload);
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      if (err instanceof Error && err.name === 'AbortError') return;
      if (requestId !== requestIdRef.current) return;
      setError(err instanceof Error ? err.message : 'Unknown error during backtest');
    } finally {
      if (requestId === requestIdRef.current) {
        setRunning(false);
      }
    }
  }

  const equityTone = result ? getEquityPerformanceTone(result.netProfit) : null;
  const ToneIcon =
    equityTone?.direction === 'positive'
      ? TrendingUp
      : equityTone?.direction === 'negative'
        ? TrendingDown
        : Minus;
  const providerDisplay =
    result?.dataProviderLabel ??
    (result?.dataSource === 'SYNTHETIC'
      ? 'Deterministic Synthetic Demo'
      : result?.assetClass === 'crypto' || symbol.includes('/')
        ? 'Coinbase Exchange'
        : 'Yahoo Finance Chart API');
  const exchangeDisplay =
    result?.exchange ??
    (result?.dataSource === 'SYNTHETIC'
      ? 'Simulated'
      : result?.assetClass === 'crypto' || symbol.includes('/')
        ? 'Coinbase Exchange'
        : 'US Equity');

  return (
    <Modal
      open
      onClose={onClose}
      ariaLabelledBy="backtest-modal-title"
      panelClassName="w-full max-w-5xl"
    >
      <div className="relative max-h-[92vh] w-full overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-5 text-zinc-950 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50 sm:p-6">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 pb-4 dark:border-zinc-800">
          <div className="flex items-center gap-3">
            <div className="rounded-lg bg-emerald-50 p-2 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
              <BarChart2 className="h-6 w-6" />
            </div>
            <div>
              <h1 id="backtest-modal-title" className="text-xl font-bold text-zinc-900 dark:text-zinc-50">
                Historical Replay &amp; Strategy Backtesting
              </h1>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Simulate strategy performance on historical market candles with transparent diagnostics
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close backtest modal"
            className="rounded-lg p-2 text-zinc-400 transition hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-900 dark:hover:text-zinc-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Controls Grid */}
        <div className="mt-5 grid gap-4 rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/30 sm:grid-cols-2 lg:grid-cols-6">
          {/* Symbol */}
          <div>
            <label htmlFor="backtest-symbol-input" className="block text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">
              Ticker Symbol
            </label>
            <input
              id="backtest-symbol-input"
              type="text"
              value={selectedSymbol}
              onChange={(e) => setSelectedSymbol(e.target.value.toUpperCase())}
              className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm font-bold text-zinc-900 shadow-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            />
          </div>

          {/* Strategy */}
          <div>
            <label htmlFor="backtest-strategy-select" className="block text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">
              Strategy Model
            </label>
            <select
              id="backtest-strategy-select"
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as BacktestStrategy)}
              className="mt-1 w-full rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm font-semibold text-zinc-900 shadow-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            >
              <option value="BREAKOUT_MOMENTUM">Breakout Momentum</option>
              <option value="VWAP_PULLBACK">VWAP Pullback</option>
              <option value="MEAN_REVERSION">Mean Reversion</option>
            </select>
          </div>

          {/* Initial Capital */}
          <div>
            <label htmlFor="backtest-capital-input" className="block text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">
              Initial Capital ($)
            </label>
            <div className="relative mt-1">
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-2.5 flex items-center text-sm font-bold text-zinc-500 dark:text-zinc-400"
              >
                $
              </span>
              <input
                ref={capitalInputRef}
                id="backtest-capital-input"
                type="text"
                inputMode="decimal"
                value={capitalInput}
                aria-invalid={capitalTouched && Boolean(capitalError) ? 'true' : 'false'}
                aria-describedby={capitalTouched && capitalError ? 'backtest-capital-error' : undefined}
                onChange={(e) => {
                  const next = e.target.value;
                  setCapitalInput(next);
                  if (capitalTouched) {
                    validateCapitalField(next);
                  }
                }}
                onBlur={() => {
                  setCapitalTouched(true);
                  const parsed = validateCapitalField(capitalInput);
                  if (parsed !== null) {
                    setCapitalInput(formatCapitalInputValue(parsed));
                  }
                }}
                placeholder="10000"
                className={`w-full rounded-lg border bg-white py-1.5 pl-6 pr-2.5 text-sm font-bold tabular-nums text-zinc-900 shadow-sm dark:bg-zinc-900 dark:text-zinc-100 ${
                  capitalTouched && capitalError
                    ? 'border-red-500 focus:border-red-600 dark:border-red-500'
                    : 'border-zinc-300 dark:border-zinc-700'
                }`}
              />
            </div>
            {capitalTouched && capitalError && (
              <p id="backtest-capital-error" className="mt-1 text-[11px] font-semibold text-red-700 dark:text-red-400">
                {capitalError}
              </p>
            )}
          </div>

          {/* Lookback Period */}
          <div className="sm:col-span-2">
            <div className="flex items-center justify-between gap-2">
              <span className="block text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">
                Lookback Period
              </span>
              <label htmlFor="backtest-custom-lookback" className="sr-only">
                Custom lookback days ({BACKTEST_LOOKBACK_MIN}–{BACKTEST_LOOKBACK_MAX})
              </label>
            </div>
            <div className="mt-1 flex flex-wrap gap-1">
              {BACKTEST_LOOKBACK_PRESETS.map((days) => {
                const isActive = !customLookbackInput.trim() && lookbackDays === days;
                return (
                  <button
                    key={days}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => {
                      setLookbackDays(days);
                      setCustomLookbackInput('');
                      setCustomLookbackError(null);
                      setCustomLookbackTouched(false);
                    }}
                    className={`min-w-[44px] flex-1 rounded-lg px-2 py-1.5 text-xs font-bold transition ${
                      isActive
                        ? 'bg-emerald-600 text-white'
                        : 'border border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300'
                    }`}
                  >
                    {days}d
                  </button>
                );
              })}
              <input
                ref={customLookbackInputRef}
                id="backtest-custom-lookback"
                type="text"
                inputMode="numeric"
                value={customLookbackInput}
                aria-invalid={customLookbackTouched && Boolean(customLookbackError) ? 'true' : 'false'}
                aria-describedby={customLookbackTouched && customLookbackError ? 'backtest-lookback-error' : undefined}
                onChange={(e) => {
                  const next = e.target.value;
                  setCustomLookbackInput(next);
                  if (!next.trim()) {
                    setCustomLookbackError(null);
                    return;
                  }
                  const parsed = parseCustomLookbackInput(next);
                  if (parsed.valid) {
                    setLookbackDays(parsed.value);
                    setCustomLookbackError(null);
                  } else if (customLookbackTouched) {
                    setCustomLookbackError(parsed.error);
                  }
                }}
                onBlur={() => {
                  if (!customLookbackInput.trim()) {
                    setCustomLookbackError(null);
                    return;
                  }
                  setCustomLookbackTouched(true);
                  validateLookbackField();
                }}
                placeholder="Custom"
                title={`Custom days (${BACKTEST_LOOKBACK_MIN}–${BACKTEST_LOOKBACK_MAX})`}
                className={`w-20 rounded-lg border bg-white px-2 py-1.5 text-xs font-bold tabular-nums text-zinc-900 shadow-sm dark:bg-zinc-900 dark:text-zinc-100 ${
                  customLookbackTouched && customLookbackError
                    ? 'border-red-500 dark:border-red-500'
                    : 'border-zinc-300 dark:border-zinc-700'
                }`}
              />
            </div>
            {customLookbackTouched && customLookbackError && (
              <p id="backtest-lookback-error" className="mt-1 text-[11px] font-semibold text-red-700 dark:text-red-400">
                {customLookbackError}
              </p>
            )}
          </div>

          {/* Risk Percent & Run */}
          <div className="flex flex-col justify-between gap-2">
            <div>
              <span className="block text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">
                Risk / Trade
              </span>
              <div className="mt-1 flex gap-1">
                {[0.5, 1.0, 2.0].map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    aria-pressed={riskPercent === pct}
                    onClick={() => setRiskPercent(pct)}
                    className={`flex-1 rounded-lg py-1.5 text-xs font-bold transition ${
                      riskPercent === pct
                        ? 'bg-emerald-600 text-white'
                        : 'border border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300'
                    }`}
                  >
                    {pct}%
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Action Button row spanning full width on small, right-aligned */}
          <div className="sm:col-span-2 lg:col-span-6 flex justify-end">
            <button
              type="button"
              disabled={running}
              onClick={() => void handleRunBacktest(false)}
              className="inline-flex min-h-[38px] w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-5 text-xs font-bold text-white shadow transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-zinc-400 sm:w-auto"
            >
              {running ? (
                <>
                  <RotateCcw className="h-4 w-4 animate-spin" />
                  Simulating...
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  Run Backtest
                </>
              )}
            </button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 flex flex-col gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-xs font-semibold text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
            {canUseSynthetic && (
              <button
                type="button"
                disabled={running}
                onClick={() => void handleRunBacktest(true)}
                className="shrink-0 rounded-lg border border-amber-400 bg-amber-100 px-3 py-1.5 text-xs font-bold text-amber-900 transition hover:bg-amber-200 disabled:opacity-50 dark:border-amber-700 dark:bg-amber-950/70 dark:text-amber-200 dark:hover:bg-amber-900"
              >
                Run Deterministic Demo
              </button>
            )}
          </div>
        )}

        {/* Results View */}
        {result && equityTone && (
          <div className="mt-6 space-y-5">
            {result.dataSource === 'SYNTHETIC' && (
              <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-semibold text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                Demo data: Market candles were unavailable. These results use deterministic synthetic prices and are not historical performance.
              </p>
            )}

            {result.coverage?.isPartialCoverage && (
              <div
                role="status"
                className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs font-semibold text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{result.coverage.coverageNote}</span>
              </div>
            )}

            {/* Historical Data Provenance & Simulation Assumptions */}
            <div className="rounded-xl border border-zinc-200 bg-zinc-50/70 p-3.5 text-xs dark:border-zinc-800 dark:bg-zinc-900/50">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Database className="h-4 w-4 text-zinc-500 dark:text-zinc-400" />
                  <span className="font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-300">
                    Data Source &amp; Assumptions
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                      result.dataSource === 'SYNTHETIC'
                        ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-200'
                        : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                    }`}
                  >
                    {result.dataSource === 'SYNTHETIC'
                      ? 'Synthetic Demo Data'
                      : 'Historical Market Data'}
                  </span>
                  <span className="rounded-full bg-zinc-200/80 px-2 py-0.5 text-[10px] font-bold text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                    Simulated Replay Outcomes
                  </span>
                </div>
                <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  Retrieved: {formatUtcTimestamp(result.retrievedAt)}
                </span>
              </div>

              <dl className="mt-2.5 grid gap-x-4 gap-y-1.5 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">Provider</dt>
                  <dd className="font-semibold text-zinc-900 dark:text-zinc-100">{providerDisplay}</dd>
                </div>
                <div>
                  <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">Exchange</dt>
                  <dd className="font-semibold text-zinc-900 dark:text-zinc-100">{exchangeDisplay}</dd>
                </div>
                <div>
                  <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">
                    Requested vs Coverage
                  </dt>
                  <dd className="font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                    {result.lookbackDays}d requested · {pluralize(result.candleCount, 'candle')} ({result.timeframe ?? '1d'})
                  </dd>
                </div>
                <div>
                  <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">
                    Fees &amp; Slippage
                  </dt>
                  <dd className="font-semibold tabular-nums text-zinc-900 dark:text-zinc-100">
                    Fee {(result.feePercent ?? 0).toFixed(2)}% · Slippage {(result.slippagePercent ?? 0).toFixed(2)}%
                  </dd>
                </div>
              </dl>
              <p className="mt-2 text-[11px] text-zinc-600 dark:text-zinc-400">
                Actual window: {formatUtcTimestamp(result.firstCandleAt)} – {formatUtcTimestamp(result.lastCandleAt)}
                {result.coverage?.coverageNote ? ` · ${result.coverage.coverageNote}` : ''}
              </p>
            </div>

            {/* KPI Cards */}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-xl border border-zinc-200 bg-white p-3.5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                <p className="text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">Net Profit &amp; Return</p>
                <div className="mt-1 flex flex-wrap items-baseline gap-2">
                  <span className={`text-2xl font-bold tabular-nums ${equityTone.textClass}`}>
                    {formatSignedCurrency(result.netProfit)}
                  </span>
                  <span className={`text-xs font-bold tabular-nums ${equityTone.textClass}`}>
                    ({formatSignedPercentValue(result.netReturnPercent)})
                  </span>
                </div>
                <p className="mt-1 text-[11px] font-medium tabular-nums text-zinc-500 dark:text-zinc-400">
                  {formatCurrency(result.initialCapital)} &rarr; {formatCurrency(result.endingCapital)}
                </p>
              </div>

              <div className="rounded-xl border border-zinc-200 bg-white p-3.5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                <p className="text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">Win Rate &amp; Trades</p>
                <div className="mt-1 flex flex-wrap items-baseline gap-2">
                  <span className="text-2xl font-bold tabular-nums text-zinc-900 dark:text-zinc-50">
                    {formatPercentValue(result.winRate, 1)}
                  </span>
                  <span className="text-xs font-semibold tabular-nums text-zinc-500 dark:text-zinc-400">
                    ({result.wins}W / {result.losses}L · {pluralize(result.totalTrades, 'trade')})
                  </span>
                </div>
                <p className="mt-1 text-[11px] font-medium tabular-nums text-zinc-500 dark:text-zinc-400">
                  Avg Win: {formatCurrency(result.averageWin)} · Avg Loss: {formatCurrency(result.averageLoss)}
                </p>
              </div>

              <div className="rounded-xl border border-zinc-200 bg-white p-3.5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                <p className="text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">Profit Factor &amp; Drawdown</p>
                <div className="mt-1 flex flex-wrap items-baseline gap-2">
                  <span className="text-2xl font-bold tabular-nums text-zinc-900 dark:text-zinc-50">
                    {formatMetricRatio(result.profitFactor, 'x')}
                  </span>
                  <span
                    className={`text-xs font-semibold tabular-nums ${
                      result.maxDrawdown > 0
                        ? 'text-red-700 dark:text-red-400'
                        : 'text-zinc-600 dark:text-zinc-400'
                    }`}
                  >
                    Max DD: {formatCurrency(result.maxDrawdown)} ({result.maxDrawdownPercent.toFixed(1)}%)
                  </span>
                </div>
              </div>

              <div className="rounded-xl border border-zinc-200 bg-white p-3.5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                <p className="text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400">Risk-Adjusted Ratios</p>
                <div className="mt-1 flex flex-wrap items-baseline gap-2 tabular-nums">
                  <span className="text-xl font-bold text-zinc-900 dark:text-zinc-50">
                    Sharpe: {formatMetricRatio(result.sharpeRatio)}
                  </span>
                  <span className="text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                    Sortino: {formatMetricRatio(result.sortinoRatio)}
                  </span>
                </div>
                <p className="mt-1 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                  {result.sharpeRatio === null || result.sortinoRatio === null
                    ? 'N/A when fewer than 2 trades or zero variance/downside.'
                    : `Avg hold: ${result.averageHoldingBars ?? 'N/A'} bars`}
                </p>
              </div>
            </div>

            {/* Equity Curve Chart */}
            {result.equityCurve.length > 0 && (
              <div className="rounded-xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <ToneIcon className={`h-4 w-4 ${equityTone.textClass}`} aria-hidden="true" />
                    <h4 className="text-xs font-bold uppercase text-zinc-700 dark:text-zinc-300">
                      Portfolio Equity Curve ({formatCurrency(result.initialCapital)} Initial)
                    </h4>
                    <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-bold ${equityTone.badgeClass}`}>
                      {equityTone.label} ({formatSignedPercentValue(result.netReturnPercent)})
                    </span>
                  </div>
                  <span className="text-xs font-semibold tabular-nums text-zinc-500 dark:text-zinc-400">
                    {pluralize(result.candleCount, 'candle')} · {result.timeframe} · {result.lookbackDays}d requested
                  </span>
                </div>

                <div
                  role="img"
                  aria-label={`Portfolio equity curve for ${result.symbol}: ${equityTone.label} performance, starting at ${formatCurrency(result.initialCapital)} and ending at ${formatCurrency(result.endingCapital)} (${formatSignedPercentValue(result.netReturnPercent)}) across ${pluralize(result.totalTrades, 'trade')}.`}
                  className="h-64 w-full"
                >
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={result.equityCurve} margin={{ top: 10, right: 12, left: 8, bottom: 0 }}>
                      <defs>
                        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor={equityTone.fill} stopOpacity={0.35} />
                          <stop offset="95%" stopColor={equityTone.fill} stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="date" tick={{ fontSize: 11 }} minTickGap={24} />
                      <YAxis
                        domain={['auto', 'auto']}
                        width={68}
                        tick={{ fontSize: 11 }}
                        tickFormatter={(val) =>
                          Math.abs(Number(val)) >= 100_000
                            ? compactCurrency(Number(val))
                            : formatCurrency(Number(val))
                        }
                      />
                      <ReferenceLine
                        y={result.initialCapital}
                        stroke="#71717a"
                        strokeDasharray="4 4"
                        strokeOpacity={0.65}
                      />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (active && payload && payload.length) {
                            const data = payload[0].payload;
                            return (
                              <div className="rounded-lg border border-zinc-200 bg-white/95 p-2.5 text-xs shadow-lg backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/95">
                                <p className="font-bold text-zinc-900 dark:text-zinc-100">{data.date}</p>
                                <p className={`mt-1 font-semibold tabular-nums ${equityTone.textClass}`}>
                                  Equity: {formatCurrency(data.equity)}
                                </p>
                                <p className="tabular-nums text-zinc-600 dark:text-zinc-400">
                                  Drawdown: {formatCurrency(data.drawdown)} ({data.drawdownPercent}%)
                                </p>
                              </div>
                            );
                          }
                          return null;
                        }}
                      />
                      <Area
                        type="linear"
                        dataKey="equity"
                        stroke={equityTone.stroke}
                        strokeWidth={2}
                        fillOpacity={1}
                        fill={`url(#${gradientId})`}
                        isAnimationActive={false}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}

            {/* Trade Log Table or Accessible Zero-Trade Diagnostics */}
            <div>
              <h4
                id="backtest-trade-log-heading"
                className="mb-2 text-xs font-bold uppercase text-zinc-500 dark:text-zinc-400"
              >
                Simulated Trade Replay Log ({pluralize(result.trades.length, 'Trade')})
              </h4>

              {result.trades.length === 0 ? (
                <div
                  role="status"
                  className="rounded-xl border border-zinc-200 bg-zinc-50 p-5 dark:border-zinc-800 dark:bg-zinc-900/60"
                >
                  <div className="flex items-start gap-3">
                    <Info className="mt-0.5 h-5 w-5 shrink-0 text-zinc-600 dark:text-zinc-300" aria-hidden="true" />
                    <div className="min-w-0 flex-1 space-y-3">
                      <div>
                        <h5 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                          No trades triggered during this backtest
                        </h5>
                        <p className="mt-1 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300">
                          {result.diagnostics?.summary ??
                            `0 trades executed across ${pluralize(result.candleCount, 'candle')}. The strategy entry conditions were not met.`}
                        </p>
                      </div>

                      {result.diagnostics && (
                        <>
                          <dl className="grid gap-2 rounded-lg border border-zinc-200 bg-white p-3 text-xs dark:border-zinc-800 dark:bg-zinc-950 sm:grid-cols-4">
                            <div>
                              <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">Candles</dt>
                              <dd className="font-bold tabular-nums text-zinc-900 dark:text-zinc-100">
                                {result.diagnostics.candleCount}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">Warm-Up Bars</dt>
                              <dd className="font-bold tabular-nums text-zinc-900 dark:text-zinc-100">
                                {result.diagnostics.warmupBars}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">
                                Eligible Entry Bars
                              </dt>
                              <dd className="font-bold tabular-nums text-zinc-900 dark:text-zinc-100">
                                {result.diagnostics.eligibleEntryBars}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-[10px] font-bold uppercase text-zinc-500 dark:text-zinc-400">
                                Signals Triggered
                              </dt>
                              <dd className="font-bold tabular-nums text-zinc-900 dark:text-zinc-100">
                                {result.diagnostics.signalsTriggered}
                                {result.diagnostics.insufficientCapitalRejections > 0
                                  ? ` (${result.diagnostics.insufficientCapitalRejections} skipped: capital)`
                                  : ''}
                              </dd>
                            </div>
                          </dl>

                          {result.diagnostics.failedConditions.length > 0 && (
                            <div className="space-y-1.5">
                              <p className="text-[11px] font-bold uppercase text-zinc-500 dark:text-zinc-400">
                                Entry Condition Breakdown
                              </p>
                              <ul className="space-y-1 text-xs text-zinc-700 dark:text-zinc-300">
                                {result.diagnostics.failedConditions.map((cond) => (
                                  <li
                                    key={cond.code}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-200/80 bg-white px-3 py-1.5 dark:border-zinc-800 dark:bg-zinc-950"
                                  >
                                    <span className="font-semibold">{cond.label}</span>
                                    <span className="text-[11px] tabular-nums text-zinc-600 dark:text-zinc-400">
                                      {cond.detail}
                                    </span>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}

                          {result.diagnostics.suggestions.length > 0 && (
                            <div className="space-y-2">
                              <p className="text-[11px] font-bold uppercase text-zinc-500 dark:text-zinc-400">
                                Suggested Next Actions
                              </p>
                              <ul className="list-disc space-y-1 pl-4 text-xs text-zinc-700 dark:text-zinc-300">
                                {result.diagnostics.suggestions.map((tip) => (
                                  <li key={tip}>{tip}</li>
                                ))}
                              </ul>
                              <div className="flex flex-wrap gap-2 pt-1">
                                {result.lookbackDays < 180 && (
                                  <button
                                    type="button"
                                    disabled={running}
                                    onClick={() => {
                                      setLookbackDays(180);
                                      setCustomLookbackInput('');
                                      void handleRunBacktest(result.dataSource === 'SYNTHETIC', { lookbackDays: 180 });
                                    }}
                                    className="rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-bold text-zinc-800 transition hover:border-emerald-500 hover:text-emerald-700 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                                  >
                                    Try 180d Lookback
                                  </button>
                                )}
                                {result.strategy !== 'MEAN_REVERSION' && (
                                  <button
                                    type="button"
                                    disabled={running}
                                    onClick={() => {
                                      setStrategy('MEAN_REVERSION');
                                      void handleRunBacktest(result.dataSource === 'SYNTHETIC', {
                                        strategy: 'MEAN_REVERSION',
                                      });
                                    }}
                                    className="rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-bold text-zinc-800 transition hover:border-emerald-500 hover:text-emerald-700 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
                                  >
                                    Try Mean Reversion
                                  </button>
                                )}
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  tabIndex={0}
                  role="region"
                  aria-labelledby="backtest-trade-log-heading"
                  className="max-h-64 overflow-x-auto overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-800"
                >
                  <table className="min-w-[820px] w-full text-left text-xs">
                    <thead className="sticky top-0 bg-zinc-100 text-[11px] font-bold uppercase text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                      <tr>
                        <th scope="col" className="px-3 py-2">ID</th>
                        <th scope="col" className="px-3 py-2">Dates</th>
                        <th scope="col" className="px-3 py-2">Dir</th>
                        <th scope="col" className="px-3 py-2 text-right">Qty</th>
                        <th scope="col" className="px-3 py-2 text-right">Entry</th>
                        <th scope="col" className="px-3 py-2 text-right">Exit</th>
                        <th scope="col" className="px-3 py-2 text-right">Fees</th>
                        <th scope="col" className="px-3 py-2 text-right">P&amp;L ($)</th>
                        <th scope="col" className="px-3 py-2 text-right">Return</th>
                        <th scope="col" className="px-3 py-2">Exit Reason</th>
                        <th scope="col" className="px-3 py-2">Outcome</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-200 bg-white dark:divide-zinc-800 dark:bg-zinc-950">
                      {result.trades.map((trade) => (
                        <tr key={trade.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-900">
                          <td className="whitespace-nowrap px-3 py-2 font-mono font-bold">{trade.id}</td>
                          <td className="whitespace-nowrap px-3 py-2 tabular-nums text-zinc-600 dark:text-zinc-400">
                            {trade.entryDate} &rarr; {trade.exitDate}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-bold">{trade.direction}</td>
                          <td className="whitespace-nowrap px-3 py-2 text-right font-semibold tabular-nums text-zinc-800 dark:text-zinc-200">
                            {formatTradeQuantity(trade.quantity, result.assetClass)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                            {formatCurrency(trade.entryPrice)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums">
                            {formatCurrency(trade.exitPrice)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-zinc-600 dark:text-zinc-400">
                            {formatCurrency(trade.fees ?? 0)}
                          </td>
                          <td
                            className={`whitespace-nowrap px-3 py-2 text-right font-bold tabular-nums ${
                              trade.pnl > 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : trade.pnl < 0
                                  ? 'text-red-700 dark:text-red-400'
                                  : 'text-zinc-700 dark:text-zinc-300'
                            }`}
                          >
                            {formatSignedCurrency(trade.pnl)}
                          </td>
                          <td
                            className={`whitespace-nowrap px-3 py-2 text-right font-semibold tabular-nums ${
                              trade.pnlPercent > 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : trade.pnlPercent < 0
                                  ? 'text-red-700 dark:text-red-400'
                                  : 'text-zinc-700 dark:text-zinc-300'
                            }`}
                          >
                            {formatSignedPercentValue(trade.pnlPercent)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2 font-medium text-zinc-600 dark:text-zinc-400">
                            {trade.exitReason.replaceAll('_', ' ')}
                          </td>
                          <td className="whitespace-nowrap px-3 py-2">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                trade.outcome === 'Win'
                                  ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                  : 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300'
                              }`}
                            >
                              {trade.outcome}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
