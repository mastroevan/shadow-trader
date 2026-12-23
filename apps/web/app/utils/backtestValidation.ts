export const BACKTEST_CAPITAL_MIN = 100;
export const BACKTEST_CAPITAL_MAX = 100_000_000;
export const BACKTEST_CAPITAL_DEFAULT = 10_000;

export const BACKTEST_LOOKBACK_PRESETS = [30, 60, 90, 180, 365] as const;
export const BACKTEST_LOOKBACK_MIN = 7;
export const BACKTEST_LOOKBACK_MAX = 365;
export const BACKTEST_LOOKBACK_DEFAULT = 60;

export type ValidationResult =
  | { valid: true; value: number }
  | { valid: false; error: string };

const CURRENCY_INPUT_REGEX = /^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/;

export function parseInitialCapitalInput(raw: string): ValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: `Enter an initial capital between $${BACKTEST_CAPITAL_MIN.toLocaleString('en-US')} and $${BACKTEST_CAPITAL_MAX.toLocaleString('en-US')}.`,
    };
  }
  if (trimmed.startsWith('-')) {
    return {
      valid: false,
      error: 'Initial capital must be a positive amount.',
    };
  }
  if (!CURRENCY_INPUT_REGEX.test(trimmed)) {
    return {
      valid: false,
      error: 'Enter a valid dollar amount with up to 2 decimal places (for example, 10000 or 25,000.50).',
    };
  }

  const normalized = Number(trimmed.replace(/[$,]/g, ''));
  if (!Number.isFinite(normalized) || normalized <= 0) {
    return {
      valid: false,
      error: 'Initial capital must be a finite positive number.',
    };
  }
  if (normalized < BACKTEST_CAPITAL_MIN || normalized > BACKTEST_CAPITAL_MAX) {
    return {
      valid: false,
      error: `Initial capital must be between $${BACKTEST_CAPITAL_MIN.toLocaleString('en-US')} and $${BACKTEST_CAPITAL_MAX.toLocaleString('en-US')}.`,
    };
  }

  return { valid: true, value: Number(normalized.toFixed(2)) };
}

export function formatCapitalInputValue(value: number): string {
  if (!Number.isFinite(value)) return String(BACKTEST_CAPITAL_DEFAULT);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function parseCustomLookbackInput(raw: string): ValidationResult {
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) {
    return {
      valid: false,
      error: `Enter a whole number of days between ${BACKTEST_LOOKBACK_MIN} and ${BACKTEST_LOOKBACK_MAX}.`,
    };
  }
  const days = Number(trimmed);
  if (!Number.isInteger(days) || days < BACKTEST_LOOKBACK_MIN || days > BACKTEST_LOOKBACK_MAX) {
    return {
      valid: false,
      error: `Lookback period must be between ${BACKTEST_LOOKBACK_MIN} and ${BACKTEST_LOOKBACK_MAX} days.`,
    };
  }
  return { valid: true, value: days };
}
