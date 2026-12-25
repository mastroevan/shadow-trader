import type { Prisma } from "../../generated/prisma/client";
import { getCanonicalSymbolVariants, isCryptoInstrument } from "../../utils/symbols";
import type { Budget } from "../paperBudget";
import { tradeRiskConfig } from "../tradeRiskConfig";
import { FORWARD_TEST_ORIGINS } from "./performanceEngine";

export type PortfolioRiskLimits = {
  maxRiskPerTradePct: number;
  maxSimultaneousOpenPositions: number;
  maxPortfolioExposurePct: number;
  maxSymbolExposurePct: number;
  maxAssetClassExposurePct: number;
  maxCorrelatedExposurePct: number;
  maxDrawdownPct: number;
  consecutiveLossCircuitBreaker: number;
  cooldownHoursAfterLoss: number;
};

export const DEFAULT_PORTFOLIO_RISK_LIMITS: PortfolioRiskLimits = {
  maxRiskPerTradePct: tradeRiskConfig.riskPerTradePercent,
  maxSimultaneousOpenPositions: 5,
  maxPortfolioExposurePct: 60,
  maxSymbolExposurePct: 20,
  maxAssetClassExposurePct: 50,
  maxCorrelatedExposurePct: 35,
  maxDrawdownPct: 20,
  consecutiveLossCircuitBreaker: 5,
  cooldownHoursAfterLoss: tradeRiskConfig.cooldownHoursAfterLoss,
};

export type OpenPositionRiskItem = {
  id: string;
  symbol: string;
  assetClass: "stock" | "crypto";
  correlationGroup: string;
  entryPrice: number;
  currentPrice: number;
  stopLoss: number;
  quantity: number;
  notional: number;
  stopRisk: number;
  unrealizedPnl: number;
};

export type ClosedLossRecord = {
  tradeId: string;
  symbol: string;
  realizedPnl: number;
  closedAt: string;
};

export type PortfolioRiskSnapshot = {
  startingCapital: number;
  currentEquity: number;
  availableCapital: number;
  reservedCapital: number;
  reservedRisk: number;
  realizedPnl: number;
  unrealizedPnl: number;
  totalReturnPct: number;
  dailyLossLimit: number;
  cumulativeLossLimit: number;
  dailyLossUsed: number;
  cumulativeLossUsed: number;
  dailyLossRemaining: number;
  cumulativeLossRemaining: number;
  effectiveRiskRemaining: number;
  peakEquity: number;
  currentDrawdown: number;
  currentDrawdownPct: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  openPositionCount: number;
  totalExposureNotional: number;
  totalExposurePct: number;
  exposureByAssetClass: Record<string, number>;
  exposureByCorrelationGroup: Record<string, number>;
  consecutiveLosses: number;
  circuitBreakerTripped: boolean;
  circuitBreakerReasons: string[];
  openPositions: OpenPositionRiskItem[];
};

export type AdaptivePositionSizingResult = {
  approved: boolean;
  quantity: number;
  baseGateQuantity: number;
  allocationMultiplier: number;
  plannedNotional: number;
  plannedDollarRisk: number;
  reasons: string[];
  appliedLimits: string[];
  sizeReduced: boolean;
  sizeReductionReason: string | null;
};

const CORRELATION_CLUSTERS: Record<string, string[]> = {
  CRYPTO_MAJORS: ["BTC", "ETH"],
  CRYPTO_ALTS: ["SOL", "ADA", "AVAX", "LINK", "LTC", "DOGE"],
  US_MEGA_TECH_SEMIS: ["NVDA", "AMD", "AVGO", "MSFT", "AAPL", "META", "GOOGL", "GOOG", "AMZN", "NFLX", "INTC"],
  US_AUTO_CONSUMER: ["TSLA", "DIS"],
  US_FINANCIALS: ["JPM", "BAC", "GS", "MS"],
};

export function getCorrelationGroup(symbol: string): string {
  const upper = symbol.toUpperCase();
  const base = upper.split(/[/-]/)[0];
  for (const [group, members] of Object.entries(CORRELATION_CLUSTERS)) {
    if (members.includes(base) || members.includes(upper)) {
      return group;
    }
  }
  return isCryptoInstrument(upper) ? "CRYPTO_OTHER" : "EQUITY_OTHER";
}

