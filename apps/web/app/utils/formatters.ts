import { SignalDetail } from '../types';

export function titleCase(value: string): string {
  return value
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function formatCurrency(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  const normalized = Object.is(value, -0) ? 0 : value;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 2,
  }).format(normalized);
}

export function formatSignedCurrency(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  const normalized = Object.is(value, -0) ? 0 : value;
  const formatted = formatCurrency(Math.abs(normalized));
  if (normalized > 0) return `+${formatted}`;
  if (normalized < 0) return `-${formatted}`;
  return formatted;
}

export function compactCurrency(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  const normalized = Object.is(value, -0) ? 0 : value;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    notation: 'compact',
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(normalized);
}

export function formatPercent(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  const normalized = Object.is(value, -0) ? 0 : value;
  return `${(normalized * 100).toFixed(2)}%`;
}

export function formatPercentValue(value?: number | null, digits = 1): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  const normalized = Object.is(value, -0) ? 0 : value;
  return `${normalized.toFixed(digits)}%`;
}

export function formatSignedPercentValue(value?: number | null, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  const normalized = Object.is(value, -0) ? 0 : value;
  const prefix = normalized > 0 ? '+' : '';
  return `${prefix}${normalized.toFixed(digits)}%`;
}

export function formatMetricRatio(value?: number | null, suffix = ''): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  const normalized = Object.is(value, -0) ? 0 : value;
  return `${normalized.toFixed(2)}${suffix}`;
}

export function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${Math.abs(count) === 1 ? singular : plural}`;
}

export function formatTradeQuantity(quantity?: number | null, assetClass?: string): string {
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity <= 0) return 'N/A';
  if (assetClass === 'crypto') {
    const formatted = Number(quantity.toFixed(4)).toString();
    return `${formatted} units`;
  }
  const formatted = Number.isInteger(quantity)
    ? quantity.toLocaleString('en-US')
    : Number(quantity.toFixed(4)).toString();
  return `${formatted} ${Math.abs(quantity) === 1 ? 'share' : 'shares'}`;
}

export type EquityPerformanceTone = {
  direction: 'positive' | 'negative' | 'flat';
  label: 'Positive' | 'Negative' | 'Flat';
  stroke: string;
  fill: string;
  textClass: string;
  badgeClass: string;
};

export function getEquityPerformanceTone(delta?: number | null): EquityPerformanceTone {
  const value = typeof delta === 'number' && Number.isFinite(delta) ? delta : 0;
  if (value > 0) {
    return {
      direction: 'positive',
      label: 'Positive',
      stroke: '#059669',
      fill: '#10b981',
      textClass: 'text-emerald-700 dark:text-emerald-400',
      badgeClass:
        'border border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300',
    };
  }
  if (value < 0) {
    return {
      direction: 'negative',
      label: 'Negative',
      stroke: '#dc2626',
      fill: '#ef4444',
      textClass: 'text-red-700 dark:text-red-400',
      badgeClass:
        'border border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950/60 dark:text-red-300',
    };
  }
  return {
    direction: 'flat',
    label: 'Flat',
    stroke: '#71717a',
    fill: '#a1a1aa',
    textClass: 'text-zinc-700 dark:text-zinc-300',
    badgeClass:
      'border border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-300',
  };
}

export function formatNumber(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  return value.toFixed(2);
}

export function formatRiskReward(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 'N/A';
  return `${value.toFixed(2)}:1`;
}

export function formatCandleTime(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function formatFeedTime(timestamp?: number | null): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return 'Unavailable';
  const date = new Date(timestamp * 1000);
  if (Number.isNaN(date.getTime())) return 'Unavailable';
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function formatFeedAge(timestamp?: number | null, fetchedAt?: string | null): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0 || !fetchedAt) return 'Age unavailable';
  const ageSeconds = (Date.parse(fetchedAt) / 1000) - timestamp;
  if (!Number.isFinite(ageSeconds)) return 'Age unavailable';
  if (ageSeconds < -60) return 'Feed clock ahead';
  if (ageSeconds < 60) return 'Under 1m old at fetch';
  if (ageSeconds < 3600) return `${Math.floor(ageSeconds / 60)}m old at fetch`;
  if (ageSeconds < 86400) return `${Math.floor(ageSeconds / 3600)}h old at fetch`;
  return `${Math.floor(ageSeconds / 86400)}d old at fetch`;
}

function parseValidDate(value?: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function formatTime(value?: string | null): string {
  const date = parseValidDate(value);
  if (!date) return '—';
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

export function formatDate(value?: string | null): string {
  const date = parseValidDate(value);
  if (!date) return '—';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

export function formatShortDate(value?: string | null): string {
  const date = parseValidDate(value);
  if (!date) return '—';
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(date);
}

export function formatAnalysisTimeframe(value: string): string {
  const normalized = value.trim().toLowerCase();
  const labels: Record<string, string> = {
    '1m': 'Based on 1-minute chart',
    '5m': 'Based on 5-minute chart',
    '15m': 'Based on 15-minute chart',
    '1h': 'Based on 1-hour chart',
    '1d': 'Based on daily chart',
  };

  return labels[normalized] ?? (normalized.includes('based on') ? value : `Based on ${value} chart`);
}

export function formatSignalValue(signal: SignalDetail): string {
  if (typeof signal.value === 'number') {
    if (signal.unit === 'ratio') return `${signal.value.toFixed(2)}x`;
    if (signal.unit === 'score') return signal.value.toFixed(2);
    if (signal.unit === 'price') return formatCurrency(signal.value);
    if (signal.unit === 'percent' || !signal.unit) return `${signal.value.toFixed(2)}%`;

    return String(signal.value);
  }

  return signal.value ? String(signal.value) : 'N/A';
}

export function parseFirstPriceLevel(value?: string): number | null {
  if (!value) return null;

  const matches = Array.from(value.matchAll(/\$?\b\d+(?:,\d{3})*(?:\.\d+)?\b/g));

  for (const match of matches) {
    const raw = match[0];
    const nextCharacter = value[Number(match.index) + raw.length]?.toLowerCase();

    if (nextCharacter === '%' || nextCharacter === 'r' || nextCharacter === 'x') {
      continue;
    }

    const parsed = Number(raw.replace(/[$,]/g, ''));

    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }

  return null;
}

export function getSafeExternalUrl(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}
