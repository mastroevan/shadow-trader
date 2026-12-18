import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

const DEFAULT_API_BASE_URL = "http://127.0.0.1:3001";
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_ANALYZE_TIMEOUT_MS = 110_000;

export function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

export function normalizeApiBaseUrl(raw = process.env.API_BASE_URL ?? process.env.API_URL) {
  const value = String(raw || DEFAULT_API_BASE_URL).trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid API_BASE_URL: "${value}". Expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported API_BASE_URL protocol "${parsed.protocol}". Use http:// or https://.`);
  }
  return value;
}

export function sanitizeUrlForArtifact(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return rawUrl;
  }
}

async function readEnvFileKey(envPath, keyNames) {
  let content;
  try {
    content = await readFile(envPath, "utf8");
  } catch {
    return null;
  }

  for (const name of keyNames) {
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (key !== name) continue;
      let val = line.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val) return { key: val, source: `${path.basename(envPath)}:${name}` };
    }
  }
  return null;
}

export async function resolveApiKey(env = process.env, cwd = process.cwd()) {
  const internalKey = String(env.INTERNAL_API_KEY ?? "").trim();
  if (internalKey) return { key: internalKey, source: "env:INTERNAL_API_KEY" };

  const legacyKey = String(env.SHADOW_TRADER_API_KEY ?? "").trim();
  if (legacyKey) return { key: legacyKey, source: "env:SHADOW_TRADER_API_KEY" };

  const fromDotEnv = await readEnvFileKey(path.join(cwd, ".env"), [
    "INTERNAL_API_KEY",
    "SHADOW_TRADER_API_KEY",
  ]);
  if (fromDotEnv) return fromDotEnv;

  return { key: "", source: "none" };
}

export function parseTimeoutMs(raw, fallback) {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 500 ? Math.floor(parsed) : fallback;
}

export class ProofHttpError extends Error {
  constructor(message, { status, route, data }) {
    super(message);
    this.name = "ProofHttpError";
    this.status = status;
    this.route = route;
    this.data = data;
  }
}

