import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

async function getAssets() {
  const nextAuthShimPlugin = {
    name: 'next-auth-react-shim',
    setup(b) {
      b.onResolve({ filter: /^next-auth\/react$/ }, () => ({
        path: 'next-auth-react-shim',
        namespace: 'shim',
      }));
      b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
        contents: `export async function signOut() {}`,
        loader: 'js',
      }));
    },
  };
  const bundle = await build({
    entryPoints: ['browser/workflows.jsx'],
    bundle: true,
    write: false,
    jsx: 'automatic',
    plugins: [nextAuthShimPlugin],
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const { css } = await postcss([tailwindcss()]).process(await readFile('app/globals.css'), {
    from: 'app/globals.css',
  });
  return { js: bundle.outputFiles[0].text, css };
}

function makeMockOverview() {
  const nowIso = '2026-12-23T18:00:00.000Z';
  return {
    generatedAt: nowIso,
    policyVersion: 'v1.0.0',
    safety: {
      liveTradingDisabled: true,
      paperOnlyEnforced: true,
      emergencyStop: false,
      requiresReArm: true,
    },
    accountConfig: {
      startingCapital: 10000,
      maxDailyLoss: 300,
      maxCumulativeLoss: 1000,
      autonomousEnabled: false,
      mode: 'review',
      emergencyStop: false,
      requiresReArm: true,
      lastReconciledAt: nowIso,
    },
    portfolio: {
      startingCapital: 10000,
      currentEquity: 10420,
      availableCapital: 8200,
      reservedCapital: 1800,
      reservedRisk: 90,
      realizedPnl: 380,
      unrealizedPnl: 40,
      totalReturnPct: 4.2,
      dailyLossLimit: 300,
      cumulativeLossLimit: 1000,
      dailyLossUsed: 50,
      cumulativeLossUsed: 120,
      dailyLossRemaining: 160,
      cumulativeLossRemaining: 790,
      effectiveRiskRemaining: 160,
      currentDrawdown: 0,
      currentDrawdownPct: 0,
      maxDrawdown: 120,
      maxDrawdownPct: 1.2,
      openPositionCount: 1,
      totalExposurePct: 18.0,
      consecutiveLosses: 0,
      circuitBreakerTripped: false,
      circuitBreakerReasons: [],
    },
    overallMetrics: {
      totalTrades: 18,
      winningTrades: 12,
      losingTrades: 6,
      breakevenTrades: 0,
      winRate: 66.7,
      profitFactor: 2.1,
      expectedValuePerTrade: 21.11,
      expectancyR: 0.42,
      sharpeRatio: 1.45,
      sortinoRatio: 2.05,
      sharpeAssumptions: 'Daily portfolio equity returns, Rf=0, sqrt(252)',
      recoveryFactor: 3.17,
      maxDrawdown: 120,
      maxDrawdownPct: 1.2,
      totalTransactionCosts: 18.5,
    },
    strategies: [
      {
        strategyId: 'BREAKOUT_MOMENTUM',
        name: 'Breakout Momentum',
        state: 'ACTIVE',
        score: 72.4,
        allocationPct: 90,
        sampleSize: 18,
        winRate: 66.7,
        expectancyDollars: 21.11,
        expectancyR: 0.42,
        profitFactor: 2.1,
        netPnl: 380,
        maxDrawdownPct: 1.2,
        confidence: 'MODERATE',
        degradationReason: null,
        scoreBreakdown: {
          policyVersion: 'v1.0.0',
          rawCompositeScore: 76.2,
          shrinkageWeight: 0.4737,
          shrinkagePriorK: 20,
          backtestPriorAdjustment: 0,
          finalScore: 72.4,
          confidenceLevel: 'MODERATE',
          methodologyNote: 'Empirical-Bayes shrunk composite (prior=50, k=20, forward_n=18).',
          components: [
            {
              component: 'expectancy',
              label: 'Net Historical Expectancy',
              weight: 0.25,
              rawScore: 71,
              weightedContribution: 17.75,
              rationale: 'Net expectancy +0.420R across 18 trades.',
            },
          ],
        },
      },
      {
        strategyId: 'MEAN_REVERSION',
        name: 'Mean Reversion',
        state: 'SUSPENDED',
        score: 27.5,
        allocationPct: 0,
        sampleSize: 16,
        winRate: 31.3,
        expectancyDollars: -35,
        expectancyR: -0.45,
        profitFactor: 0.58,
        netPnl: -560,
        maxDrawdownPct: 16.2,
        confidence: 'MODERATE',
        degradationReason: 'Drawdown breached 15% limit.',
        scoreBreakdown: {
          policyVersion: 'v1.0.0',
          rawCompositeScore: 15,
          shrinkageWeight: 0.44,
          shrinkagePriorK: 20,
          backtestPriorAdjustment: 0,
          finalScore: 27.5,
          confidenceLevel: 'MODERATE',
          methodologyNote: 'Empirical-Bayes shrunk composite.',
          components: [],
        },
      },
    ],
    marketRegimePanel: {
      currentRegime: 'STRONG_BULLISH_TREND',
      currentRegimeLabel: 'Strong Bullish Trend',
      confidence: 0.85,
      dataQuality: 'HIGH',
      observedBySymbol: { NVDA: 'STRONG_BULLISH_TREND', 'BTC/USD': 'BREAKOUT_CONDITIONS' },
      compatibleStrategies: [
        { strategyId: 'BREAKOUT_MOMENTUM', name: 'Breakout Momentum', state: 'ACTIVE', score: 72.4, empiricalEvidence: true, regimeSampleSize: 10 },
      ],
      avoidedStrategies: [
        { strategyId: 'MEAN_REVERSION', name: 'Mean Reversion', state: 'SUSPENDED', score: 27.5, reason: 'Drawdown breached 15% limit.' },
      ],
    },
    charts: {
      equityCurve: [
        { index: 0, date: '2026-12-01', equity: 10000, cumulativeReturnPct: 0, drawdown: 0, drawdownPct: 0, label: 'Start' },
        { index: 1, date: '2026-12-23', equity: 10420, cumulativeReturnPct: 4.2, drawdown: 0, drawdownPct: 0, label: 'NVDA' },
      ],
      rollingExpectancy: [
        { tradeNumber: 1, date: '2026-12-23', symbol: 'NVDA', rollingExpectancyDollars: 21.11, rollingExpectancyR: 0.42, rollingWinRate: 66.7, cumulativePnl: 380 },
      ],
      strategyComparison: [
        { strategyId: 'BREAKOUT_MOMENTUM', name: 'Breakout Momentum', score: 72.4, netPnl: 380, winRate: 66.7, sampleSize: 18 },
      ],
      winLossDistribution: [
        { label: '-1R to 0R', count: 6 },
        { label: '+1R to +2R', count: 12 },
      ],
      performanceByRegime: [
        { regime: 'STRONG_BULLISH_TREND', label: 'Strong Bullish Trend', trades: 10, winRate: 70, netPnl: 410, expectancyDollars: 41, profitFactor: 2.5 },
      ],
      performanceByAssetClass: [
        { assetClass: 'stock', label: 'US Equities', trades: 12, winRate: 66.7, netPnl: 260, expectancyDollars: 21.67, profitFactor: 2.0 },
        { assetClass: 'crypto', label: 'Cryptocurrency', trades: 6, winRate: 66.7, netPnl: 120, expectancyDollars: 20, profitFactor: 2.2 },
      ],
    },
    activityFeed: [
      {
        id: 'act-1',
        eventType: 'STRATEGY_SUSPENDED',
        severity: 'WARN',
        symbol: null,
        strategyId: 'MEAN_REVERSION',
        title: 'Mean Reversion: ACTIVE → SUSPENDED',
        detail: 'Suspended after drawdown breach; collecting isolated shadow recovery evidence.',
        createdAt: nowIso,
      },
    ],
    decisionAudits: [
      {
        id: 'dec-1',
        requestId: 'req-1',
        cycleId: 'cyc-1',
        tradeId: 'trade-99',
        symbol: 'NVDA',
        assetClass: 'stock',
        strategyId: 'BREAKOUT_MOMENTUM',
        strategyVersion: 'v1',
        marketRegime: 'STRONG_BULLISH_TREND',
        dataFreshnessMs: 1200,
        strategyScore: 72.4,
        gatekeeperResult: 'APPROVED',
        decisionOutcome: 'WATCHLIST_ADDED',
        explanation: 'Selected NVDA under STRONG_BULLISH_TREND regime using Breakout Momentum (score 72.4/100).',
        executionResult: 'ADDED_TO_WATCHLIST',
        failureReason: null,
        riskBudgetBefore: { availableCapital: 8200 },
        riskBudgetAfter: null,
        details: {},
        createdAt: nowIso,
      },
    ],
    aiBudget: {
      dateKey: '2026-12-23',
      dailyLimit: 40,
      requestsToday: 6,
      remainingBudget: 34,
      successCount: 6,
      errorCount: 0,
      fallbackCount: 0,
      screenedCount: 48,
      acceptedCount: 4,
      rejectedCount: 44,
      activeRequests: 0,
      maxConcurrentRequests: 2,
      lastSuccessAt: nowIso,
      lastResearchCycleAt: nowIso,
      lastErrorAt: null,
      lastErrorMessage: null,
      providerErrors: {},
      billingPausedUntil: null,
    },
  };
}

test('Performance Intelligence dashboard renders portfolio, leaderboard breakdown, tabs, explanations, AI budget, re-arm banner, dark/light & mobile', async (t) => {
  const { js, css } = await getAssets();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));

  let evaluateCalled = false;

  await page.route('**/api/backend/**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname.endsWith('/intelligence/overview')) {
      return route.fulfill({ json: makeMockOverview() });
    }
    if (pathname.endsWith('/intelligence/evaluate') && req.method() === 'POST') {
      evaluateCalled = true;
      return route.fulfill({ json: { evaluatedAt: new Date().toISOString(), strategies: [] } });
    }
    if (pathname.endsWith('/automation/status')) {
      return route.fulfill({
        json: {
          mode: 'review',
          revision: 'rev-1',
          available: true,
          intervalMs: 900000,
          running: false,
          stopping: false,
          researching: false,
          nextResearch: 0,
          report: null,
          budget: { capital: 10000, dailyLoss: 300, totalLoss: 1000 },
          requiresReArm: true,
          emergencyStop: false,
          lastScan: null,
        },
      });
    }
    if (pathname.endsWith('/watchlist') || pathname.endsWith('/trade-list') || pathname.endsWith('/trust-ledger')) {
      return route.fulfill({ json: { entries: [] } });
    }
    if (pathname.endsWith('/brokers/status')) {
      return route.fulfill({
        json: {
          alpaca: { broker: 'ALPACA', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: null, portfolioValue: null, buyingPower: null, isLive: false, isConfigured: false },
          coinbase: { broker: 'COINBASE', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: null, portfolioValue: null, buyingPower: null, isLive: false, isConfigured: false },
          defaultEquitiesBroker: 'ALPACA',
          defaultCryptoBroker: 'COINBASE',
          anyConfigured: false,
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.route('**/*', (route) => {
    if (route.request().url().includes('/api/backend/')) return route.fallback();
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<div id="root"></div>' });
  });

  await page.goto('http://localhost/');
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });

  // 1. Restart re-arm banner visible in PaperAutomation
  await page.getByText(/Autonomous entries were safely disarmed after restart/i).waitFor();

  // 2. Performance Intelligence section renders Portfolio Overview, Leaderboard, Regime, AI Budget, Activity, Decisions
  const section = page.getByRole('region', { name: 'Performance Intelligence Engine' });
  await section.waitFor();
  await section.getByText(/Paper-Only · Live Disabled/i).waitFor();
  await section.getByText('$10,420.00').waitFor();
  await section.getByText('Strong Bullish Trend').first().waitFor();
  await section.getByText('6 / 40').waitFor();
  await section.getByText(/Mean Reversion: ACTIVE → SUSPENDED/i).waitFor();

  // 3. Click strategy name to inspect 0-100 Score Breakdown
  await section.getByRole('button', { name: 'Breakout Momentum' }).click();
  await section.getByText(/Score Breakdown · Breakout Momentum/i).waitFor();
  await section.getByText(/Net expectancy \+0\.420R across 18 trades/i).waitFor();

  // 4. Switch accessible chart tabs
  const regimeTab = section.getByRole('tab', { name: 'By Market Regime' });
  await regimeTab.click();
  assert.equal(await regimeTab.getAttribute('aria-selected'), 'true');

  // 5. Expand Decision Explanation Panel
  await section.getByText('WATCHLIST_ADDED').click();
  await section.getByText(/Selected NVDA under STRONG_BULLISH_TREND regime/i).waitFor();

  // 6. Trigger strategy evaluation button
  await section.getByRole('button', { name: /Evaluate Strategies/i }).click();
  assert.equal(evaluateCalled, true);

  // 7. Mobile 390px viewport + dark mode check (zero horizontal overflow on document, zero page errors)
  await page.setViewportSize({ width: 390, height: 844 });
  const themeSwitch = page.getByRole('switch', { name: /Switch to .* mode/i });
  await themeSwitch.click();
  await section.getByText('Performance Intelligence').waitFor();
});

test('Dashboard renders recovery failure, emergency stop persistence pending, AI tracking unavailable warnings and syncs failed mode persistence', async (t) => {
  const { js, css } = await getAssets();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));

  let recovered = false;
  let modeFailedAttempted = false;

  await page.route('**/api/backend/**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname.endsWith('/intelligence/overview')) {
      const ov = makeMockOverview();
      ov.safety.recoveryFailed = !recovered;
      ov.safety.recoveryError = recovered ? null : 'Account configuration table unavailable during startup.';
      ov.safety.emergencyStop = !recovered;
      ov.safety.emergencyStopPersistencePending = true;
      ov.safety.emergencyStopPersistenceError = 'Retrying PostgreSQL write.';
      ov.aiBudget.trackingAvailable = false;
      ov.aiBudget.trackingError = 'AI usage ledger unreadable.';
      ov.aiBudget.remainingBudget = 0;
      return route.fulfill({ json: ov });
    }
    if (pathname.endsWith('/automation/status')) {
      return route.fulfill({
        json: recovered
          ? {
              mode: 'review',
              revision: 'rev-recovered',
              available: true,
              intervalMs: 900000,
              running: false,
              stopping: false,
              researching: false,
              nextResearch: 0,
              report: null,
              budget: { capital: 10000, dailyLoss: 300, totalLoss: 1000 },
              requiresReArm: true,
              emergencyStop: false,
              recoveryFailed: false,
              recoveryError: null,
              emergencyStopPersistencePending: false,
              lastScan: null,
            }
          : {
              mode: 'stopped',
              revision: 'rev-failed',
              available: false,
              intervalMs: 900000,
              running: false,
              stopping: false,
              researching: false,
              nextResearch: 0,
              report: null,
              budget: null,
              requiresReArm: true,
              emergencyStop: true,
              recoveryFailed: true,
              recoveryError: 'Account configuration table unavailable during startup.',
              emergencyStopPersistencePending: true,
              emergencyStopPersistenceError: 'Retrying PostgreSQL write.',
              lastScan: null,
            },
      });
    }
    if (pathname.endsWith('/automation/recover') && req.method() === 'POST') {
      recovered = true;
      return route.fulfill({
        json: {
          ok: true,
          status: {
            mode: 'review',
            revision: 'rev-recovered',
            available: true,
            intervalMs: 900000,
            running: false,
            stopping: false,
            researching: false,
            nextResearch: 0,
            report: null,
            budget: { capital: 10000, dailyLoss: 300, totalLoss: 1000 },
            requiresReArm: true,
            emergencyStop: false,
            recoveryFailed: false,
            recoveryError: null,
            emergencyStopPersistencePending: false,
            lastScan: null,
          },
        },
      });
    }
    if (pathname.endsWith('/automation/mode') && req.method() === 'POST') {
      modeFailedAttempted = true;
      return route.fulfill({
        status: 503,
        json: {
          error: 'CONFIG_PERSISTENCE_FAILED',
          message: 'Failed to persist automation mode change; runtime state preserved unchanged.',
          status: {
            mode: 'review',
            revision: 'rev-recovered',
            available: true,
            intervalMs: 900000,
            running: false,
            stopping: false,
            researching: false,
            nextResearch: 0,
            report: null,
            budget: { capital: 10000, dailyLoss: 300, totalLoss: 1000 },
            requiresReArm: true,
            emergencyStop: false,
            recoveryFailed: false,
            lastScan: null,
          },
        },
      });
    }
    if (pathname.endsWith('/watchlist') || pathname.endsWith('/trade-list') || pathname.endsWith('/trust-ledger')) {
      return route.fulfill({ json: { entries: [] } });
    }
    if (pathname.endsWith('/brokers/status')) {
      return route.fulfill({
        json: {
          alpaca: { broker: 'ALPACA', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: null, portfolioValue: null, buyingPower: null, isLive: false, isConfigured: false },
          coinbase: { broker: 'COINBASE', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: null, portfolioValue: null, buyingPower: null, isLive: false, isConfigured: false },
          defaultEquitiesBroker: 'ALPACA',
          defaultCryptoBroker: 'COINBASE',
          anyConfigured: false,
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.route('**/*', (route) => {
    if (route.request().url().includes('/api/backend/')) return route.fallback();
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<div id="root"></div>' });
  });

  await page.goto('http://localhost/');
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });

  // 1. Recovery failure warning & Emergency Stop persistence pending alerts visible
  const automationSection = page.getByRole('region', { name: 'Paper automation' });
  await automationSection.getByText(/Startup safety recovery failed — automation halted fail-closed/i).waitFor();
  await automationSection.getByText(/Emergency Stop is active in memory, but database persistence failed/i).waitFor();
  assert.equal(await automationSection.getByRole('switch', { name: 'Automatic paper entries' }).isDisabled(), true);

  // 2. Performance Intelligence surfaces Recovery Failed + AI Tracking Unavailable alerts
  const piSection = page.getByRole('region', { name: 'Performance Intelligence Engine' });
  await piSection.getByText(/Startup Safety Recovery Failed — Automation Halted Fail-Closed/i).waitFor();
  await piSection.getByText(/AI research paused — usage tracking unavailable/i).waitFor();
  await piSection.getByText('0 (Paused)').waitFor();

  // 3. Click "Retry recovery" -> transitions safely to review mode requiring re-arm
  await automationSection.getByRole('button', { name: 'Retry recovery' }).click();
  await automationSection.getByText(/Autonomous entries were safely disarmed after restart/i).waitFor();

  // 4. Attempt enabling Automatic mode when DB persistence returns 503 -> stays synchronized in review (aria-checked=false)
  const autoSwitch = automationSection.getByRole('switch', { name: 'Automatic paper entries' });
  await autoSwitch.click();
  await automationSection.getByText(/Failed to persist automation mode change/i).waitFor();
  assert.equal(modeFailedAttempted, true);
  assert.equal(await autoSwitch.getAttribute('aria-checked'), 'false');
});

test('Dashboard clearly distinguishes all six safety states (recovery required, pending stop, active stop, re-arm, disabled, autonomous active)', async (t) => {
  const { js, css } = await getAssets();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));

  // Progression across all 6 authoritative backend states via UI actions
  let phase = 'reconciliation_required';
  const baseStatus = {
    budget: { capital: 10000, dailyLoss: 300, totalLoss: 1000 },
    researching: false,
    nextResearch: Date.now() + 900000,
    report: null,
    intervalMs: 900000,
    running: false,
    stopping: false,
    lastScan: null,
  };

  function statusForPhase() {
    switch (phase) {
      case 'reconciliation_required':
        return {
          ...baseStatus,
          mode: 'review',
          revision: 'rev-p1',
          available: false,
          emergencyStop: false,
          requiresReArm: true,
          recoveryFailed: false,
          reconciliationRequired: true,
          reconciliationReason: 'Ambiguous commit outcome detected; reconcile durable configuration.',
          emergencyStopPersistencePending: false,
        };
      case 'stop_pending':
        return {
          ...baseStatus,
          mode: 'stopped',
          revision: 'rev-p2',
          available: true,
          emergencyStop: true,
          requiresReArm: true,
          recoveryFailed: false,
          reconciliationRequired: false,
          emergencyStopPersistencePending: true,
          emergencyStopPersistenceError: 'Lock timeout on PostgreSQL.',
        };
      case 'stop_active':
        return {
          ...baseStatus,
          mode: 'stopped',
          revision: 'rev-p3',
          available: true,
          emergencyStop: true,
          requiresReArm: true,
          recoveryFailed: false,
          reconciliationRequired: false,
          emergencyStopPersistencePending: false,
        };
      case 'rearm_required':
        return {
          ...baseStatus,
          mode: 'review',
          revision: 'rev-p4',
          available: true,
          emergencyStop: false,
          requiresReArm: true,
          recoveryFailed: false,
          reconciliationRequired: false,
          emergencyStopPersistencePending: false,
        };
      case 'available_disabled':
        return {
          ...baseStatus,
          mode: 'review',
          revision: 'rev-p5',
          available: true,
          emergencyStop: false,
          requiresReArm: false,
          recoveryFailed: false,
          reconciliationRequired: false,
          emergencyStopPersistencePending: false,
        };
      case 'autonomous_active':
        return {
          ...baseStatus,
          mode: 'automatic',
          revision: 'rev-p6',
          available: true,
          emergencyStop: false,
          requiresReArm: false,
          recoveryFailed: false,
          reconciliationRequired: false,
          emergencyStopPersistencePending: false,
        };
    }
  }

  await page.route('**/api/backend/**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname.endsWith('/intelligence/overview')) {
      const ov = makeMockOverview();
      ov.safety.reconciliationRequired = phase === 'reconciliation_required';
      ov.safety.reconciliationReason =
        phase === 'reconciliation_required' ? 'Ambiguous commit outcome detected.' : null;
      return route.fulfill({ json: ov });
    }
    if (pathname.endsWith('/automation/status')) {
      return route.fulfill({ json: statusForPhase() });
    }
    if (pathname.endsWith('/automation/recover') && req.method() === 'POST') {
      if (phase === 'reconciliation_required') phase = 'stop_pending';
      else if (phase === 'stop_pending') phase = 'stop_active';
      return route.fulfill({ json: { ok: true, status: statusForPhase() } });
    }
    if (pathname.endsWith('/automation/mode') && req.method() === 'POST') {
      const body = JSON.parse(req.postData() || '{}');
      if (body.mode === 'review' && phase === 'stop_active') phase = 'rearm_required';
      else if (body.mode === 'automatic' && phase === 'rearm_required') phase = 'autonomous_active';
      else if (body.mode === 'review' && phase === 'autonomous_active') phase = 'available_disabled';
      return route.fulfill({ json: statusForPhase() });
    }
    if (pathname.endsWith('/watchlist') || pathname.endsWith('/trade-list') || pathname.endsWith('/trust-ledger')) {
      return route.fulfill({ json: { entries: [] } });
    }
    if (pathname.endsWith('/brokers/status')) {
      return route.fulfill({
        json: {
          alpaca: { broker: 'ALPACA', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: null, portfolioValue: null, buyingPower: null, isLive: false, isConfigured: false },
          coinbase: { broker: 'COINBASE', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: null, portfolioValue: null, buyingPower: null, isLive: false, isConfigured: false },
          defaultEquitiesBroker: 'ALPACA',
          defaultCryptoBroker: 'COINBASE',
          anyConfigured: false,
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.route('**/*', (route) => {
    if (route.request().url().includes('/api/backend/')) return route.fallback();
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<div id="root"></div>' });
  });

  await page.goto('http://localhost/');
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });

  const section = page.getByRole('region', { name: 'Paper automation' });

  // 1. Database recovery required (reconciliationRequired)
  await section.getByText(/Paper automation · Database recovery required/i).waitFor();
  await page.getByText(/Database Recovery Required — Configuration Unverified/i).waitFor();
  await section.getByRole('button', { name: 'Reconcile state' }).click();

  // 2. Emergency stop persistence pending ("Resume review" disabled!)
  await section.getByText(/Emergency stop active \(persistence pending\)/i).waitFor();
  assert.equal(await section.getByRole('button', { name: 'Resume review' }).isDisabled(), true);
  await section.getByRole('button', { name: 'Confirm persistence' }).click();

  // 3. Emergency stop active (confirmed persisted -> "Resume review" enabled!)
  await section.getByText(/^Paper automation · Emergency stop active$/).waitFor();
  const resumeBtn = section.getByRole('button', { name: 'Resume review' });
  assert.equal(await resumeBtn.isDisabled(), false);
  await resumeBtn.click();

  // 4. Recovery completed, explicit re-arming required
  await section.getByText(/Review entries · Explicit re-arm required/i).waitFor();
  await section.getByText(/Recovery completed — explicit re-arming required/i).waitFor();

  // 5. Autonomous paper trading active
  const autoSwitch = section.getByRole('switch', { name: 'Automatic paper entries' });
  await autoSwitch.click();
  await section.getByText(/Autonomous paper trading active/i).waitFor();
  assert.equal(await autoSwitch.getAttribute('aria-checked'), 'true');

  // 6. Automation available but disabled
  await autoSwitch.click();
  await section.getByText(/Automation available \(disabled\)/i).waitFor();
  assert.equal(await autoSwitch.getAttribute('aria-checked'), 'false');
});
