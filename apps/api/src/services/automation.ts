import { fetchStatusWithTimeout, RequestTimeoutError } from "../utils/fetchWithTimeout";
import { getFinnhubQuote } from "./finnhub";
import {
  calculatePaperTradeProfit,
  closeTradeEntry,
  hasBrokerMetadata,
  openAutonomousPaperTrade,
  getWatchlistEntry,
  listTradeEntries,
  listWatchlistEntries,
  markWatchlistEntryPendingConfirmation,
  updatePaperTradeEntry,
  WatchlistConflictError,
  type TradeEntry,
  type WatchlistEntry,
} from "./watchlist";
import { closeBrokerTrade, syncBrokerTrade } from "./brokers/brokerManager";
import { getCryptoQuote } from "./marketSnapshot/crypto";
import { resolveInstrument } from "../utils/symbols";
import { parsePriceLevels } from "../utils/priceLevels";
import {
  evaluateAndPersistAllStrategies,
  updateShadowTradesForSymbol,
} from "./intelligence/persistenceRecovery";

export { parsePriceLevels };

export type AutomationAction =
  | {
      type: "ENTRY_TRIGGERED" | "PAPER_OPENED";
      symbol: string;
      entryId: string;
      price: number;
      reason: string;
    }
  | {
      type: "ENTRY_TRIGGER_INVALID";
      symbol: string;
      entryId: string;
      price: number;
      reason: string;
    }
  | {
      type: "EXIT_TRIGGERED";
      symbol: string;
      entryId: string;
      price: number;
      outcome: "Win" | "Loss";
      reason: string;
    }
  | {
      type: "PRICE_MARKED";
      symbol: string;
      entryId: string;
      price: number;
    }
  | {
      type: "STOP_LOSS_HIT";
      symbol: string;
      entryId: string;
      price: number;
      reason: string;
    };

export type AutomationRunResult = {
  ranAt: string;
  scanned: {
    watchlist: number;
    paperTrades: number;
  };
  actions: AutomationAction[];
  errors: Array<{
    symbol: string;
    message: string;
  }>;
};

const DEFAULT_ENTRY_MOVE_PCT = 0.01;
const NOTIFICATION_TIMEOUT_MS = 5_000;
const NOTIFICATION_MAX_ATTEMPTS = 2;

let activeAutomationRun: Promise<AutomationRunResult> | null = null;

// A manually triggered run can outlive its HTTP client.
export async function waitForActiveAutomation(): Promise<void> {
  if (activeAutomationRun) await Promise.allSettled([activeAutomationRun]);
}

export type PaperScan = {
  budget?: import("./paperBudget").Budget;
  automatic: boolean;
  active: () => boolean;
};

export function runTriggerAutomation(scan?: PaperScan): Promise<AutomationRunResult> {
  if (activeAutomationRun) {
    return activeAutomationRun;
  }

  const runPromise = executeTriggerAutomation(scan).finally(() => {
    if (activeAutomationRun === runPromise) {
      activeAutomationRun = null;
    }
  });
  activeAutomationRun = runPromise;
  return runPromise;
}

// Keep demos outside the shared scheduler promise. Never scan other rows,
// send notifications or enter the broker reconciliation/exit loop here.
export async function triggerDemoEntry(id: string): Promise<WatchlistEntry> {
  const entry = await getWatchlistEntry(id);
  if (entry?.proofKind !== "demo" || entry.status !== "Watching") {
    throw new WatchlistConflictError("No matching demo setup is waiting for a trigger.");
  }
  const price = (await getLatestQuote(entry.symbol)).price;
  const trigger = evaluateEntryTrigger(entry, price);
  if (!trigger.triggered) throw new WatchlistConflictError("Demo price has not crossed the entry level.");
  const pending = await markWatchlistEntryPendingConfirmation(entry.id, {
    expectedUpdatedAt: entry.updatedAt,
    triggerPrice: price,
    triggerReason: trigger.reason,
  });
  if (!pending) throw new WatchlistConflictError("Demo setup changed during evaluation.");
  return pending;
}