export function validatePortfolioRiskLimits(
  limits?: Partial<PortfolioRiskLimits>
): PortfolioRiskLimits {
  const m = { ...DEFAULT_PORTFOLIO_RISK_LIMITS, ...limits };
  const bound = (v: number, fallback: number, min: number, max: number) =>
    Number.isFinite(v) && v >= min && v <= max ? v : fallback;
  return {
    // Never allow optimization to raise risk per trade above configured tradeRiskConfig ceiling
    maxRiskPerTradePct: bound(m.maxRiskPerTradePct, DEFAULT_PORTFOLIO_RISK_LIMITS.maxRiskPerTradePct, 0.1, tradeRiskConfig.riskPerTradePercent),
    maxSimultaneousOpenPositions: Math.round(bound(m.maxSimultaneousOpenPositions, DEFAULT_PORTFOLIO_RISK_LIMITS.maxSimultaneousOpenPositions, 1, 25)),
    maxPortfolioExposurePct: bound(m.maxPortfolioExposurePct, DEFAULT_PORTFOLIO_RISK_LIMITS.maxPortfolioExposurePct, 5, 100),
    maxSymbolExposurePct: bound(m.maxSymbolExposurePct, DEFAULT_PORTFOLIO_RISK_LIMITS.maxSymbolExposurePct, 1, 50),
    maxAssetClassExposurePct: bound(m.maxAssetClassExposurePct, DEFAULT_PORTFOLIO_RISK_LIMITS.maxAssetClassExposurePct, 5, 100),
    maxCorrelatedExposurePct: bound(m.maxCorrelatedExposurePct, DEFAULT_PORTFOLIO_RISK_LIMITS.maxCorrelatedExposurePct, 5, 80),
    maxDrawdownPct: bound(m.maxDrawdownPct, DEFAULT_PORTFOLIO_RISK_LIMITS.maxDrawdownPct, 1, 50),
    consecutiveLossCircuitBreaker: Math.round(bound(m.consecutiveLossCircuitBreaker, DEFAULT_PORTFOLIO_RISK_LIMITS.consecutiveLossCircuitBreaker, 2, 20)),
    cooldownHoursAfterLoss: bound(m.cooldownHoursAfterLoss, DEFAULT_PORTFOLIO_RISK_LIMITS.cooldownHoursAfterLoss, 0, 8760),
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Pure deterministic portfolio risk & tamper-proof balance calculator.
 * Unions closed trades from both `TradeLifecycleEntry` and durable `TradeIntelligenceRecord`
 * so deleting a displayed Trust Ledger record can NEVER reset or bypass daily or cumulative loss limits.
 */
export function computePortfolioRiskSnapshot(params: {
  budget: Budget;
  limits?: Partial<PortfolioRiskLimits>;
  openPositions: OpenPositionRiskItem[];
  closedTrades: ClosedLossRecord[];
  now?: Date;
}): PortfolioRiskSnapshot {
  const { budget, openPositions, closedTrades } = params;
  const limits = validatePortfolioRiskLimits(params.limits);
  const now = params.now ?? new Date();
  const todayUtc = now.toISOString().slice(0, 10);

  // Deduplicate closed trades by tradeId and sort chronologically
  const byId = new Map<string, ClosedLossRecord>();
  for (const item of closedTrades) {
    if (!Number.isFinite(item.realizedPnl)) continue;
    if (!byId.has(item.tradeId)) {
      byId.set(item.tradeId, item);
    }
  }
  const orderedClosed = Array.from(byId.values()).sort(
    (a, b) => (Date.parse(a.closedAt) || 0) - (Date.parse(b.closedAt) || 0)
  );

  let realizedPnl = 0;
  let dailyLossUsed = 0;
  let cumulativeLossUsed = 0;
  let equityCurveVal = budget.capital;
  let peakEquity = budget.capital;
  let maxDrawdown = 0;
  let maxDrawdownPct = 0;
  let consecutiveLosses = 0;

  for (const c of orderedClosed) {
    realizedPnl += c.realizedPnl;
    equityCurveVal += c.realizedPnl;
    if (equityCurveVal > peakEquity) peakEquity = equityCurveVal;
    const dd = Math.max(0, peakEquity - equityCurveVal);
    const ddPct = peakEquity > 0 ? (dd / peakEquity) * 100 : 0;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;

    if (c.realizedPnl < -1e-6) {
      const lossMag = Math.abs(c.realizedPnl);
      cumulativeLossUsed += lossMag;
      const closedDay = new Date(c.closedAt).toISOString().slice(0, 10);
      if (closedDay === todayUtc) {
        dailyLossUsed += lossMag;
      }
      consecutiveLosses += 1;
    } else if (c.realizedPnl > 1e-6) {
      consecutiveLosses = 0;
    }
  }

  let reservedCapital = 0;
  let reservedRisk = 0;
  let unrealizedPnl = 0;
  const exposureByAssetClass: Record<string, number> = { stock: 0, crypto: 0 };
  const exposureByCorrelationGroup: Record<string, number> = {};

  for (const pos of openPositions) {
    reservedCapital += pos.notional;
    const posReserve = Math.max(pos.stopRisk, Math.max(0, -pos.unrealizedPnl));
    reservedRisk += posReserve;
    unrealizedPnl += pos.unrealizedPnl;
    exposureByAssetClass[pos.assetClass] =
      (exposureByAssetClass[pos.assetClass] ?? 0) + pos.notional;
    exposureByCorrelationGroup[pos.correlationGroup] =
      (exposureByCorrelationGroup[pos.correlationGroup] ?? 0) + pos.notional;
  }

  const currentEquity = budget.capital + realizedPnl + unrealizedPnl;
  if (currentEquity > peakEquity) peakEquity = currentEquity;
  const currentDrawdown = Math.max(0, peakEquity - currentEquity);
  const currentDrawdownPct = peakEquity > 0 ? (currentDrawdown / peakEquity) * 100 : 0;
  if (currentDrawdown > maxDrawdown) maxDrawdown = currentDrawdown;
  if (currentDrawdownPct > maxDrawdownPct) maxDrawdownPct = currentDrawdownPct;

  // Conservative cash: starting capital minus realized losses minus reserved notional (wins don't expand risk limits)
  const availableCapital = Math.max(0, budget.capital - cumulativeLossUsed - reservedCapital);
  const dailyLossRemaining = Math.max(0, budget.dailyLoss - dailyLossUsed - reservedRisk);
  const cumulativeLossRemaining = Math.max(0, budget.totalLoss - cumulativeLossUsed - reservedRisk);
  const effectiveRiskRemaining = Math.max(0, Math.min(dailyLossRemaining, cumulativeLossRemaining));
  const totalExposurePct = budget.capital > 0 ? (reservedCapital / budget.capital) * 100 : 0;
  const totalReturnPct = budget.capital > 0 ? ((currentEquity - budget.capital) / budget.capital) * 100 : 0;

  const circuitBreakerReasons: string[] = [];
  if (dailyLossRemaining <= 0) {
    circuitBreakerReasons.push(`Daily loss limit ($${budget.dailyLoss.toFixed(2)}) reached or reserved.`);
  }
  if (cumulativeLossRemaining <= 0) {
    circuitBreakerReasons.push(`Cumulative loss limit ($${budget.totalLoss.toFixed(2)}) reached or reserved.`);
  }
  if (currentDrawdownPct >= limits.maxDrawdownPct) {
    circuitBreakerReasons.push(
      `Account drawdown (${currentDrawdownPct.toFixed(1)}%) reached maximum limit (${limits.maxDrawdownPct}%).`
    );
  }
  if (consecutiveLosses >= limits.consecutiveLossCircuitBreaker) {
    circuitBreakerReasons.push(
      `Consecutive loss circuit breaker tripped (${consecutiveLosses}/${limits.consecutiveLossCircuitBreaker} losses).`
    );
  }

  return {
    startingCapital: round2(budget.capital),
    currentEquity: round2(currentEquity),
    availableCapital: round2(availableCapital),
    reservedCapital: round2(reservedCapital),
    reservedRisk: round2(reservedRisk),
    realizedPnl: round2(realizedPnl),
    unrealizedPnl: round2(unrealizedPnl),
    totalReturnPct: round2(totalReturnPct),
    dailyLossLimit: round2(budget.dailyLoss),
    cumulativeLossLimit: round2(budget.totalLoss),
    dailyLossUsed: round2(dailyLossUsed),
    cumulativeLossUsed: round2(cumulativeLossUsed),
    dailyLossRemaining: round2(dailyLossRemaining),
    cumulativeLossRemaining: round2(cumulativeLossRemaining),
    effectiveRiskRemaining: round2(effectiveRiskRemaining),
    peakEquity: round2(peakEquity),
    currentDrawdown: round2(currentDrawdown),
    currentDrawdownPct: round2(currentDrawdownPct),
    maxDrawdown: round2(maxDrawdown),
    maxDrawdownPct: round2(maxDrawdownPct),
    openPositionCount: openPositions.length,
    totalExposureNotional: round2(reservedCapital),
    totalExposurePct: round2(totalExposurePct),
    exposureByAssetClass,
    exposureByCorrelationGroup,
    consecutiveLosses,
    circuitBreakerTripped: circuitBreakerReasons.length > 0,
    circuitBreakerReasons,
    openPositions,
  };
}

/**
 * Computes conservative adaptive position size respecting ALL portfolio limits.
 * Optimization multiplier MUST be in [0, 1.0]: may reduce size, NEVER increases above user limits.
 */
export function evaluateAdaptivePositionSizing(params: {
  symbol: string;
  entryPrice: number;
  stopLoss: number;
  baseGateQuantity: number;
  allocationMultiplier: number;
  budget: Budget;
  portfolio: PortfolioRiskSnapshot;
  limits?: Partial<PortfolioRiskLimits>;
}): AdaptivePositionSizingResult {
  const limits = validatePortfolioRiskLimits(params.limits);
  const { symbol, entryPrice, stopLoss, baseGateQuantity, budget, portfolio } = params;
  const isCrypto = isCryptoInstrument(symbol);
  const assetClass = isCrypto ? "crypto" : "stock";
  const corrGroup = getCorrelationGroup(symbol);
  const reasons: string[] = [];
  const appliedLimits: string[] = [];

  // Strictly clamp multiplier to [0, 1] — NEVER increase risk beyond user limits
  const safeMultiplier = Number.isFinite(params.allocationMultiplier)
    ? Math.max(0, Math.min(1, params.allocationMultiplier))
    : 0;

  if (safeMultiplier <= 0) {
    return {
      approved: false,
      quantity: 0,
      baseGateQuantity,
      allocationMultiplier: 0,
      plannedNotional: 0,
      plannedDollarRisk: 0,
      reasons: ["Strategy is suspended or has zero allocation multiplier."],
      appliedLimits: ["STRATEGY_SUSPENDED_ALLOCATION_ZERO"],
      sizeReduced: true,
      sizeReductionReason: "Strategy allocation multiplier is 0 (suspended).",
    };
  }

  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(stopLoss) ||
    stopLoss <= 0 ||
    Math.abs(entryPrice - stopLoss) <= 0
  ) {
    return {
      approved: false,
      quantity: 0,
      baseGateQuantity,
      allocationMultiplier: safeMultiplier,
      plannedNotional: 0,
      plannedDollarRisk: 0,
      reasons: ["Invalid entry price or stop loss distance."],
      appliedLimits: ["INVALID_PRICE_GEOMETRY"],
      sizeReduced: false,
      sizeReductionReason: null,
    };
  }

  if (portfolio.circuitBreakerTripped) {
    reasons.push(...portfolio.circuitBreakerReasons);
    appliedLimits.push("CIRCUIT_BREAKER_TRIPPED");
  }

  // Duplicate position prevention across canonical symbol aliases
  const candidateVariants = new Set(getCanonicalSymbolVariants(symbol).map((v) => v.toUpperCase()));
  const hasDuplicate = portfolio.openPositions.some((p) =>
    getCanonicalSymbolVariants(p.symbol).some((v) => candidateVariants.has(v.toUpperCase()))
  );
  if (hasDuplicate) {
    reasons.push(`Duplicate open position already exists for ${symbol}.`);
    appliedLimits.push("DUPLICATE_POSITION_BLOCKED");
  }

  if (portfolio.openPositionCount >= limits.maxSimultaneousOpenPositions) {
    reasons.push(
      `Maximum simultaneous open positions (${limits.maxSimultaneousOpenPositions}) reached.`
    );
    appliedLimits.push("MAX_OPEN_POSITIONS");
  }

  // Compute remaining notional headroom across every exposure cap
  const maxPortfolioNotional = (budget.capital * limits.maxPortfolioExposurePct) / 100;
  const remainingPortfolioNotional = Math.max(0, maxPortfolioNotional - portfolio.totalExposureNotional);

  const maxSymbolNotional = (budget.capital * limits.maxSymbolExposurePct) / 100;

  const maxAssetClassNotional = (budget.capital * limits.maxAssetClassExposurePct) / 100;
  const currentAssetClassNotional = portfolio.exposureByAssetClass[assetClass] ?? 0;
  const remainingAssetClassNotional = Math.max(0, maxAssetClassNotional - currentAssetClassNotional);

  const maxCorrelatedNotional = (budget.capital * limits.maxCorrelatedExposurePct) / 100;
  const currentCorrelatedNotional = portfolio.exposureByCorrelationGroup[corrGroup] ?? 0;
  const remainingCorrelatedNotional = Math.max(0, maxCorrelatedNotional - currentCorrelatedNotional);

  if (remainingPortfolioNotional <= 0) {
    reasons.push(`Portfolio exposure cap (${limits.maxPortfolioExposurePct}%) reached.`);
    appliedLimits.push("MAX_PORTFOLIO_EXPOSURE");
  }
  if (remainingAssetClassNotional <= 0) {
    reasons.push(`${assetClass.toUpperCase()} asset-class exposure cap (${limits.maxAssetClassExposurePct}%) reached.`);
    appliedLimits.push("MAX_ASSET_CLASS_EXPOSURE");
  }
  if (remainingCorrelatedNotional <= 0) {
    reasons.push(`Correlated group (${corrGroup}) exposure cap (${limits.maxCorrelatedExposurePct}%) reached.`);
    appliedLimits.push("MAX_CORRELATED_EXPOSURE");
  }

  if (reasons.length > 0) {
    return {
      approved: false,
      quantity: 0,
      baseGateQuantity,
      allocationMultiplier: safeMultiplier,
      plannedNotional: 0,
      plannedDollarRisk: 0,
      reasons,
      appliedLimits,
      sizeReduced: true,
      sizeReductionReason: reasons[0],
    };
  }

  const riskPerUnit = Math.abs(entryPrice - stopLoss);
  const maxTradeRiskDollars =
    (budget.capital * limits.maxRiskPerTradePct) / 100 * safeMultiplier;
  const allowedRiskDollars = Math.min(maxTradeRiskDollars, portfolio.effectiveRiskRemaining);
  const allowedNotional = Math.min(
    portfolio.availableCapital,
    remainingPortfolioNotional,
    maxSymbolNotional,
    remainingAssetClassNotional,
    remainingCorrelatedNotional
  );

  const qtyByGate = baseGateQuantity * safeMultiplier;
  const qtyByRisk = allowedRiskDollars / riskPerUnit;
  const qtyByNotional = allowedNotional / entryPrice;

  const rawQty = Math.min(baseGateQuantity, qtyByGate, qtyByRisk, qtyByNotional);
  const step = isCrypto ? 1e6 : 1;
  const quantity = Math.floor(Math.max(0, rawQty) * step + 1e-12) / step;

  if (safeMultiplier < 1) {
    appliedLimits.push(`ADAPTIVE_STRATEGY_MULTIPLIER_${Math.round(safeMultiplier * 100)}PCT`);
  }
  if (qtyByRisk < qtyByGate) appliedLimits.push("REMAINING_RISK_BUDGET_CAP");
  if (qtyByNotional < qtyByGate) appliedLimits.push("EXPOSURE_OR_CAPITAL_CAP");

  if (!(quantity > 0)) {
    return {
      approved: false,
      quantity: 0,
      baseGateQuantity,
      allocationMultiplier: safeMultiplier,
      plannedNotional: 0,
      plannedDollarRisk: 0,
      reasons: ["Paper account risk, exposure, or capital limit reached."],
      appliedLimits: [...appliedLimits, "ZERO_EXECUTABLE_QUANTITY"],
      sizeReduced: true,
      sizeReductionReason: "Remaining capital or risk budget could not size a tradable unit.",
    };
  }

  const sizeReduced = quantity < baseGateQuantity;
  let sizeReductionReason: string | null = null;
  if (sizeReduced) {
    if (safeMultiplier < 1 && qtyByGate <= qtyByRisk && qtyByGate <= qtyByNotional) {
      sizeReductionReason = `Adaptive strategy allocation reduced size to ${Math.round(safeMultiplier * 100)}% of base risk limit.`;
    } else if (qtyByRisk <= qtyByNotional) {
      sizeReductionReason = "Position size reduced to fit remaining daily/cumulative risk budget.";
    } else {
      sizeReductionReason = "Position size reduced to fit available capital or exposure caps.";
    }
  }

  return {
    approved: true,
    quantity,
    baseGateQuantity,
    allocationMultiplier: safeMultiplier,
    plannedNotional: round2(quantity * entryPrice),
    plannedDollarRisk: round2(quantity * riskPerUnit),
    reasons: [],
    appliedLimits,
    sizeReduced,
    sizeReductionReason,
  };
}

/**
 * Loads tamper-proof portfolio risk state directly inside a Prisma client or transaction.
 * Combines live `TradeLifecycleEntry` positions + ledger rows with immutable `TradeIntelligenceRecord`
 * closed records so deleting ledger display rows CANNOT reset loss protections.
 */
export async function loadTamperProofPortfolioRisk(
  db: Pick<Prisma.TransactionClient, "tradeLifecycleEntry" | "tradeIntelligenceRecord">,
  budget: Budget,
  limits?: Partial<PortfolioRiskLimits>,
  now = new Date()
): Promise<PortfolioRiskSnapshot> {
  const [lifecycleRows, intelligenceRows] = await Promise.all([
    db.tradeLifecycleEntry.findMany({
      where: { kind: { in: ["PAPER_TRADE", "LEDGER"] } },
      select: { id: true, kind: true, symbol: true, payloadJson: true },
    }),
    db.tradeIntelligenceRecord.findMany({
      where: {
        status: "CLOSED",
        origin: { in: FORWARD_TEST_ORIGINS },
      },
      select: {
        tradeId: true,
        symbol: true,
        realizedPnl: true,
        exitTimestamp: true,
        decisionTimestamp: true,
      },
    }),
  ]);

  const openPositions: OpenPositionRiskItem[] = [];
  const closedById = new Map<string, ClosedLossRecord>();

  // 1. Seed closed trades from immutable TradeIntelligenceRecord first (immune to ledger deletion!)
  for (const r of intelligenceRows) {
    if (typeof r.realizedPnl !== "number" || !Number.isFinite(r.realizedPnl)) continue;
    closedById.set(r.tradeId, {
      tradeId: r.tradeId,
      symbol: r.symbol,
      realizedPnl: r.realizedPnl,
      closedAt: (r.exitTimestamp ?? r.decisionTimestamp).toISOString(),
    });
  }

  // 2. Merge live TradeLifecycleEntry rows (open positions + legacy ledger rows)
  for (const row of lifecycleRows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.payloadJson) as Record<string, unknown>;
    } catch {
      throw new Error(`Corrupt trade payload in ${row.id}`);
    }
    if (row.id.startsWith("proof-") || parsed.proofKind) continue;

    if (row.kind === "LEDGER") {
      if (parsed.recordType === "Closed Trade") {
        const pnl = parsed.profitLoss;
        if (typeof pnl !== "number" || !Number.isFinite(pnl)) {
          throw new Error("Unknown realized result");
        }
        if (!closedById.has(row.id)) {
          closedById.set(row.id, {
            tradeId: row.id,
            symbol: row.symbol,
            realizedPnl: pnl,
            closedAt: String(parsed.closedAt ?? parsed.exitDate ?? parsed.updatedAt ?? now.toISOString()),
          });
        }
      } else if (!["Invalidated", "Expired", "Canceled Order", "Rejected Order"].includes(String(parsed.status ?? parsed.recordType ?? ""))) {
        // Ignore canceled/rejected unfilled broker orders; throw on unknown corrupt records
        if (!["Invalidated", "Expired"].includes(String(parsed.status))) {
          throw new Error("Unknown ledger record");
        }
      }
    } else if (row.kind === "PAPER_TRADE") {
      const entryPrice = parsed.entryPrice;
      const quantity = parsed.quantity;
      const stopLoss = parsed.stopLoss;
      if (
        typeof entryPrice !== "number" || !Number.isFinite(entryPrice) || entryPrice <= 0 ||
        typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0 ||
        typeof stopLoss !== "number" || !Number.isFinite(stopLoss) || stopLoss <= 0
      ) {
        throw new Error("Unknown position risk");
      }
      const currentPrice =
        typeof parsed.currentPrice === "number" && Number.isFinite(parsed.currentPrice) && parsed.currentPrice > 0
          ? parsed.currentPrice
          : entryPrice;
      const unrealizedPnl =
        typeof parsed.currentProfitLoss === "number" && Number.isFinite(parsed.currentProfitLoss)
          ? parsed.currentProfitLoss
          : 0;
      const assetClass = isCryptoInstrument(row.symbol) ? "crypto" : "stock";
      openPositions.push({
        id: row.id,
        symbol: row.symbol,
        assetClass,
        correlationGroup: getCorrelationGroup(row.symbol),
        entryPrice,
        currentPrice,
        stopLoss,
        quantity,
        notional: entryPrice * quantity,
        stopRisk: Math.abs(entryPrice - stopLoss) * quantity,
        unrealizedPnl,
      });
    }
  }

  return computePortfolioRiskSnapshot({
    budget,
    limits,
    openPositions,
    closedTrades: Array.from(closedById.values()),
    now,
  });
}
