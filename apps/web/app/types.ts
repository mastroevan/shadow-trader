export type TradingThesis = {
  symbol?: string;
  direction?: string;
  thesis?: string;
  strategy?: string;
  tradingStyle?: string;
  analysisTimeframe?: string;
  expectedHold?: string;
  analysisReason?: string;
  confidenceScore?: number;
  bullishFactors?: string[];
  bearishFactors?: string[];
  riskExplanation?: string;
  suggestedAction?: string;
  timeHorizon?: string;
  traceId?: string;
  setup?: DayTradeSetup;
  tradePlan?: TradePlan;
  watchlistEntry?: {
    reason?: string;
  };
};

export type RiskRewardTargetMetric = {
  targetPrice: number;
  rewardDistance: number | null;
  ratio: number | null;
  formatted: string;
  valid: boolean;
};

export type RiskRewardMetrics = {
  status:
    | 'VALID'
    | 'MISSING_PARAMETERS'
    | 'INVALID_DIRECTION'
    | 'ZERO_RISK'
    | 'INVALID_STOP'
    | 'INVALID_TARGET';
  direction: 'LONG' | 'SHORT' | null;
  entryPrice: number | null;
  entrySource: 'trigger' | 'explicit' | 'entryZone' | 'entryTrigger' | 'quote' | 'none';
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

export type DayTradeSetup = {
  bias?: 'LONG' | 'SHORT' | 'NEUTRAL' | string;
  setupType?: 'BREAKOUT' | 'PULLBACK' | 'REVERSAL' | 'SCALP' | 'NO_TRADE' | string;
  entryZone?: string;
  stopLoss?: string;
  takeProfit?: string;
  riskReward?: string;
  aiRiskRewardEstimate?: string;
  calculatedRiskReward?: RiskRewardMetrics;
  maxHoldTime?: string;
  warnings?: string[];
};

export type TradePlan = {
  entryTrigger?: string;
  invalidation?: string;
  watchConditions?: string[];
};

export type Quote = {
  source?: string;
  timestamp?: number;
  symbol?: string;
  price?: number;
  high?: number;
  low?: number;
  open?: number;
  previousClose?: number;
};

export type Candle = {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type InstrumentMeta = {
  assetClass?: 'stock' | 'crypto' | string;
  symbol?: string;
  displaySymbol?: string;
  exchange?: string;
  timeframe?: string;
};

export type SignalDetail = {
  type?: string;
  label?: string;
  value?: number | string;
  unit?: 'percent' | 'price' | 'ratio' | 'score' | 'status';
  interpretation?: string;
};

export type NewsItem = {
  headline?: string;
  source?: string;
  url?: string;
};

export type ThesisStatus = 'ACTIVE' | 'TRIGGERED' | 'INVALIDATED' | 'EXPIRED';
export type WatchlistStatus = 'Watching' | 'Triggered Review' | 'Pending Confirmation' | 'Triggered' | 'Closing' | 'Invalidated' | 'Expired';
export type BrokerLifecycleStatus = 'SUBMITTED' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELED' | 'REJECTED' | 'CLOSED';
export type AssetClass = 'stock' | 'crypto';
export type WatchlistDecision = 'auto-added' | 'added' | 'manual' | 'rejected' | 'waiting';

export type ToastState = {
  id: number;
  type: 'success' | 'warning';
  title: string;
  body: string;
};

export type ThesisOutcome = {
  status: ThesisStatus;
  resolvedAt: string;
  finalPrice: number | null;
  notes: string;
};

export type ThesisRecord = {
  id: string;
  symbol: string;
  direction: string;
  suggestedAction: string;
  confidenceScore: number | null;
  status: ThesisStatus;
  generatedAt: string;
  expiresAt: string;
  initialPrice: number | null;
  traceId: string;
  evidence?: {
    signals?: string[];
    signalDetails?: SignalDetail[];
    news?: NewsItem[];
    technicals?: {
      sma20?: number | null;
      closeCount?: number;
      source?: string;
    } | null;
  };
  outcome: ThesisOutcome | null;
};

export type AnalyzeResponse = {
  thesis?: TradingThesis;
  traceId?: string;
  agentStatus?: 'AI_AGENT' | 'RULE_BASED_FALLBACK';
  agentFailure?: {
    reason?: string;
    message?: string;
  };
  thesisRecord?: ThesisRecord;
  thesisRecordId?: string;
  signalDetails?: SignalDetail[];
  signals?: string[];
  riskFields?: {
    volumeConfirmation?: boolean;
    volumeRatio?: number | null;
    trendStrength?: number | null;
    marketCondition?: string;
    triggerType?: string;
  };
  riskRewardMetrics?: RiskRewardMetrics;
  quote?: Quote;
  candles?: Candle[];
  news?: NewsItem[];
  technicals?: unknown;
  meta?: {
    symbol?: string;
    quoteSource?: string;
    candleSource?: string;
    candleCount?: number;
    instrument?: InstrumentMeta;
    originalInput?: string;
    analyzedAt?: string;
    refreshedAt?: string;
  };
  error?: string;
  message?: string;
};

export type MarketSnapshotResponse = Pick<AnalyzeResponse, 'quote' | 'candles' | 'technicals' | 'meta'> & {
  error?: string;
  message?: string;
};

export type RiskGateCheckItem = {
  id: string;
  label: string;
  passed: boolean;
  actual: string;
  threshold: string;
  detail?: string;
};

export type SavedWatchlistEntry = {
  skippedTrigger?: boolean;
  researchUntil?: number;
  id: string;
  symbol: string;
  direction: string;
  suggestedAction: string;
  confidenceScore: number | null;
  startPrice: number | null;
  thesis: string;
  entryTrigger: string;
  invalidation: string;
  entryZone?: string;
  stopLossTrigger?: string;
  takeProfitTrigger?: string;
  watchConditions: string[];
  riskExplanation?: string;
  news?: NewsItem[];
  traceId?: string;
  timeHorizon: string;
  status: WatchlistStatus;
  entryPrice?: number | null;
  currentPrice?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  riskRewardRatio?: number | null;
  riskRewardMetrics?: RiskRewardMetrics | null;
  volumeConfirmation?: boolean | null;
  volumeRatio?: number | null;
  trendStrength?: number | null;
  marketCondition?: string;
  triggerType?: string;
  positionSize?: number | null;
  maxDollarRisk?: number | null;
  riskPerShare?: number | null;
  gateStatus?: 'APPROVED' | 'REJECTED';
  gateReasons?: string[];
  gateChecklist?: RiskGateCheckItem[];
  triggerPrice?: number | null;
  triggeredAt?: string;
  triggerReason?: string;
  triggerWarning?: string;
  triggerWarningAt?: string;
  brokerProvider?: 'ALPACA' | 'COINBASE' | 'SIMULATED';
  brokerOrderId?: string;
  executionMode?: 'PAPER' | 'LIVE';
  brokerStatus?: BrokerLifecycleStatus;
  brokerRequestedQty?: number;
  brokerFilledQty?: number;
  brokerExitOrderId?: string;
  brokerExitStatus?: BrokerLifecycleStatus;
  brokerClosing?: boolean;
  brokerFillPrice?: number;
  brokerFilledAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type TradeEntry = SavedWatchlistEntry & {
  status: 'Triggered' | 'Closing';
  entryDate: string | null;
  entryPrice: number | null;
  currentPrice: number | null;
  currentProfitLoss: number | null;
  currentProfitLossPercent: number | null;
  quantity: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  fees: number | null;
  slippage: number | null;
  stopLossHit?: boolean;
  stopLossHitAt?: string;
  notes: string;
  brokerProvider?: 'ALPACA' | 'COINBASE' | 'SIMULATED';
  brokerOrderId?: string;
  executionMode?: 'PAPER' | 'LIVE';
  brokerStatus?: BrokerLifecycleStatus;
  brokerRequestedQty?: number;
  brokerFilledQty?: number;
  brokerExitOrderId?: string;
  brokerExitStatus?: BrokerLifecycleStatus;
  brokerClosing?: boolean;
  brokerFillPrice?: number;
  brokerFilledAt?: string;
  brokerReconciliationRequired?: boolean;
  brokerReconciliationReason?: string;
};

export type LedgerEntry = SavedWatchlistEntry & {
  ledgerId: string;
  recordType: 'Invalidated Setup' | 'Expired Setup' | 'Closed Trade' | 'Canceled Order' | 'Rejected Order';
  dateInvalidated?: string;
  invalidationReason?: string;
  expirationDate?: string;
  entryDate?: string | null;
  entryPrice?: number | null;
  quantity?: number | null;
  stopLoss?: number | null;
  takeProfit?: number | null;
  fees?: number | null;
  slippage?: number | null;
  exitDate?: string;
  exitPrice?: number | null;
  profitLoss?: number | null;
  pnl?: number | null;
  profitLossPercent?: number | null;
  outcome?: 'Win' | 'Loss';
  closedAt?: string;
  lossReason?: string;
  stopLossHit?: boolean;
  timeInTrade?: string;
  notes?: string;
  brokerReconciliationRequired?: boolean;
  brokerReconciliationReason?: string;
  brokerReconciliationStatus?: 'RECONCILED' | 'DISPUTED';
  brokerOverfillQty?: number;
};

export type EquityPoint = {
  tradeNumber: number;
  date: string;
  symbol: string;
  outcome?: 'Win' | 'Loss';
  tradePnl: number;
  cumulativePnl: number;
  drawdown: number;
  drawdownPercent: number;
};

export type TrustLedgerInsights = {
  totalWins: number;
  totalLosses: number;
  winRate: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  totalProfitLoss: number;
  lossCountByTriggerType: Record<string, number>;
  lossesMissingVolume: number;
  lossesLowRiskReward: number;
  lossCountByConfidenceBucket: Record<string, number>;
  // Advanced Portfolio Metrics
  cumulativePnlCurve: EquityPoint[];
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  averageWinHoldingTimeMinutes: number | null;
  averageLossHoldingTimeMinutes: number | null;
  profitFactor: number | null;
};

export type BacktestStrategy = 'BREAKOUT_MOMENTUM' | 'VWAP_PULLBACK' | 'MEAN_REVERSION';

export type BacktestTrade = {
  id: string;
  symbol: string;
  entryDate: string;
  exitDate: string;
  direction: 'LONG' | 'SHORT';
  entryPrice: number;
  exitPrice: number;
  quantity?: number;
  fees?: number;
  outcome: 'Win' | 'Loss';
  pnl: number;
  pnlPercent: number;
  holdingBars: number;
  exitReason: 'STOP_LOSS' | 'TAKE_PROFIT' | 'TIMEOUT' | 'END_OF_DATA';
};

export type BacktestEquityPoint = {
  barIndex: number;
  date: string;
  equity: number;
  drawdown: number;
  drawdownPercent: number;
};

export type BacktestCoverage = {
  requestedLookbackDays: number;
  actualSpanDays: number;
  expectedBars: number;
  receivedBars: number;
  completenessRatio: number;
  isPartialCoverage: boolean;
  coverageNote: string;
};

export type BacktestDiagnosticCondition = {
  code: string;
  label: string;
  passedBars: number;
  failedBars: number;
  detail: string;
};

export type BacktestDiagnostics = {
  candleCount: number;
  warmupBars: number;
  eligibleEntryBars: number;
  opportunitiesEvaluated: number;
  signalsTriggered: number;
  tradesOpened: number;
  insufficientCapitalRejections: number;
  invalidRiskGeometryRejections: number;
  primaryReason:
    | 'TRADES_EXECUTED'
    | 'INSUFFICIENT_ELIGIBLE_BARS'
    | 'STRATEGY_CONDITIONS_UNMET'
    | 'INSUFFICIENT_CAPITAL'
    | 'INVALID_RISK_GEOMETRY';
  summary: string;
  failedConditions: BacktestDiagnosticCondition[];
  suggestions: string[];
};

export type BacktestResult = {
  symbol: string;
  assetClass?: 'stock' | 'crypto';
  dataSource: 'MARKET' | 'SYNTHETIC';
  dataClassification?: 'HISTORICAL_MARKET_DATA' | 'SYNTHETIC_DEMO_DATA';
  dataProvider?: 'yahoo-chart-api' | 'coinbase-exchange' | 'custom-candles' | 'synthetic-demo';
  dataProviderLabel?: string;
  exchange?: string;
  retrievedAt?: string;
  timeframe?: string;
  strategy: BacktestStrategy;
  lookbackDays: number;
  candleCount: number;
  firstCandleAt: string;
  lastCandleAt: string;
  coverage?: BacktestCoverage;
  diagnostics?: BacktestDiagnostics;
  initialCapital: number;
  endingCapital: number;
  feePercent?: number;
  slippagePercent?: number;
  netProfit: number;
  netReturnPercent: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  profitFactor: number | null;
  maxDrawdown: number;
  maxDrawdownPercent: number;
  sharpeRatio: number | null;
  sortinoRatio: number | null;
  averageWin: number | null;
  averageLoss: number | null;
  averageHoldingBars: number | null;
  equityCurve: BacktestEquityPoint[];
  trades: BacktestTrade[];
};

export type ModelProvider = 'openai' | 'anthropic' | 'google';

export type ModelTarget = {
  provider: string;
  model?: string;
};

export type ModelComparisonItem = {
  provider: string;
  model: string;
  success: boolean;
  riskFields?: AnalyzeResponse['riskFields'];
  riskRewardMetrics?: RiskRewardMetrics;
  thesis?: TradingThesis;
  error?: string;
};

export type ModelConsensus = {
  symbol: string;
  majorityBias: string;
  majorityDirection: string;
  agreementScore: number | null;
  averageConfidence: number;
  modelsCompared: number;
  totalTargets?: number;
  failedTargets?: number;
  divergenceDetected: boolean;
};

export type SetupComparisonResult = {
  symbol: string;
  consensus: ModelConsensus;
  comparisons: ModelComparisonItem[];
  quote?: Quote;
  candles?: Candle[];
  signalDetails?: SignalDetail[];
  signals?: string[];
  news?: NewsItem[];
  instrument?: InstrumentMeta;
  candleSource?: string;
};

export type AgentModelRegistryProvider = {
  id: string;
  name: string;
  is_configured: boolean;
  default_fast: string;
  default_deep: string;
  models: Array<{
    id: string;
    name: string;
    tier: 'fast' | 'deep';
    description?: string;
  }>;
};

export type BrokerType = 'ALPACA' | 'COINBASE' | 'SIMULATED';

export type BrokerConfirmation = {
  confirmationId: string;
  quantity: number;
  executionMode: 'LIVE' | 'PAPER';
};

export type BrokerPreview = Omit<BrokerConfirmation, 'quantity'> & {
  id: string;
  symbol: string;
  broker: BrokerType;
  isSimulated: boolean;
  side: 'BUY' | 'SELL';
  entryPrice: number;
  stopLoss: number;
  takeProfit: number;
  riskRewardRatio: number;
  maxQuantity: number;
};

export type BrokerAccount = {
  broker: BrokerType;
  accountId: string;
  status: string;
  currency: string;
  cash: number | null;
  portfolioValue: number | null;
  buyingPower: number | null;
  isLive: boolean;
  isConfigured: boolean;
  isSimulated?: boolean;
  executionMode?: 'PAPER' | 'LIVE';
};

export type BrokerStatusResult = {
  alpaca: BrokerAccount;
  coinbase: BrokerAccount;
  defaultEquitiesBroker: BrokerType;
  defaultCryptoBroker: BrokerType;
  anyConfigured: boolean;
};

export type StrategyState =
  | 'INSUFFICIENT_DATA'
  | 'OBSERVATION'
  | 'ACTIVE'
  | 'PREFERRED'
  | 'REDUCED_PRIORITY'
  | 'SUSPENDED'
  | 'RECOVERY';

export type ScoreComponentBreakdown = {
  component: string;
  label: string;
  weight: number;
  rawScore: number;
  weightedContribution: number;
  rationale: string;
};

export type StrategyScoreBreakdown = {
  policyVersion: string;
  rawCompositeScore: number;
  shrinkageWeight: number;
  shrinkagePriorK: number;
  backtestPriorAdjustment: number;
  finalScore: number;
  confidenceLevel: 'INSUFFICIENT' | 'LOW' | 'MODERATE' | 'HIGH';
  components: ScoreComponentBreakdown[];
  methodologyNote: string;
};

export type StrategyLeaderboardItem = {
  strategyId: string;
  name: string;
  state: StrategyState;
  score: number;
  allocationPct: number;
  sampleSize: number;
  winRate: number | null;
  expectancyDollars: number | null;
  expectancyR: number | null;
  profitFactor: number | null;
  netPnl: number;
  maxDrawdownPct: number;
  confidence: 'INSUFFICIENT' | 'LOW' | 'MODERATE' | 'HIGH';
  degradationReason: string | null;
  scoreBreakdown: StrategyScoreBreakdown;
  recoveryStats?: {
    closedShadowTrades: number;
    shadowWinRate: number | null;
    shadowExpectancyR: number | null;
    recoveryForwardTrades: number;
  };
};

export type PortfolioOverviewMetrics = {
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
  currentDrawdown: number;
  currentDrawdownPct: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  openPositionCount: number;
  totalExposurePct: number;
  consecutiveLosses: number;
  circuitBreakerTripped: boolean;
  circuitBreakerReasons: string[];
};

export type OptimizationActivityItem = {
  id: string;
  eventType: string;
  severity: 'INFO' | 'WARN' | 'CRITICAL';
  symbol: string | null;
  strategyId: string | null;
  title: string;
  detail: string;
  createdAt: string;
};

export type DecisionAuditItem = {
  id: string;
  requestId: string | null;
  cycleId: string | null;
  tradeId: string | null;
  symbol: string;
  assetClass: string | null;
  strategyId: string | null;
  strategyVersion: string | null;
  marketRegime: string | null;
  dataFreshnessMs: number | null;
  strategyScore: number | null;
  gatekeeperResult: string | null;
  decisionOutcome: string;
  explanation: string;
  executionResult: string | null;
  failureReason: string | null;
  riskBudgetBefore: Record<string, unknown> | null;
  riskBudgetAfter: Record<string, unknown> | null;
  details: Record<string, unknown>;
  createdAt: string;
};

export type AiBudgetStatus = {
  dateKey: string;
  dailyLimit: number;
  requestsToday: number;
  remainingBudget: number;
  successCount: number;
  errorCount: number;
  fallbackCount: number;
  screenedCount: number;
  acceptedCount: number;
  rejectedCount: number;
  activeRequests: number;
  maxConcurrentRequests: number;
  lastSuccessAt: string | null;
  lastResearchCycleAt: string | null;
  lastErrorAt: string | null;
  lastErrorMessage: string | null;
  providerErrors: Record<string, number>;
  billingPausedUntil: string | null;
  trackingAvailable?: boolean;
  trackingError?: string | null;
};

export type PerformanceIntelligenceOverview = {
  generatedAt: string;
  policyVersion: string;
  safety: {
    liveTradingDisabled: boolean;
    paperOnlyEnforced: boolean;
    emergencyStop: boolean;
    requiresReArm: boolean;
    recoveryFailed?: boolean;
    recoveryError?: string | null;
    reconciliationRequired?: boolean;
    reconciliationReason?: string | null;
    emergencyStopPersistencePending?: boolean;
    emergencyStopPersistenceError?: string | null;
    emergencyStopLocalLatchActive?: boolean;
    emergencyStopDurabilityError?: string | null;
  };
  accountConfig: {
    startingCapital: number;
    maxDailyLoss: number;
    maxCumulativeLoss: number;
    autonomousEnabled: boolean;
    mode: string;
    emergencyStop: boolean;
    requiresReArm: boolean;
    lastReconciledAt: string | null;
  };
  portfolio: PortfolioOverviewMetrics;
  overallMetrics: {
    totalTrades: number;
    winningTrades: number;
    losingTrades: number;
    breakevenTrades: number;
    winRate: number | null;
    profitFactor: number | null;
    expectedValuePerTrade: number | null;
    expectancyR: number | null;
    sharpeRatio: number | null;
    sortinoRatio: number | null;
    sharpeAssumptions: string;
    recoveryFactor: number | null;
    maxDrawdown: number;
    maxDrawdownPct: number;
    totalTransactionCosts: number;
  };
  strategies: StrategyLeaderboardItem[];
  marketRegimePanel: {
    currentRegime: string;
    currentRegimeLabel: string;
    confidence: number | null;
    dataQuality: string;
    observedBySymbol: Record<string, string>;
    compatibleStrategies: Array<{
      strategyId: string;
      name: string;
      state: StrategyState;
      score: number;
      empiricalEvidence: boolean;
      regimeSampleSize: number;
    }>;
    avoidedStrategies: Array<{
      strategyId: string;
      name: string;
      state: StrategyState;
      score: number;
      reason: string;
    }>;
  };
  charts: {
    equityCurve: Array<{
      index: number;
      date: string;
      equity: number;
      cumulativeReturnPct: number;
      drawdown: number;
      drawdownPct: number;
      label: string;
    }>;
    rollingExpectancy: Array<{
      tradeNumber: number;
      date: string;
      symbol: string;
      rollingExpectancyDollars: number | null;
      rollingExpectancyR: number | null;
      rollingWinRate: number | null;
      cumulativePnl: number;
    }>;
    strategyComparison: Array<{
      strategyId: string;
      name: string;
      score: number;
      netPnl: number;
      winRate: number;
      sampleSize: number;
    }>;
    winLossDistribution: Array<{ label: string; count: number }>;
    performanceByRegime: Array<{
      regime: string;
      label: string;
      trades: number;
      winRate: number | null;
      netPnl: number;
      expectancyDollars: number | null;
      profitFactor: number | null;
    }>;
    performanceByAssetClass: Array<{
      assetClass: string;
      label: string;
      trades: number;
      winRate: number | null;
      netPnl: number;
      expectancyDollars: number | null;
      profitFactor: number | null;
    }>;
  };
  activityFeed: OptimizationActivityItem[];
  decisionAudits: DecisionAuditItem[];
  aiBudget: AiBudgetStatus;
};