async function executeTriggerAutomation(scan?: PaperScan): Promise<AutomationRunResult> {
  const ranAt = new Date().toISOString();
  const [watchlistEntries, tradeEntries] = await Promise.all([
    listWatchlistEntries(),
    listTradeEntries(Boolean(scan)),
  ]);
  const result: AutomationRunResult = {
    ranAt,
    scanned: {
      watchlist: watchlistEntries.length,
      paperTrades: tradeEntries.length,
    },
    actions: [],
    errors: [],
  };

  let shadowTradesClosed = 0;

  for (const entry of watchlistEntries) {
    try {
      if (scan && !scan.active()) break;
      if (entry.researchUntil && (!scan?.budget || entry.researchUntil <= Date.now())) continue;
      if (entry.skippedTrigger || entry.proofKind || entry.id.startsWith("proof-") || entry.status !== "Watching" ||
          entry.gateStatus === "REJECTED" || hasBrokerMetadata(entry) ||
          entry.suggestedAction === "AVOID" || entry.triggerType === "NO_TRADE") continue;
      const quote = await getLatestQuote(entry.symbol);
      const price = quote.price;
      if (isFreshQuote(quote.timestamp)) {
        shadowTradesClosed += await updateShadowTradesForSymbol(entry.symbol, price).catch(() => 0);
      }
      const canCommit = () => !scan || (scan.active() && isFreshQuote(quote.timestamp));
      if (scan && !scan.active()) break;
      if (!canCommit()) throw new Error("Stale or missing quote timestamp.");
      const trigger = evaluateEntryTrigger(entry, price);

      if (!trigger.triggered) continue;

      if (scan?.automatic) {
        const opened = await openAutonomousPaperTrade(entry, price, trigger.reason, canCommit, scan.budget);
        if (opened && "rejected" in opened) {
          result.actions.push({ type: "ENTRY_TRIGGER_INVALID", symbol: entry.symbol,
            entryId: entry.id, price, reason: opened.reasons.join(" ") });
        } else if (opened) {
          result.actions.push({ type: "PAPER_OPENED", symbol: entry.symbol,
            entryId: entry.id, price, reason: trigger.reason });
        }
        continue;
      }
      const levels = getTradeLevels(entry, price);
      const pending = await markWatchlistEntryPendingConfirmation(entry.id, {
        expectedUpdatedAt: entry.updatedAt,
        approvedOnly: true,
        canCommit,
        triggerPrice: price,
        triggerReason: trigger.reason,
      });

      if (pending) {
        await sendTriggerNotification(pending, levels);
        result.actions.push({
          type: "ENTRY_TRIGGERED",
          symbol: entry.symbol,
          entryId: entry.id,
          price,
          reason: trigger.reason,
        });
      }
    } catch (error) {
      result.errors.push(errorFor(entry.symbol, error));
    }
  }

  for (const listedTrade of tradeEntries) {
    if (scan && !scan.active()) break;
    if (listedTrade.proofKind === "analysis") continue;
    let trade = listedTrade;
    try {
      if (
        !scan && trade.brokerOrderId &&
        (trade.brokerStatus !== "FILLED" ||
          trade.brokerExitOrderId ||
          trade.brokerClosing ||
          (trade.brokerChildOrderIds?.length ?? 0) > 0)
      ) {
        const reconciled = await syncBrokerTrade(trade.id);
        if (!reconciled || "recordType" in reconciled) continue;
        trade = reconciled;
      }
      if (listedTrade.brokerClosing && !listedTrade.brokerExitOrderId) continue;
      if (
        trade.brokerClosing ||
        trade.brokerExitOrderId ||
        trade.brokerReconciliationRequired ||
        trade.brokerStatus === "SUBMITTED" ||
        trade.brokerStatus === "REJECTED" ||
        trade.brokerStatus === "CANCELED"
      ) {
        continue;
      }
      const quote = await getLatestQuote(trade.symbol);
      if (scan && !scan.active()) break;
      if (scan && !isFreshQuote(quote.timestamp)) throw new Error("Stale or missing quote timestamp.");
      const price = quote.price;
      if (isFreshQuote(quote.timestamp)) {
        shadowTradesClosed += await updateShadowTradesForSymbol(trade.symbol, price).catch(() => 0);
      }
      const active = () => Boolean(scan?.active()) && isFreshQuote(quote.timestamp);
      const marked = await updatePaperTradeEntry(trade.id, { currentPrice: price },
        scan ? { version: trade.updatedAt, active } : undefined);
      if (!marked) {
        // Trade was concurrently modified, closed, or transitioned to Closing.
        continue;
      }
      if (scan && !scan.active()) break;
      const close = scan
        ? (id: string, outcome: "Win" | "Loss", input: Parameters<typeof closeTradeEntry>[2]) =>
            closeTradeEntry(id, outcome, input, { version: marked.updatedAt, active })
        : closeBrokerTrade;
      const currentTrade = marked;
      const exit = evaluateExitTrigger(currentTrade, price);

      if (currentTrade.stopLossHit) {
        const stopReason =
          exit.reason ||
          `price ${formatPrice(price)} reached stop ${formatPrice(currentTrade.stopLoss)}`;
        const stopOutcome = deriveStopOutcome(currentTrade, price);
        const closed = await close(trade.id, stopOutcome, {
          exitPrice: price,
          notes: `Automation closed this paper trade at stop loss: ${stopReason}`,
        });

        if (closed && "recordType" in closed) {
          result.actions.push({
            type: "STOP_LOSS_HIT",
            symbol: trade.symbol,
            entryId: trade.id,
            price,
            reason: stopReason,
          });
        }
        continue;
      }

      if (!exit.triggered) {
        result.actions.push({
          type: "PRICE_MARKED",
          symbol: trade.symbol,
          entryId: trade.id,
          price,
        });
        continue;
      }

      const closed = await close(trade.id, exit.outcome, {
        exitPrice: price,
        notes: `Automation closed this paper trade: ${exit.reason}`,
      });

      if (closed && "recordType" in closed) {
        result.actions.push({
          type: "EXIT_TRIGGERED",
          symbol: trade.symbol,
          entryId: trade.id,
          price,
          outcome: exit.outcome,
          reason: exit.reason,
        });
      }
    } catch (error) {
      result.errors.push(errorFor(trade.symbol, error));
    }
  }

  if (shadowTradesClosed > 0) {
    await evaluateAndPersistAllStrategies({
      startingCapital: scan?.budget?.capital,
    }).catch(() => undefined);
  }

  return result;
}

