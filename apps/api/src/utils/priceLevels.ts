const INDICATOR_PREFIX_REGEX =
  /(?:^|[\s(,;:/-])(?:ema|sma|ma|wma|dema|tema|rsi|atr|adx|macd|vwap|bb|std|period|bar|bars|last|top)\s*[-:(]?\s*$/i;

const NON_PRICE_SUFFIX_REGEX =
  /^(?:%|(?:r|x|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|s|sec|secs|bps|pts|bar|bars)\b|-(?:day|bar|min|minute|hour|hr|period|ema|sma|ma)\b|\s+(?:day|days|bar|bars|min|mins|minutes|hour|hours|period|periods|ema|sma|ma|rsi|atr)\b)/i;

/**
 * Extracts numeric price levels from free-text trade plan strings.
 * - Prioritizes `$`-prefixed numbers when present so indicator/timeframe numbers
 *   (e.g. `EMA 20`, `5m`, `RSI 14`, `2%`, `3R`, `2x`) never hijack price extraction.
 * - When no `$`-prefixed values exist, parses plain numbers while skipping
 *   percentages, R-multiples, multipliers, timeframes, and technical indicator periods.
 */
export function parsePriceLevels(value?: string): number[] {
  if (!value) return [];

  const dollarLevels: number[] = [];
  const plainLevels: number[] = [];
  const matches = value.matchAll(/(\$?)\b(\d+(?:,\d{3})*(?:\.\d+)?)\b/g);

  for (const match of matches) {
    const hasDollar = match[1] === "$";
    const numStr = match[2];
    const startIndex = match.index ?? 0;
    const endIndex = startIndex + match[0].length;
    const after = value.slice(endIndex);

    if (NON_PRICE_SUFFIX_REGEX.test(after)) {
      continue;
    }

    if (!hasDollar) {
      const before = value.slice(Math.max(0, startIndex - 20), startIndex);
      if (INDICATOR_PREFIX_REGEX.test(before)) {
        continue;
      }
      // Also ignore numbers immediately attached to indicator letters like "EMA20" or "MA50"
      if (startIndex > 0 && /[a-z]/i.test(value[startIndex - 1])) {
        continue;
      }
    }

    const parsed = Number(numStr.replace(/,/g, ""));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      continue;
    }

    if (hasDollar) {
      dollarLevels.push(parsed);
    } else {
      plainLevels.push(parsed);
    }
  }

  return dollarLevels.length > 0 ? dollarLevels : plainLevels;
}

export function parseFirstPriceLevel(value?: string): number | null {
  const levels = parsePriceLevels(value);
  return levels.length > 0 ? levels[0] : null;
}