export async function requestJson(apiBaseUrl, route, options = {}, config = {}) {
  const isAnalyze = route.includes("/analyze") || route.includes("/compare");
  const defaultTimeout = isAnalyze ? DEFAULT_ANALYZE_TIMEOUT_MS : DEFAULT_REQUEST_TIMEOUT_MS;
  const timeoutMs = parseTimeoutMs(config.timeoutMs ?? process.env.PROOF_TIMEOUT_MS, defaultTimeout);
  const apiKey = config.apiKey ?? "";
  const url = `${apiBaseUrl}${route.startsWith("/") ? route : `/${route}`}`;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request to ${route} timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const headers = {
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(apiKey ? { "x-api-key": apiKey } : {}),
      ...(options.headers ?? {}),
    };

    const response = await fetch(url, {
      ...options,
      redirect: "error",
      headers,
      signal: controller.signal,
    });

    if (response.status === 204) {
      return { status: 204, data: null };
    }

    // Consume response body inside the same timeout window so stalled bodies fail promptly.
    const text = await response.text();
    let data = null;
    if (text.trim()) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new ProofHttpError(
          `${route} returned non-JSON response (HTTP ${response.status}): ${text.slice(0, 200)}`,
          { status: response.status, route, data: text.slice(0, 200) }
        );
      }
    }

    if (!response.ok) {
      const detail =
        data && typeof data === "object" && "message" in data
          ? `${data.error ?? "ERROR"}: ${data.message}`
          : JSON.stringify(data);
      const hint =
        response.status === 401
          ? " Set INTERNAL_API_KEY (or SHADOW_TRADER_API_KEY) matching the API server."
          : "";
      throw new ProofHttpError(`${route} failed with HTTP ${response.status} (${detail}).${hint}`, {
        status: response.status,
        route,
        data,
      });
    }

    return { status: response.status, data };
  } catch (error) {
    if (timedOut) {
      throw new Error(`${route} timed out after ${timeoutMs}ms (including response body read).`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function parseFirstPriceLevel(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const dollarMatch = text.match(/\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)/);
  if (dollarMatch) {
    const num = Number(dollarMatch[1].replace(/,/g, ""));
    return Number.isFinite(num) && num > 0 ? num : null;
  }
  const plainMatches = text.matchAll(/(?<![A-Za-z0-9$.])(\d+(?:,\d{3})*(?:\.\d+)?)(?!\s*[%RrXxMmHhDd])/g);
  for (const match of plainMatches) {
    const num = Number(match[1].replace(/,/g, ""));
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

export function isShortDirection(direction) {
  const upper = String(direction ?? "").trim().toUpperCase();
  return upper.includes("BEAR") || upper.includes("SHORT");
}

function sanitizeNewsList(news) {
  if (!Array.isArray(news)) return [];
  return news
    .filter((item) => item && typeof item === "object")
    .slice(0, 5)
    .map((item) => {
      let safeUrl;
      if (typeof item.url === "string" && item.url.trim()) {
        try {
          const parsed = new URL(item.url.trim());
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            safeUrl = parsed.toString();
          }
        } catch {
          safeUrl = undefined;
        }
      }
      return {
        headline: typeof item.headline === "string" ? item.headline.slice(0, 500) : undefined,
        source: typeof item.source === "string" ? item.source.slice(0, 120) : undefined,
        url: safeUrl,
      };
    });
}

/**
 * Builds a POST /api/watchlist payload strictly from real analysis output without
 * fabricating missing risk evidence (volumeRatio, volumeConfirmation, trendStrength).
 */
export function buildWatchlistPayloadFromAnalysis(result, fallbackSymbol) {
  const thesis = result.thesis ?? {};
  const tradePlan = thesis.tradePlan ?? {};
  const setup = thesis.setup ?? {};
  const riskFields = result.riskFields ?? {};

  const entryZone = typeof setup.entryZone === "string" ? setup.entryZone : undefined;
  const stopLossTrigger = typeof setup.stopLoss === "string" ? setup.stopLoss : undefined;
  const takeProfitTrigger = typeof setup.takeProfit === "string" ? setup.takeProfit : undefined;

  const entryPrice =
    parseFirstPriceLevel(entryZone) ??
    parseFirstPriceLevel(tradePlan.entryTrigger) ??
    (typeof result.quote?.price === "number" && result.quote.price > 0 ? result.quote.price : null);
  const stopLoss = parseFirstPriceLevel(stopLossTrigger) ?? parseFirstPriceLevel(tradePlan.invalidation);
  const takeProfit = parseFirstPriceLevel(takeProfitTrigger);

  return {
    symbol: result.meta?.symbol ?? thesis.symbol ?? fallbackSymbol,
    direction: thesis.direction ?? "NEUTRAL",
    suggestedAction: thesis.suggestedAction ?? "WATCH",
    confidenceScore:
      typeof thesis.confidenceScore === "number" && Number.isFinite(thesis.confidenceScore)
        ? thesis.confidenceScore
        : null,
    startPrice:
      typeof result.quote?.price === "number" && result.quote.price > 0
        ? result.quote.price
        : typeof result.thesisRecord?.initialPrice === "number" && result.thesisRecord.initialPrice > 0
          ? result.thesisRecord.initialPrice
          : null,
    entryPrice,
    stopLoss,
    takeProfit,
    thesis: typeof thesis.thesis === "string" ? thesis.thesis : "",
    entryTrigger: tradePlan.entryTrigger ?? entryZone ?? "Watch for signal confirmation.",
    invalidation: tradePlan.invalidation ?? stopLossTrigger ?? "Reassess if the thesis breaks.",
    entryZone,
    stopLossTrigger,
    takeProfitTrigger,
    timeHorizon: thesis.timeHorizon ?? "1W",
    watchConditions: Array.isArray(tradePlan.watchConditions)
      ? tradePlan.watchConditions.map(String).slice(0, 5)
      : [],
    riskExplanation: typeof thesis.riskExplanation === "string" ? thesis.riskExplanation : undefined,
    news: sanitizeNewsList(result.news),
    traceId: result.traceId ?? thesis.traceId,
    volumeConfirmation:
      typeof riskFields.volumeConfirmation === "boolean" ? riskFields.volumeConfirmation : null,
    volumeRatio:
      typeof riskFields.volumeRatio === "number" && Number.isFinite(riskFields.volumeRatio)
        ? riskFields.volumeRatio
        : null,
    trendStrength:
      typeof riskFields.trendStrength === "number" && Number.isFinite(riskFields.trendStrength)
        ? riskFields.trendStrength
        : null,
    marketCondition:
      typeof riskFields.marketCondition === "string" ? riskFields.marketCondition : undefined,
    triggerType: typeof riskFields.triggerType === "string" ? riskFields.triggerType : undefined,
  };
}

export function computeFavorableMarkPrice(entryPrice, direction, takeProfit) {
  const short = isShortDirection(direction);
  if (typeof takeProfit === "number" && Number.isFinite(takeProfit) && takeProfit > 0) {
    const validTarget = short ? takeProfit < entryPrice : takeProfit > entryPrice;
    if (validTarget) {
      const midpoint = entryPrice + (takeProfit - entryPrice) * 0.5;
      return Number(midpoint.toFixed(entryPrice >= 1 ? 2 : 6));
    }
  }
  const factor = short ? 0.99 : 1.01;
  return Number((entryPrice * factor).toFixed(entryPrice >= 1 ? 2 : 6));
}

// One capability per process. Neither the public entry ID nor an analysis trace
// authorizes cleanup. Never attach the token to artifacts or unrelated requests.
export function createProofRun(apiBaseUrl, config, { cleanup, demo = false }) {
  const token = randomUUID();
  const id = "proof-" + createHash("sha256").update(token).digest("hex");
  const headers = { "x-proof-token": token };
  let attempted = false;
  let created = false;
  let cleaned = false;
  let refused = false;

  async function remove(thesisRecordId) {
    if (!attempted || refused || cleaned) return { requested: cleanup, performed: false };
    const { data } = await requestJson(apiBaseUrl, "/api/proofs/current", {
      method: "DELETE", headers,
    }, config);
    const kind = data?.deletedKind;
    // A create response can be lost after commit. Cleanup uses the same token
    // regardless of whether the row is still watching, open or already closed.
    const valid = kind === "WATCHLIST" || (!demo && (kind === "PAPER_TRADE" || kind === "LEDGER"));
    assert(valid || (!created && kind === null), `Could not confirm cleanup for ${id}.`);
    cleaned = true;
    return {
      requested: true, performed: valid, watchlistDeleted: kind === "WATCHLIST",
      paperTradeDeleted: kind === "PAPER_TRADE", ledgerDeleted: kind === "LEDGER",
      thesisRecordIdPreserved: thesisRecordId ?? null, errors: [],
    };
  }

  return {
    async create(payload) {
      assert(!attempted, "A proof run can create only one setup.");
      attempted = true;
      const route = demo ? "/api/proofs/demo" : "/api/proofs/watchlist";
      let response;
      try {
        response = await requestJson(apiBaseUrl, route, {
          method: "POST", headers, body: JSON.stringify(payload),
        }, config);
      } catch (error) {
        // A refused create owns nothing. In particular, never use a conflicting
        // token to clean up the original caller's record.
        refused = error instanceof ProofHttpError && error.status >= 400 && error.status < 500;
        throw error;
      }
      const { status, data } = response;
      assert(status === 201 && data?.entry?.id === id &&
        data.entry.proofKind === (demo ? "demo" : "analysis"),
        "Server did not confirm creation of a new setup for this proof.");
      created = true;
      return data;
    },
    async triggerDemo() {
      assert(demo && created, "A new demo setup is required.");
      const { data } = await requestJson(apiBaseUrl, "/api/proofs/trigger", { method: "POST", headers }, config);
      assert(data?.entry?.id === id, "Demo trigger returned the wrong entry.");
    },
    // --cleanup only controls retention after a successful run.
    async cleanup(thesisRecordId) {
      if (!cleanup) return { requested: false, performed: false };
      return remove(thesisRecordId);
    },
    async cleanupAfterFailure() {
      try {
        await remove();
      } catch (error) {
        console.error(`Cleanup failed for ${id}. Check the local records.`, error.message);
      }
    },
  };
}