export function evaluateEntryTrigger(entry: WatchlistEntry, price: number) {
  const direction = getDirection(entry.direction);
  const pullback = isPullbackSetup(entry);
  const explicitLevel = selectEntryLevel(entry, direction);

  if (explicitLevel !== null) {
    const crossed = pullback
      ? direction === "short"
        ? price >= explicitLevel
        : price <= explicitLevel
      : direction === "short"
        ? price <= explicitLevel
        : price >= explicitLevel;

    return {
      triggered: crossed,
      reason: crossed
        ? pullback
          ? `price ${formatPrice(price)} reached pullback entry level ${formatPrice(explicitLevel)}`
          : `price ${formatPrice(price)} crossed entry level ${formatPrice(explicitLevel)}`
        : "",
    };
  }

  if (typeof entry.startPrice !== "number" || entry.startPrice <= 0) {
    return { triggered: false, reason: "" };
  }

  const threshold = getEntryMovePct();
  const movesDown = pullback ? direction === "long" : direction === "short";
  const triggerPrice = entry.startPrice * (movesDown ? 1 - threshold : 1 + threshold);
  const crossed = movesDown ? price <= triggerPrice : price >= triggerPrice;

  return {
    triggered: crossed,
    reason: crossed
      ? `price ${formatPrice(price)} moved ${formatPercent(threshold)} ${movesDown ? "down" : "up"} from start price ${formatPrice(entry.startPrice)}`
      : "",
  };
}

