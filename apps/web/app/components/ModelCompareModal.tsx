'use client';

import { comparisonAnalysis } from '../utils/tradeLogic';
import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  Sparkles,
  AlertTriangle,
  TrendingUp,
  TrendingDown,
  Layers,
  ArrowRight,
  XCircle,
} from 'lucide-react';
import {
  AgentModelRegistryProvider,
  AssetClass,
  ModelComparisonItem,
  SetupComparisonResult,
} from '../types';
import { API_BASE_URL } from '../constants';
import { apiFetch, apiHeaders, parseJsonSafe } from '../utils/api';
import { Modal } from './ui/Modal';

type ModelCompareModalProps = {
  isOpen: boolean;
  onClose: () => void;
  symbol: string;
  assetClass?: AssetClass;
  onApplyThesis?: (analysis: ReturnType<typeof comparisonAnalysis>) => void;
};

function comparisonOptions(providers: AgentModelRegistryProvider[]) {
  return providers.flatMap((provider) =>
    provider.models.map((model) => ({
      key: provider.id + '/' + model.id,
      provider: provider.id,
      model: model.id,
      label: provider.name + ' · ' + model.name + ' (' + model.tier + ')',
      available: provider.is_configured,
      selected: provider.is_configured && model.id === provider.default_fast,
    }))
  );
}

export function ModelCompareModal({
  isOpen,
  onClose,
  symbol,
  assetClass,
  onApplyThesis,
}: ModelCompareModalProps) {
  if (!isOpen) return null;
  return (
    <ModelCompareModalContent
      key={`${symbol}:${assetClass ?? ''}`}
      onClose={onClose}
      symbol={symbol}
      assetClass={assetClass}
      onApplyThesis={onApplyThesis}
    />
  );
}

