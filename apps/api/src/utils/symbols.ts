// apps/api/src/utils/symbols.ts

import type { AssetClass, Instrument, Timeframe } from "../types/market";

const STOCK_ALIASES: Record<string, string> = {
  amazon: "AMZN",
  aws: "AMZN",

  google: "GOOGL",
  alphabet: "GOOGL",

  meta: "META",
  facebook: "META",

  tesla: "TSLA",

  nvidia: "NVDA",

  apple: "AAPL",

  microsoft: "MSFT",
};

const CRYPTO_ALIASES: Record<string, string> = {
  bitcoin: "BTC",
  btc: "BTC",
  ethereum: "ETH",
  ether: "ETH",
  eth: "ETH",
  solana: "SOL",
  sol: "SOL",
  dogecoin: "DOGE",
  doge: "DOGE",
  cardano: "ADA",
  ada: "ADA",
  ripple: "XRP",
  xrp: "XRP",
  litecoin: "LTC",
  ltc: "LTC",
  chainlink: "LINK",
  link: "LINK",
  avalanche: "AVAX",
  avax: "AVAX",
  polygon: "MATIC",
  matic: "MATIC",
};

const KNOWN_CRYPTO_ASSETS = new Set(Object.values(CRYPTO_ALIASES));
const KNOWN_QUOTE_ASSETS = ["USD", "USDT", "USDC", "EUR", "BTC", "ETH"];
const KNOWN_QUOTE_SET = new Set(KNOWN_QUOTE_ASSETS);
const VALID_SYMBOL_RE = /^[A-Z0-9]+(?:[./-][A-Z0-9]+)*$/;

export function isValidTickerFormat(input: string): boolean {
  const cleaned = input.trim().toUpperCase();
  if (!cleaned || cleaned.length > 24) return false;
  return VALID_SYMBOL_RE.test(cleaned);
}

export function isCryptoInstrument(
  input: string | Pick<Instrument, "symbol" | "assetClass">,
  explicitAssetClass?: unknown
): boolean {
  if (typeof input !== "string") {
    if (input.assetClass === "crypto") return true;
    if (input.assetClass === "stock") return false;
    return resolveInstrument({ symbol: input.symbol, assetClass: explicitAssetClass }).assetClass === "crypto";
  }
  return resolveInstrument({ symbol: input, assetClass: explicitAssetClass }).assetClass === "crypto";
}

export function normalizeSymbol(input: string): string {
  const cleaned = input.trim();

  if (!cleaned) {
    return "";
  }

  const key = cleaned.toLowerCase();

  return STOCK_ALIASES[key] || cleaned.toUpperCase();
}

export function getAliasSuggestion(
  input: string
): string | null {
  const key = input.trim().toLowerCase();

  return STOCK_ALIASES[key] || CRYPTO_ALIASES[key] || null;
}

export function getCanonicalSymbolVariants(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) return [];

  const rawUpper = trimmed.toUpperCase();
  if (!isValidTickerFormat(trimmed)) {
    return [rawUpper];
  }

  const resolved = resolveInstrument({ symbol: trimmed });
  const variants = new Set<string>([rawUpper]);

  if (resolved.symbol) variants.add(resolved.symbol.toUpperCase());
  if (resolved.displaySymbol) variants.add(resolved.displaySymbol.toUpperCase());

  if (resolved.assetClass === "crypto" && resolved.baseAsset && resolved.quoteAsset) {
    const base = resolved.baseAsset.toUpperCase();
    const quote = resolved.quoteAsset.toUpperCase();
    // Historical labels can use a name on either side of a delimited pair.
    const aliasesFor = (asset: string) => new Set([
      asset,
      ...Object.keys(CRYPTO_ALIASES)
        .filter((alias) => CRYPTO_ALIASES[alias] === asset)
        .map((alias) => alias.toUpperCase()),
    ]);
    const quotes = aliasesFor(quote);
    for (const baseName of aliasesFor(base)) {
      if (quote === "USD") variants.add(baseName);
      for (const quoteName of quotes) {
        variants.add(`${baseName}-${quoteName}`);
        variants.add(`${baseName}/${quoteName}`);
      }
    }
    variants.add(`${base}${quote}`);
  } else if (resolved.assetClass === "stock" && resolved.symbol) {
    const canonicalStock = resolved.symbol.toUpperCase();
    for (const [alias, canonical] of Object.entries(STOCK_ALIASES)) {
      if (canonical === canonicalStock) {
        variants.add(alias.toUpperCase());
      }
    }
  }

  return Array.from(variants).filter(Boolean);
}