export function evaluateExitTrigger(trade: TradeEntry, price: number) {
  const direction = getDirection(trade.direction);

  if (typeof trade.takeProfit === "number") {
    const hitTarget =
      direction === "short" ? price <= trade.takeProfit : price >= trade.takeProfit;

    if (hitTarget) {
      return {
        triggered: true,
        outcome: "Win" as const,
        reason: `price ${formatPrice(price)} reached target ${formatPrice(trade.takeProfit)}`,
      };
    }
  }

  if (typeof trade.stopLoss === "number") {
    const hitStop =
      direction === "short" ? price >= trade.stopLoss : price <= trade.stopLoss;

    if (hitStop) {
      const outcome = deriveStopOutcome(trade, price);
      return {
        triggered: true,
        outcome,
        reason: `price ${formatPrice(price)} reached stop ${formatPrice(trade.stopLoss)}`,
      };
    }
  }

  return { triggered: false, outcome: "Loss" as const, reason: "" };
}

function deriveStopOutcome(trade: TradeEntry, price: number): "Win" | "Loss" {
  const profit = calculatePaperTradeProfit(trade, price);
  if (profit.profitLoss !== null) {
    return profit.profitLoss >= 0 ? "Win" : "Loss";
  }
  return "Loss";
}

function getTradeLevels(entry: WatchlistEntry, triggerPrice: number) {
  return {
    entryPrice: triggerPrice,
    stop: entry.stopLoss ?? parsePriceLevels(entry.stopLossTrigger)[0] ?? null,
    target: entry.takeProfit ?? parsePriceLevels(entry.takeProfitTrigger)[0] ?? null,
  };
}

export type TriggerNotificationResult = {
  delivered: boolean;
  channel?: "discord" | "twilio";
  attempts: number;
  errors: string[];
};

async function deliverWithRetry(
  channel: "discord" | "twilio",
  url: string,
  init: RequestInit,
  options?: { timeoutMs?: number; retryDelayMs?: number }
): Promise<{ ok: boolean; attempts: number; error?: string }> {
  const timeoutMs = options?.timeoutMs ?? NOTIFICATION_TIMEOUT_MS;
  const retryDelayMs = options?.retryDelayMs ?? 150;
  let lastError = `${channel} delivery failed`;

  for (let attempt = 1; attempt <= NOTIFICATION_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await fetchStatusWithTimeout(url, init, timeoutMs);
      if (response.ok) {
        return { ok: true, attempts: attempt };
      }
      lastError = `${channel} responded with HTTP ${response.status}`;
      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= NOTIFICATION_MAX_ATTEMPTS) {
        return { ok: false, attempts: attempt, error: lastError };
      }
    } catch (error) {
      lastError =
        error instanceof RequestTimeoutError || (error instanceof Error && error.name === "AbortError")
          ? `${channel} timed out after ${timeoutMs}ms`
          : error instanceof Error
            ? `${channel} error: ${error.message}`
            : `${channel} request failed`;
      if (attempt >= NOTIFICATION_MAX_ATTEMPTS) {
        return { ok: false, attempts: attempt, error: lastError };
      }
    }
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }

  return { ok: false, attempts: NOTIFICATION_MAX_ATTEMPTS, error: lastError };
}

