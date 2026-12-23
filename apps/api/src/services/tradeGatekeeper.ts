import { isValidTickerFormat, resolveInstrument } from "../utils/symbols";
import {
  calculateAuthoritativeRiskReward,
  formatRiskRewardRatio,
  type RiskRewardMetrics,
} from "../utils/riskReward";
import { tradeRiskConfig } from "./tradeRiskConfig";

export type GateStatus = "APPROVED" | "REJECTED";

export type ClosedTradeForCooldown = {
  symbol: string;
  outcome?: "Win" | "Loss";
  exitDate?: string;
  closedAt?: string;
  updatedAt?: string;
  brokerReconciliationRequired?: boolean;
  brokerReconciliationStatus?: "RECONCILED" | "DISPUTED";
};

export type TradeGateCandidate = {
  symbol: string;
  assetClass?: string | null;
  direction?: string | null;
  entryPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  confidenceScore?: number | null;
  volumeConfirmation?: boolean | null;
  /** Last closed bar volume / recent average. Preferred over volumeConfirmation when present. */
  volumeRatio?: number | null;
  trendStrength?: number | null;
  closedTrades?: ClosedTradeForCooldown[];
};

export type RiskGateCheckItem = {
  id: string;
  label: string;
  passed: boolean;
  actual: string;
  threshold: string;
  detail?: string;
};

export type TradeGateEvaluation = {
  approved: boolean;
  reasons: string[];
  checklist: RiskGateCheckItem[];
  calculated: {
    riskRewardRatio: number;
    riskRewardMetrics?: RiskRewardMetrics;
    positionSize: number;
    maxDollarRisk: number;
    riskPerShare: number;
  };
};

export function calculateRiskReward(
  entryPrice?: number | null,
  stopLoss?: number | null,
  takeProfit?: number | null,
  direction?: string | null
) {
  if (direction !== undefined) {
    const metrics = calculateAuthoritativeRiskReward({
      direction,
      entryPrice,
      stopLoss,
      takeProfit,
    });
    return metrics.status === "VALID" && metrics.ratio !== null ? metrics.ratio : 0;
  }

  if (!isPositiveNumber(entryPrice) || !isPositiveNumber(stopLoss) || !isPositiveNumber(takeProfit)) {
    return 0;
  }

  const risk = Math.abs(entryPrice - stopLoss);
  const reward = Math.abs(takeProfit - entryPrice);

  if (!Number.isFinite(risk) || risk <= 0 || !Number.isFinite(reward) || reward <= 0) {
    return 0;
  }

  return reward / risk;
}

export function calculatePositionSize(
  accountBalance: number,
  riskPercent: number,
  entryPrice?: number | null,
  stopLoss?: number | null,
  options?: { isCrypto?: boolean; precision?: number }
) {
  const maxDollarRisk = (accountBalance * riskPercent) / 100;
  const riskPerShare =
    isPositiveNumber(entryPrice) && isPositiveNumber(stopLoss)
      ? Math.abs(entryPrice - stopLoss)
      : 0;

  let positionSize = 0;
  if (
    Number.isFinite(maxDollarRisk) &&
    maxDollarRisk > 0 &&
    Number.isFinite(riskPerShare) &&
    riskPerShare > 0
  ) {
    const riskBasedSize = maxDollarRisk / riskPerShare;
    const maxAffordableSize =
      isPositiveNumber(accountBalance) && isPositiveNumber(entryPrice)
        ? accountBalance / entryPrice
        : riskBasedSize;
    const rawSize = Math.min(riskBasedSize, maxAffordableSize);

    if (options?.isCrypto) {
      const precision = options.precision ?? 4;
      const factor = 10 ** precision;
      positionSize = Math.floor(rawSize * factor + 1e-12) / factor;
      if (positionSize <= 0 && rawSize > 0) {
        const fallbackFactor = 10 ** 6;
        positionSize = Math.floor(rawSize * fallbackFactor + 1e-12) / fallbackFactor;
      }
    } else {
      positionSize = Math.floor(rawSize);
    }
  }

  return {
    positionSize,
    maxDollarRisk: Number.isFinite(maxDollarRisk) && maxDollarRisk > 0 ? maxDollarRisk : 0,
    riskPerShare,
  };
}

function canonicalCooldownSymbol(symbol: string): string {
  // Legacy ledger labels should not prevent checking other symbols for cooldowns.
  if (!isValidTickerFormat(symbol)) return symbol.trim().toUpperCase();
  const resolved = resolveInstrument({ symbol });
  return (resolved.symbol || symbol.trim()).toUpperCase();
}