export function resolveInstrument(input: {
  symbol: string;
  assetClass?: unknown;
  exchange?: unknown;
  timeframe?: unknown;
}): Instrument {
  const cleaned = input.symbol.trim();
  const requestedAssetClass = normalizeAssetClass(input.assetClass);
  const timeframe = normalizeTimeframe(input.timeframe);

  if (!cleaned) {
    return {
      assetClass: requestedAssetClass ?? "stock",
      symbol: "",
      displaySymbol: "",
      exchange: normalizeExchange(input.exchange),
      timeframe,
    };
  }

  if (!isValidTickerFormat(cleaned)) throw new Error("Invalid ticker format.");
  const cryptoPair = parseCryptoPair(cleaned);

  if (requestedAssetClass === "crypto" || (!requestedAssetClass && cryptoPair)) {
    const pair = cryptoPair ?? {
      baseAsset: normalizeCryptoAsset(cleaned),
      quoteAsset: "USD",
    };
    const symbol = `${pair.baseAsset}-${pair.quoteAsset}`;

    return {
      assetClass: "crypto",
      symbol,
      displaySymbol: `${pair.baseAsset}/${pair.quoteAsset}`,
      baseAsset: pair.baseAsset,
      quoteAsset: pair.quoteAsset,
      exchange: normalizeExchange(input.exchange) ?? "coinbase",
      timeframe,
    };
  }

  const symbol = normalizeSymbol(cleaned);

  return {
    assetClass: "stock",
    symbol,
    displaySymbol: symbol,
    exchange: normalizeExchange(input.exchange),
    timeframe,
  };
}

function normalizeAssetClass(value: unknown): AssetClass | null {
  const normalized = String(value ?? "").trim().toLowerCase();

  if (normalized === "stock" || normalized === "stocks" || normalized === "equity") {
    return "stock";
  }

  if (normalized === "crypto" || normalized === "cryptocurrency") {
    return "crypto";
  }

  return null;
}

function normalizeTimeframe(value: unknown): Timeframe {
  const normalized = String(value ?? "").trim().toLowerCase();

  if (["1m", "5m", "15m", "1h", "1d"].includes(normalized)) {
    return normalized as Timeframe;
  }

  return "5m";
}

function normalizeExchange(value: unknown): string | undefined {
  const normalized = String(value ?? "").trim().toLowerCase();

  return normalized || undefined;
}

function parseCryptoPair(input: string): { baseAsset: string; quoteAsset: string } | null {
  const normalized = input.trim().toUpperCase().replace(/\s+/g, "");
  const key = normalized.toLowerCase();

  if (CRYPTO_ALIASES[key]) {
    return {
      baseAsset: CRYPTO_ALIASES[key],
      quoteAsset: "USD",
    };
  }

  const separated = normalized.match(/^([A-Z0-9]+)([/-])([A-Z0-9]+)$/);
  if (separated) {
    const rawBase = normalizeCryptoAsset(separated[1]);
    const separator = separated[2];
    const rawQuote = normalizeCryptoAsset(separated[3]);
    // Slash-delimited pairs with a valid quote or known crypto base are crypto pairs (e.g. BTC/USD, PEPE/USDT).
    // Hyphen-delimited tickers (e.g. BRK-B, BF-B) must only resolve as crypto when the quote is a known
    // crypto/fiat quote asset (USD/USDT/USDC/EUR/BTC/ETH) or the base is a known crypto asset.
    const isCryptoQuote = KNOWN_QUOTE_SET.has(rawQuote);
    const isKnownBase = KNOWN_CRYPTO_ASSETS.has(rawBase);
    if (separator === "/" ? (isCryptoQuote || isKnownBase) : (isCryptoQuote || isKnownBase)) {
      return {
        baseAsset: rawBase,
        quoteAsset: rawQuote,
      };
    }
    return null;
  }

  for (const quoteAsset of KNOWN_QUOTE_ASSETS) {
    if (normalized.endsWith(quoteAsset) && normalized.length > quoteAsset.length) {
      const baseAsset = normalized.slice(0, -quoteAsset.length);

      if (KNOWN_CRYPTO_ASSETS.has(baseAsset)) {
        return {
          baseAsset,
          quoteAsset,
        };
      }
    }
  }

  return KNOWN_CRYPTO_ASSETS.has(normalized)
    ? { baseAsset: normalized, quoteAsset: "USD" }
    : null;
}

function normalizeCryptoAsset(value: string): string {
  return CRYPTO_ALIASES[value.trim().toLowerCase()] ?? value.trim().toUpperCase();
}
