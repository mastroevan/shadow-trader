'use client';

import React, { useState } from 'react';
import { X, ShieldCheck, Landmark, Coins, CheckCircle2, RefreshCw, AlertTriangle } from 'lucide-react';
import { BrokerAccount, BrokerStatusResult } from '../types';
import { formatCurrency } from '../utils/formatters';
import { Modal } from './ui/Modal';

type BrokerModalProps = {
  isOpen: boolean;
  onClose: () => void;
  brokerStatus: BrokerStatusResult | null;
  onRefresh?: () => Promise<void> | void;
};

function formatBrokerBalance(account: BrokerAccount | undefined, value: number | null | undefined): string {
  if (!account) return 'Unavailable';
  if (!account.isConfigured || account.isSimulated) {
    return 'Not connected';
  }
  if (account.status === 'DEGRADED') return 'Unavailable';
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return 'Unavailable';
  }
  return formatCurrency(value);
}

function executionLabel(account?: BrokerAccount): string {
  if (!account || account.status === 'DEGRADED') return 'Unavailable';
  if (account.isSimulated || !account.isConfigured) return 'Simulated (PAPER)';
  return account.isLive ? 'LIVE' : 'PAPER';
}

function ModeBadge({ account }: { account: BrokerAccount | undefined }) {
  if (!account) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2.5 py-0.5 text-xs font-bold text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
        Loading...
      </span>
    );
  }
  if (!account.isConfigured || account.isSimulated) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-bold text-amber-800 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
        Simulated (PAPER)
      </span>
    );
  }
  if (account.status === 'DEGRADED') return <span>Account unavailable</span>;
  if (account.isLive) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-red-300 bg-red-50 px-2.5 py-0.5 text-xs font-extrabold text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300">
        <AlertTriangle className="h-3 w-3" />
        LIVE Connected
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-bold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
      <CheckCircle2 className="h-3 w-3" />
      PAPER Connected
    </span>
  );
}

export function BrokerModal({
  isOpen,
  onClose,
  brokerStatus,
  onRefresh,
}: BrokerModalProps) {
  const [refreshing, setRefreshing] = useState(false);

  if (!isOpen) return null;

  async function handleRefresh() {
    if (!onRefresh || refreshing) return;
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  }

  const alpaca = brokerStatus?.alpaca;
  const coinbase = brokerStatus?.coinbase;

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      ariaLabelledBy="broker-modal-title"
      panelClassName="w-full max-w-3xl"
    >
      <div className="relative flex max-h-[90vh] w-full flex-col rounded-2xl border border-zinc-200 bg-white text-zinc-950 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 px-6 py-4 dark:border-zinc-800">
          <div className="flex items-center gap-3">
            <div className="rounded-lg bg-emerald-500/10 p-2 text-emerald-600 dark:text-emerald-400">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 id="broker-modal-title" className="text-lg font-bold text-zinc-900 dark:text-zinc-100">
                Broker Integrations & Execution Connectors
              </h1>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Paper trading and authenticated routing via Alpaca and Coinbase Advanced Trade
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {onRefresh && (
              <button
                type="button"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-bold text-zinc-700 transition hover:border-emerald-500 hover:text-emerald-700 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:border-emerald-500 dark:hover:text-emerald-300"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                {refreshing ? 'Refreshing...' : 'Refresh'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close broker modal"
              className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Connector Cards */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* Alpaca Equities Connector */}
            <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div className="rounded-lg bg-amber-500/10 p-2 text-amber-600 dark:text-amber-400">
                    <Landmark className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-zinc-900 dark:text-zinc-100">Alpaca Markets</h3>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">Equities & ETFs (US Stocks)</p>
                  </div>
                </div>
                <ModeBadge account={alpaca} />
              </div>

              <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg bg-white p-3 dark:bg-zinc-950">
                  <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">BUYING POWER</span>
                  <p className="font-mono text-sm font-bold text-zinc-900 dark:text-zinc-100">
                    {formatBrokerBalance(alpaca, alpaca?.buyingPower)}
                  </p>
                </div>
                <div className="rounded-lg bg-white p-3 dark:bg-zinc-950">
                  <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">CASH BALANCE</span>
                  <p className="font-mono text-sm font-bold text-emerald-600 dark:text-emerald-400">
                    {formatBrokerBalance(alpaca, alpaca?.cash)}
                  </p>
                </div>
              </div>

              <div className="mt-3 text-[11px] text-zinc-600 dark:text-zinc-400 space-y-1">
                <p>• Execution mode: {executionLabel(alpaca)}</p>
                <p>• Supported orders: Market, Limit, Automated Bracket (SL/TP)</p>
                <p>• Default route: AAPL, NVDA, MSFT, TSLA, SPY, QQQ</p>
              </div>
            </div>

            {/* Coinbase Advanced Trade Crypto Connector */}
            <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-5 dark:border-zinc-800 dark:bg-zinc-900/50">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <div className="rounded-lg bg-blue-500/10 p-2 text-blue-600 dark:text-blue-400">
                    <Coins className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="font-bold text-sm text-zinc-900 dark:text-zinc-100">Coinbase Advanced</h3>
                    <p className="text-[11px] text-zinc-500 dark:text-zinc-400">Cryptocurrency Spot & Pairs</p>
                  </div>
                </div>
                <ModeBadge account={coinbase} />
              </div>

              <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
                <div className="rounded-lg bg-white p-3 dark:bg-zinc-950">
                  <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">PORTFOLIO VALUE</span>
                  <p className="font-mono text-sm font-bold text-zinc-900 dark:text-zinc-100">
                    {formatBrokerBalance(coinbase, coinbase?.portfolioValue)}
                  </p>
                </div>
                <div className="rounded-lg bg-white p-3 dark:bg-zinc-950">
                  <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">USD LIQUIDITY</span>
                  <p className="font-mono text-sm font-bold text-emerald-600 dark:text-emerald-400">
                    {formatBrokerBalance(coinbase, coinbase?.cash)}
                  </p>
                </div>
              </div>

              <div className="mt-3 text-[11px] text-zinc-600 dark:text-zinc-400 space-y-1">
                <p>• Execution mode: {executionLabel(coinbase)}</p>
                <p>• Supported orders: Spot Long Market IOC, Limit GTC, Fractional Sizes</p>
                <p>• Default route: BTC/USD, ETH/USD, SOL/USD, crypto pairs</p>
              </div>
            </div>
          </div>

          {/* Smart Order Router Info */}
          <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/5 p-4 text-xs text-zinc-700 dark:text-zinc-300">
            <h4 className="font-bold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              Automated Risk Gate & Smart Order Routing
            </h4>
            <p className="mt-1 leading-relaxed">
              When transitioning a Watching setup into a paper or live broker trade, Shadow Trader re-evaluates
              the full risk gate checklist (confidence, risk/reward, volume, trend strength, direction, sizing, and loss cooldown). Passing equity setups route
              to Alpaca with bracket stops/targets attached, and spot crypto setups route to Coinbase Advanced Trade with fractional precision.
            </p>
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-zinc-200 px-6 py-4 dark:border-zinc-800">
          <p className="text-xs text-zinc-500 dark:text-zinc-400">
            Configure keys in <code className="font-mono text-[11px]">.env</code>: ALPACA_API_KEY_ID, COINBASE_API_KEY
          </p>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl bg-zinc-900 px-4 py-2 text-xs font-bold text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900"
          >
            Done
          </button>
        </div>
      </div>
    </Modal>
  );
}
