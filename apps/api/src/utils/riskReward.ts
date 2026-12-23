import { parsePriceLevels } from "./priceLevels";

export type RiskRewardDirection = "LONG" | "SHORT";

export type RiskRewardStatus =
  | "VALID"
  | "MISSING_PARAMETERS"
  | "INVALID_DIRECTION"
  | "ZERO_RISK"
  | "INVALID_STOP"
  | "INVALID_TARGET";

export type RiskRewardEntrySource =
  | "trigger"
  | "explicit"
  | "entryZone"
  | "entryTrigger"
  | "quote"
  | "none";

export type RiskRewardTargetMetric = {
  targetPrice: number;
  rewardDistance: number | null;
  ratio: number | null;
  formatted: string;
  valid: boolean;
};

export type RiskRewardMetrics = {
  status: RiskRewardStatus;
  direction: RiskRewardDirection | null;
  entryPrice: number | null;
  entrySource: RiskRewardEntrySource;
  entryRange: [number, number] | null;
  stopLoss: number | null;
  takeProfit: number | null;
  riskDistance: number | null;
  rewardDistance: number | null;
  ratio: number | null;
  minRatio: number | null;
  maxRatio: number | null;
  formatted: string;
  targetRatios: RiskRewardTargetMetric[];
  aiEstimate: string | null;
  aiEstimateDiscrepancy: boolean;
  reason?: string;
};

export type CalculateRiskRewardInput = {
  direction?: string | null;
  entryPrice?: number | null;
  entryRange?: [number, number] | null;
  entrySource?: RiskRewardEntrySource;
  stopLoss?: number | null;
  takeProfit?: number | null;
  takeProfits?: number[];
  aiEstimate?: string | null;
};

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function parseRiskRewardDirection(direction?: string | null): RiskRewardDirection | null {
  if (typeof direction !== "string") return null;
  switch (direction.trim().toUpperCase()) {
    case "BULLISH":
    case "LONG":
      return "LONG";
    case "BEARISH":
    case "SHORT":
      return "SHORT";
    default:
      return null;
  }
}

export function formatRiskRewardRatio(ratio: number | null | undefined): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio) || ratio <= 0) {
    return "N/A";
  }
  return `${ratio.toFixed(2)}:1`;
}

/**
 * Extracts numeric R:R bounds from AI commentary such as "1.5:1 to 2:1", "2.5R", or "1:2".
 * Used strictly for discrepancy detection; never overrides calculated values.
 */
