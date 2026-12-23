import React, { useId } from 'react';
import { Minus, ShieldCheck, Trash2, TrendingDown, TrendingUp } from 'lucide-react';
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
import { CARD_CLASS, INNER_CARD_CLASS } from '../constants';
import { LedgerEntry } from '../types';
import {
  compactCurrency,
  formatCurrency,
  formatDate,
  formatMetricRatio,
  formatPercentValue,
  formatRiskReward,
  formatSignedCurrency,
  getEquityPerformanceTone,
  pluralize,
} from '../utils/formatters';
import { formatCountMap, formatHoldingDuration, getTrustLedgerInsights } from '../utils/tradeLogic';
import { DisclosureBlock } from './ui/Blocks';
import { EmptyState } from './ui/EmptyState';
import { MiniStat } from './ui/MiniStat';

export function TrustLedgerCard({
  entries,
  onClear,
  clearing,
  onDeleteEntry,
  deletingId,
}: {
  entries: LedgerEntry[];
  onClear: () => void;
  clearing: boolean;
  onDeleteEntry: (id: string) => void;
  deletingId: string | null;
}) {
  const gradientId = `pnlGrad-${useId().replace(/:/g, '')}`;
  const insights = getTrustLedgerInsights(entries);
  const pnlTone = getEquityPerformanceTone(insights.totalProfitLoss);
  const ToneIcon =
    pnlTone.direction === 'positive'
      ? TrendingUp
      : pnlTone.direction === 'negative'
        ? TrendingDown
        : Minus;

  return (
    <section className={CARD_CLASS}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="rounded-lg bg-violet-50 p-2 text-violet-700 shadow-sm dark:bg-violet-500/10 dark:text-violet-300">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div>
            <p className="text-sm font-bold uppercase text-zinc-500 dark:text-zinc-400">Trust Ledger</p>
            <div className="mt-1 flex flex-wrap items-center gap-3">
              <h3 className="text-2xl font-bold">Closed setup record</h3>
              <span className="rounded-full bg-violet-50 px-3 py-1 text-xs font-bold text-violet-700 dark:bg-violet-500/10 dark:text-violet-300">
                {entries.length} finalized
              </span>
            </div>
          </div>
        </div>

        {entries.length > 0 && (
          <button
            type="button"
            onClick={onClear}
            disabled={clearing}
            className="inline-flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700 shadow-sm transition hover:border-red-400 hover:bg-white disabled:cursor-not-allowed disabled:opacity-50 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-300 dark:hover:border-red-700 dark:hover:bg-red-950"
          >
            <Trash2 className={`h-4 w-4 ${clearing ? 'animate-pulse' : ''}`} />
            {clearing ? 'Clearing...' : 'Clear history'}
          </button>
        )}
      </div>

      <div className="mt-6 grid gap-3 md:grid-cols-4">
        <MiniStat label="Wins" value={String(insights.totalWins)} />
        <MiniStat label="Losses" value={String(insights.totalLosses)} />
        <MiniStat label="Win Rate" value={formatPercentValue(insights.winRate, 1)} />
        <MiniStat label="Total P/L" value={formatSignedCurrency(insights.totalProfitLoss)} />
        <MiniStat label="Avg Win" value={formatCurrency(insights.averageWin)} />
        <MiniStat label="Avg Loss" value={formatCurrency(insights.averageLoss)} />
        <MiniStat label="Losses No Volume" value={String(insights.lossesMissingVolume)} />
        <MiniStat label="Losses R/R < 2" value={String(insights.lossesLowRiskReward)} />
      </div>

      <div className="mt-4 grid gap-3 md:grid-cols-3 lg:grid-cols-6">
        <MiniStat label="Sharpe Ratio" value={formatMetricRatio(insights.sharpeRatio)} />
        <MiniStat label="Sortino Ratio" value={formatMetricRatio(insights.sortinoRatio)} />
        <MiniStat label="Profit Factor" value={formatMetricRatio(insights.profitFactor, 'x')} />
        <MiniStat
          label="Max Drawdown"
          value={`${formatCurrency(insights.maxDrawdown)} (${insights.maxDrawdownPercent.toFixed(1)}%)`}
        />
        <MiniStat
          label="Avg Win Hold"
          value={formatHoldingDuration(insights.averageWinHoldingTimeMinutes)}
        />
        <MiniStat
          label="Avg Loss Hold"
          value={formatHoldingDuration(insights.averageLossHoldingTimeMinutes)}
        />
      </div>

      {insights.cumulativePnlCurve.length > 0 && (
        <div className="mt-6 rounded-lg border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-950">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <ToneIcon className={`h-4 w-4 ${pnlTone.textClass}`} aria-hidden="true" />
              <h4 className="text-sm font-bold uppercase tracking-wider text-zinc-700 dark:text-zinc-300">
                Cumulative P&amp;L Curve
              </h4>
              <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold ${pnlTone.badgeClass}`}>
                {pnlTone.label} ({formatSignedCurrency(insights.totalProfitLoss)})
              </span>
            </div>
            <span className="text-xs font-semibold tabular-nums text-zinc-500 dark:text-zinc-400">
              {pluralize(insights.cumulativePnlCurve.length, 'closed trade')}
            </span>
          </div>

          <div
            role="img"
            aria-label={`Cumulative profit and loss curve: ${pnlTone.label} performance at ${formatSignedCurrency(insights.totalProfitLoss)} across ${pluralize(insights.cumulativePnlCurve.length, 'closed trade')}.`}
            className="h-56 w-full"
          >
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={insights.cumulativePnlCurve} margin={{ top: 10, right: 12, left: 8, bottom: 0 }}>
                <defs>
                  <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={pnlTone.fill} stopOpacity={0.35} />
                    <stop offset="95%" stopColor={pnlTone.fill} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" opacity={0.18} />
                <XAxis
                  dataKey="tradeNumber"
                  tick={{ fontSize: 11 }}
                  tickFormatter={(val) => `#${val}`}
                />
                <YAxis
                  width={68}
                  tick={{ fontSize: 11 }}
                  tickFormatter={(val) =>
                    Math.abs(Number(val)) >= 100_000
                      ? compactCurrency(Number(val))
                      : formatCurrency(Number(val))
                  }
                />
                <ReferenceLine y={0} stroke="#71717a" strokeDasharray="4 4" strokeOpacity={0.65} />
                <Tooltip
                  content={({ active, payload }) => {
                    if (active && payload && payload.length) {
                      const data = payload[0].payload;
                      return (
                        <div className="rounded-lg border border-zinc-200 bg-white/95 p-2.5 text-xs shadow-lg backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/95">
                          <p className="font-bold text-zinc-900 dark:text-zinc-100">
                            Trade #{data.tradeNumber}: {data.symbol} ({data.date})
                          </p>
                          <p
                            className={`mt-1 font-semibold tabular-nums ${
                              data.tradePnl > 0
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : data.tradePnl < 0
                                  ? 'text-red-700 dark:text-red-400'
                                  : 'text-zinc-700 dark:text-zinc-300'
                            }`}
                          >
                            Trade P&amp;L: {formatSignedCurrency(data.tradePnl)}
                          </p>
                          <p className={`font-semibold tabular-nums ${pnlTone.textClass}`}>
                            Cumulative: {formatSignedCurrency(data.cumulativePnl)}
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
                  dataKey="cumulativePnl"
                  stroke={pnlTone.stroke}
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

      <div className="mt-4 grid gap-3 md:grid-cols-2">
        <DisclosureBlock label="Losses by Trigger Type" value={formatCountMap(insights.lossCountByTriggerType)} />
        <DisclosureBlock
          label="Losses by Confidence Bucket"
          value={formatCountMap(insights.lossCountByConfidenceBucket)}
        />
      </div>

      <div className="mt-6 space-y-3">
        {entries.length > 0 ? (
          entries.map((entry) => (
            <div key={entry.ledgerId} className={INNER_CARD_CLASS}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-zinc-950 px-3 py-1 text-sm font-bold text-white dark:bg-zinc-100 dark:text-zinc-950">
                    {entry.symbol}
                  </span>
                  <span className="rounded-full bg-white px-2 py-1 text-[11px] font-bold text-zinc-700 shadow-sm dark:bg-zinc-800 dark:text-zinc-300">
                    {entry.recordType}
                  </span>
                  {entry.outcome && (
                    <span
                      className={`rounded-full px-2 py-1 text-[11px] font-bold ${
                        entry.outcome === 'Win'
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                          : 'bg-red-50 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                      }`}
                    >
                      {entry.outcome}
                    </span>
                  )}
                  {(entry.brokerReconciliationRequired || entry.brokerReconciliationStatus === 'DISPUTED') && (
                    <span className="rounded-full bg-amber-100 px-2 py-1 text-[11px] font-bold text-amber-900 dark:bg-amber-950/70 dark:text-amber-300">
                      Disputed · Reconciliation Required
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase text-zinc-500 dark:text-zinc-400">
                    {formatDate(entry.updatedAt)}
                  </span>
                  <button
                    type="button"
                    aria-label={`Delete ${entry.symbol} ledger entry`}
                    title="Delete entry"
                    disabled={deletingId === entry.id}
                    onClick={() => onDeleteEntry(entry.id)}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-zinc-200 text-zinc-500 shadow-sm transition hover:border-red-400 hover:text-red-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-400 dark:hover:border-red-700 dark:hover:text-red-300"
                  >
                    <Trash2 className={`h-3.5 w-3.5 ${deletingId === entry.id ? 'animate-pulse' : ''}`} />
                  </button>
                </div>
              </div>

              <div className="mt-4 grid gap-3 md:grid-cols-5">
                <MiniStat label="Trace" value={entry.traceId ? entry.traceId.slice(0, 8) : 'N/A'} />
                <MiniStat label="Start" value={formatCurrency(entry.startPrice ?? undefined)} />
                <MiniStat label="Entry" value={formatCurrency(entry.entryPrice ?? undefined)} />
                <MiniStat label="Exit" value={formatCurrency(entry.exitPrice ?? undefined)} />
                <MiniStat label="P/L" value={formatCurrency(entry.profitLoss ?? undefined)} />
              </div>

              <div className="mt-4 grid gap-3 md:grid-cols-5">
                <MiniStat label="R/R" value={formatRiskReward(entry.riskRewardRatio)} />
                <MiniStat
                  label="Size"
                  value={
                    (entry.quantity ?? entry.positionSize) === null ||
                    (entry.quantity ?? entry.positionSize) === undefined
                      ? 'N/A'
                      : String(entry.quantity ?? entry.positionSize)
                  }
                />
                <MiniStat label="Stop Hit" value={entry.stopLossHit ? 'Yes' : 'No'} />
                <MiniStat label="Time" value={entry.timeInTrade ?? 'N/A'} />
                <MiniStat label="Closed" value={formatDate(entry.closedAt ?? entry.exitDate)} />
              </div>

              <div className="mt-4 grid gap-2">
                <DisclosureBlock label="Original Thesis" value={entry.thesis || 'No thesis saved.'} />
                {entry.lossReason && <DisclosureBlock label="Loss Reason" value={entry.lossReason} />}
                <DisclosureBlock label="Notes" value={entry.notes || entry.invalidationReason || 'N/A'} />
              </div>
            </div>
          ))
        ) : (
          <EmptyState
            title="No trust ledger records"
            body="Invalidated, expired, and closed setups will land here for review."
          />
        )}
      </div>
    </section>
  );
}
