import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateAuthoritativeRiskReward,
  formatRiskRewardRatio,
  parseAiRiskRewardEstimateRange,
  reconcileThesisRiskReward,
} from "./riskReward";
import { evaluateTradeGate } from "../services/tradeGatekeeper";
import { validatePaperTradeTransition, type WatchlistEntry } from "../services/watchlist";

test("BTC/USD regression: Entry $46,200 / Stop $45,980 / Target $46,420 calculates 1.00:1 and flags conflicting AI estimate", () => {
  const thesis = {
    symbol: "BTC/USD",
    direction: "BULLISH",
    confidenceScore: 0.82,
    setup: {
      bias: "LONG",
      setupType: "BREAKOUT",
      entryZone: "$46,200",
      stopLoss: "$45,980",
      takeProfit: "$46,420",
      riskReward: "1.5:1 to 2:1",
    },
    tradePlan: {
      entryTrigger: "Break above $46,200",
      invalidation: "Drop below $45,980",
    },
  };

  const { thesis: reconciled, riskReward } = reconcileThesisRiskReward(thesis);
  assert.equal(riskReward.status, "VALID");
  assert.equal(riskReward.entryPrice, 46200);
  assert.equal(riskReward.stopLoss, 45980);
  assert.equal(riskReward.takeProfit, 46420);
  assert.equal(riskReward.riskDistance, 220);
  assert.equal(riskReward.rewardDistance, 220);
  assert.equal(riskReward.ratio, 1);
  assert.equal(riskReward.formatted, "1.00:1");
  assert.equal(riskReward.aiEstimate, "1.5:1 to 2:1");
  assert.equal(riskReward.aiEstimateDiscrepancy, true);

  const setup = reconciled.setup as Record<string, unknown>;
  assert.equal(setup.riskReward, "1.00:1");
  assert.equal(setup.aiRiskRewardEstimate, "1.5:1 to 2:1");

  // Risk gate agrees with the exact 1.00:1 ratio and rejects (< 2:1).
  const gate = evaluateTradeGate({
    symbol: "BTC/USD",
    direction: "BULLISH",
    entryPrice: 46200,
    stopLoss: 45980,
    takeProfit: 46420,
    confidenceScore: 0.82,
    volumeConfirmation: true,
    trendStrength: 0.8,
  });
  assert.equal(gate.approved, false);
  assert.equal(gate.calculated.riskRewardRatio, 1);
  assert.equal(gate.checklist.find((item) => item.id === "riskReward")?.actual, "1.00:1");
});

test("calculateAuthoritativeRiskReward handles valid LONG and SHORT setups, entry ranges, and multiple targets", () => {
  const longSetup = calculateAuthoritativeRiskReward({
    direction: "LONG",
    entryPrice: 100,
    stopLoss: 95,
    takeProfit: 115,
  });
  assert.equal(longSetup.status, "VALID");
  assert.equal(longSetup.ratio, 3);
  assert.equal(longSetup.formatted, "3.00:1");

  const shortSetup = calculateAuthoritativeRiskReward({
    direction: "SHORT",
    entryPrice: 100,
    stopLoss: 105,
    takeProfit: 88,
  });
  assert.equal(shortSetup.status, "VALID");
  assert.equal(shortSetup.riskDistance, 5);
  assert.equal(shortSetup.rewardDistance, 12);
  assert.equal(shortSetup.ratio, 2.4);
  assert.equal(shortSetup.formatted, "2.40:1");

  const rangeAndTargets = reconcileThesisRiskReward({
    symbol: "NVDA",
    direction: "BULLISH",
    setup: {
      bias: "LONG",
      entryZone: "$100.00 - $102.00",
      stopLoss: "$95.00",
      takeProfit: "$115.00 / $125.00",
      riskReward: "2.5:1",
    },
  });
  assert.equal(rangeAndTargets.riskReward.status, "VALID");
  assert.deepEqual(rangeAndTargets.riskReward.entryRange, [100, 102]);
  assert.equal(rangeAndTargets.riskReward.formatted, "1.86:1 – 3.00:1");
  assert.equal(rangeAndTargets.riskReward.targetRatios.length, 2);
  assert.equal(rangeAndTargets.riskReward.targetRatios[0].formatted, "3.00:1");
  assert.equal(rangeAndTargets.riskReward.targetRatios[1].formatted, "5.00:1");
  assert.equal(rangeAndTargets.riskReward.aiEstimateDiscrepancy, false);
});

