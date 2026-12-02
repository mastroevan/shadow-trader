export const tradeRiskConfig = {
  accountBalance: readBoundedNumber("ACCOUNT_BALANCE", 10_000, 1, 1_000_000_000),
  riskPerTradePercent: readBoundedNumber("RISK_PER_TRADE_PERCENT", 1, 0.01, 5),
  minRiskRewardRatio: readBoundedNumber("MIN_RISK_REWARD_RATIO", 2, 1, 100),
  minConfidenceScore: readBoundedNumber("MIN_CONFIDENCE_SCORE", 0.75, 0, 1),
  minVolumeRatio: readBoundedNumber("MIN_VOLUME_RATIO", 1.2, 0, 100),
  minTrendStrength: readBoundedNumber("MIN_TREND_STRENGTH", 0.6, 0, 1),
  cooldownHoursAfterLoss: readBoundedNumber("COOLDOWN_HOURS_AFTER_LOSS", 24, 0, 8760),
};

export function readBoundedNumber(name: string, fallback: number, min: number, max: number) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const value = Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}