export function isTickerOnCooldown(
  symbol: string,
  closedTrades: ClosedTradeForCooldown[] = [],
  now = new Date()
) {
  const normalizedSymbol = canonicalCooldownSymbol(symbol);
  const latestClosedTrade = closedTrades
    .filter(
      (trade) =>
        trade.brokerReconciliationRequired !== true &&
        trade.brokerReconciliationStatus !== "DISPUTED" &&
        (trade.outcome === "Win" || trade.outcome === "Loss") &&
        canonicalCooldownSymbol(trade.symbol) === normalizedSymbol
    )
    .map((trade) => ({
      trade,
      closedAt: new Date(trade.closedAt ?? trade.exitDate ?? trade.updatedAt ?? 0),
    }))
    .filter(({ closedAt }) => Number.isFinite(closedAt.getTime()))
    .sort((left, right) => right.closedAt.getTime() - left.closedAt.getTime())[0];

  if (!latestClosedTrade || latestClosedTrade.trade.outcome !== "Loss") return false;

  const elapsedMs = now.getTime() - latestClosedTrade.closedAt.getTime();
  const cooldownMs = tradeRiskConfig.cooldownHoursAfterLoss * 60 * 60 * 1000;

  return elapsedMs >= 0 && elapsedMs < cooldownMs;
}

