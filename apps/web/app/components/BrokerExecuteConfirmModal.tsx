'use client';

import React, { useEffect, useState } from 'react';
import { AlertTriangle, ShieldCheck, X } from 'lucide-react';
import { BrokerConfirmation, BrokerPreview, SavedWatchlistEntry } from '../types';
import { API_BASE_URL } from '../constants';
import { apiFetch, parseJsonSafe } from '../utils/api';
import { formatRiskReward } from '../utils/formatters';
import { MiniStat } from './ui/MiniStat';
import { Modal } from './ui/Modal';

type Actions = {
  submitting: boolean;
  onConfirm: (options: BrokerConfirmation) => void;
  onClose: () => void;
};

export function BrokerExecuteConfirmModal({ entry, ...actions }: Actions & { entry: SavedWatchlistEntry | null }) {
  return entry ? <PreviewLoader key={entry.id} id={entry.id} {...actions} /> : null;
}

function PreviewLoader({ id, ...actions }: Actions & { id: string }) {
  const [preview, setPreview] = useState<BrokerPreview | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const response = await apiFetch(`${API_BASE_URL}/watchlist/${encodeURIComponent(id)}/broker-preview`, {
        signal: controller.signal, cache: 'no-store',
      });
      const data = await parseJsonSafe<BrokerPreview & { message?: string }>(response);
      if (!response.ok || !data?.confirmationId || data.id !== id || !data.side) {
        throw new Error(data?.message || 'Could not verify the current order.');
      }
      if (!controller.signal.aborted) setPreview(data);
    }
    void load().catch((err) => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Order preview unavailable.');
    });
    return () => controller.abort();
  }, [id]);

  if (preview) return <BrokerExecuteConfirmModalContent preview={preview} {...actions} />;
  return (
    <Modal
      open
      onClose={actions.onClose}
      ariaLabel="Order preview"
      panelClassName="w-full max-w-md"
    >
      <div className="rounded-xl border border-zinc-200 bg-white p-6 text-zinc-900 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-100">
        <p role="status">{error || 'Checking order details and risk limits…'}</p>
        <button
          type="button"
          className="mt-4 inline-flex min-h-9 items-center rounded-lg border border-zinc-300 px-3 text-xs font-bold underline dark:border-zinc-700"
          onClick={actions.onClose}
        >
          Close
        </button>
      </div>
    </Modal>
  );
}