export async function sendTriggerNotification(
  entry: WatchlistEntry,
  levels: { entryPrice: number; stop: number | null; target: number | null },
  options?: { timeoutMs?: number; retryDelayMs?: number }
): Promise<TriggerNotificationResult> {
  const message = [
    `Trade setup triggered: ${entry.symbol}`,
    `Entry: ${formatPrice(levels.entryPrice)} | Stop: ${formatPrice(levels.stop)} | Target: ${formatPrice(levels.target)}`,
  ].join("\n");

  const errors: string[] = [];
  let totalAttempts = 0;

  if (process.env.DISCORD_WEBHOOK_URL) {
    const discordResult = await deliverWithRetry(
      "discord",
      process.env.DISCORD_WEBHOOK_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: message }),
      },
      options
    );
    totalAttempts += discordResult.attempts;
    if (discordResult.ok) {
      return { delivered: true, channel: "discord", attempts: totalAttempts, errors };
    }
    if (discordResult.error) {
      errors.push(discordResult.error);
      console.warn(`Discord trigger notification failed for ${entry.symbol}:`, discordResult.error);
    }
  }

  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM_NUMBER;
  const to = process.env.TWILIO_TO_NUMBER;

  if (accountSid && authToken && from && to) {
    const twilioResult = await deliverWithRetry(
      "twilio",
      `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          From: from,
          To: to,
          Body: message,
        }),
      },
      options
    );
    totalAttempts += twilioResult.attempts;
    if (twilioResult.ok) {
      return { delivered: true, channel: "twilio", attempts: totalAttempts, errors };
    }
    if (twilioResult.error) {
      errors.push(twilioResult.error);
      console.warn(`Twilio trigger notification failed for ${entry.symbol}:`, twilioResult.error);
    }
  }

  return { delivered: false, attempts: totalAttempts, errors };
}

export function isFreshQuote(timestamp: number): boolean {
  const age = Date.now() - timestamp * 1000;
  return Number.isFinite(age) && age >= -5000 && age <= 120_000;
}

async function getLatestQuote(symbol: string) {
  const instrument = resolveInstrument({ symbol });
  const quote =
    instrument.assetClass === "crypto"
      ? await getCryptoQuote(instrument)
      : await getFinnhubQuote(instrument.symbol);

  if (!Number.isFinite(quote.price) || quote.price <= 0) {
    throw new Error(`No valid market price returned for ${symbol}.`);
  }

  return quote;
}

export function isPullbackSetup(entry: WatchlistEntry): boolean {
  const triggerType = (entry.triggerType ?? "").toUpperCase();
  if (
    triggerType.includes("PULLBACK") ||
    triggerType.includes("RETEST") ||
    triggerType.includes("DIP") ||
    triggerType.includes("MEAN_REVERSION") ||
    triggerType.includes("SUPPORT")
  ) {
    return true;
  }

  const text = `${entry.entryTrigger ?? ""} ${entry.entryZone ?? ""}`.toLowerCase();
  return /\b(pullback|retest|dip|retrace|retracement|bounce|support|vwap pullback|buy below|short rally|sell rally|sell bounce|short resistance|sell above)\b/.test(
    text
  );
}

export function selectEntryLevel(entry: WatchlistEntry, direction: "long" | "short") {
  // Older records also copied startPrice into entryPrice when a level was missing.
  const explicit = entry.entryPriceSource === "explicit" ||
    (entry.entryPriceSource == null && entry.entryPrice !== entry.startPrice);
  if (explicit && typeof entry.entryPrice === "number" && Number.isFinite(entry.entryPrice) && entry.entryPrice > 0) {
    return entry.entryPrice;
  }
  const levels = [
    ...parsePriceLevels(entry.entryTrigger),
    ...parsePriceLevels(entry.entryZone),
  ];

  if (levels.length === 0) return null;

  if (typeof entry.startPrice !== "number" || entry.startPrice <= 0) {
    return levels[0];
  }

  const startPrice = entry.startPrice;
  const pullback = isPullbackSetup(entry);
  const directionalLevels = levels.filter((level) => {
    if (pullback) {
      return direction === "short" ? level >= startPrice : level <= startPrice;
    }
    return direction === "short" ? level <= startPrice : level >= startPrice;
  });

  if (directionalLevels.length === 0) return null;

  return directionalLevels.reduce((closest, level) =>
    Math.abs(level - startPrice) < Math.abs(closest - startPrice)
      ? level
      : closest
  );
}

function getDirection(direction: string): "long" | "short" {
  const normalized = direction.toUpperCase();

  return normalized.includes("BEAR") || normalized.includes("SHORT") ? "short" : "long";
}

function getEntryMovePct() {
  const configured = Number(process.env.AUTOMATION_ENTRY_MOVE_PCT);

  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_ENTRY_MOVE_PCT;
}

function errorFor(symbol: string, error: unknown) {
  return {
    symbol,
    message: error instanceof Error ? error.message : "Automation failed.",
  };
}

function formatPrice(price: number | null) {
  if (typeof price !== "number") return "N/A";

  return `$${price.toFixed(price >= 10 ? 2 : 4)}`;
}

function formatPercent(value: number) {
  return `${(value * 100).toFixed(2)}%`;
}
