import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it } from 'node:test';
import {
  parseCustomLookbackInput,
  parseInitialCapitalInput,
} from '../app/utils/backtestValidation';
import {
  formatMetricRatio,
  formatPercentValue,
  formatRiskReward,
  formatSignedCurrency,
  formatSignedPercentValue,
  formatTradeQuantity,
  getEquityPerformanceTone,
  pluralize,
} from '../app/utils/formatters';
import { getTrustLedgerInsights } from '../app/utils/tradeLogic';
import { SetupTicket } from '../app/components/SetupTicket';
import { TrustLedgerCard } from '../app/components/TrustLedgerCard';
import type { LedgerEntry } from '../app/types';

function makeClosedLedger(id: string, pnl: number, outcome: 'Win' | 'Loss', closedAt: string): LedgerEntry {
  return {
    id,
    ledgerId: `l-${id}`,
    symbol: 'NVDA',
    direction: 'BULLISH',
    suggestedAction: 'WATCH',
    confidenceScore: 0.85,
    startPrice: 120,
    thesis: 'Test thesis',
    entryTrigger: 'Above $120',
    invalidation: 'Below $115',
    watchConditions: [],
    timeHorizon: 'SHORT',
    status: 'Triggered',
    recordType: 'Closed Trade',
    outcome,
    profitLoss: pnl,
    entryDate: '2026-10-15T10:00:00Z',
    closedAt,
    createdAt: '2026-10-15T10:00:00Z',
    updatedAt: closedAt,
  };
}

describe('TASK-PRE-01 SetupTicket verified R:R vs AI commentary', () => {
  it('displays server-calculated 1.00:1 and flags conflicting AI estimate separately', () => {
    const html = renderToStaticMarkup(
      createElement(SetupTicket, {
        symbol: 'BTC/USD',
        thesis: {
          symbol: 'BTC/USD',
          direction: 'BULLISH',
          confidenceScore: 0.82,
          setup: {
            bias: 'LONG',
            setupType: 'BREAKOUT',
            entryZone: '$46,200',
            stopLoss: '$45,980',
            takeProfit: '$46,420',
            riskReward: '1.00:1',
            aiRiskRewardEstimate: '1.5:1 to 2:1',
            calculatedRiskReward: {
              status: 'VALID',
              direction: 'LONG',
              entryPrice: 46200,
              entrySource: 'entryZone',
              entryRange: null,
              stopLoss: 45980,
              takeProfit: 46420,
              riskDistance: 220,
              rewardDistance: 220,
              ratio: 1,
              minRatio: 1,
              maxRatio: 1,
              formatted: '1.00:1',
              targetRatios: [{ targetPrice: 46420, rewardDistance: 220, ratio: 1, formatted: '1.00:1', valid: true }],
              aiEstimate: '1.5:1 to 2:1',
              aiEstimateDiscrepancy: true,
            },
          },
        },
        setup: {
          bias: 'LONG',
          setupType: 'BREAKOUT',
          entryZone: '$46,200',
          stopLoss: '$45,980',
          takeProfit: '$46,420',
          riskReward: '1.00:1',
          aiRiskRewardEstimate: '1.5:1 to 2:1',
          calculatedRiskReward: {
            status: 'VALID',
            direction: 'LONG',
            entryPrice: 46200,
            entrySource: 'entryZone',
            entryRange: null,
            stopLoss: 45980,
            takeProfit: 46420,
            riskDistance: 220,
            rewardDistance: 220,
            ratio: 1,
            minRatio: 1,
            maxRatio: 1,
            formatted: '1.00:1',
            targetRatios: [{ targetPrice: 46420, rewardDistance: 220, ratio: 1, formatted: '1.00:1', valid: true }],
            aiEstimate: '1.5:1 to 2:1',
            aiEstimateDiscrepancy: true,
          },
        },
        confidencePct: 82,
        quote: { price: 46200 },
        plan: { entryTrigger: 'Above $46,200', invalidation: 'Below $45,980', watchConditions: [] },
        saving: false,
        savedEntry: null,
        decisionMessage: '',
        onAddToWatchlist() {},
        onOpenDetails() {},
      })
    );

    assert.match(html, /Calculated Risk \/ Reward/);
    assert.match(html, /Verified Math/);
    assert.match(html, /1\.00:1/);
    assert.match(html, /Risk \$220\.00/);
    assert.match(html, /Reward \$220\.00/);
    assert.match(html, /AI commentary \(unverified\): 1\.5:1 to 2:1/);
    assert.match(html, /differs from calculated trade levels/);
    assert.equal(formatRiskReward(1), '1.00:1');
    assert.equal(formatRiskReward(0), 'N/A');
    assert.equal(formatRiskReward(null), 'N/A');
  });
});

describe('TASK-PRE-04 & PRE-05 frontend backtest input validation', () => {
  it('validates initial capital across presets, decimals, boundaries, and rejects malformed inputs', () => {
    for (const [input, expected] of [
      ['500', 500],
      ['1000', 1000],
      ['10,000', 10000],
      ['$25,000', 25000],
      ['100000', 100000],
      ['1250.75', 1250.75],
      ['100', 100],
      ['100000000', 100_000_000],
    ] as const) {
      const parsed = parseInitialCapitalInput(input);
      assert.equal(parsed.valid, true, input);
      if (parsed.valid) assert.equal(parsed.value, expected);
    }

    for (const bad of ['', '   ', '0', '-500', '99.99', '100000001', 'abc', '100.123', '1,2', 'NaN', 'Infinity']) {
      const parsed = parseInitialCapitalInput(bad);
      assert.equal(parsed.valid, false, `Expected invalid for "${bad}"`);
    }
  });

  it('validates custom lookback days within 7..365', () => {
    assert.deepEqual(parseCustomLookbackInput('7'), { valid: true, value: 7 });
    assert.deepEqual(parseCustomLookbackInput('180'), { valid: true, value: 180 });
    assert.deepEqual(parseCustomLookbackInput('365'), { valid: true, value: 365 });
    for (const bad of ['', '0', '6', '366', '-10', '30.5', 'abc']) {
      assert.equal(parseCustomLookbackInput(bad).valid, false, bad);
    }
  });
});

