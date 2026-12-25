'use client';

import React from 'react';
import { usePaperAutomation } from '../hooks/usePaperAutomation';

export function PaperAutomation({ refresh }: { refresh: () => Promise<void> }) {
  const { status, busy, error, update, retryRecovery } = usePaperAutomation(refresh);
  const automatic = status?.mode === 'automatic';
  const stopped = status?.mode === 'stopped';
  const recoveryFailed = Boolean(status?.recoveryFailed);
  const reconciliationRequired = Boolean(status?.reconciliationRequired);
  const persistencePending = Boolean(status?.emergencyStopPersistencePending);
  const durabilityError = status?.emergencyStopDurabilityError ?? null;
  const needsRecovery = recoveryFailed || reconciliationRequired;
  const scan = status?.lastScan;
  const disabled = busy || !status?.available || status.stopping || needsRecovery;
  const resumeDisabled = disabled || persistencePending || Boolean(durabilityError);

  const stateLabel =
    busy || status?.stopping
      ? 'Updating…'
      : !status
        ? 'Checking status'
        : needsRecovery
          ? 'Database recovery required'
          : stopped && persistencePending
            ? 'Emergency stop active (persistence pending)'
            : stopped
              ? 'Emergency stop active'
              : !status.available
                ? 'Disabled on server'
                : automatic
                  ? 'Autonomous paper trading active · Automatic entries and exits'
                  : status.requiresReArm
                    ? 'Review entries · Explicit re-arm required'
                    : 'Review entries · Automation available (disabled)';

  return (
    <section aria-label="Paper automation" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200 bg-white p-4 text-sm dark:border-zinc-800 dark:bg-zinc-900">
      <div className="grid gap-1">
        <strong>Paper automation · {stateLabel}</strong>
        <span className="text-xs text-zinc-600 dark:text-zinc-300" role="status">
          {error || (recoveryFailed ? 'Persisted safety configuration could not be verified. All automation is halted fail-closed.' :
            reconciliationRequired ? 'Durable account configuration requires reconciliation before automation can resume.' :
            stopped ? 'Emergency stop active. All paper scans paused. Open positions remain open and unmonitored.' :
            status?.available ? `${status.budget && automatic ? 'Research + watchlist' : 'Watchlist only'} · Every ${status.intervalMs / 1000}s · ${status.running ? 'Scanning…' :
              scan ? 'Last scan ' + new Date(scan.at).toLocaleTimeString() + ' · ' + scan.actions + ' actions · ' + scan.blocked + ' blocked · ' + scan.errors + ' errors' : 'Waiting for first scan'}` :
            status ? 'Requires server automation and paper mode for both brokers.' : 'Connecting…')}
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        {stopped && !needsRecovery && (
          <button
            type="button"
            disabled={resumeDisabled}
            onClick={() => void update('review')}
            className="rounded-lg border px-3 py-2 disabled:opacity-50"
          >
            Resume review
          </button>
        )}
        <button type="button" role="switch" aria-label="Automatic paper entries" aria-checked={automatic}
          disabled={disabled || stopped} onClick={() => void update(automatic ? 'review' : 'automatic')}
          className="rounded-lg border border-emerald-600 px-3 py-2 font-semibold aria-checked:bg-emerald-700 aria-checked:text-white disabled:opacity-50">
          Auto paper entries · {status ? automatic ? 'On' : 'Off' : 'Unknown'}
        </button>
        <button type="button" disabled={stopped && !busy} onClick={() => void update('stopped')}
          className="rounded-lg bg-red-700 px-3 py-2 font-semibold text-white disabled:opacity-50">Emergency stop</button>
      </div>
      {recoveryFailed && (
        <div role="alert" className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
          <div className="grid gap-0.5">
            <span>Startup safety recovery failed — automation halted fail-closed (Emergency Stop active).</span>
            {status?.recoveryError && <span className="font-normal">{status.recoveryError}</span>}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void retryRecovery()}
            className="min-h-[32px] rounded-lg border border-red-400 bg-white px-3 py-1.5 font-bold text-red-900 hover:bg-red-100 disabled:opacity-50 dark:border-red-700 dark:bg-red-950 dark:text-red-100"
          >
            Retry recovery
          </button>
        </div>
      )}
      {!recoveryFailed && reconciliationRequired && (
        <div role="alert" className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
          <div className="grid gap-0.5">
            <span>Database recovery required — durable configuration unverified; automation paused until reconciled.</span>
            {status?.reconciliationReason && <span className="font-normal">{status.reconciliationReason}</span>}
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void retryRecovery()}
            className="min-h-[32px] rounded-lg border border-red-400 bg-white px-3 py-1.5 font-bold text-red-900 hover:bg-red-100 disabled:opacity-50 dark:border-red-700 dark:bg-red-950 dark:text-red-100"
          >
            Reconcile state
          </button>
        </div>
      )}
      {persistencePending && (
        <div role="alert" className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
          <span>
            Emergency Stop is active in memory, but database persistence failed and is retrying safely.
            {status?.emergencyStopPersistenceError ? ` (${status.emergencyStopPersistenceError})` : ''}
          </span>
          {!needsRecovery && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void retryRecovery()}
              className="min-h-[32px] rounded-lg border border-red-400 bg-white px-3 py-1.5 font-bold text-red-900 hover:bg-red-100 disabled:opacity-50 dark:border-red-700 dark:bg-red-950 dark:text-red-100"
            >
              Confirm persistence
            </button>
          )}
        </div>
      )}
      {durabilityError && (
        <div role="alert" className="w-full rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-900 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-200">
          Emergency Stop local durability check failed — remaining fail-closed. ({durabilityError})
        </div>
      )}
      {status?.requiresReArm && !automatic && !stopped && !needsRecovery && (
        <div role="status" className="w-full rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          Recovery completed — explicit re-arming required. Autonomous entries were safely disarmed after restart. Saved capital and loss limits were restored — review limits and toggle Auto paper entries to re-arm.
        </div>
      )}
      {status?.available && (
        <div className="w-full border-t border-zinc-200 pt-3 dark:border-zinc-800">
          {status.budget && (
            <div className="grid gap-1" aria-live="polite">
              <strong>AI research · {automatic ? status.researching ? 'Screening markets' : 'Enabled' : 'Paused'}</strong>
              <span>Paper capital ${status.budget.capital} · Daily loss limit ${status.budget.dailyLoss} · Total loss limit ${status.budget.totalLoss}</span>
              {status.report && <span>Last cycle · {status.report.screened} screened · {status.report.analyzed} analyzed · Added or refreshed {status.report.added.join(', ') || 'none'} · {status.report.errors} errors
                {status.report.limited && ' · Budget unavailable or exhausted'}</span>}
              {automatic && <span>Next screen due {new Date(status.nextResearch).toLocaleTimeString()}</span>}
            </div>
          )}
          {!automatic && !stopped ? (
            <details className="mt-1">
              <summary className="cursor-pointer font-bold">{status.budget ? 'Edit research limits' : 'Set up autonomous research'}</summary>
              <p className="my-2 text-xs">Simulated USD only. Screens stocks and crypto every 15 minutes with up to two billable AI analyses per cycle. Starting enables automatic paper entries for all eligible setups.</p>
              <p className="mb-3 text-xs">Limits reserve open stop risk and count losing trades in the durable intelligence ledger. Daily resets at midnight UTC. Limits pause new entries. Gaps can exceed them. Settings and performance history persist across restarts, and automatic entries require explicit re-arming after a restart.</p>
              <form className="flex flex-wrap items-end gap-3" onSubmit={event => {
                event.preventDefault();
                const data = new FormData(event.currentTarget);
                const capital = Number(data.get('capital'));
                const dailyLoss = Number(data.get('dailyLoss'));
                const totalLoss = Number(data.get('totalLoss'));
                const field = event.currentTarget.elements.namedItem('dailyLoss') as HTMLInputElement;
                field.setCustomValidity(dailyLoss > totalLoss || totalLoss > capital
                  ? 'Daily loss must be at most total loss, and total loss at most starting capital.' : '');
                if (field.reportValidity()) void update('automatic', { capital, dailyLoss, totalLoss });
              }} onInput={event => {
                (event.currentTarget.elements.namedItem('dailyLoss') as HTMLInputElement).setCustomValidity('');
              }}>
                {(['capital', 'dailyLoss', 'totalLoss'] as const).map((name, i) => (
                  <label className="grid gap-1 text-xs" key={name}>
                    {['Paper capital ($)', 'Daily loss limit ($)', 'Total loss limit ($)'][i]}
                    <input className="w-40 rounded-lg border bg-transparent p-2 text-sm" type="number" required
                      min="0.01" max="1000000000" step="0.01" name={name} defaultValue={status.budget?.[name]} />
                  </label>
                ))}
                <button disabled={disabled} className="rounded-lg bg-emerald-700 px-3 py-2 font-bold text-white">Start paper research</button>
              </form>
            </details>
          ) : !status.budget && !stopped && <span>Turn off automatic entries to set up autonomous research.</span>}
        </div>
      )}
    </section>
  );
}