test("trigger or execution price changes recalculate R:R accurately", () => {
  const baseEntry: WatchlistEntry = {
    id: "entry-rr-1",
    symbol: "BTC/USD",
    direction: "LONG",
    suggestedAction: "WATCH",
    confidenceScore: 0.85,
    startPrice: 46000,
    entryPrice: 46000,
    stopLoss: 45800,
    takeProfit: 46600,
    riskRewardRatio: 3,
    volumeConfirmation: true,
    trendStrength: 0.8,
    thesis: "Breakout test",
    entryTrigger: "Above $46,000",
    invalidation: "Below $45,800",
    watchConditions: [],
    timeHorizon: "SHORT",
    status: "Watching",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  // Worse trigger fill at $46,200 shrinks R:R from 3.00:1 to 1.00:1 -> gate rejects!
  const worseTrigger = validatePaperTradeTransition(baseEntry, { entryPrice: 46200 }, []);
  assert.equal("rejected" in worseTrigger, true);
  if ("rejected" in worseTrigger) {
    assert(worseTrigger.reasons.some((r) => r.includes("Risk/reward below")));
  }

  // Better trigger fill at $45,950 improves R:R to (46600-45950)/(45950-45800) = 650/150 = 4.3333:1 -> approved!
  const betterTrigger = validatePaperTradeTransition(baseEntry, { entryPrice: 45950 }, []);
  assert.equal("rejected" in betterTrigger, false);
  if (!("rejected" in betterTrigger)) {
    assert.equal(betterTrigger.entry.riskRewardRatio, 4.3333);
    assert.equal(betterTrigger.entry.riskRewardMetrics?.formatted, "4.33:1");
  }
});

test("zero risk, inverted stop/target, missing prices, neutral direction, and nonfinite values return N/A safely", () => {
  const zeroRisk = calculateAuthoritativeRiskReward({
    direction: "LONG",
    entryPrice: 100,
    stopLoss: 100,
    takeProfit: 110,
  });
  assert.equal(zeroRisk.status, "ZERO_RISK");
  assert.equal(zeroRisk.ratio, null);
  assert.equal(zeroRisk.formatted, "N/A");

  const invalidStopLong = calculateAuthoritativeRiskReward({
    direction: "LONG",
    entryPrice: 100,
    stopLoss: 105,
    takeProfit: 115,
  });
  assert.equal(invalidStopLong.status, "INVALID_STOP");
  assert.equal(invalidStopLong.formatted, "N/A");

  const invalidTargetShort = calculateAuthoritativeRiskReward({
    direction: "SHORT",
    entryPrice: 100,
    stopLoss: 105,
    takeProfit: 108,
  });
  assert.equal(invalidTargetShort.status, "INVALID_TARGET");
  assert.equal(invalidTargetShort.formatted, "N/A");

  const missingPrices = reconcileThesisRiskReward({
    symbol: "NVDA",
    direction: "BULLISH",
    setup: {
      bias: "LONG",
      entryZone: "Wait for confirmation",
      stopLoss: "Below VWAP",
      takeProfit: "Next resistance",
      riskReward: "2:1",
    },
  });
  assert.equal(missingPrices.riskReward.status, "MISSING_PARAMETERS");
  assert.equal(missingPrices.riskReward.entryPrice, null);
  assert.equal(missingPrices.riskReward.stopLoss, null);
  assert.equal(missingPrices.riskReward.takeProfit, null);
  assert.equal(missingPrices.riskReward.formatted, "N/A");
  assert.equal(missingPrices.riskReward.aiEstimateDiscrepancy, true);
  assert.equal((missingPrices.thesis.setup as Record<string, unknown>).riskReward, "N/A");

  const nonFinite = calculateAuthoritativeRiskReward({
    direction: "LONG",
    entryPrice: Number.NaN,
    stopLoss: Number.POSITIVE_INFINITY,
    takeProfit: -10,
  });
  assert.equal(nonFinite.status, "MISSING_PARAMETERS");
  assert.equal(nonFinite.formatted, "N/A");

  const neutral = calculateAuthoritativeRiskReward({
    direction: "NEUTRAL",
    entryPrice: 100,
    stopLoss: 95,
    takeProfit: 115,
  });
  assert.equal(neutral.status, "INVALID_DIRECTION");
  assert.equal(neutral.formatted, "N/A");

  assert.equal(formatRiskRewardRatio(null), "N/A");
  assert.equal(formatRiskRewardRatio(0), "N/A");
  assert.equal(formatRiskRewardRatio(Number.NaN), "N/A");
  assert.equal(formatRiskRewardRatio(2.5), "2.50:1");
  assert.deepEqual(parseAiRiskRewardEstimateRange("1.5:1 to 2:1"), { min: 1.5, max: 2 });
  assert.deepEqual(parseAiRiskRewardEstimateRange("Target 2.5R"), { min: 2.5, max: 2.5 });
});