export function BrokerExecuteConfirmModalContent({
  preview, submitting, onConfirm, onClose,
}: Actions & { preview: BrokerPreview }) {
  const { broker: brokerName, executionMode, entryPrice, stopLoss, takeProfit, maxQuantity, confirmationId } = preview;
  const [quantityText, setQuantityText] = useState(String(maxQuantity));
  const [validationError, setValidationError] = useState('');
  const isShort = preview.side === 'SELL';
  const sideLabel = isShort ? 'SELL / SHORT' : 'BUY / LONG';

  function handleConfirmClick() {
    const quantity = Number(quantityText);
    if (!/^\d*\.?\d+$/.test(quantityText.trim()) || !Number.isFinite(quantity) || quantity <= 0 || quantity > maxQuantity) {
      setValidationError(`Enter a positive quantity up to ${maxQuantity}.`);
      return;
    }
    setValidationError('');
    onConfirm({ confirmationId, quantity, executionMode });
  }

  return (
    <Modal
      open
      onClose={onClose}
      preventDismiss={submitting}
      ariaLabelledBy="broker-confirm-modal-title"
      panelClassName="w-full max-w-lg"
    >
      <div className="w-full max-h-[90vh] overflow-y-auto rounded-2xl border border-zinc-200 bg-white p-6 text-zinc-950 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50">
        <div className="flex items-start justify-between gap-4 border-b border-zinc-200 pb-4 dark:border-zinc-800">
          <div className="flex items-center gap-3">
            <div
              className={`rounded-lg p-2 ${
                executionMode === 'LIVE'
                  ? 'bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300'
                  : 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
              }`}
            >
              {executionMode === 'LIVE' ? (
                <AlertTriangle className="h-5 w-5" />
              ) : (
                <ShieldCheck className="h-5 w-5" />
              )}
            </div>
            <div>
              <p className="text-xs font-bold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                Confirm Broker Order
              </p>
              <h1 id="broker-confirm-modal-title" className="mt-0.5 text-xl font-bold text-zinc-950 dark:text-zinc-50">
                {preview.symbol} · {sideLabel}
              </h1>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close broker confirmation"
            className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-800 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-zinc-100 px-3 py-1 text-xs font-bold text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200">
            Broker: {brokerName}
          </span>
          <span
            className={`rounded-full px-3 py-1 text-xs font-extrabold ${
              executionMode === 'LIVE'
                ? 'bg-red-100 text-red-800 dark:bg-red-950/70 dark:text-red-300'
                : 'bg-blue-100 text-blue-800 dark:bg-blue-950/70 dark:text-blue-300'
            }`}
          >
            Mode: {executionMode}
          </span>
          {preview.isSimulated && (
            <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-900 dark:bg-amber-950/60 dark:text-amber-300">
              Simulated fill
            </span>
          )}
        </div>

        {executionMode === 'LIVE' && !preview.isSimulated && (
          <div className="mt-4 rounded-lg border border-red-300 bg-red-50 p-3 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200">
            LIVE execution mode is enabled for {brokerName}. Confirming will submit a real order to your brokerage account.
          </div>
        )}

        <div className="mt-4 grid grid-cols-2 gap-3">
          <MiniStat wrap label="Entry" value={`$${entryPrice}`} />
          <MiniStat wrap label="Stop Loss" value={`$${stopLoss}`} />
          <MiniStat wrap label="Take Profit" value={`$${takeProfit}`} />
          <MiniStat wrap label="Risk/Reward" value={formatRiskReward(preview.riskRewardRatio)} />
        </div>

        <label className="mt-4 grid gap-1.5 text-xs font-bold uppercase text-zinc-600 dark:text-zinc-300">
          Order Quantity ({isShort ? 'units to short' : 'units to buy'})
          <input
            type="text"
            inputMode="decimal"
            value={quantityText}
            onChange={(e) => setQuantityText(e.target.value)}
            placeholder={String(maxQuantity)}
            disabled={submitting}
            className="min-h-11 rounded-lg border border-zinc-300 bg-white px-3 text-sm font-bold text-zinc-950 outline-none transition focus:border-emerald-600 focus:ring-4 focus:ring-emerald-100 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-50 dark:focus:border-emerald-500 dark:focus:ring-emerald-500/20"
          />
          <span className="text-[11px] font-medium normal-case text-zinc-500 dark:text-zinc-400">
            Risk-sized maximum: {maxQuantity} units.
          </span>
        </label>

        {validationError && (
          <p className="mt-2 text-xs font-semibold text-red-700 dark:text-red-400">{validationError}</p>
        )}

        <div className="mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="inline-flex min-h-10 items-center justify-center rounded-lg border border-zinc-300 bg-white px-4 text-xs font-bold text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={handleConfirmClick}
            className={`inline-flex min-h-10 items-center justify-center rounded-lg px-4 text-xs font-bold text-white shadow-sm transition disabled:cursor-not-allowed disabled:opacity-50 ${
              executionMode === 'LIVE'
                ? 'bg-red-700 hover:bg-red-800'
                : 'bg-emerald-700 hover:bg-emerald-800'
            }`}
          >
            {submitting
              ? 'Submitting Order...'
              : `Confirm ${executionMode} ${isShort ? 'Short' : 'Buy'} via ${brokerName}`}
          </button>
        </div>
      </div>
    </Modal>
  );
}
