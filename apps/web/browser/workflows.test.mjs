import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

let cachedAssetsPromise;

async function getBundledAssets() {
  if (!cachedAssetsPromise) {
    cachedAssetsPromise = (async () => {
      const nextAuthShimPlugin = {
        name: 'next-auth-react-shim',
        setup(b) {
          b.onResolve({ filter: /^next-auth\/react$/ }, () => ({
            path: 'next-auth-react-shim',
            namespace: 'shim',
          }));
          b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
            contents: `export async function signOut(opts) { window.__lastSignOut = opts || true; }`,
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
    })();
  }
  return cachedAssetsPromise;
}

function makeCandles(basePrice) {
  const now = Math.floor(Date.now() / 1000) - 600;
  return Array.from({ length: 16 }, (_, idx) => {
    const close = Number((basePrice - (15 - idx) * 2).toFixed(2));
    return {
      timestamp: now - (15 - idx) * 300,
      open: close - 1,
      high: close + 2,
      low: close - 2,
      close,
      volume: idx === 15 ? 240 : 110,
    };
  });
}

function makeAnalyzePayload(symbol, assetClass) {
  const isCrypto = assetClass === 'crypto';
  const price = isCrypto ? 80000 : 125;
  const nowSec = Math.floor(Date.now() / 1000) - 30;
  const nowIso = new Date().toISOString();
  return {
    agentStatus: 'AI_AGENT',
    traceId: `trace-${symbol}`,
    thesisRecordId: `thesis-${symbol}`,
    meta: {
      symbol,
      instrument: {
        symbol: isCrypto ? 'BTC-USD' : symbol,
        displaySymbol: symbol,
        assetClass,
        exchange: isCrypto ? 'coinbase' : 'NASDAQ',
        timeframe: '5m',
      },
      quoteSource: isCrypto ? 'coinbase-exchange' : 'finnhub',
      candleSource: isCrypto ? 'coinbase-exchange' : 'yahoo-chart-api',
      analyzedAt: nowIso,
      refreshedAt: nowIso,
    },
    quote: {
      symbol: isCrypto ? 'BTC-USD' : symbol,
      assetClass,
      source: isCrypto ? 'coinbase-exchange' : 'finnhub',
      price,
      previousClose: isCrypto ? 78500 : 121,
      open: isCrypto ? 78800 : 122,
      high: isCrypto ? 80400 : 126,
      low: isCrypto ? 78200 : 120,
      timestamp: nowSec,
    },
    candles: makeCandles(price),
    news: [
      {
        headline: `${symbol} momentum expands on volume`,
        source: isCrypto ? 'CoinDesk' : 'Reuters',
        url: 'https://example.com/headline',
        datetime: nowSec - 120,
      },
    ],
    signalDetails: [
      { type: 'VWAP_POSITION', label: 'VWAP Position', value: 1.01, status: 'bullish', detail: 'Above VWAP' },
      { type: 'VOLUME_SPIKE', label: 'Volume Spike', value: 1.8, status: 'bullish', detail: '1.8x average' },
      { type: 'EMA_ALIGNMENT', label: 'EMA Alignment', value: 0.9, status: 'bullish', detail: 'Bullish stack' },
    ],
    riskFields: {
      volumeConfirmation: true,
      volumeRatio: 1.8,
      trendStrength: 0.85,
      marketCondition: 'Trending bullish',
      triggerType: 'BREAKOUT',
    },
    thesis: {
      symbol,
      direction: 'BULLISH',
      suggestedAction: 'WATCH',
      confidenceScore: 0.88,
      timeHorizon: '1D',
      thesis: `${symbol} shows clean breakout momentum backed by volume.`,
      bullishFactors: ['Holding above VWAP', 'Strong relative volume'],
      bearishFactors: ['Near-term resistance overhead', 'Event risk'],
      riskExplanation: 'Use disciplined stop loss below intraday support.',
      setup: {
        bias: 'LONG',
        setupType: 'BREAKOUT',
        entryZone: `$${price}`,
        stopLoss: `$${isCrypto ? 78800 : 120}`,
        takeProfit: `$${isCrypto ? 83600 : 140}`,
      },
      tradePlan: {
        entryTrigger: `Buy above $${price}`,
        invalidation: `Below $${isCrypto ? 78800 : 120}`,
        watchConditions: ['Price holds above VWAP', 'Volume remains elevated'],
      },
    },
  };
}

const SIMULATED_BROKER_STATUS = {
  alpaca: {
    broker: 'ALPACA',
    accountId: 'sim-alpaca',
    status: 'SIMULATED',
    currency: 'USD',
    cash: null,
    portfolioValue: null,
    buyingPower: null,
    isLive: false,
    isConfigured: false,
    isSimulated: true,
    executionMode: 'PAPER',
  },
  coinbase: {
    broker: 'COINBASE',
    accountId: 'sim-coinbase',
    status: 'SIMULATED',
    currency: 'USD',
    cash: null,
    portfolioValue: null,
    buyingPower: null,
    isLive: false,
    isConfigured: false,
    isSimulated: true,
    executionMode: 'PAPER',
  },
  defaultEquitiesBroker: 'ALPACA',
  defaultCryptoBroker: 'COINBASE',
  anyConfigured: false,
};

test('full desk workflow: crypto/stock scan, freshness, risk rejection, paper-trade open/close, and ledger', async (t) => {
  const { js, css } = await getBundledAssets();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));

  const nowIso = new Date().toISOString();
  const state = {
    watchlist: [
      {
        id: 'wl-rejected',
        symbol: 'TSLA',
        direction: 'BULLISH',
        suggestedAction: 'WATCH',
        confidenceScore: 0.62,
        startPrice: 250,
        entryPrice: 250,
        stopLoss: 245,
        takeProfit: 255,
        riskRewardRatio: 1.0,
        positionSize: 0,
        maxDollarRisk: 100,
        status: 'Triggered Review',
        gateStatus: 'REJECTED',
        gateReasons: ['Risk/Reward ratio 1.00 is below minimum 2.00'],
        thesis: 'Weak R:R setup',
        entryTrigger: 'Above $250',
        stopLossTrigger: 'Stop at $245',
        takeProfitTrigger: 'Target $255',
        invalidation: 'Below $245',
        watchConditions: [],
        timeHorizon: '1D',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        id: 'wl-approved',
        symbol: 'MSFT',
        direction: 'BULLISH',
        suggestedAction: 'WATCH',
        confidenceScore: 0.9,
        startPrice: 420,
        entryPrice: 420,
        triggerPrice: 421,
        stopLoss: 416,
        takeProfit: 436,
        riskRewardRatio: 3.0,
        positionSize: 20,
        maxDollarRisk: 100,
        status: 'Triggered Review',
        gateStatus: 'APPROVED',
        gateReasons: [],
        thesis: 'Approved breakout setup',
        entryTrigger: 'Above $420',
        stopLossTrigger: 'Stop at $416',
        takeProfitTrigger: 'Target $436',
        invalidation: 'Below $416',
        watchConditions: ['VWAP confirmation'],
        timeHorizon: '1W',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    trades: [],
    ledger: [],
  };

  await page.route('**/api/backend/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    const method = req.method();

    if (pathname.endsWith('/market/stream')) {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: 'event: connected\ndata: {"status":"connected"}\n\n',
      });
    }
    if (pathname.endsWith('/market/snapshot') && method === 'POST') {
      const body = req.postDataJSON();
      const snap = makeAnalyzePayload(body.symbol, body.assetClass || (String(body.symbol).includes('/') ? 'crypto' : 'stock'));
      return route.fulfill({
        json: {
          quote: snap.quote,
          candles: snap.candles,
          technicals: null,
          meta: snap.meta,
        },
      });
    }
    if (pathname.endsWith('/brokers/status')) {
      return route.fulfill({ json: SIMULATED_BROKER_STATUS });
    }
    if (pathname.endsWith('/watchlist') && method === 'GET') {
      return route.fulfill({ json: { entries: state.watchlist } });
    }
    if (pathname.endsWith('/trade-list') && method === 'GET') {
      return route.fulfill({ json: { entries: state.trades } });
    }
    if (pathname.endsWith('/trust-ledger') && method === 'GET') {
      return route.fulfill({ json: { entries: state.ledger } });
    }
    if (pathname.endsWith('/setups/analyze') && method === 'POST') {
      const body = req.postDataJSON();
      return route.fulfill({ json: makeAnalyzePayload(body.symbol, body.assetClass || 'stock') });
    }
    if (pathname.endsWith('/watchlist') && method === 'POST') {
      const body = req.postDataJSON();
      const entry = {
        ...body,
        id: `wl-${body.symbol}`,
        status: 'Watching',
        gateStatus: 'APPROVED',
        gateReasons: [],
        riskRewardRatio: 3.0,
        positionSize: body.symbol.includes('/') ? 0.0833 : 20,
        maxDollarRisk: 100,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      state.watchlist = [entry, ...state.watchlist.filter((w) => w.symbol !== entry.symbol)];
      return route.fulfill({ status: 201, json: { entry, created: true } });
    }
    if (pathname.includes('/paper-trade') && method === 'POST') {
      const id = pathname.split('/').at(-2);
      const body = req.postDataJSON();
      const found = state.watchlist.find((w) => w.id === id);
      state.watchlist = state.watchlist.filter((w) => w.id !== id);
      const qty = Number(body.quantity ?? found.positionSize ?? 10);
      const trade = {
        ...found,
        status: 'Triggered',
        entryDate: nowIso,
        entryPrice: found.triggerPrice ?? found.entryPrice,
        currentPrice: found.triggerPrice ?? found.entryPrice,
        currentProfitLoss: 0,
        currentProfitLossPercent: 0,
        quantity: qty,
        fees: 0,
        slippage: 0,
        stopLossHit: false,
        notes: '',
      };
      state.trades = [trade, ...state.trades];
      return route.fulfill({ status: 201, json: { entry: trade } });
    }
    if (pathname.includes('/trade-list/') && pathname.endsWith('/close') && method === 'PATCH') {
      const id = pathname.split('/').at(-2);
      const body = req.postDataJSON();
      const trade = state.trades.find((tr) => tr.id === id);
      state.trades = state.trades.filter((tr) => tr.id !== id);
      const exitPrice = Number(body.exitPrice ?? trade.entryPrice + 10);
      const pnl = Number(((exitPrice - trade.entryPrice) * trade.quantity).toFixed(2));
      const closed = {
        ...trade,
        ledgerId: `ledger-${id}`,
        recordType: 'Closed Trade',
        outcome: body.outcome || 'Win',
        exitPrice,
        profitLoss: pnl,
        pnl,
        profitLossPercent: pnl / (trade.entryPrice * trade.quantity),
        closedAt: nowIso,
        exitDate: nowIso,
      };
      state.ledger = [closed, ...state.ledger];
      return route.fulfill({ json: { entry: closed } });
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

  // Rejected TSLA stays visible with its reason, but only approved MSFT prompts.
  const initialDialog = page.locator('dialog[open]');
  await initialDialog.waitFor();
  await initialDialog.getByText(/Trade setup triggered: MSFT/i).waitFor();
  assert.equal(await initialDialog.getByText(/TSLA/).count(), 0);
  assert.equal(await initialDialog.getByRole('button', { name: /Confirm Open Trade/i }).isDisabled(), false);
  await page.keyboard.press('Escape');
  await initialDialog.waitFor({ state: 'detached' });
  // The trigger notification can cover Scan Setup with the Linux runner's fonts.
  const dismissNotice = page.getByRole('button', { name: 'Dismiss notification' });
  await dismissNotice.click();
  await dismissNotice.waitFor({ state: 'detached' });

  await page.getByText(/Risk\/Reward ratio 1\.00 is below minimum 2\.00/i).first().waitFor();
  assert.equal(await page.getByRole('button', { name: 'Confirm Open Trade' }).count(), 1);

  // 2. Scan BTC/USD (crypto): verifies Coinbase freshness indicator and auto-saved watchlist card
  await page.getByRole('button', { name: /Scan Setup/i }).click();
  const btcModal = page.locator('dialog[open]');
  await btcModal.waitFor();
  await btcModal.getByText(/BTC\/USD shows clean breakout momentum/i).waitFor();
  await page.keyboard.press('Escape');
  await btcModal.waitFor({ state: 'detached' });
  await page.getByText(/Quote source:\s*coinbase-exchange/i).waitFor();
  await page.getByText(/Quote as of/i).waitFor();

  // 3. Switch to stock (NVDA): verifies Finnhub source & stock thesis
  await page.getByRole('button', { name: 'Stock', exact: true }).click();
  await page.locator('#desk-ticker-input').fill('NVDA');
  await page.getByRole('button', { name: /Scan Setup/i }).click();
  const nvdaModal = page.locator('dialog[open]');
  await nvdaModal.waitFor();
  await nvdaModal.getByText(/NVDA shows clean breakout momentum/i).waitFor();
  await page.keyboard.press('Escape');
  await nvdaModal.waitFor({ state: 'detached' });
  await page.getByText(/Quote source:\s*finnhub/i).waitFor();

  // 4. Open Approved paper trade directly from the MSFT pending card -> verify Trade List -> Close Win -> Trust Ledger
  const confirmOpenBtn = page.locator('button:not([disabled])', { hasText: 'Confirm Open Trade' }).first();
  await confirmOpenBtn.click();
  await dismissNotice.click();
  await dismissNotice.waitFor({ state: 'detached' });
  const closeWinBtn = page.getByRole('button', { name: /Closed Win/i }).first();
  await closeWinBtn.waitFor();
  await closeWinBtn.click();

  await page.getByText(/Closed Trade/i).first().waitFor();
});

test('model comparison, historical vs synthetic backtest labels, theme/viewport toggle, and 401 login redirect', async (t) => {
  const { js, css } = await getBundledAssets();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));

  let forceUnauthorized = false;
  let backtestAttempt = 0;

  await page.route('**/api/backend/**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (forceUnauthorized) {
      return route.fulfill({
        status: 401,
        json: { error: 'UNAUTHORIZED', message: 'Sign in required.' },
      });
    }
    if (pathname.endsWith('/market/stream')) {
      return route.fulfill({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
        body: 'event: connected\ndata: {"status":"connected"}\n\n',
      });
    }
    if (pathname.endsWith('/market/snapshot')) {
      const snap = makeAnalyzePayload('BTC/USD', 'crypto');
      return route.fulfill({ json: { quote: snap.quote, candles: snap.candles, technicals: null, meta: snap.meta } });
    }
    if (pathname.endsWith('/watchlist') || pathname.endsWith('/trade-list') || pathname.endsWith('/trust-ledger')) {
      return route.fulfill({ json: { entries: [] } });
    }
    if (pathname.endsWith('/brokers/status')) {
      return route.fulfill({ json: SIMULATED_BROKER_STATUS });
    }
    if (pathname.endsWith('/agent/models')) {
      return route.fulfill({
        json: {
          providers: [
            {
              id: 'openai',
              name: 'OpenAI',
              is_configured: true,
              default_fast: 'configured-fast',
              default_deep: 'configured-deep',
              models: [{ id: 'configured-fast', name: 'configured-fast', tier: 'fast' }, { id: 'configured-deep', name: 'configured-deep', tier: 'deep' }],
            },
            {
              id: 'anthropic',
              name: 'Anthropic Claude',
              is_configured: false,
              default_fast: 'claude-haiku-4-5-20251001',
              default_deep: 'claude-sonnet-4-5-20250929',
              models: [{ id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', tier: 'fast' }],
            },
          ],
        },
      });
    }
    if (pathname.endsWith('/setups/compare')) {
      const base = makeAnalyzePayload('BTC/USD', 'crypto');
      return route.fulfill({
        json: {
          symbol: 'BTC/USD',
          quote: base.quote,
          candles: base.candles,
          news: base.news,
          signalDetails: base.signalDetails,
          instrument: base.meta.instrument,
          candleSource: base.meta.candleSource,
          consensus: {
            symbol: 'BTC/USD',
            majorityBias: 'LONG',
            majorityDirection: 'BULLISH',
            agreementScore: 1,
            averageConfidence: 0.87,
            modelsCompared: 2,
            totalTargets: 2,
            failedTargets: 0,
            divergenceDetected: false,
          },
          comparisons: [
            {
              provider: 'openai',
              model: 'configured-fast',
              success: true,
              riskFields: base.riskFields,
              thesis: {
                ...base.thesis,
                traceId: 'cmp-trace-1',
                analysisReason: 'Applied OpenAI comparison thesis to desk.',
                thesis: 'OpenAI compared breakout thesis for BTC/USD.',
              },
            },
            {
              provider: 'openai',
              model: 'configured-deep',
              success: true,
              riskFields: base.riskFields,
              thesis: {
                ...base.thesis,
                traceId: 'cmp-trace-2',
                thesis: 'Deep model compared breakout thesis for BTC/USD.',
              },
            },
          ],
        },
      });
    }
    if (pathname.endsWith('/backtest/run')) {
      const body = req.postDataJSON();
      backtestAttempt += 1;
      if (backtestAttempt === 1 && !body.allowSynthetic) {
        return route.fulfill({
          status: 422,
          json: {
            error: 'HISTORICAL_DATA_UNAVAILABLE',
            message: 'Historical candle feed temporarily unavailable.',
            canUseSynthetic: true,
          },
        });
      }
      const isSynthetic = Boolean(body.allowSynthetic);
      return route.fulfill({
        json: {
          symbol: body.symbol,
          dataSource: isSynthetic ? 'SYNTHETIC' : 'MARKET',
          timeframe: '1d',
          strategy: body.strategy,
          lookbackDays: body.lookbackDays,
          candleCount: 60,
          firstCandleAt: '2026-04-01T00:00:00.000Z',
          lastCandleAt: '2026-06-01T00:00:00.000Z',
          initialCapital: 10000,
          endingCapital: 10850,
          netProfit: 850,
          netReturnPercent: 8.5,
          totalTrades: 4,
          wins: 3,
          losses: 1,
          winRate: 75,
          profitFactor: 2.8,
          maxDrawdown: 310,
          maxDrawdownPercent: 3.1,
          sharpeRatio: 1.65,
          sortinoRatio: 2.1,
          averageWin: 350,
          averageLoss: 120,
          averageHoldingBars: 5,
          equityCurve: [
            { barIndex: 0, date: '2026-04-01', equity: 10000, drawdown: 0, drawdownPercent: 0 },
            { barIndex: 59, date: '2026-06-01', equity: 10850, drawdown: 0, drawdownPercent: 0 },
          ],
          trades: [],
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.includes('/api/backend/')) return route.fallback();
    if (url.includes('/login')) {
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<main><h1>Sign in</h1><button>Continue with GitHub</button></main>',
      });
    }
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<div id="root"></div>' });
  });

  await page.goto('http://localhost/');
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });

  // 1. Model comparison -> Apply to Desk updates main desk thesis
  await page.getByRole('button', { name: 'Compare AI', exact: true }).click();
  const cmpDialog = page.locator('dialog[open]');
  await cmpDialog.waitFor();
  const fast = cmpDialog.getByRole('checkbox', { name: /configured-fast/ });
  const deep = cmpDialog.getByRole('checkbox', { name: /configured-deep/ });
  await fast.waitFor();
  assert.equal(await fast.isChecked(), true);
  assert.equal(await deep.isChecked(), false);
  assert.equal(await cmpDialog.getByRole('checkbox', { name: /No Key/ }).isDisabled(), true);
  const compare = cmpDialog.getByRole('button', { name: /Compare Theses/i });
  await fast.uncheck();
  assert.equal(await compare.isDisabled(), true);
  await fast.check();
  await deep.check();
  const request = page.waitForRequest(req => req.url().endsWith('/setups/compare'));
  await compare.click();
  assert.deepEqual((await request).postDataJSON().targets, [
    { provider: 'openai', model: 'configured-fast' },
    { provider: 'openai', model: 'configured-deep' },
  ]);
  await cmpDialog.getByText(/OpenAI compared breakout thesis/i).waitFor();
  await cmpDialog.getByRole('button', { name: /Apply to Desk/i }).first().click();
  await cmpDialog.waitFor({ state: 'detached' });
  await page.getByText(/Applied OpenAI comparison thesis to desk\./i).waitFor();

  // 2. BacktestModal: historical error -> explicit Synthetic demo fallback -> then Historical label
  await page.getByRole('button', { name: /^Backtest$/i }).click();
  const btDialog = page.locator('dialog[open]');
  await btDialog.waitFor();
  await btDialog.getByRole('button', { name: /Run Backtest/i }).click();
  await btDialog.getByText(/Historical candle feed temporarily unavailable/i).waitFor();
  await btDialog.getByRole('button', { name: /Run Deterministic Demo/i }).click();
  await btDialog.getByText(/deterministic synthetic prices and are not historical performance/i).waitFor();

  // Run again without synthetic flag to verify historical MARKET result removes synthetic warning
  await btDialog.getByRole('button', { name: /Run Backtest/i }).click();
  await btDialog.getByText(/deterministic synthetic prices/i).waitFor({ state: 'detached' });
  await btDialog.getByText(/60/i).first().waitFor();
  await page.keyboard.press('Escape');
  await btDialog.waitFor({ state: 'detached' });

  // 3. Desktop & mobile viewport + light/dark theme toggle
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const themeSwitch = page.getByRole('switch', { name: /Switch to .* mode/i });
    const beforeDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    await themeSwitch.click();
    const afterDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    assert.equal(afterDark, !beforeDark, `Theme toggle should flip dark mode at ${width}px`);
  }

  // 4. Session expiration (401 from /api/backend/*) redirects to /login?callbackUrl=...
  forceUnauthorized = true;
  const navPromise = page.waitForURL(/\/login\?callbackUrl=/);
  await page.getByRole('button', { name: /Scan Setup/i }).click();
  await navPromise;
  await page.getByRole('heading', { name: /Sign in/i }).waitFor();
});