export function parseAiRiskRewardEstimateRange(
  text?: string | null
): { min: number; max: number } | null {
  if (typeof text !== "string" || !text.trim()) return null;

  const values: number[] = [];

  // Match "1.5:1", "2:1", "1.5 : 1" (reward:risk) or "1:2" (risk:reward)
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/g)) {
    const left = Number(match[1]);
    const right = Number(match[2]);
    if (!Number.isFinite(left) || !Number.isFinite(right) || left <= 0 || right <= 0) {
      continue;
    }
    if (Math.abs(right - 1) < 1e-9) {
      values.push(left);
    } else if (Math.abs(left - 1) < 1e-9 && right > 1) {
      values.push(right);
    } else {
      values.push(left / right);
    }
  }

  // Match "1.5R", "2.0R", "2R"
  for (const match of text.matchAll(/\b(\d+(?:\.\d+)?)\s*R\b/gi)) {
    const val = Number(match[1]);
    if (Number.isFinite(val) && val > 0) {
      values.push(val);
    }
  }

  if (values.length === 0) return null;
  return {
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

function evaluateSinglePair(
  direction: RiskRewardDirection,
  entry: number,
  stop: number,
  target: number
):
  | { valid: true; risk: number; reward: number; ratio: number }
  | { valid: false; status: "ZERO_RISK" | "INVALID_STOP" | "INVALID_TARGET"; reason: string } {
  const risk = direction === "LONG" ? entry - stop : stop - entry;
  const reward = direction === "LONG" ? target - entry : entry - target;

  if (Math.abs(entry - stop) <= 1e-12) {
    return {
      valid: false,
      status: "ZERO_RISK",
      reason: "Stop loss equals entry price (zero risk distance).",
    };
  }
  if (!Number.isFinite(risk) || risk <= 0) {
    return {
      valid: false,
      status: "INVALID_STOP",
      reason:
        direction === "LONG"
          ? "LONG setup requires stop loss below entry price."
          : "SHORT setup requires stop loss above entry price.",
    };
  }
  if (!Number.isFinite(reward) || reward <= 0) {
    return {
      valid: false,
      status: "INVALID_TARGET",
      reason:
        direction === "LONG"
          ? "LONG setup requires take profit above entry price."
          : "SHORT setup requires take profit below entry price.",
    };
  }
  const ratio = reward / risk;
  if (!Number.isFinite(ratio) || ratio <= 0) {
    return {
      valid: false,
      status: "ZERO_RISK",
      reason: "Risk/reward ratio could not be computed cleanly.",
    };
  }
  return { valid: true, risk, reward, ratio };
}

function detectAiDiscrepancy(
  aiEstimate: string | null,
  calculatedRatio: number | null,
  minRatio: number | null,
  maxRatio: number | null
): boolean {
  if (!aiEstimate) return false;
  const parsed = parseAiRiskRewardEstimateRange(aiEstimate);
  if (!parsed) return false;
  if (calculatedRatio === null) {
    // AI stated a numeric R:R estimate while parameters cannot yield a valid ratio.
    return true;
  }
  const low = minRatio ?? calculatedRatio;
  const high = maxRatio ?? calculatedRatio;
  const tolerance = 0.15;
  // Discrepancy if the AI range does not overlap the calculated ratio (or calculated range).
  return parsed.max < low - tolerance || parsed.min > high + tolerance;
}

export function calculateAuthoritativeRiskReward(
  input: CalculateRiskRewardInput
): RiskRewardMetrics {
  const direction = parseRiskRewardDirection(input.direction);
  const aiEstimate =
    typeof input.aiEstimate === "string" && input.aiEstimate.trim()
      ? input.aiEstimate.trim()
      : null;

  const validRange: [number, number] | null =
    input.entryRange &&
    isPositiveFinite(input.entryRange[0]) &&
    isPositiveFinite(input.entryRange[1]) &&
    Math.abs(input.entryRange[0] - input.entryRange[1]) > 1e-12
      ? [
          Math.min(input.entryRange[0], input.entryRange[1]),
          Math.max(input.entryRange[0], input.entryRange[1]),
        ]
      : null;

  const entryPrice = isPositiveFinite(input.entryPrice)
    ? input.entryPrice
    : validRange
      ? validRange[0]
      : null;
  const entrySource: RiskRewardEntrySource =
    entryPrice !== null ? (input.entrySource ?? "explicit") : "none";
  const stopLoss = isPositiveFinite(input.stopLoss) ? input.stopLoss : null;

  const parsedTargets = Array.isArray(input.takeProfits)
    ? input.takeProfits.filter(isPositiveFinite)
    : [];
  const takeProfit = isPositiveFinite(input.takeProfit)
    ? input.takeProfit
    : parsedTargets.length > 0
      ? parsedTargets[0]
      : null;
  const allTargets =
    parsedTargets.length > 0
      ? parsedTargets
      : takeProfit !== null
        ? [takeProfit]
        : [];

  if (entryPrice === null || stopLoss === null || takeProfit === null) {
    return {
      status: "MISSING_PARAMETERS",
      direction,
      entryPrice,
      entrySource,
      entryRange: validRange,
      stopLoss,
      takeProfit,
      riskDistance: null,
      rewardDistance: null,
      ratio: null,
      minRatio: null,
      maxRatio: null,
      formatted: "N/A",
      targetRatios: [],
      aiEstimate,
      aiEstimateDiscrepancy: detectAiDiscrepancy(aiEstimate, null, null, null),
      reason: "Entry, stop loss, and take profit prices are all required to calculate risk/reward.",
    };
  }

  if (direction === null) {
    return {
      status: "INVALID_DIRECTION",
      direction: null,
      entryPrice,
      entrySource,
      entryRange: validRange,
      stopLoss,
      takeProfit,
      riskDistance: null,
      rewardDistance: null,
      ratio: null,
      minRatio: null,
      maxRatio: null,
      formatted: "N/A",
      targetRatios: [],
      aiEstimate,
      aiEstimateDiscrepancy: detectAiDiscrepancy(aiEstimate, null, null, null),
      reason: "Direction must be LONG/BULLISH or SHORT/BEARISH to validate risk/reward.",
    };
  }

  const primary = evaluateSinglePair(direction, entryPrice, stopLoss, takeProfit);
  if (!primary.valid) {
    return {
      status: primary.status,
      direction,
      entryPrice,
      entrySource,
      entryRange: validRange,
      stopLoss,
      takeProfit,
      riskDistance: null,
      rewardDistance: null,
      ratio: null,
      minRatio: null,
      maxRatio: null,
      formatted: "N/A",
      targetRatios: [],
      aiEstimate,
      aiEstimateDiscrepancy: detectAiDiscrepancy(aiEstimate, null, null, null),
      reason: primary.reason,
    };
  }

  let minRatio: number | null = primary.ratio;
  let maxRatio: number | null = primary.ratio;
  if (validRange) {
    const lowEval = evaluateSinglePair(direction, validRange[0], stopLoss, takeProfit);
    const highEval = evaluateSinglePair(direction, validRange[1], stopLoss, takeProfit);
    if (lowEval.valid && highEval.valid) {
      minRatio = Math.min(lowEval.ratio, highEval.ratio);
      maxRatio = Math.max(lowEval.ratio, highEval.ratio);
    } else if (!lowEval.valid) {
      return {
        status: lowEval.status,
        direction,
        entryPrice,
        entrySource,
        entryRange: validRange,
        stopLoss,
        takeProfit,
        riskDistance: null,
        rewardDistance: null,
        ratio: null,
        minRatio: null,
        maxRatio: null,
        formatted: "N/A",
        targetRatios: [],
        aiEstimate,
        aiEstimateDiscrepancy: detectAiDiscrepancy(aiEstimate, null, null, null),
        reason: lowEval.reason,
      };
    } else if (!highEval.valid) {
      return {
        status: highEval.status,
        direction,
        entryPrice,
        entrySource,
        entryRange: validRange,
        stopLoss,
        takeProfit,
        riskDistance: null,
        rewardDistance: null,
        ratio: null,
        minRatio: null,
        maxRatio: null,
        formatted: "N/A",
        targetRatios: [],
        aiEstimate,
        aiEstimateDiscrepancy: detectAiDiscrepancy(aiEstimate, null, null, null),
        reason: highEval.reason,
      };
    }
  }

  const targetRatios: RiskRewardTargetMetric[] = allTargets.map((targetPrice) => {
    const res = evaluateSinglePair(direction, entryPrice, stopLoss, targetPrice);
    if (!res.valid) {
      return {
        targetPrice,
        rewardDistance: null,
        ratio: null,
        formatted: "N/A",
        valid: false,
      };
    }
    return {
      targetPrice,
      rewardDistance: Number(res.reward.toFixed(6)),
      ratio: Number(res.ratio.toFixed(4)),
      formatted: formatRiskRewardRatio(res.ratio),
      valid: true,
    };
  });

  const formatted =
    validRange &&
    minRatio !== null &&
    maxRatio !== null &&
    Math.abs(maxRatio - minRatio) >= 0.01
      ? `${formatRiskRewardRatio(minRatio)} – ${formatRiskRewardRatio(maxRatio)}`
      : formatRiskRewardRatio(primary.ratio);

  const aiEstimateDiscrepancy = detectAiDiscrepancy(
    aiEstimate,
    primary.ratio,
    minRatio,
    maxRatio
  );

  return {
    status: "VALID",
    direction,
    entryPrice,
    entrySource,
    entryRange: validRange,
    stopLoss,
    takeProfit,
    riskDistance: Number(primary.risk.toFixed(6)),
    rewardDistance: Number(primary.reward.toFixed(6)),
    ratio: Number(primary.ratio.toFixed(4)),
    minRatio: minRatio !== null ? Number(minRatio.toFixed(4)) : null,
    maxRatio: maxRatio !== null ? Number(maxRatio.toFixed(4)) : null,
    formatted,
    targetRatios,
    aiEstimate,
    aiEstimateDiscrepancy,
  };
}

/**
 * Extracts structured trade levels from an AI thesis and replaces `setup.riskReward`
 * with the authoritative server-calculated ratio while preserving original AI commentary
 * separately under `setup.aiRiskRewardEstimate` and `setup.calculatedRiskReward`.
 */
export function reconcileThesisRiskReward(
  thesis: Record<string, unknown>,
  options?: {
    triggerPrice?: number | null;
    explicitEntryPrice?: number | null;
    explicitStopLoss?: number | null;
    explicitTakeProfit?: number | null;
  }
): { thesis: Record<string, unknown>; riskReward: RiskRewardMetrics } {
  const rawSetup =
    thesis.setup && typeof thesis.setup === "object"
      ? ({ ...(thesis.setup as Record<string, unknown>) } as Record<string, unknown>)
      : null;
  const rawPlan =
    thesis.tradePlan && typeof thesis.tradePlan === "object"
      ? (thesis.tradePlan as Record<string, unknown>)
      : null;

  const direction =
    (typeof rawSetup?.bias === "string" && rawSetup.bias.trim() ? rawSetup.bias : undefined) ??
    (typeof thesis.direction === "string" ? thesis.direction : undefined);

  const entryZoneText = typeof rawSetup?.entryZone === "string" ? rawSetup.entryZone : undefined;
  const entryTriggerText =
    typeof rawPlan?.entryTrigger === "string" ? rawPlan.entryTrigger : undefined;
  const stopLossText = typeof rawSetup?.stopLoss === "string" ? rawSetup.stopLoss : undefined;
  const invalidationText =
    typeof rawPlan?.invalidation === "string" ? rawPlan.invalidation : undefined;
  const takeProfitText = typeof rawSetup?.takeProfit === "string" ? rawSetup.takeProfit : undefined;

  const originalAiEstimate =
    typeof rawSetup?.aiRiskRewardEstimate === "string" && rawSetup.aiRiskRewardEstimate.trim()
      ? rawSetup.aiRiskRewardEstimate.trim()
      : typeof rawSetup?.riskReward === "string" && rawSetup.riskReward.trim()
        ? rawSetup.riskReward.trim()
        : null;

  const entryZoneLevels = parsePriceLevels(entryZoneText);
  const entryTriggerLevels = parsePriceLevels(entryTriggerText);
  const stopLevels = parsePriceLevels(stopLossText);
  const invalidationLevels = parsePriceLevels(invalidationText);
  const targetLevels = parsePriceLevels(takeProfitText);

  let entryPrice: number | null = null;
  let entryRange: [number, number] | null = null;
  let entrySource: RiskRewardEntrySource = "none";

  if (isPositiveFinite(options?.triggerPrice)) {
    entryPrice = options!.triggerPrice;
    entrySource = "trigger";
  } else if (isPositiveFinite(options?.explicitEntryPrice)) {
    entryPrice = options!.explicitEntryPrice;
    entrySource = "explicit";
  } else if (entryZoneLevels.length > 0) {
    entryPrice = entryZoneLevels[0];
    entrySource = "entryZone";
    if (entryZoneLevels.length >= 2) {
      entryRange = [
        Math.min(entryZoneLevels[0], entryZoneLevels[1]),
        Math.max(entryZoneLevels[0], entryZoneLevels[1]),
      ];
    }
  } else if (entryTriggerLevels.length > 0) {
    entryPrice = entryTriggerLevels[0];
    entrySource = "entryTrigger";
  }

  const stopLoss = isPositiveFinite(options?.explicitStopLoss)
    ? options!.explicitStopLoss
    : stopLevels.length > 0
      ? stopLevels[0]
      : invalidationLevels.length > 0
        ? invalidationLevels[0]
        : null;

  const takeProfits = isPositiveFinite(options?.explicitTakeProfit)
    ? [options!.explicitTakeProfit]
    : targetLevels;
  const takeProfit = takeProfits.length > 0 ? takeProfits[0] : null;

  const riskReward = calculateAuthoritativeRiskReward({
    direction,
    entryPrice,
    entryRange,
    entrySource,
    stopLoss,
    takeProfit,
    takeProfits,
    aiEstimate: originalAiEstimate,
  });

  if (!rawSetup) {
    return { thesis, riskReward };
  }

  const updatedSetup: Record<string, unknown> = {
    ...rawSetup,
    riskReward: riskReward.formatted,
    calculatedRiskReward: riskReward,
    ...(originalAiEstimate ? { aiRiskRewardEstimate: originalAiEstimate } : {}),
  };

  return {
    thesis: {
      ...thesis,
      setup: updatedSetup,
    },
    riskReward,
  };
}