function ModelCompareModalContent({
  onClose,
  symbol,
  assetClass,
  onApplyThesis,
}: Omit<ModelCompareModalProps, 'isOpen'>) {
  const [providers, setProviders] = useState<AgentModelRegistryProvider[]>([]);
  const [loadingProviders, setLoadingProviders] = useState(true);
  const [registryVersion, setRegistryVersion] = useState(0);
  const [comparing, setComparing] = useState(false);
  const [result, setResult] = useState<SetupComparisonResult | null>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const options = comparisonOptions(providers);
  const targets = options
    .filter((option) => option.available && selected[option.key])
    .map(({ provider, model }) => ({ provider, model }));

  const compareAbortRef = useRef<AbortController | null>(null);
  const compareRequestIdRef = useRef(0);

  // Abort any in-flight comparison when modal unmounts (closes or symbol/assetClass changes).
  useEffect(() => {
    return () => {
      compareAbortRef.current?.abort();
      compareAbortRef.current = null;
    };
  }, []);

  // Hydrate model registry from GET /api/backend/agent/models when opened.
  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    async function loadProviders() {
      setLoadingProviders(true);
      try {
        const res = await apiFetch(`${API_BASE_URL}/agent/models`, {
          signal: controller.signal,
        });
        const data = await parseJsonSafe<{ source?: string; providers?: AgentModelRegistryProvider[] }>(res);
        if (!active) return;
        if (!res.ok || data?.source === 'fallback' || !data?.providers?.length) {
          setError('Could not load models. Check the agent connection and refresh models.');
          return;
        }
        const choices = comparisonOptions(data.providers);
        setProviders(data.providers);
        setSelected(Object.fromEntries(choices.map((option) => [option.key, option.selected])));
        if (!choices.some((option) => option.available)) {
          setError('Configure a provider key and a valid model, then restart the agent.');
        }
      } catch {
        if (active) setError('Could not load models. Check the agent connection and refresh models.');
      } finally {
        if (active) setLoadingProviders(false);
      }
    }

    void loadProviders();
    return () => {
      active = false;
      controller.abort();
    };
  }, [registryVersion]);

  async function handleRunComparison() {
    if (loadingProviders || comparing || !targets.length || targets.length > 5) return;

    compareAbortRef.current?.abort();
    const controller = new AbortController();
    compareAbortRef.current = controller;
    const requestId = ++compareRequestIdRef.current;

    setComparing(true);
    setError('');

    try {
      const res = await apiFetch(`${API_BASE_URL}/setups/compare`, {
        method: 'POST',
        headers: apiHeaders(),
        signal: controller.signal,
        body: JSON.stringify({
          symbol,
          assetClass,
          targets,
        }),
      });

      const payload = await parseJsonSafe<SetupComparisonResult & { message?: string }>(res);
      if (compareRequestIdRef.current !== requestId) return;

      if (!res.ok) {
        throw new Error(payload?.message || `Comparison failed with status ${res.status}`);
      }
      if (!payload || !payload.consensus || !Array.isArray(payload.comparisons)) {
        throw new Error('Received an invalid comparison response from the server.');
      }

      setResult(payload);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') return;
      if (compareRequestIdRef.current !== requestId) return;
      setError(err instanceof Error ? err.message : 'Failed to run model comparison.');
    } finally {
      if (compareRequestIdRef.current === requestId) {
        setComparing(false);
      }
    }
  }

  const validComparisonsCount = result?.consensus.modelsCompared ?? 0;

  return (
    <Modal
      open
      onClose={onClose}
      ariaLabelledBy="model-compare-modal-title"
      panelClassName="w-full max-w-6xl"
    >
      <div className="relative flex max-h-[90vh] w-full flex-col rounded-2xl border border-zinc-200 bg-white text-zinc-950 shadow-2xl dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-50">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-200 px-6 py-4 dark:border-zinc-800">
          <div className="flex items-center gap-3">
            <div className="rounded-lg bg-emerald-500/10 p-2 text-emerald-600 dark:text-emerald-400">
              <Sparkles className="h-5 w-5" />
            </div>
            <div>
              <h1 id="model-compare-modal-title" className="text-lg font-bold text-zinc-900 dark:text-zinc-100">
                Multi-Model Thesis Comparison:{' '}
                <span className="text-emerald-600 dark:text-emerald-400">{symbol}</span>
              </h1>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Compare trading theses, setups, and risk factors in parallel across configured AI providers
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close model comparison modal"
            className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-700 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Target Model Selector Bar */}
          <div className="rounded-xl border border-zinc-200 bg-zinc-50/50 p-4 dark:border-zinc-800 dark:bg-zinc-900/40">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  Select up to 5 models {loadingProviders ? '(Loading...)' : ''}
                </span>
                <button
                  type="button"
                  className="ml-3 text-xs font-semibold text-emerald-700 underline dark:text-emerald-400"
                  aria-disabled={loadingProviders || comparing}
                  onClick={() => {
                    if (loadingProviders || comparing) return;
                    setError('');
                    setLoadingProviders(true);
                    setProviders([]);
                    setSelected({});
                    setRegistryVersion((version) => version + 1);
                  }}
                >
                  Refresh models
                </button>
                <div className="mt-2 flex flex-wrap gap-4">
                  {options.map((option) => {
                    return (
                      <label
                        key={option.key}
                        className="flex items-center gap-2 text-sm font-semibold text-zinc-800 dark:text-zinc-200 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          disabled={!option.available || comparing || (!selected[option.key] && targets.length >= 5)}
                          checked={Boolean(selected[option.key])}
                          onChange={(e) =>
                            setSelected((prev) => ({
                              ...prev,
                              [option.key]: e.target.checked,
                            }))
                          }
                          className="rounded border-zinc-300 text-emerald-600 focus:ring-emerald-500"
                        />
                        <span>{option.label}</span>
                        {!option.available && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                            No Key
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              </div>

              <button
                type="button"
                onClick={handleRunComparison}
                disabled={loadingProviders || comparing || !targets.length || targets.length > 5}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-500 disabled:opacity-50"
              >
                {comparing ? (
                  <>
                    <div className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
                    <span>Analyzing in Parallel...</span>
                  </>
                ) : (
                  <>
                    <Layers className="h-4 w-4" />
                    <span>Compare Theses</span>
                  </>
                )}
              </button>
            </div>

            {error && (
              <div className="mt-3 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs font-semibold text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}
          </div>

          {/* Consensus Overview Card */}
          {result && (
            <div
              className={`rounded-xl border p-5 ${
                validComparisonsCount > 0
                  ? 'border-emerald-500/20 bg-emerald-500/5 dark:border-emerald-500/20'
                  : 'border-amber-300 bg-amber-50/70 dark:border-amber-900 dark:bg-amber-950/30'
              }`}
            >
              {validComparisonsCount > 0 ? (
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div>
                    <span className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                      Consensus Decision
                    </span>
                    <div className="mt-1 flex flex-wrap items-center gap-3">
                      <span
                        className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-extrabold ${
                          result.consensus.majorityBias === 'LONG'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                            : result.consensus.majorityBias === 'SHORT'
                              ? 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300'
                              : 'bg-zinc-100 text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200'
                        }`}
                      >
                        {result.consensus.majorityBias === 'LONG' ? (
                          <TrendingUp className="h-4 w-4" />
                        ) : result.consensus.majorityBias === 'SHORT' ? (
                          <TrendingDown className="h-4 w-4" />
                        ) : null}
                        {validComparisonsCount < 2
                          ? 'Insufficient responses for consensus'
                          : result.consensus.majorityBias === 'SPLIT' || result.consensus.majorityDirection === 'SPLIT'
                            ? 'Split decision · No majority'
                            : `Majority ${result.consensus.majorityBias} (${result.consensus.majorityDirection})`}
                      </span>

                      <span
                        className={`rounded-full px-2.5 py-0.5 text-xs font-bold ${
                          (result.consensus.agreementScore ?? 0) >= 0.8
                            ? 'border border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300'
                            : 'border border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300'
                        }`}
                      >
                        {validComparisonsCount < 2 || result.consensus.agreementScore == null
                          ? 'Agreement unavailable'
                          : `${Math.round(result.consensus.agreementScore * 100)}% direction agreement`}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-6">
                    <div>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">Valid Models</p>
                      <p className="text-lg font-bold text-zinc-900 dark:text-zinc-100">
                        {result.consensus.modelsCompared} / {result.comparisons.length}
                      </p>
                    </div>
                    <div>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">Average Confidence</p>
                      <p className="text-lg font-bold text-emerald-600 dark:text-emerald-400">
                        {Math.round(result.consensus.averageConfidence * 100)}%
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-3 text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
                  <div>
                    <p className="text-sm font-bold">No valid model theses were returned</p>
                    <p className="text-xs text-amber-800 dark:text-amber-300">
                      Every selected provider failed. Check API keys or provider errors below before retrying.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Model Comparison Columns */}
          {result && (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
              {result.comparisons.map((item: ModelComparisonItem, idx: number) => {
                const providerLabel =
                  item.provider === 'openai'
                    ? 'OpenAI'
                    : item.provider === 'anthropic'
                      ? 'Anthropic'
                      : item.provider === 'google'
                        ? 'Google'
                        : item.provider;

                const providerBadgeClass =
                  item.provider === 'openai'
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                    : item.provider === 'anthropic'
                      ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                      : 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300';

                // Render an explicit error card whenever a provider fails or returns no thesis.
                if (!item.success || !item.thesis) {
                  return (
                    <div
                      key={`${item.provider}-${item.model}-${idx}`}
                      className="flex flex-col justify-between rounded-xl border border-red-200 bg-red-50/40 p-5 shadow-sm dark:border-red-900/70 dark:bg-red-950/20"
                    >
                      <div>
                        <div className="flex items-center justify-between border-b border-red-200/70 pb-3 dark:border-red-900/60">
                          <div>
                            <span className={`rounded px-2 py-0.5 text-xs font-bold ${providerBadgeClass}`}>
                              {providerLabel}
                            </span>
                            <h4 className="mt-1 font-mono text-xs font-semibold text-zinc-600 dark:text-zinc-400">
                              {item.model}
                            </h4>
                          </div>
                          <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2.5 py-0.5 text-xs font-extrabold text-red-700 dark:bg-red-950 dark:text-red-300">
                            <XCircle className="h-3.5 w-3.5" />
                            FAILED
                          </span>
                        </div>
                        <p className="mt-3 text-xs leading-relaxed text-red-800 dark:text-red-200">
                          {item.error || 'Provider failed to return a valid trading thesis.'}
                        </p>
                      </div>
                    </div>
                  );
                }

                const thesis = item.thesis;
                const setup = thesis.setup;
                const tradePlan = thesis.tradePlan;
                const bias =
                  setup?.bias ||
                  (thesis.direction === 'BEARISH'
                    ? 'SHORT'
                    : thesis.direction === 'BULLISH'
                      ? 'LONG'
                      : 'NEUTRAL');
                const confidencePct =
                  typeof thesis.confidenceScore === 'number' && Number.isFinite(thesis.confidenceScore)
                    ? Math.round(thesis.confidenceScore * 100)
                    : null;

                return (
                  <div
                    key={`${item.provider}-${item.model}-${idx}`}
                    className="flex flex-col justify-between rounded-xl border border-zinc-200 bg-white p-5 shadow-sm transition hover:shadow-md dark:border-zinc-800 dark:bg-zinc-900/60"
                  >
                    <div>
                      {/* Provider Header */}
                      <div className="flex items-center justify-between border-b border-zinc-100 pb-3 dark:border-zinc-800/80">
                        <div>
                          <span className={`rounded px-2 py-0.5 text-xs font-bold ${providerBadgeClass}`}>
                            {providerLabel}
                          </span>
                          <h4 className="mt-1 font-mono text-xs font-semibold text-zinc-500 dark:text-zinc-400">
                            {item.model}
                          </h4>
                        </div>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-xs font-extrabold ${
                            bias === 'LONG'
                              ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                              : bias === 'SHORT'
                                ? 'bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-300'
                                : 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300'
                          }`}
                        >
                          {bias}
                        </span>
                      </div>

                      {/* Confidence Meter */}
                      <div className="mt-3">
                        <div className="flex items-center justify-between text-xs font-semibold">
                          <span className="text-zinc-500 dark:text-zinc-400">Confidence</span>
                          <span className="text-emerald-600 dark:text-emerald-400">
                            {confidencePct !== null ? `${confidencePct}%` : 'N/A'}
                          </span>
                        </div>
                        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                          <div
                            className="h-full bg-emerald-500 transition-all duration-300"
                            style={{ width: `${confidencePct ?? 0}%` }}
                          />
                        </div>
                      </div>

                      {/* Thesis */}
                      <p className="mt-3 text-xs leading-relaxed text-zinc-700 dark:text-zinc-300 line-clamp-4">
                        {thesis.thesis || 'No thesis generated.'}
                      </p>

                      {/* Setup Grid */}
                      <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
                        <div className="rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
                          <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">STOP LOSS</span>
                          <p className="font-mono font-bold text-zinc-800 dark:text-zinc-200">
                            {setup?.stopLoss || 'N/A'}
                          </p>
                        </div>
                        <div className="rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
                          <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">TAKE PROFIT</span>
                          <p className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
                            {setup?.takeProfit || 'N/A'}
                          </p>
                        </div>
                        <div className="rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
                          <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">
                            CALCULATED R:R
                          </span>
                          <p className="font-mono font-bold text-zinc-800 dark:text-zinc-200">
                            {setup?.calculatedRiskReward?.formatted || setup?.riskReward || 'N/A'}
                          </p>
                          {setup?.calculatedRiskReward?.aiEstimateDiscrepancy && setup.calculatedRiskReward.aiEstimate && (
                            <p className="mt-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                              AI est: {setup.calculatedRiskReward.aiEstimate}
                            </p>
                          )}
                        </div>
                        <div className="rounded-lg bg-zinc-50 p-2 dark:bg-zinc-800/50">
                          <span className="text-[10px] font-semibold text-zinc-500 dark:text-zinc-400">TRIGGER</span>
                          <p className="truncate font-mono font-bold text-zinc-800 dark:text-zinc-200">
                            {tradePlan?.entryTrigger || setup?.setupType || 'N/A'}
                          </p>
                        </div>
                      </div>

                      {/* Bullish & Bearish Factors */}
                      {thesis.bullishFactors && thesis.bullishFactors.length > 0 && (
                        <div className="mt-3 space-y-1">
                          <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 uppercase">
                            Bullish Factor
                          </span>
                          <p className="text-xs text-zinc-600 dark:text-zinc-400 line-clamp-1">
                            • {thesis.bullishFactors[0]}
                          </p>
                        </div>
                      )}
                      {thesis.bearishFactors && thesis.bearishFactors.length > 0 && (
                        <div className="mt-1 space-y-1">
                          <span className="text-[10px] font-bold text-red-500 dark:text-red-400 uppercase">
                            Risk Factor
                          </span>
                          <p className="text-xs text-zinc-600 dark:text-zinc-400 line-clamp-1">
                            • {thesis.bearishFactors[0]}
                          </p>
                        </div>
                      )}
                    </div>

                    {/* Apply Button — only available for valid theses */}
                    {onApplyThesis && (
                      <button
                        type="button"
                        onClick={() => {
                          onApplyThesis(comparisonAnalysis(item, result));
                          onClose();
                        }}
                        className="mt-5 inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 text-xs font-bold text-zinc-800 transition hover:border-emerald-500 hover:bg-emerald-50 hover:text-emerald-700 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-200 dark:hover:border-emerald-500 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-300"
                      >
                        <span>Apply to Desk</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {!result && !comparing && (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="rounded-full bg-zinc-100 p-4 dark:bg-zinc-900">
                <Layers className="h-8 w-8 text-zinc-400" />
              </div>
              <h3 className="mt-4 text-sm font-bold text-zinc-900 dark:text-zinc-100">
                Ready for Multi-Model Synthesis
              </h3>
              <p className="mt-1 max-w-md text-xs text-zinc-500 dark:text-zinc-400">
                Select your preferred AI providers above and click &ldquo;Compare Theses&rdquo; to evaluate {symbol} across
                independent models in parallel and see where they agree or diverge.
              </p>
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