describe('TASK-PRE-08 financial metrics, N/A vs zero distinction, polarity styling, and grammar', () => {
  it('handles zero trades, single win, single loss, no losses, zero variance, and mixed trades accurately', () => {
    // Zero trades
    const empty = getTrustLedgerInsights([]);
    assert.equal(empty.winRate, null);
    assert.equal(empty.profitFactor, null);
    assert.equal(empty.sharpeRatio, null);
    assert.equal(empty.sortinoRatio, null);
    assert.equal(empty.averageWin, null);
    assert.equal(empty.averageLoss, null);
    assert.equal(empty.totalProfitLoss, 0);
    assert.equal(empty.maxDrawdown, 0);

    // One winning trade
    const oneWin = getTrustLedgerInsights([makeClosedLedger('w1', 250, 'Win', '2026-10-15T11:00:00Z')]);
    assert.equal(oneWin.winRate, 100);
    assert.equal(oneWin.profitFactor, null);
    assert.equal(oneWin.sharpeRatio, null);
    assert.equal(oneWin.sortinoRatio, null);
    assert.equal(oneWin.averageWin, 250);
    assert.equal(oneWin.averageLoss, null);

    // One losing trade
    const oneLoss = getTrustLedgerInsights([makeClosedLedger('l1', -97.91, 'Loss', '2026-10-15T11:00:00Z')]);
    assert.equal(oneLoss.winRate, 0);
    assert.equal(oneLoss.profitFactor, 0);
    assert.equal(oneLoss.sharpeRatio, null);
    assert.equal(oneLoss.sortinoRatio, null);
    assert.equal(oneLoss.averageWin, null);
    assert.equal(oneLoss.averageLoss, -97.91);

    // Two identical winning trades (zero variance, zero downside deviation, no losses)
    const zeroVar = getTrustLedgerInsights([
      makeClosedLedger('w1', 100, 'Win', '2026-10-15T11:00:00Z'),
      makeClosedLedger('w2', 100, 'Win', '2026-10-15T12:00:00Z'),
    ]);
    assert.equal(zeroVar.sharpeRatio, null);
    assert.equal(zeroVar.sortinoRatio, null);
    assert.equal(zeroVar.profitFactor, null);

    // Positive, negative, and flat chart polarity + accessible labels + singular/plural
    assert.equal(getEquityPerformanceTone(125).direction, 'positive');
    assert.equal(getEquityPerformanceTone(-97.91).direction, 'negative');
    assert.equal(getEquityPerformanceTone(0).direction, 'flat');
    assert.equal(pluralize(1, 'closed trade'), '1 closed trade');
    assert.equal(pluralize(2, 'closed trade'), '2 closed trades');
    assert.equal(pluralize(0, 'trade'), '0 trades');
    assert.equal(formatTradeQuantity(1, 'stock'), '1 share');
    assert.equal(formatTradeQuantity(39, 'stock'), '39 shares');
    assert.equal(formatTradeQuantity(0.1538, 'crypto'), '0.1538 units');
    assert.equal(formatSignedCurrency(-97.91), '-$97.91');
    assert.equal(formatSignedCurrency(100), '+$100.00');
    assert.equal(formatSignedCurrency(0), '$0.00');
    assert.equal(formatSignedPercentValue(-0.98), '-0.98%');
    assert.equal(formatSignedPercentValue(0), '0.00%');
    assert.equal(formatPercentValue(null), 'N/A');
    assert.equal(formatPercentValue(0, 1), '0.0%');
    assert.equal(formatMetricRatio(null, 'x'), 'N/A');
    assert.equal(formatMetricRatio(0, 'x'), '0.00x');

    // TrustLedgerCard renders singular "1 closed trade", negative badge, and N/A for undefined Sharpe/Sortino
    const lossHtml = renderToStaticMarkup(
      createElement(TrustLedgerCard, {
        entries: [makeClosedLedger('l1', -97.91, 'Loss', '2026-10-15T11:00:00Z')],
        onClear() {},
        clearing: false,
        onDeleteEntry() {},
        deletingId: null,
      })
    );
    assert.match(lossHtml, /1 closed trade\b/);
    assert.match(lossHtml, /Negative \(-\$97\.91\)/);
    assert.match(lossHtml, /0\.0%/);
    assert.match(lossHtml, /0\.00x/);
    assert.match(lossHtml, /aria-label="Cumulative profit and loss curve: Negative performance/);
  });
});

describe('TASK-PRE-10 Next.js workspace root configuration', () => {
  it('pins outputFileTracingRoot and turbopack.root to apps/web while preserving standalone output', async () => {
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const expectedWebDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const mod = await import('../next.config.mjs');
    const config = mod.default;
    assert.equal(config.output, 'standalone');
    assert.equal(config.outputFileTracingRoot, expectedWebDir);
    assert.equal(config.turbopack?.root, expectedWebDir);
  });
});
