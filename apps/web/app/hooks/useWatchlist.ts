'use client';

import { useCallback, useRef, useState } from 'react';
import { API_BASE_URL } from '../constants';
import {
  BrokerConfirmation,
  LedgerEntry,
  SavedWatchlistEntry,
  ToastState,
  TradeEntry,
  WatchlistStatus,
} from '../types';
import { formatCurrency, parseFirstPriceLevel } from '../utils/formatters';
import { apiFetch, apiHeaders, parseJsonSafe, UnauthorizedError } from '../utils/api';
import { isShortDirection, isTriggeredReviewStatus } from '../utils/tradeLogic';

export function useWatchlist({
  onError,
}: {
  onError?: (msg: string) => void;
} = {}) {
  const [watchlistEntries, setWatchlistEntries] = useState<SavedWatchlistEntry[]>([]);
  const [tradeEntries, setTradeEntries] = useState<TradeEntry[]>([]);
  const [ledgerEntries, setLedgerEntries] = useState<LedgerEntry[]>([]);
  const [loadingWatchlist, setLoadingWatchlist] = useState(false);
  const [updatingWatchlistStatusId, setUpdatingWatchlistStatusId] = useState<string | null>(null);
  const [executingBrokerId, setExecutingBrokerId] = useState<string | null>(null);
  const [evaluatingGateId, setEvaluatingGateId] = useState<string | null>(null);
  const [clearingLedger, setClearingLedger] = useState(false);
  const [deletingLedgerId, setDeletingLedgerId] = useState<string | null>(null);
  const [closingTradeId, setClosingTradeId] = useState<string | null>(null);
  const [updatingPaperTradeId, setUpdatingPaperTradeId] = useState<string | null>(null);
  const [quantityDrafts, setQuantityDrafts] = useState<Record<string, string>>({});
  const [markPriceDrafts, setMarkPriceDrafts] = useState<Record<string, string>>({});
  const [pendingConfirmationEntry, setPendingConfirmationEntry] = useState<SavedWatchlistEntry | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const knownPendingIds = useRef<Set<string>>(new Set());
  const knownWarningKeys = useRef<Set<string>>(new Set());

  const showToast = useCallback((nextToast: Omit<ToastState, 'id'>) => {
    setToast({
      ...nextToast,
      id: Date.now(),
    });
  }, []);

  const showWorkflowToasts = useCallback((entries: SavedWatchlistEntry[]) => {
    const warningEntry = entries.find((entry) => {
      if (!entry.triggerWarning || !entry.triggerWarningAt) return false;
      return !knownWarningKeys.current.has(`${entry.id}:${entry.triggerWarningAt}`);
    });
    entries.forEach((entry) => {
      if (entry.triggerWarning && entry.triggerWarningAt) {
        knownWarningKeys.current.add(`${entry.id}:${entry.triggerWarningAt}`);
      }
    });

    if (warningEntry) {
      showToast({
        type: 'warning',
        title: `Setup trigger blocked: ${warningEntry.symbol}`,
        body: warningEntry.triggerWarning ?? 'Invalid stop or target levels.',
      });
    }

    const pendingEntries = entries.filter((entry) =>
      isTriggeredReviewStatus(entry.status) && entry.gateStatus === 'APPROVED');
    setPendingConfirmationEntry(current => pendingEntries.find(entry => entry.id === current?.id) ?? null);
    const newestPendingEntry = pendingEntries.find((entry) => !knownPendingIds.current.has(entry.id));

    pendingEntries.forEach((entry) => knownPendingIds.current.add(entry.id));

    if (!newestPendingEntry) return;

    showToast({
      type: 'success',
      title: `Trade setup triggered: ${newestPendingEntry.symbol}`,
      body: `Entry: ${formatCurrency(newestPendingEntry.triggerPrice ?? newestPendingEntry.startPrice ?? undefined)} | Stop: ${formatCurrency(parseFirstPriceLevel(newestPendingEntry.stopLossTrigger) ?? undefined)} | Target: ${formatCurrency(parseFirstPriceLevel(newestPendingEntry.takeProfitTrigger) ?? undefined)}`,
    });
    setQuantityDrafts((drafts) => ({
      ...drafts,
      [newestPendingEntry.id]: drafts[newestPendingEntry.id] ?? String(newestPendingEntry.positionSize ?? 20),
    }));
    setPendingConfirmationEntry(newestPendingEntry);
  }, [showToast]);

  const loadWorkflow = useCallback(async () => {
    setLoadingWatchlist(true);

    try {
      const [watchlistResponse, tradeResponse, ledgerResponse] = await Promise.all([
        apiFetch(`${API_BASE_URL}/watchlist`, { headers: apiHeaders() }),
        apiFetch(`${API_BASE_URL}/trade-list`, { headers: apiHeaders() }),
        apiFetch(`${API_BASE_URL}/trust-ledger`, { headers: apiHeaders() }),
      ]);

      if (watchlistResponse.ok) {
        const data = (await parseJsonSafe<{ entries?: SavedWatchlistEntry[] }>(watchlistResponse)) ?? {};
        const entries = data.entries ?? [];
        setWatchlistEntries(entries);
        showWorkflowToasts(entries);
      }

      if (tradeResponse.ok) {
        const data = (await parseJsonSafe<{ entries?: TradeEntry[] }>(tradeResponse)) ?? {};
        setTradeEntries(data.entries ?? []);
      }

      if (ledgerResponse.ok) {
        const data = (await parseJsonSafe<{ entries?: LedgerEntry[] }>(ledgerResponse)) ?? {};
        setLedgerEntries(data.entries ?? []);
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      // The watchlist is useful when available, but analysis should still work without it.
    } finally {
      setLoadingWatchlist(false);
    }
  }, [showWorkflowToasts]);

  const handleEvaluateRiskGate = useCallback(async (entryId: string) => {
    setEvaluatingGateId(entryId);

    try {
      const response = await apiFetch(`${API_BASE_URL}/watchlist/${entryId}/evaluate-gate`, {
        method: 'POST',
        headers: apiHeaders(),
      });

      const data = (await parseJsonSafe<{
        entry?: SavedWatchlistEntry;
        evaluation?: { approved?: boolean; reasons?: string[] };
        message?: string;
      }>(response)) ?? {};
      if (!response.ok || !data.entry) {
        throw new Error(data.message || 'Failed to evaluate risk gate.');
      }

      const updatedEntry = data.entry;
      setWatchlistEntries((entries) =>
        entries.map((item) => (item.id === entryId ? updatedEntry : item))
      );

      const isApproved = data.evaluation?.approved || updatedEntry.gateStatus === 'APPROVED';
      showToast({
        type: isApproved ? 'success' : 'warning',
        title: `Risk Gate: ${updatedEntry.symbol} ${isApproved ? 'Approved' : 'Rejected'}`,
        body: isApproved
          ? `Trade approved. Sized ${updatedEntry.positionSize ?? 0} units at ${formatCurrency(updatedEntry.entryPrice ?? undefined)}.`
          : data.evaluation?.reasons?.join(', ') || 'Trade failed one or more risk checks.',
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const msg = err instanceof Error ? err.message : 'Could not evaluate risk gate.';
      onError?.(msg);
    } finally {
      setEvaluatingGateId(null);
    }
  }, [onError, showToast]);

  const handleUpdateWatchlistStatus = useCallback(async (entryId: string, status: WatchlistStatus) => {
    setUpdatingWatchlistStatusId(entryId);

    try {
      const response = await apiFetch(`${API_BASE_URL}/watchlist/${entryId}/status`, {
        method: 'PATCH',
        headers: apiHeaders(),
        body: JSON.stringify({ status }),
      });

      const data = (await parseJsonSafe<{
        entry?: SavedWatchlistEntry | TradeEntry | LedgerEntry;
        message?: string;
        error?: string;
      }>(response)) ?? {};

      if (!response.ok || !data.entry) {
        throw new Error(data.message ?? data.error ?? 'Could not update this watchlist status.');
      }

      setWatchlistEntries((entries) => entries.filter((entry) => entry.id !== entryId));
      if (data.entry.status === 'Triggered') {
        setTradeEntries((entries) => [
          data.entry as TradeEntry,
          ...entries.filter((entry) => entry.id !== entryId),
        ]);
      } else {
        setLedgerEntries((entries) => [data.entry as LedgerEntry, ...entries]);
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const message = err instanceof Error ? err.message : 'Could not update this watchlist status.';
      onError?.(message);
    } finally {
      setUpdatingWatchlistStatusId(null);
    }
  }, [onError]);

  const handleConfirmOpenTrade = useCallback(async (entry: SavedWatchlistEntry) => {
    const quantity = Number(quantityDrafts[entry.id] ?? entry.positionSize ?? 20);

    if (!Number.isFinite(quantity) || quantity <= 0) {
      onError?.('Enter a valid quantity before opening this trade.');
      return;
    }

    setUpdatingWatchlistStatusId(entry.id);

    try {
      const response = await apiFetch(`${API_BASE_URL}/watchlist/${entry.id}/paper-trade`, {
        method: 'POST',
        headers: apiHeaders(),
        body: JSON.stringify({
          entryPrice: entry.triggerPrice ?? entry.startPrice,
          quantity,
          notes: entry.triggerReason
            ? `Opened after trigger confirmation: ${entry.triggerReason}`
            : 'Opened from saved setup.',
        }),
      });

      const data = (await parseJsonSafe<{ entry?: TradeEntry; message?: string; error?: string }>(response)) ?? {};

      if (!response.ok || !data.entry) {
        throw new Error(data.message ?? data.error ?? 'Could not open this paper trade.');
      }

      setWatchlistEntries((entries) => entries.filter((currentEntry) => currentEntry.id !== entry.id));
      setTradeEntries((entries) => [
        data.entry!,
        ...entries.filter((currentEntry) => currentEntry.id !== entry.id),
      ]);
      setPendingConfirmationEntry((currentEntry) => (currentEntry?.id === entry.id ? null : currentEntry));
      setQuantityDrafts((drafts) => {
        const nextDrafts = { ...drafts };
        delete nextDrafts[entry.id];
        return nextDrafts;
      });
      const verb = isShortDirection(entry.direction) ? 'Shorted' : 'Bought';
      showToast({
        type: 'success',
        title: `Paper trade opened: ${entry.symbol}`,
        body: `${verb} ${quantity} units at ${formatCurrency(entry.triggerPrice ?? entry.startPrice ?? undefined)}.`,
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const message = err instanceof Error ? err.message : 'Could not open this paper trade.';
      onError?.(message);
    } finally {
      setUpdatingWatchlistStatusId(null);
    }
  }, [onError, quantityDrafts, showToast]);

  const handleSkipPendingConfirmation = useCallback(async (entry: SavedWatchlistEntry) => {
    setUpdatingWatchlistStatusId(entry.id);

    try {
      const response = await apiFetch(`${API_BASE_URL}/watchlist/${entry.id}/skip-confirmation`, {
        method: 'POST',
        headers: apiHeaders(),
      });

      const data = (await parseJsonSafe<{ entry?: SavedWatchlistEntry; message?: string; error?: string }>(response)) ?? {};

      if (!response.ok || !data.entry) {
        throw new Error(data.message ?? data.error ?? 'Could not skip this setup.');
      }

      setWatchlistEntries((entries) =>
        entries.map((currentEntry) => (currentEntry.id === entry.id ? data.entry! : currentEntry))
      );
      setPendingConfirmationEntry((currentEntry) => (currentEntry?.id === entry.id ? null : currentEntry));
      setQuantityDrafts((drafts) => {
        const nextDrafts = { ...drafts };
        delete nextDrafts[entry.id];
        return nextDrafts;
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const message = err instanceof Error ? err.message : 'Could not skip this setup.';
      onError?.(message);
    } finally {
      setUpdatingWatchlistStatusId(null);
    }
  }, [onError]);

  const handleCloseTrade = useCallback(async (entryId: string, outcome: 'Win' | 'Loss') => {
    setClosingTradeId(entryId);

    try {
      const trade = tradeEntries.find((entry) => entry.id === entryId);
      const response = await apiFetch(`${API_BASE_URL}/trade-list/${entryId}/close`, {
        method: 'PATCH',
        headers: apiHeaders(),
        body: JSON.stringify({
          outcome,
          exitPrice: trade?.currentPrice ?? trade?.entryPrice ?? null,
          notes: trade?.notes ?? '',
        }),
      });

      const data = (await parseJsonSafe<{ entry?: LedgerEntry | TradeEntry; pending?: boolean; message?: string; error?: string }>(response)) ?? {};

      if (!response.ok || !data.entry) {
        throw new Error(data.message ?? data.error ?? 'Could not close this trade.');
      }

      if (response.status === 202 || data.pending) {
        await loadWorkflow();
        showToast({ type: 'warning', title: 'Broker close pending', body: 'The trade remains active until the exit fill is confirmed. Use Sync Broker to refresh its state.' });
        return;
      }

      if (!('recordType' in data.entry)) throw new Error('Broker exit has not been confirmed.');
      const closedEntry = data.entry;
      const resolvedOutcome = closedEntry.outcome ?? outcome;

      setTradeEntries((entries) => entries.filter((entry) => entry.id !== entryId));
      setLedgerEntries((entries) => [closedEntry, ...entries]);
      showToast({
        type: resolvedOutcome === 'Win' ? 'success' : 'warning',
        title: `Trade closed: ${closedEntry.symbol} (${resolvedOutcome})`,
        body: `Realized P&L: ${formatCurrency(closedEntry.profitLoss ?? 0)} (${closedEntry.profitLossPercent ? `${(closedEntry.profitLossPercent * 100).toFixed(1)}%` : '0%'}).`,
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const message = err instanceof Error ? err.message : 'Could not close this trade.';
      onError?.(message);
    } finally {
      setClosingTradeId(null);
    }
  }, [loadWorkflow, onError, showToast, tradeEntries]);

  const handleUpdatePaperTrade = useCallback(async (entryId: string) => {
    const currentPrice = Number(markPriceDrafts[entryId]);

    if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
      onError?.('Enter a valid mark price before updating the paper trade.');
      return;
    }

    setUpdatingPaperTradeId(entryId);

    try {
      const response = await apiFetch(`${API_BASE_URL}/paper-trades/${entryId}`, {
        method: 'PATCH',
        headers: apiHeaders(),
        body: JSON.stringify({ currentPrice }),
      });

      const data = (await parseJsonSafe<{ entry?: TradeEntry; message?: string; error?: string }>(response)) ?? {};

      if (!response.ok || !data.entry) {
        throw new Error(data.message ?? data.error ?? 'Could not update this paper trade.');
      }

      setTradeEntries((entries) =>
        entries.map((entry) => (entry.id === entryId ? data.entry! : entry))
      );
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const message = err instanceof Error ? err.message : 'Could not update this paper trade.';
      onError?.(message);
    } finally {
      setUpdatingPaperTradeId(null);
    }
  }, [markPriceDrafts, onError]);

  const handleDeleteLedgerEntry = useCallback(async (id: string) => {
    setDeletingLedgerId(id);

    try {
      const response = await apiFetch(`${API_BASE_URL}/trust-ledger/${id}`, {
        method: 'DELETE',
        headers: apiHeaders(),
      });

      if (!response.ok && response.status !== 404) {
        const data = (await parseJsonSafe<{ message?: string; error?: string }>(response)) ?? {};
        throw new Error(data.message ?? data.error ?? 'Could not delete the ledger entry.');
      }

      setLedgerEntries((entries) => entries.filter((entry) => entry.id !== id));
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const message = err instanceof Error ? err.message : 'Could not delete the ledger entry.';
      onError?.(message);
    } finally {
      setDeletingLedgerId(null);
    }
  }, [onError]);

  const handleClearTrustLedger = useCallback(async () => {
    const confirmed = window.confirm('Clear all trust ledger history? This cannot be undone.');
    if (!confirmed) return;

    setClearingLedger(true);

    try {
      const response = await apiFetch(`${API_BASE_URL}/trust-ledger`, {
        method: 'DELETE',
        headers: apiHeaders(),
      });

      if (!response.ok) {
        const data = (await parseJsonSafe<{ message?: string; error?: string }>(response)) ?? {};
        throw new Error(data.message ?? data.error ?? 'Could not clear the trust ledger.');
      }

      setLedgerEntries([]);
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      const message = err instanceof Error ? err.message : 'Could not clear the trust ledger.';
      onError?.(message);
    } finally {
      setClearingLedger(false);
    }
  }, [onError]);

  const [brokerStatus, setBrokerStatus] = useState<import('../types').BrokerStatusResult | null>(null);

  const fetchBrokerStatus = useCallback(async () => {
    try {
      const res = await apiFetch(`${API_BASE_URL}/brokers/status`, { headers: apiHeaders() });
      if (res.ok) {
        const data = await parseJsonSafe<import('../types').BrokerStatusResult>(res);
        if (data) setBrokerStatus(data);
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      // Graceful fallback if broker route isn't available
    }
  }, []);

  const handleExecuteBrokerTrade = useCallback(
    async (
      id: string,
      options: BrokerConfirmation
    ): Promise<boolean | 'stale'> => {
      setExecutingBrokerId(id);
      try {
        const response = await apiFetch(`${API_BASE_URL}/watchlist/${id}/broker-execute`, {
          method: 'POST',
          headers: apiHeaders(),
          body: JSON.stringify(options),
        });

        if (response.status === 409 || response.status === 404) {
          showToast({ type: 'warning', title: 'Order changed', body: 'Review the refreshed setup before confirming again.' });
          await loadWorkflow();
          return 'stale';
        }

        if (response.status === 422) {
          const data = (await parseJsonSafe<{ reasons?: string[]; message?: string }>(response)) ?? {};
          showToast({
            type: 'warning',
            title: 'Risk Gate Rejected Order',
            body: data.reasons?.join(', ') || data.message || 'Setup failed risk gate.',
          });
          return false;
        }

        if (!response.ok) {
          const data = (await parseJsonSafe<{ message?: string }>(response)) ?? {};
          throw new Error(data.message || 'Broker execution failed.');
        }

        const data = (await parseJsonSafe<{
          order?: { broker?: string; qty?: number; status?: string };
          entry?: { symbol?: string };
        }>(response)) ?? {};
        showToast({
          type: 'success',
          title: `Order Executed via ${data.order?.broker || 'Broker'}`,
          body: `${data.entry?.symbol ?? ''} | Size: ${data.order?.qty ?? ''} | Status: ${data.order?.status ?? ''}`,
        });

        await loadWorkflow();
        return true;
      } catch (err) {
        if (err instanceof UnauthorizedError) return false;
        const message = err instanceof Error ? err.message : 'Broker execution failed.';
        onError?.(message);
        return false;
      } finally {
        setExecutingBrokerId(null);
      }
    },
    [loadWorkflow, onError, showToast]
  );

  const handleSyncBrokerTrade = useCallback(
    async (id: string) => {
      try {
        const res = await apiFetch(`${API_BASE_URL}/trade-list/${id}/broker-sync`, {
          method: 'POST',
          headers: apiHeaders(),
        });
        if (res.ok) {
          showToast({
            type: 'success',
            title: 'Broker Synchronized',
            body: 'Trade fill status and mark price synced with broker.',
          });
          await loadWorkflow();
        } else {
          const data = (await parseJsonSafe<{ message?: string }>(res)) ?? {};
          throw new Error(data.message || 'Broker sync failed.');
        }
      } catch (err) {
        if (err instanceof UnauthorizedError) return;
        const message = err instanceof Error ? err.message : 'Broker sync failed.';
        onError?.(message);
      }
    },
    [loadWorkflow, onError, showToast]
  );

  return {
    watchlistEntries,
    tradeEntries,
    ledgerEntries,
    loadingWatchlist,
    updatingWatchlistStatusId,
    executingBrokerId,
    evaluatingGateId,
    clearingLedger,
    deletingLedgerId,
    closingTradeId,
    updatingPaperTradeId,
    quantityDrafts,
    markPriceDrafts,
    pendingConfirmationEntry,
    brokerStatus,
    toast,
    setToast,
    setWatchlistEntries,
    setTradeEntries,
    setLedgerEntries,
    setQuantityDrafts,
    setMarkPriceDrafts,
    setPendingConfirmationEntry,
    loadWorkflow,
    fetchBrokerStatus,
    handleEvaluateRiskGate,
    handleUpdateWatchlistStatus,
    handleConfirmOpenTrade,
    handleSkipPendingConfirmation,
    handleCloseTrade,
    handleUpdatePaperTrade,
    handleDeleteLedgerEntry,
    handleClearTrustLedger,
    handleExecuteBrokerTrade,
    handleSyncBrokerTrade,
    showToast,
  };
}