test('backtest capital validation, expanded lookbacks, zero-trade diagnostics, provider attribution & mobile/dark layouts', async (t) => {
  const { js, css } = await getBundledAssets();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  t.after(() => assert.deepEqual(errors, []));

  let lastBacktestBody = null;
  let scenario = 'zero';

  await page.route('**/api/backend/**', async (route) => {
    const req = route.request();
    const pathname = new URL(req.url()).pathname;

    if (pathname.endsWith('/watchlist') || pathname.endsWith('/trade-list') || pathname.endsWith('/trust-ledger')) {
      return route.fulfill({ json: { entries: [] } });
    }
    if (pathname.endsWith('/brokers/status')) {
      return route.fulfill({
        json: {
          alpaca: { broker: 'ALPACA', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: 0, portfolioValue: 0, buyingPower: 0, isLive: false, isConfigured: false },
          coinbase: { broker: 'COINBASE', accountId: 'sim', status: 'SIMULATED', currency: 'USD', cash: 0, portfolioValue: 0, buyingPower: 0, isLive: false, isConfigured: false },
          defaultEquitiesBroker: 'ALPACA',
          defaultCryptoBroker: 'COINBASE',
          anyConfigured: false,
        },
      });
    }
    if (pathname.endsWith('/backtest/run')) {
      lastBacktestBody = req.postDataJSON();
      if (scenario === 'zero') {
        return route.fulfill({
          json: {
            symbol: 'NVDA',
            assetClass: 'stock',
            dataSource: 'MARKET',
            dataClassification: 'HISTORICAL_MARKET_DATA',
            dataProvider: 'yahoo-chart-api',
            dataProviderLabel: 'Yahoo Finance Chart API',
            exchange: 'NASDAQ',
            retrievedAt: '2026-12-20T15:00:00.000Z',
            strategy: lastBacktestBody.strategy,
            lookbackDays: lastBacktestBody.lookbackDays,
            timeframe: '1d',
            candleCount: 42,
            firstCandleAt: '2026-10-20T13:30:00.000Z',
            lastCandleAt: '2026-12-19T21:00:00.000Z',
            coverage: {
              requestedLookbackDays: lastBacktestBody.lookbackDays,
              actualSpanDays: 60,
              expectedBars: 41,
              receivedBars: 42,
              completenessRatio: 1,
              isPartialCoverage: false,
              coverageNote: 'Complete trading-session coverage for 60 calendar days (42 1d bars; excludes weekends and market holidays).',
            },
            diagnostics: {
              candleCount: 42,
              warmupBars: 20,
              eligibleEntryBars: 21,
              opportunitiesEvaluated: 21,
              signalsTriggered: 0,
              tradesOpened: 0,
              insufficientCapitalRejections: 0,
              invalidRiskGeometryRejections: 0,
              primaryReason: 'STRATEGY_CONDITIONS_UNMET',
              summary: '0 trades executed across 42 candles (20 warm-up bars, 21 eligible entry bars evaluated). No candle met all Breakout Momentum entry conditions simultaneously.',
              failedConditions: [
                { code: 'BREAKOUT_CLOSE_ABOVE_20BAR_HIGH', label: 'Close above 20-bar high', passedBars: 0, failedBars: 21, detail: '0 of 21 eligible bars closed above the prior 20-bar high.' },
              ],
              suggestions: ['Extend the lookback period to 180d or 365d to cover more market regimes.'],
            },
            initialCapital: lastBacktestBody.initialCapital,
            endingCapital: lastBacktestBody.initialCapital,
            feePercent: 0,
            slippagePercent: 0,
            netProfit: 0,
            netReturnPercent: 0,
            totalTrades: 0,
            wins: 0,
            losses: 0,
            winRate: null,
            profitFactor: null,
            maxDrawdown: 0,
            maxDrawdownPercent: 0,
            sharpeRatio: null,
            sortinoRatio: null,
            averageWin: null,
            averageLoss: null,
            averageHoldingBars: null,
            equityCurve: [
              { barIndex: 0, date: '2026-10-20', equity: lastBacktestBody.initialCapital, drawdown: 0, drawdownPercent: 0 },
              { barIndex: 41, date: '2026-12-19', equity: lastBacktestBody.initialCapital, drawdown: 0, drawdownPercent: 0 },
            ],
            trades: [],
          },
        });
      }
      return route.fulfill({
        json: {
          symbol: 'NVDA',
          assetClass: 'stock',
          dataSource: 'MARKET',
          dataClassification: 'HISTORICAL_MARKET_DATA',
          dataProvider: 'yahoo-chart-api',
          dataProviderLabel: 'Yahoo Finance Chart API',
          exchange: 'NASDAQ',
          retrievedAt: '2026-12-20T15:05:00.000Z',
          strategy: 'MEAN_REVERSION',
          lookbackDays: lastBacktestBody.lookbackDays,
          timeframe: '1d',
          candleCount: 126,
          firstCandleAt: '2026-06-20T13:30:00.000Z',
          lastCandleAt: '2026-12-19T21:00:00.000Z',
          initialCapital: 10000,
          endingCapital: 9902.09,
          feePercent: 0,
          slippagePercent: 0,
          netProfit: -97.91,
          netReturnPercent: -0.98,
          totalTrades: 1,
          wins: 0,
          losses: 1,
          winRate: 0,
          profitFactor: 0,
          maxDrawdown: 97.91,
          maxDrawdownPercent: 1.0,
          sharpeRatio: null,
          sortinoRatio: null,
          averageWin: null,
          averageLoss: -97.91,
          averageHoldingBars: 2,
          equityCurve: [
            { barIndex: 0, date: '2026-06-20', equity: 10000, drawdown: 0, drawdownPercent: 0 },
            { barIndex: 50, date: '2026-09-01', equity: 9902.09, drawdown: 97.91, drawdownPercent: 1.0 },
          ],
          trades: [
            {
              id: 'trade-1',
              symbol: 'NVDA',
              entryDate: '2026-08-30',
              exitDate: '2026-09-01',
              direction: 'LONG',
              entryPrice: 125.53,
              exitPrice: 123.02,
              quantity: 39,
              fees: 0,
              outcome: 'Loss',
              pnl: -97.91,
              pnlPercent: -2.0,
              holdingBars: 2,
              exitReason: 'STOP_LOSS',
            },
          ],
        },
      });
    }
    return route.fulfill({ json: {} });
  });

  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.includes('/api/backend/')) return route.fallback();
    return route.fulfill({ status: 200, contentType: 'text/html', body: '<div id="root"></div>' });
  });

  await page.goto('http://localhost/');
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });

  await page.getByRole('button', { name: /^Backtest$/i }).click();
  const btDialog = page.locator('dialog[open]');
  await btDialog.waitFor();

  // Invalid initial capital blocks submit and sets aria-invalid="true"
  const capitalInput = btDialog.getByLabel(/Initial Capital/i);
  await capitalInput.fill('-50');
  await btDialog.getByRole('button', { name: /Run Backtest/i }).click();
  assert.equal(await capitalInput.getAttribute('aria-invalid'), 'true');
  assert.equal(lastBacktestBody, null);

  // Valid custom initial capital ($25,000) + 180d lookback -> zero-trade diagnostics + Flat equity + N/A ratios
  await capitalInput.fill('25,000');
  await btDialog.getByRole('button', { name: '180d', exact: true }).click();
  await btDialog.getByRole('button', { name: /Run Backtest/i }).click();
  await btDialog.getByText(/No trades triggered during this backtest/i).waitFor();
  assert.equal(lastBacktestBody.initialCapital, 25000);
  assert.equal(lastBacktestBody.lookbackDays, 180);
  await btDialog.getByText(/Yahoo Finance Chart API/i).waitFor();
  await btDialog.getByText(/NASDAQ/i).waitFor();
  await btDialog.getByText(/Flat \(0\.00%\)/i).waitFor();
  await btDialog.getByText(/Sharpe: N\/A/i).waitFor();

  // Negative 1-trade NVDA Mean Reversion scenario -> Negative equity + 39 shares + singular "1 Trade"
  scenario = 'loss';
  await capitalInput.fill('10000');
  await btDialog.getByRole('button', { name: '365d', exact: true }).click();
  await btDialog.getByRole('button', { name: /Run Backtest/i }).click();
  await btDialog.getByText(/Simulated Trade Replay Log \(1 Trade\)/i).waitFor();
  await btDialog.getByText(/39 shares/i).waitFor();
  await btDialog.getByText(/Negative \(-0\.98%\)/i).waitFor();

  // Verify responsive desktop & mobile viewports + dark theme without page errors or overflow clipping
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const dark of [false, true]) {
      await page.evaluate((enabled) => document.documentElement.classList.toggle('dark', enabled), dark);
      assert.equal(await btDialog.isVisible(), true);
    }
  }
});

