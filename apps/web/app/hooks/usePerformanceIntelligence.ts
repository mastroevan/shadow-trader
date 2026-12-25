'use client';

import { useCallback, useEffect, useState } from 'react';
import { API_BASE_URL } from '../constants';
import type { PerformanceIntelligenceOverview } from '../types';
import { apiFetch, apiHeaders, parseJsonSafe, UnauthorizedError } from '../utils/api';

function isValidOverview(data: unknown): data is PerformanceIntelligenceOverview {
  if (!data || typeof data !== 'object') return false;
  const candidate = data as Partial<PerformanceIntelligenceOverview>;
  return Boolean(
    candidate.portfolio &&
      typeof candidate.portfolio.startingCapital === 'number' &&
      Array.isArray(candidate.strategies) &&
      candidate.charts &&
      candidate.marketRegimePanel
  );
}

export function usePerformanceIntelligence() {
  const [overview, setOverview] = useState<PerformanceIntelligenceOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [evaluating, setEvaluating] = useState(false);
  const [error, setError] = useState('');

  const loadOverview = useCallback(async () => {
    try {
      const response = await apiFetch(`${API_BASE_URL}/intelligence/overview`, {
        headers: apiHeaders(),
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        setError('');
        setOverview(null);
        return;
      }
      const data = await parseJsonSafe<PerformanceIntelligenceOverview>(response);
      if (isValidOverview(data)) {
        setOverview(data);
        setError('');
      } else {
        setOverview(null);
      }
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      setError('Performance intelligence is currently unavailable.');
    } finally {
      setLoading(false);
    }
  }, []);

  const evaluateStrategies = useCallback(async () => {
    setEvaluating(true);
    setError('');
    try {
      const response = await apiFetch(`${API_BASE_URL}/intelligence/evaluate`, {
        method: 'POST',
        headers: apiHeaders(),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        throw new Error('Strategy evaluation request failed.');
      }
      await loadOverview();
    } catch (err) {
      if (err instanceof UnauthorizedError) return;
      setError(err instanceof Error ? err.message : 'Strategy evaluation failed.');
    } finally {
      setEvaluating(false);
    }
  }, [loadOverview]);

  useEffect(() => {
    const initial = window.setTimeout(() => {
      void loadOverview();
    }, 0);
    return () => {
      window.clearTimeout(initial);
    };
  }, [loadOverview]);

  return {
    overview,
    loading,
    evaluating,
    error,
    refresh: loadOverview,
    evaluateStrategies,
  };
}
