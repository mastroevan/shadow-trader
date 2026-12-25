'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '../constants';
import { apiFetch, apiHeaders } from '../utils/api';

type Mode = 'automatic' | 'review' | 'stopped';
export type Budget = { capital: number; dailyLoss: number; totalLoss: number };
type Status = {
  budget: Budget | null;
  researching: boolean;
  nextResearch: number;
  report: { screened: number; analyzed: number; added: string[]; errors: number; limited: boolean } | null;
  mode: Mode;
  revision: string;
  available: boolean;
  intervalMs: number;
  running: boolean;
  stopping: boolean;
  requiresReArm?: boolean;
  emergencyStop?: boolean;
  reconciledAt?: string | null;
  recovering?: boolean;
  recoveryFailed?: boolean;
  recoveryFailureCode?: string | null;
  recoveryError?: string | null;
  recoveryAttempts?: number;
  reconciliationRequired?: boolean;
  reconciliationReason?: string | null;
  emergencyStopPersistencePending?: boolean;
  emergencyStopPersistenceError?: string | null;
  emergencyStopLocalLatchActive?: boolean;
  emergencyStopDurabilityError?: string | null;
  lastScan: { at: string; actions: number; errors: number; blocked: number } | null;
};

function isValidStatus(value: unknown): value is Status {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<Status>;
  return Boolean(
    typeof candidate.revision === 'string' &&
      candidate.revision.length > 0 &&
      candidate.mode &&
      ['automatic', 'review', 'stopped'].includes(candidate.mode)
  );
}

export function usePaperAutomation(refresh: () => Promise<void>) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const request = useRef(0);
  const revision = useRef('');
  const lastScan = useRef('');

  const applyAuthoritativeStatus = useCallback(
    (data: Status) => {
      revision.current = data.revision;
      setStatus(data);
      if (data.lastScan && lastScan.current !== data.lastScan.at) {
        lastScan.current = data.lastScan.at;
        void refresh();
      }
    },
    [refresh]
  );

  const update = useCallback(
    async (mode?: Mode, budget?: Budget) => {
      const id = ++request.current;

      try {
        const response = await apiFetch(`${API_BASE_URL}/automation/${mode ? 'mode' : 'status'}`, {
          method: mode ? 'POST' : 'GET',
          headers: apiHeaders(),
          cache: 'no-store',
          body: mode ? JSON.stringify({ mode, budget, revision: revision.current }) : undefined,
          signal: AbortSignal.timeout(15000),
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) {
          if (request.current !== id) return;
          const authoritative =
            payload && typeof payload === 'object' && isValidStatus((payload as { status?: unknown }).status)
              ? ((payload as { status: Status }).status)
              : null;
          if (authoritative) {
            applyAuthoritativeStatus(authoritative);
          } else {
            setStatus(null);
          }
          const message =
            payload && typeof payload === 'object' && typeof (payload as { message?: unknown }).message === 'string'
              ? (payload as { message: string }).message
              : payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string'
                ? `Automation update rejected (${(payload as { error: string }).error}).`
                : 'Automation status unconfirmed. Check the API before relying on monitoring.';
          setError(message);
          return;
        }
        if (!isValidStatus(payload)) throw new Error('Invalid status payload');
        if (request.current !== id) return;
        applyAuthoritativeStatus(payload);
        if (mode) setError('');
        else setError((prev) => (prev.startsWith('Automation status unconfirmed') ? '' : prev));
      } catch {
        if (request.current === id) {
          setStatus(null);
          setError('Automation status unconfirmed. Check the API before relying on monitoring.');
        }
      } finally {
        if (id === request.current) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [applyAuthoritativeStatus]
  );

  const retryRecovery = useCallback(async () => {
    const id = ++request.current;
    busyRef.current = true;
    setBusy(true);
    try {
      const response = await apiFetch(`${API_BASE_URL}/automation/recover`, {
        method: 'POST',
        headers: apiHeaders(),
        cache: 'no-store',
        signal: AbortSignal.timeout(15000),
      });
      const payload = await response.json().catch(() => null);
      if (request.current !== id) return;
      const authoritative =
        payload && typeof payload === 'object' && isValidStatus((payload as { status?: unknown }).status)
          ? ((payload as { status: Status }).status)
          : null;
      if (authoritative) {
        applyAuthoritativeStatus(authoritative);
      }
      if (!response.ok) {
        const message =
          payload && typeof payload === 'object' && typeof (payload as { message?: unknown }).message === 'string'
            ? (payload as { message: string }).message
            : 'Recovery check failed; automation remains halted fail-closed.';
        setError(message);
      } else {
        setError('');
      }
    } catch {
      if (request.current === id) {
        setError('Could not reach API to retry safety recovery.');
      }
    } finally {
      if (id === request.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [applyAuthoritativeStatus]);

  useEffect(() => {
    const initial = window.setTimeout(() => {
      if (!busyRef.current) void update();
    }, 0);
    const timer = window.setInterval(() => {
      if (!busyRef.current) void update();
    }, 20000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [update]);

  return {
    status,
    busy,
    error,
    retryRecovery,
    update: (mode: Mode, budget?: Budget) => {
      busyRef.current = true;
      setBusy(true);
      return update(mode, budget);
    },
  };
}