export function evaluateTradeGate(candidate: TradeGateCandidate): TradeGateEvaluation {
  const resolvedInstrument = resolveInstrument({
    symbol: candidate.symbol,
    assetClass: candidate.assetClass ?? undefined,
  });
  const isCrypto =
    candidate.assetClass === "crypto" || resolvedInstrument.assetClass === "crypto";
  const riskRewardMetrics = calculateAuthoritativeRiskReward({
    direction: candidate.direction,
    entryPrice: candidate.entryPrice,
    stopLoss: candidate.stopLoss,
    takeProfit: candidate.takeProfit,
  });
  const riskRewardRatio =
    riskRewardMetrics.status === "VALID" && riskRewardMetrics.ratio !== null
      ? riskRewardMetrics.ratio
      : 0;
  const position = calculatePositionSize(
    tradeRiskConfig.accountBalance,
    tradeRiskConfig.riskPerTradePercent,
    candidate.entryPrice,
    candidate.stopLoss,
    { isCrypto }
  );
  const reasons: string[] = [];

  const hasEntryPrice = isPositiveNumber(candidate.entryPrice);
  const hasStopLoss = isPositiveNumber(candidate.stopLoss);
  const hasTakeProfit = isPositiveNumber(candidate.takeProfit);
  const validPrices = hasEntryPrice && hasStopLoss && hasTakeProfit;

  if (!hasEntryPrice) {
    reasons.push("Missing entry price");
  }

  if (!hasStopLoss) {
    reasons.push("Missing stop loss");
  }

  if (!hasTakeProfit) {
    reasons.push("Missing take profit");
  }

  const minConfidence = tradeRiskConfig.minConfidenceScore;
  const confidencePassed =
    typeof candidate.confidenceScore === "number" && candidate.confidenceScore >= minConfidence;
  if (!confidencePassed) {
    reasons.push(`Confidence score below ${Math.round(minConfidence * 100)}%`);
  }

  const rrPassed = riskRewardRatio >= tradeRiskConfig.minRiskRewardRatio;
  if (!rrPassed) {
    reasons.push(`Risk/reward below ${tradeRiskConfig.minRiskRewardRatio}:1`);
  }

  const direction = parseDirection(candidate.direction);
  let directionPassed = true;
  let directionError: string | undefined;

  if (direction === null) {
    directionPassed = false;
    directionError = "Direction must be bullish/long or bearish/short (not neutral)";
    reasons.push(directionError);
  }

  if (
    direction === "long" &&
    validPrices &&
    (candidate.takeProfit! <= candidate.entryPrice! || candidate.stopLoss! >= candidate.entryPrice!)
  ) {
    directionPassed = false;
    directionError = "LONG setup requires target above entry and stop below entry";
    reasons.push(directionError);
  }

  if (
    direction === "short" &&
    validPrices &&
    (candidate.takeProfit! >= candidate.entryPrice! || candidate.stopLoss! <= candidate.entryPrice!)
  ) {
    directionPassed = false;
    directionError = "SHORT setup requires target below entry and stop above entry";
    reasons.push(directionError);
  }

  // Entries saved before volumeRatio was stored only carry the boolean.
  const hasVolumeRatio = typeof candidate.volumeRatio === "number" && Number.isFinite(candidate.volumeRatio);
  const volumePassed = hasVolumeRatio
    ? candidate.volumeRatio! >= tradeRiskConfig.minVolumeRatio
    : candidate.volumeConfirmation === true;
  if (!volumePassed) {
    reasons.push("No volume confirmation");
  }

  const hasTrendStrength =
    typeof candidate.trendStrength === "number" && Number.isFinite(candidate.trendStrength);
  const trendPassed = hasTrendStrength && candidate.trendStrength! >= tradeRiskConfig.minTrendStrength;
  if (!trendPassed) {
    reasons.push(`Trend strength below ${tradeRiskConfig.minTrendStrength}`);
  }

  const positionPassed = position.positionSize > 0;
  if (!positionPassed) {
    reasons.push("Position size could not be calculated");
  }

  const onCooldown = isTickerOnCooldown(candidate.symbol, candidate.closedTrades);
  if (onCooldown) {
    reasons.push("Ticker is on cooldown after a recent loss");
  }

  const checklist: RiskGateCheckItem[] = [
    {
      id: "confidence",
      label: "AI Confidence Score",
      passed: confidencePassed,
      actual:
        typeof candidate.confidenceScore === "number"
          ? `${Math.round(candidate.confidenceScore * 100)}%`
          : "N/A",
      threshold: `>= ${Math.round(minConfidence * 100)}%`,
    },
    {
      id: "riskReward",
      label: "Risk/Reward Ratio",
      passed: rrPassed,
      actual:
        riskRewardMetrics.status === "VALID"
          ? formatRiskRewardRatio(riskRewardMetrics.ratio)
          : "N/A",
      threshold: `>= ${tradeRiskConfig.minRiskRewardRatio.toFixed(1)}:1`,
      ...(riskRewardMetrics.status !== "VALID" && riskRewardMetrics.reason
        ? { detail: riskRewardMetrics.reason }
        : {}),
    },
    {
      id: "volume",
      label: "Volume Confirmation",
      passed: volumePassed,
      actual: hasVolumeRatio
        ? `${candidate.volumeRatio!.toFixed(2)}x`
        : candidate.volumeConfirmation === true
          ? "Confirmed"
          : "Unconfirmed",
      threshold: `>= ${tradeRiskConfig.minVolumeRatio}x volume spike`,
    },
    {
      id: "trend",
      label: "Trend Strength",
      passed: trendPassed,
      actual: hasTrendStrength ? candidate.trendStrength!.toFixed(2) : "N/A",
      threshold: `>= ${tradeRiskConfig.minTrendStrength}`,
    },
    {
      id: "direction",
      label: "Directional Target/Stop",
      passed: directionPassed && validPrices,
      actual:
        validPrices && directionPassed && direction
          ? `${direction.toUpperCase()} aligned`
          : directionError || "Incomplete price levels",
      threshold: "Target & Stop match direction",
    },
    {
      id: "sizing",
      label: "Position Sizing",
      passed: positionPassed,
      actual: positionPassed
        ? `${position.positionSize} units ($${position.maxDollarRisk.toFixed(0)} risk)`
        : "0 units",
      threshold: "Valid position > 0",
    },
    {
      id: "cooldown",
      label: "Loss Cooldown",
      passed: !onCooldown,
      actual: !onCooldown
        ? "Clear (no recent loss)"
        : `Cooling down (${tradeRiskConfig.cooldownHoursAfterLoss}h post-loss)`,
      threshold: `No loss in past ${tradeRiskConfig.cooldownHoursAfterLoss}h`,
    },
  ];

  return {
    approved: reasons.length === 0,
    reasons,
    checklist,
    calculated: {
      riskRewardRatio,
      riskRewardMetrics,
      positionSize: position.positionSize,
      maxDollarRisk: position.maxDollarRisk,
      riskPerShare: position.riskPerShare,
    },
  };
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function parseDirection(direction?: string | null): "long" | "short" | null {
  if (typeof direction !== "string") return null;
  switch (direction.trim().toUpperCase()) {
    case "BULLISH":
    case "LONG":
      return "long";
    case "BEARISH":
    case "SHORT":
      return "short";
    default:
      return null;
  }
}
