'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL, LIVE_POLL_INTERVAL_MS } from '../constants';
import { InstrumentMeta, MarketSnapshotResponse } from '../types';
import { apiFetch, apiHeaders, parseJsonSafe, UnauthorizedError } from '../utils/api';

export function useMarketSnapshot({
  symbol,
  instrument,
  enabled = true,
  onSnapshot,
}: {
  symbol?: string;
  instrument?: InstrumentMeta;
  enabled?: boolean;
  onSnapshot?: (data: MarketSnapshotResponse) => void;
}) {
  const [lastLiveRefresh, setLastLiveRefresh] = useState<string | null>(null);
  const [livePolling, setLivePolling] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);

  const onSnapshotRef = useRef(onSnapshot);
  useEffect(() => {
    onSnapshotRef.current = onSnapshot;
  }, [onSnapshot]);

  const abortControllerRef = useRef<AbortController | null>(null);
  const requestIdRef = useRef(0);
  const authExpiredRef = useRef(false);

  const assetClass = instrument?.assetClass;
  const exchange = instrument?.exchange;
  const timeframe = instrument?.timeframe;

  const refreshMarketSnapshot = useCallback(async (): Promise<boolean> => {
    if (!symbol || authExpiredRef.current) return false;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const requestId = ++requestIdRef.current;

    setLivePolling(true);

    try {
      const response = await apiFetch(`${API_BASE_URL}/market/snapshot`, {
        method: 'POST',
        headers: apiHeaders(),
        signal: controller.signal,
        body: JSON.stringify({
          symbol,
          assetClass,
          exchange,
          timeframe,
        }),
      });

      if (requestId !== requestIdRef.current) return false;
      if (!response.ok) return false;

      const data = await parseJsonSafe<MarketSnapshotResponse>(response);
      if (requestId !== requestIdRef.current || !data) return false;

      setLastLiveRefresh(new Date().toISOString());
      onSnapshotRef.current?.(data);
      return true;
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        authExpiredRef.current = true;
        return false;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return false;
      }
      console.warn('Snapshot refresh failed:', err);
      return false;
    } finally {
      if (requestId === requestIdRef.current) {
        setLivePolling(false);
      }
    }
  }, [symbol, assetClass, exchange, timeframe]);

  // Connect to SSE stream
  useEffect(() => {
    authExpiredRef.current = false;

    if (!enabled || !symbol) {
      abortControllerRef.current?.abort();
      return;
    }

    const params = new URLSearchParams({
      symbol,
      ...(assetClass ? { assetClass } : {}),
      ...(exchange ? { exchange } : {}),
      ...(timeframe ? { timeframe } : {}),
    });

    const streamUrl = `${API_BASE_URL}/market/stream?${params.toString()}`;
    let eventSource: EventSource | null = null;
    let fallbackInterval: number | null = null;
    let cancelled = false;

    const startFallbackPolling = () => {
      if (cancelled || authExpiredRef.current || fallbackInterval !== null) return;
      // Probe once immediately so 401 session expiry stops polling and redirects cleanly.
      void refreshMarketSnapshot().then(() => {
        if (cancelled || authExpiredRef.current || fallbackInterval !== null) return;
        fallbackInterval = window.setInterval(() => {
          if (authExpiredRef.current) {
            if (fallbackInterval !== null) {
              window.clearInterval(fallbackInterval);
              fallbackInterval = null;
            }
            return;
          }
          void refreshMarketSnapshot();
        }, LIVE_POLL_INTERVAL_MS);
      });
    };

    try {
      eventSource = new EventSource(streamUrl);

      eventSource.addEventListener('connected', () => {
        if (cancelled) return;
        setIsStreaming(true);
        setStreamError(null);
      });

      eventSource.addEventListener('snapshot', (event: MessageEvent) => {
        if (cancelled) return;
        try {
          const data: MarketSnapshotResponse = JSON.parse(event.data);
          setLastLiveRefresh(new Date().toISOString());
          onSnapshotRef.current?.(data);
        } catch (parseErr) {
          console.warn('Failed to parse SSE snapshot payload:', parseErr);
        }
      });

      eventSource.onerror = () => {
        if (cancelled) return;
        setIsStreaming(false);
        setStreamError('SSE connection dropped, falling back to interval refresh.');
        eventSource?.close();
        eventSource = null;
        startFallbackPolling();
      };
    } catch {
      startFallbackPolling();
    }

    return () => {
      cancelled = true;
      abortControllerRef.current?.abort();
      eventSource?.close();
      if (fallbackInterval !== null) window.clearInterval(fallbackInterval);
      setIsStreaming(false);
    };
  }, [symbol, assetClass, exchange, timeframe, enabled, refreshMarketSnapshot]);

  return {
    lastLiveRefresh,
    livePolling,
    isStreaming: Boolean(enabled && symbol) && isStreaming,
    streamError,
    refreshMarketSnapshot,
  };
}