test('paper switch syncs with server and emergency stop requires explicit resume', async (t) => {
  const { js, css } = await getBundledAssets();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const status = { available: true, mode: 'review', revision: '0', intervalMs: 60000 };
  const changes = [];
  await page.route('**/*', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path.endsWith('/automation/mode')) {
      const body = req.postDataJSON();
      assert.equal(body.revision, status.revision);
      if (body.budget) status.budget = body.budget;
      changes.push(body.mode);
      status.mode = body.mode;
      status.revision = String(changes.length);
    }
    if (path.includes('/automation/')) return route.fulfill({ json: status });
    if (path.includes('/api/backend/')) return route.fulfill({ json: { entries: [] } });
    return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' });
  });
  await page.goto('http://localhost:3000/');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: js });
  const toggle = page.getByRole('switch', { name: 'Automatic paper entries' });
  await toggle.click();
  await page.getByText(/Automatic entries and exits/).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  await page.getByRole('button', { name: 'Emergency stop' }).click();
  await page.getByText(/unmonitored/).waitFor();
  assert.equal(await toggle.isDisabled(), true);
  await page.getByRole('button', { name: 'Resume review' }).click();
  await page.getByText(/Review entries/).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.deepEqual(changes, ['automatic', 'stopped', 'review']);
  await page.getByText('Set up autonomous research').click();
  await page.getByLabel('Paper capital ($)').fill('5000');
  await page.getByLabel('Daily loss limit ($)').fill('500');
  await page.getByLabel('Total loss limit ($)').fill('250');
  await page.getByText('Start paper research').click();
  assert.equal(changes.length, 3);
  await page.getByLabel('Daily loss limit ($)').fill('50');
  await page.getByText('Start paper research').click();
  await page.getByText('AI research · Enabled').waitFor();
  assert.deepEqual(status.budget, {capital:5000,dailyLoss:50,totalLoss:250});
});
