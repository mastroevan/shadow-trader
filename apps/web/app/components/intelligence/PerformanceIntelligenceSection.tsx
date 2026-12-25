'use client';

import React, { useId, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Brain,
  Cpu,
  Gauge,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { CARD_CLASS, INNER_CARD_CLASS } from '../../constants';
import { usePerformanceIntelligence } from '../../hooks/usePerformanceIntelligence';
import type { StrategyLeaderboardItem, StrategyState } from '../../types';
import {
  formatCurrency,
  formatDate,
  formatMetricRatio,
  formatPercentValue,
  formatSignedCurrency,
} from '../../utils/formatters';
import { EmptyState } from '../ui/EmptyState';
import { MiniStat } from '../ui/MiniStat';

type ChartTabId =
  | 'equity'
  | 'drawdown'
  | 'expectancy'
  | 'strategies'
  | 'distribution'
  | 'regime'
  | 'assetClass';

const CHART_TABS: Array<{ id: ChartTabId; label: string }> = [
  { id: 'equity', label: 'Equity & Return' },
  { id: 'drawdown', label: 'Drawdown' },
  { id: 'expectancy', label: 'Rolling Expectancy' },
  { id: 'strategies', label: 'Strategy Comparison' },
  { id: 'distribution', label: 'Win/Loss Distribution' },
  { id: 'regime', label: 'By Market Regime' },
  { id: 'assetClass', label: 'By Asset Class' },
];

function strategyStateBadgeClass(state: StrategyState): string {
  switch (state) {
    case 'PREFERRED':
      return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300';
    case 'ACTIVE':
      return 'bg-teal-100 text-teal-800 dark:bg-teal-950/70 dark:text-teal-300';
    case 'OBSERVATION':
      return 'bg-sky-100 text-sky-800 dark:bg-sky-950/70 dark:text-sky-300';
    case 'INSUFFICIENT_DATA':
      return 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300';
    case 'REDUCED_PRIORITY':
      return 'bg-amber-100 text-amber-900 dark:bg-amber-950/70 dark:text-amber-300';
    case 'RECOVERY':
      return 'bg-violet-100 text-violet-800 dark:bg-violet-950/70 dark:text-violet-300';
    case 'SUSPENDED':
      return 'bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-300';
  }
}

function decisionOutcomeBadgeClass(outcome: string): string {
  if (outcome === 'WATCHLIST_ADDED' || outcome === 'TRADE_OPENED' || outcome === 'SELECTED') {
    return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300';
  }
  if (outcome === 'SIZE_REDUCED' || outcome === 'SHADOW_LOGGED') {
    return 'bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300';
  }
  if (outcome === 'REJECTED' || outcome === 'RISK_BLOCKED' || outcome === 'BUDGET_BLOCKED' || outcome === 'PROVIDER_ERROR') {
    return 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300';
  }
  return 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300';
}

function formatExpectancy(dollars: number | null, rMult: number | null): string {
  if (dollars === null && rMult === null) return 'N/A';
  const d = dollars !== null ? formatSignedCurrency(dollars) : 'N/A';
  const r = rMult !== null ? `${rMult >= 0 ? '+' : ''}${rMult.toFixed(2)}R` : null;
  return r ? `${d} (${r})` : d;
}

export function PerformanceIntelligenceSection() {
  const { overview, loading, evaluating, error, refresh, evaluateStrategies } =
    usePerformanceIntelligence();
  const [activeChart, setActiveChart] = useState<ChartTabId>('equity');
  const [selectedStrategyId, setSelectedStrategyId] = useState<string | null>(null);
  const instanceId = useId().replace(/:/g, '');
  const eqGradId = `piEqGrad-${instanceId}`;
  const ddGradId = `piDdGrad-${instanceId}`;

  const selectedStrategy: StrategyLeaderboardItem | null =
    overview?.strategies.find((s) => s.strategyId === selectedStrategyId) ?? null;

  return (
    <section
      aria-label="Performance Intelligence Engine"
      className={`${CARD_CLASS} space-y-6`}
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="rounded-lg bg-emerald-50 p-2 text-emerald-700 shadow-sm dark:bg-emerald-500/10 dark:text-emerald-300">
            <Brain className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
              Adaptive Strategy Optimization
            </p>
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              <h2 className="text-2xl font-bold">Performance Intelligence</h2>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                Paper-Only · Live Disabled
              </span>
              {overview?.policyVersion && (
                <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 text-[11px] font-semibold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                  Policy {overview.policyVersion}
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={evaluating || loading}
            onClick={() => void evaluateStrategies()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800 shadow-sm transition hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-950"
          >
            <Gauge className={`h-3.5 w-3.5 ${evaluating ? 'animate-spin' : ''}`} aria-hidden="true" />
            {evaluating ? 'Evaluating…' : 'Evaluate Strategies'}
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => void refresh()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-2 text-xs font-bold text-zinc-700 shadow-sm transition hover:border-emerald-500 hover:text-emerald-700 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-200"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs font-semibold text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          {error}
        </div>
      )}

      {!overview ? (
        <EmptyState
          title={loading ? 'Loading performance intelligence…' : 'No performance intelligence available yet'}
          body="Configure paper capital and complete forward-tested paper trades or research cycles to populate portfolio analytics, strategy scores, market regimes, and decision explanations."
        />
      ) : (
        <>
          {/* Safety, Recovery & Circuit Breaker Banners */}
          {overview.safety.recoveryFailed && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-bold">Startup Safety Recovery Failed — Automation Halted Fail-Closed</p>
                <p className="mt-0.5">
                  {overview.safety.recoveryError ??
                    'Persisted account safety settings could not be verified. Emergency Stop remains enforced until storage recovers and you explicitly re-arm.'}
                </p>
              </div>
            </div>
          )}
          {!overview.safety.recoveryFailed && overview.safety.reconciliationRequired && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-bold">Database Recovery Required — Configuration Unverified</p>
                <p className="mt-0.5">
                  {overview.safety.reconciliationReason ??
                    'An ambiguous persistence outcome or concurrent revision conflict occurred. Reconcile durable configuration before enabling automatic trading.'}
                </p>
              </div>
            </div>
          )}
          {overview.safety.emergencyStopPersistencePending && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-bold">Emergency Stop Persistence Pending</p>
                <p className="mt-0.5">
                  Emergency Stop is enforced in memory while database persistence retries safely.
                  {overview.safety.emergencyStopPersistenceError
                    ? ` ${overview.safety.emergencyStopPersistenceError}`
                    : ''}
                </p>
              </div>
            </div>
          )}
          {overview.portfolio.circuitBreakerTripped && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 p-3 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <div>
                <p className="font-bold">Portfolio Risk Circuit Breaker Active — New Autonomous Entries Paused</p>
                <p className="mt-0.5">{overview.portfolio.circuitBreakerReasons.join(' ')}</p>
              </div>
            </div>
          )}

          {/* A. Portfolio Overview */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-400">
                Portfolio Overview
              </h3>
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                Forward-tested paper trades: {overview.overallMetrics.totalTrades} · Sharpe:{' '}
                {formatMetricRatio(overview.overallMetrics.sharpeRatio)} · Sortino:{' '}
                {formatMetricRatio(overview.overallMetrics.sortinoRatio)}
              </span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-4 lg:grid-cols-6">
              <MiniStat label="Starting Capital" value={formatCurrency(overview.portfolio.startingCapital)} />
              <MiniStat label="Simulated Equity" value={formatCurrency(overview.portfolio.currentEquity)} />
              <MiniStat label="Available Capital" value={formatCurrency(overview.portfolio.availableCapital)} />
              <MiniStat label="Reserved Capital" value={formatCurrency(overview.portfolio.reservedCapital)} />
              <MiniStat label="Realized P/L" value={formatSignedCurrency(overview.portfolio.realizedPnl)} />
              <MiniStat label="Unrealized P/L" value={formatSignedCurrency(overview.portfolio.unrealizedPnl)} />
              <MiniStat
                label="Total Return"
                value={`${overview.portfolio.totalReturnPct >= 0 ? '+' : ''}${overview.portfolio.totalReturnPct.toFixed(2)}%`}
              />
              <MiniStat
                label="Daily Loss Left"
                value={`${formatCurrency(overview.portfolio.dailyLossRemaining)} / ${formatCurrency(overview.portfolio.dailyLossLimit)}`}
              />
              <MiniStat
                label="Cumulative Loss Left"
                value={`${formatCurrency(overview.portfolio.cumulativeLossRemaining)} / ${formatCurrency(overview.portfolio.cumulativeLossLimit)}`}
              />
              <MiniStat
                label="Current Drawdown"
                value={`${formatCurrency(overview.portfolio.currentDrawdown)} (${overview.portfolio.currentDrawdownPct.toFixed(1)}%)`}
              />
              <MiniStat
                label="Max Drawdown"
                value={`${formatCurrency(overview.portfolio.maxDrawdown)} (${overview.portfolio.maxDrawdownPct.toFixed(1)}%)`}
              />
              <MiniStat
                label="Open Exposure"
                value={`${overview.portfolio.openPositionCount} pos · ${overview.portfolio.totalExposurePct.toFixed(1)}%`}
              />
            </div>
          </div>

          {/* B. Strategy Leaderboard (Accessible Responsive Table) */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3
                id={`strategy-leaderboard-caption-${instanceId}`}
                className="text-sm font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-400"
              >
                Strategy Leaderboard
              </h3>
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                Empirical-Bayes shrinkage prevents small samples from outranking consistent strategies. Click a strategy to inspect its 0–100 score breakdown.
              </span>
            </div>

            <div
              tabIndex={0}
              role="region"
              aria-labelledby={`strategy-leaderboard-caption-${instanceId}`}
              className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800"
            >
              <table className="w-full min-w-[780px] border-separate border-spacing-0 text-left text-xs">
                <caption className="sr-only">
                  Adaptive strategy performance leaderboard with state, score, sample size, expectancy, profit factor, drawdown, allocation, and statistical confidence.
                </caption>
                <thead className="sticky top-0 z-10 bg-zinc-100 text-[11px] font-bold uppercase tracking-wider text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
                  <tr>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">Strategy</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">State</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Score</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Sample</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Win Rate</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Expectancy</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Profit Factor</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Net P/L</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Max DD</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 text-right dark:border-zinc-800">Allocation</th>
                    <th scope="col" className="border-b border-zinc-200 px-3 py-2.5 dark:border-zinc-800">Confidence</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200 bg-white dark:divide-zinc-800 dark:bg-zinc-950">
                  {overview.strategies.map((strat) => {
                    const isSelected = strat.strategyId === selectedStrategyId;
                    return (
                      <tr
                        key={strat.strategyId}
                        className={`transition hover:bg-zinc-50 dark:hover:bg-zinc-900/70 ${
                          isSelected ? 'bg-emerald-50/60 dark:bg-emerald-950/30' : ''
                        }`}
                      >
                        <th
                          scope="row"
                          className="sticky left-0 bg-inherit px-3 py-2.5 font-bold text-zinc-900 dark:text-zinc-100"
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedStrategyId(isSelected ? null : strat.strategyId)
                            }
                            aria-expanded={isSelected}
                            className="text-left underline decoration-zinc-300 underline-offset-2 hover:text-emerald-700 dark:decoration-zinc-700 dark:hover:text-emerald-300"
                          >
                            {strat.name}
                          </button>
                        </th>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span
                            className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-bold ${strategyStateBadgeClass(
                              strat.state
                            )}`}
                          >
                            {strat.state}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right font-bold tabular-nums">
                          {strat.score.toFixed(1)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">{strat.sampleSize}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {formatPercentValue(strat.winRate, 1)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums whitespace-nowrap">
                          {formatExpectancy(strat.expectancyDollars, strat.expectancyR)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {formatMetricRatio(strat.profitFactor, 'x')}
                        </td>
                        <td
                          className={`px-3 py-2.5 text-right font-semibold tabular-nums ${
                            strat.netPnl > 0
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : strat.netPnl < 0
                                ? 'text-red-700 dark:text-red-400'
                                : 'text-zinc-600 dark:text-zinc-400'
                          }`}
                        >
                          {formatSignedCurrency(strat.netPnl)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">
                          {strat.maxDrawdownPct.toFixed(1)}%
                        </td>
                        <td className="px-3 py-2.5 text-right font-semibold tabular-nums">
                          {strat.allocationPct}%
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap text-zinc-600 dark:text-zinc-400">
                          {strat.confidence}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {selectedStrategy && (
              <div className={INNER_CARD_CLASS}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-bold uppercase text-emerald-700 dark:text-emerald-400">
                      Score Breakdown · {selectedStrategy.name}
                    </p>
                    <p className="mt-0.5 text-xs text-zinc-600 dark:text-zinc-300">
                      {selectedStrategy.scoreBreakdown.methodologyNote}
                    </p>
                  </div>
                  <span className="rounded-full bg-zinc-900 px-3 py-1 text-xs font-bold text-white dark:bg-zinc-100 dark:text-zinc-900">
                    Final Score: {selectedStrategy.score.toFixed(1)} / 100
                  </span>
                </div>
                {selectedStrategy.degradationReason && (
                  <p className="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                    Degradation signal: {selectedStrategy.degradationReason}
                  </p>
                )}
                <div className="mt-3 grid gap-2 md:grid-cols-2 lg:grid-cols-4">
                  {selectedStrategy.scoreBreakdown.components.map((comp) => (
                    <div
                      key={comp.component}
                      className="rounded-lg border border-zinc-200 bg-white p-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                    >
                      <div className="flex items-center justify-between gap-1 font-bold">
                        <span>{comp.label}</span>
                        <span className="tabular-nums text-emerald-700 dark:text-emerald-400">
                          {comp.rawScore.toFixed(0)}/100
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                        Weight {Math.round(comp.weight * 100)}% · Contrib +{comp.weightedContribution.toFixed(1)}
                      </p>
                      <p className="mt-1 text-[11px] text-zinc-600 dark:text-zinc-300">{comp.rationale}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* C. Market Regime Panel + G. AI Cost & Resource Panel */}
          <div className="grid gap-4 lg:grid-cols-2">
            <div className={INNER_CARD_CLASS}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <TrendingUp className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <h3 className="text-sm font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                    Market Regime Panel
                  </h3>
                </div>
                <span className="rounded-full bg-zinc-200/80 px-2.5 py-0.5 text-[11px] font-bold text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200">
                  Quality: {overview.marketRegimePanel.dataQuality}
                </span>
              </div>

              <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-lg font-bold text-zinc-900 dark:text-zinc-100">
                  {overview.marketRegimePanel.currentRegimeLabel}
                </p>
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  Confidence:{' '}
                  {overview.marketRegimePanel.confidence !== null
                    ? `${Math.round(overview.marketRegimePanel.confidence * 100)}%`
                    : 'N/A'}
                </span>
              </div>

              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <p className="text-[11px] font-bold uppercase text-emerald-700 dark:text-emerald-400">
                    Compatible Strategies
                  </p>
                  <ul className="mt-1.5 space-y-1 text-xs">
                    {overview.marketRegimePanel.compatibleStrategies.length > 0 ? (
                      overview.marketRegimePanel.compatibleStrategies.map((cs) => (
                        <li key={cs.strategyId} className="flex items-center justify-between gap-2">
                          <span>{cs.name}</span>
                          <span className="text-[11px] tabular-nums text-zinc-500 dark:text-zinc-400">
                            {cs.score.toFixed(0)} · {cs.empiricalEvidence ? `n=${cs.regimeSampleSize}` : 'Cold-start'}
                          </span>
                        </li>
                      ))
                    ) : (
                      <li className="text-zinc-500 dark:text-zinc-400">No regime-specific matches yet.</li>
                    )}
                  </ul>
                </div>

                <div>
                  <p className="text-[11px] font-bold uppercase text-red-700 dark:text-red-400">
                    Currently Avoided / Suspended
                  </p>
                  <ul className="mt-1.5 space-y-1 text-xs">
                    {overview.marketRegimePanel.avoidedStrategies.length > 0 ? (
                      overview.marketRegimePanel.avoidedStrategies.map((as) => (
                        <li key={as.strategyId} className="text-zinc-700 dark:text-zinc-300">
                          <span className="font-semibold">{as.name}</span>:{' '}
                          <span className="text-[11px] text-zinc-500 dark:text-zinc-400">{as.reason}</span>
                        </li>
                      ))
                    ) : (
                      <li className="text-zinc-500 dark:text-zinc-400">None suspended or avoided.</li>
                    )}
                  </ul>
                </div>
              </div>
            </div>

            {/* AI Cost & Resource Management Panel (Phase 13) */}
            <div className={INNER_CARD_CLASS}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Cpu className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <h3 className="text-sm font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                    AI Budget &amp; Resource Controls
                  </h3>
                </div>
                <span className="text-xs font-semibold tabular-nums text-zinc-500 dark:text-zinc-400">
                  UTC {overview.aiBudget.dateKey}
                </span>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                <MiniStat
                  label="AI Requests Today"
                  value={
                    overview.aiBudget.trackingAvailable === false
                      ? `Unavailable / ${overview.aiBudget.dailyLimit}`
                      : `${overview.aiBudget.requestsToday} / ${overview.aiBudget.dailyLimit}`
                  }
                />
                <MiniStat
                  label="Remaining Budget"
                  value={
                    overview.aiBudget.trackingAvailable === false
                      ? '0 (Paused)'
                      : String(overview.aiBudget.remainingBudget)
                  }
                />
                <MiniStat
                  label="Screened / Added / Rej"
                  value={`${overview.aiBudget.screenedCount} / ${overview.aiBudget.acceptedCount} / ${overview.aiBudget.rejectedCount}`}
                />
                <MiniStat
                  label="Last AI Success"
                  value={overview.aiBudget.lastSuccessAt ? formatDate(overview.aiBudget.lastSuccessAt) : 'N/A'}
                />
                <MiniStat
                  label="Last Research Cycle"
                  value={overview.aiBudget.lastResearchCycleAt ? formatDate(overview.aiBudget.lastResearchCycleAt) : 'N/A'}
                />
                <MiniStat
                  label="Provider Errors"
                  value={String(overview.aiBudget.errorCount)}
                />
              </div>

              {overview.aiBudget.trackingAvailable === false && (
                <div
                  role="alert"
                  className="mt-2 rounded border border-red-300 bg-red-50 p-2 text-xs font-semibold text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
                >
                  AI research paused — usage tracking unavailable (fail-closed). Deterministic screening may continue, but paid AI calls are blocked until storage recovers.
                  {overview.aiBudget.trackingError ? ` (${overview.aiBudget.trackingError})` : ''}
                </div>
              )}
              {overview.aiBudget.billingPausedUntil && (
                <p className="mt-2 rounded border border-red-300 bg-red-50 p-2 text-xs font-semibold text-red-800 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300">
                  AI calls paused until {formatDate(overview.aiBudget.billingPausedUntil)} due to provider quota/billing error.
                </p>
              )}
              {overview.aiBudget.lastErrorMessage && !overview.aiBudget.billingPausedUntil && (
                <p className="mt-2 truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                  Last error: {overview.aiBudget.lastErrorMessage}
                </p>
              )}
            </div>
          </div>

          {/* E. Performance Charts (Single-row accessible tablist with non-color underline indicator) */}
          <div className="rounded-lg border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
            <div className="mb-3 flex flex-col gap-2">
              <h3 className="text-sm font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                Performance Analytics Charts
              </h3>
              <div
                role="tablist"
                aria-label="Performance chart views"
                className="flex flex-nowrap gap-1 overflow-x-auto border-b border-zinc-200 pb-1 dark:border-zinc-800"
              >
                {CHART_TABS.map((tab) => {
                  const selected = activeChart === tab.id;
                  return (
                    <button
                      key={tab.id}
                      id={`pi-tab-${tab.id}-${instanceId}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setActiveChart(tab.id)}
                      className={`relative flex-none whitespace-nowrap px-3 py-1.5 text-xs font-bold transition ${
                        selected
                          ? 'text-emerald-700 after:absolute after:inset-x-0 after:bottom-0 after:border-b-[3px] after:border-emerald-600 after:content-[""] dark:text-emerald-400 dark:after:border-emerald-400'
                          : 'text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100'
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div
              role="tabpanel"
              aria-labelledby={`pi-tab-${activeChart}-${instanceId}`}
              className="h-64 w-full"
            >
              {activeChart === 'equity' &&
                (overview.charts.equityCurve.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={overview.charts.equityCurve} margin={{ top: 10, right: 16, left: 8, bottom: 0 }}>
                      <defs>
                        <linearGradient id={eqGradId} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#10b981" stopOpacity={0.3} />
                          <stop offset="95%" stopColor="#10b981" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                      <YAxis width={68} tick={{ fontSize: 11 }} tickFormatter={(v) => formatCurrency(Number(v))} />
                      <Tooltip formatter={(v: number) => formatCurrency(v)} />
                      <Area type="linear" dataKey="equity" stroke="#10b981" strokeWidth={2} fill={`url(#${eqGradId})`} isAnimationActive={false} />
                    </AreaChart>
                  </ResponsiveContainer>
                ) : (
                  <EmptyState title="No equity curve points yet" body="Close simulated trades to chart simulated equity and cumulative return over time." />
                ))}

              {activeChart === 'drawdown' &&
                (overview.charts.equityCurve.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={overview.charts.equityCurve} margin={{ top: 10, right: 16, left: 8, bottom: 0 }}>
                      <defs>
                        <linearGradient id={ddGradId} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="5%" stopColor="#ef4444" stopOpacity={0.35} />
                          <stop offset="95%" stopColor="#ef4444" stopOpacity={0.02} />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                      <YAxis width={54} tick={{ fontSize: 11 }} tickFormatter={(v) => `${Number(v).toFixed(1)}%`} />
                      <Tooltip formatter={(v: number) => `${v.toFixed(2)}%`} />
                      <Area type="linear" dataKey="drawdownPct" stroke="#ef4444" strokeWidth={2} fill={`url(#${ddGradId})`} isAnimationActive={false} />
                    </AreaChart>
                  </ResponsiveContainer>
                ) : (
                  <EmptyState title="No drawdown history yet" body="Drawdown tracking starts once forward-tested paper trades close." />
                ))}

              {activeChart === 'expectancy' &&
                (overview.charts.rollingExpectancy.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={overview.charts.rollingExpectancy} margin={{ top: 10, right: 16, left: 8, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="tradeNumber" tick={{ fontSize: 11 }} tickFormatter={(v) => `#${v}`} />
                      <YAxis width={68} tick={{ fontSize: 11 }} tickFormatter={(v) => formatCurrency(Number(v))} />
                      <ReferenceLine y={0} stroke="#71717a" strokeDasharray="4 4" />
                      <Tooltip formatter={(v: number) => formatSignedCurrency(v)} />
                      <Line type="monotone" dataKey="rollingExpectancyDollars" name="Rolling Expectancy ($)" stroke="#10b981" strokeWidth={2} dot={false} isAnimationActive={false} />
                    </LineChart>
                  </ResponsiveContainer>
                ) : (
                  <EmptyState title="No rolling expectancy yet" body="Rolling 20-trade expectancy appears once closed trades accumulate." />
                ))}

              {activeChart === 'strategies' &&
                (overview.charts.strategyComparison.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={overview.charts.strategyComparison} margin={{ top: 10, right: 16, left: 8, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="name" tick={{ fontSize: 10 }} />
                      <YAxis domain={[0, 100]} width={44} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar dataKey="score" name="Optimization Score" fill="#10b981" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <EmptyState title="No strategy comparison data" body="Strategies appear here once evaluated." />
                ))}

              {activeChart === 'distribution' &&
                (overview.overallMetrics.totalTrades > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={overview.charts.winLossDistribution} margin={{ top: 10, right: 16, left: 8, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                      <YAxis allowDecimals={false} width={40} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar dataKey="count" name="Trades" fill="#6366f1" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <EmptyState title="No win/loss distribution yet" body="Complete paper trades to inspect realized R-multiple distribution." />
                ))}

              {activeChart === 'regime' &&
                (overview.charts.performanceByRegime.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={overview.charts.performanceByRegime} margin={{ top: 10, right: 16, left: 8, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="label" tick={{ fontSize: 10 }} />
                      <YAxis width={68} tick={{ fontSize: 11 }} tickFormatter={(v) => formatCurrency(Number(v))} />
                      <ReferenceLine y={0} stroke="#71717a" strokeDasharray="4 4" />
                      <Tooltip formatter={(v: number) => formatSignedCurrency(v)} />
                      <Bar dataKey="netPnl" name="Net P/L ($)" fill="#0ea5e9" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <EmptyState title="No regime attribution yet" body="Regime-tagged trades will populate performance by market regime." />
                ))}

              {activeChart === 'assetClass' &&
                (overview.charts.performanceByAssetClass.length > 0 ? (
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={overview.charts.performanceByAssetClass} margin={{ top: 10, right: 16, left: 8, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                      <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                      <YAxis width={68} tick={{ fontSize: 11 }} tickFormatter={(v) => formatCurrency(Number(v))} />
                      <ReferenceLine y={0} stroke="#71717a" strokeDasharray="4 4" />
                      <Tooltip formatter={(v: number) => formatSignedCurrency(v)} />
                      <Bar dataKey="netPnl" name="Net P/L ($)" fill="#14b8a6" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <EmptyState title="No asset class performance yet" body="US Equities and Cryptocurrency performance comparisons appear after closed trades." />
                ))}
            </div>
          </div>

          {/* D. Learning Activity Feed & F. Decision Explanation Panel */}
          <div className="grid gap-4 lg:grid-cols-2">
            {/* Learning Activity Feed */}
            <div className={INNER_CARD_CLASS}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Activity className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <h3 className="text-sm font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                    Learning Activity Feed
                  </h3>
                </div>
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  {overview.activityFeed.length} events
                </span>
              </div>

              <div className="mt-3 max-h-80 space-y-2 overflow-y-auto pr-1">
                {overview.activityFeed.length > 0 ? (
                  overview.activityFeed.map((ev) => (
                    <div
                      key={ev.id}
                      className="rounded-lg border border-zinc-200 bg-white p-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-bold text-zinc-900 dark:text-zinc-100">{ev.title}</span>
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          {formatDate(ev.createdAt)}
                        </span>
                      </div>
                      <p className="mt-1 text-zinc-600 dark:text-zinc-300">{ev.detail}</p>
                    </div>
                  ))
                ) : (
                  <EmptyState
                    title="No learning events yet"
                    body="Strategy promotions, downgrades, suspensions, regime shifts, and research cycles will appear here."
                  />
                )}
              </div>
            </div>

            {/* F. Decision Explanation Panel (non-exclusive native <details> accordion) */}
            <div className={INNER_CARD_CLASS}>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                  Decision Explanation Panel
                </h3>
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  {overview.decisionAudits.length} recent decisions
                </span>
              </div>

              <div className="mt-3 max-h-80 space-y-2 overflow-y-auto pr-1">
                {overview.decisionAudits.length > 0 ? (
                  overview.decisionAudits.map((dec) => (
                    <details
                      key={dec.id}
                      className="rounded-lg border border-zinc-200 bg-white p-2.5 text-xs dark:border-zinc-800 dark:bg-zinc-900"
                    >
                      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 font-semibold">
                        <span className="flex items-center gap-2">
                          <span className="font-bold text-zinc-900 dark:text-zinc-100">{dec.symbol}</span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${decisionOutcomeBadgeClass(
                              dec.decisionOutcome
                            )}`}
                          >
                            {dec.decisionOutcome}
                          </span>
                          {dec.strategyId && (
                            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                              {dec.strategyId}
                            </span>
                          )}
                        </span>
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                          {formatDate(dec.createdAt)}
                        </span>
                      </summary>
                      <div className="mt-2 space-y-1.5 border-t border-zinc-100 pt-2 text-zinc-700 dark:border-zinc-800 dark:text-zinc-300">
                        <p>{dec.explanation}</p>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                          {dec.marketRegime && <span>Regime: {dec.marketRegime}</span>}
                          {typeof dec.strategyScore === 'number' && (
                            <span>Score: {dec.strategyScore.toFixed(1)}/100</span>
                          )}
                          {dec.gatekeeperResult && <span>Risk Gate: {dec.gatekeeperResult}</span>}
                          {dec.failureReason && <span>Reason: {dec.failureReason}</span>}
                          {dec.tradeId && <span>Trade ID: {dec.tradeId.slice(0, 8)}</span>}
                        </div>
                      </div>
                    </details>
                  ))
                ) : (
                  <EmptyState
                    title="No autonomous decisions recorded yet"
                    body="Every candidate selection, rejection, size reduction, risk-limit block, and shadow evaluation will be explainable here."
                  />
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
