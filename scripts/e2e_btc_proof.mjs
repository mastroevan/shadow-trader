import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assert,
  buildWatchlistPayloadFromAnalysis,
  createProofRun,
  computeFavorableMarkPrice,
  normalizeApiBaseUrl,
  requestJson,
  resolveApiKey,
  sanitizeUrlForArtifact,
} from "./proof_helpers.mjs";

const apiBaseUrl = normalizeApiBaseUrl();
const symbol = (process.env.PROOF_SYMBOL ?? "BTC/USD").trim();
const shouldWrite = process.argv.includes("--write");
const shouldCleanup =
  process.argv.includes("--cleanup") ||
  String(process.env.PROOF_CLEANUP ?? "").toLowerCase() === "true";
const requireApprovedTrade =
  process.argv.includes("--require-approved") ||
  String(process.env.PROOF_REQUIRE_TRADE_APPROVAL ?? "").toLowerCase() === "true";
const proofMode = process.env.PROOF_MODE ?? "live";
const outputPath =
  process.env.PROOF_OUTPUT_PATH ??
  path.join(process.cwd(), "docs", "proof", "latest-btc-e2e-proof.json");

const REQUIRED_CRYPTO_SIGNALS = [
  "INTRADAY_MOMENTUM",
  "VWAP_POSITION",
  "EMA_ALIGNMENT",
  "RSI_14",
  "VOLUME_SPIKE",
  "RANGE_BREAKOUT",
  "SPREAD_LIQUIDITY",
  "QUOTE_HEALTH",
];

const { key: apiKey } = await resolveApiKey();
const reqConfig = { apiKey };
const startedAt = new Date().toISOString();
const run = createProofRun(apiBaseUrl, reqConfig, { cleanup: shouldCleanup });

try {
  // 1. API availability
  const { data: health } = await requestJson(apiBaseUrl, "/health", {}, reqConfig);
  assert(health?.status === "ok", "API health check did not return status: 'ok'.");

  // 2. BTC/USD setup analysis
  const { data: analysis } = await requestJson(
    apiBaseUrl,
    "/api/setups/analyze",
    {
      method: "POST",
      body: JSON.stringify({
        symbol,
        assetClass: "crypto",
        timeframe: "5m",
      }),
    },
    reqConfig
  );

  assert(
    analysis?.meta?.instrument?.assetClass === "crypto",
    "Analysis did not resolve a crypto instrument."
  );
  if (symbol.toUpperCase() === "BTC/USD") {
    assert(
      analysis?.meta?.instrument?.symbol === "BTC-USD",
      `Expected BTC/USD to normalize to BTC-USD, got "${analysis?.meta?.instrument?.symbol}".`
    );
  }

  // Strictly enforce real AI agent completion; never treat rule-based fallback as AI proof.
  if (analysis?.agentStatus !== "AI_AGENT") {
    const failureDetail = analysis?.agentFailure
      ? ` (${analysis.agentFailure.reason}: ${analysis.agentFailure.message})`
      : "";
    throw new Error(
      `AI agent did not complete; received agentStatus="${analysis?.agentStatus ?? "unknown"}"${failureDetail}.`
    );
  }

  assert(
    analysis?.quote?.source === "coinbase-exchange",
    `Quote source was "${analysis?.quote?.source}", expected "coinbase-exchange".`
  );
  assert(Number(analysis?.quote?.price) > 0, "Quote price was not populated.");
  assert(Number(analysis?.quote?.timestamp) > 0, "Quote freshness timestamp was missing.");
  assert(
    Array.isArray(analysis?.candles) && analysis.candles.length >= 10,
    `Expected at least 10 crypto candles, received ${analysis?.candles?.length ?? 0}.`
  );
  assert(Array.isArray(analysis?.signalDetails), "Signal details were not returned.");

  const signalTypes = analysis.signalDetails.map((signal) => signal.type);
  for (const requiredSignal of REQUIRED_CRYPTO_SIGNALS) {
    assert(signalTypes.includes(requiredSignal), `Missing required signal: ${requiredSignal}`);
  }

  assert(analysis?.thesis?.setup, "Structured setup object was not returned.");
  assert(
    ["LONG", "SHORT", "NEUTRAL"].includes(analysis.thesis.setup.bias),
    `Invalid setup bias: "${analysis.thesis.setup.bias}".`
  );
  assert(
    ["BREAKOUT", "PULLBACK", "REVERSAL", "SCALP", "NO_TRADE"].includes(
      analysis.thesis.setup.setupType
    ),
    `Invalid setupType: "${analysis.thesis.setup.setupType}".`
  );
  assert(
    typeof analysis?.traceId === "string" && analysis.traceId.length > 0,
    "Trace ID was not returned."
  );
  assert(
    typeof analysis?.thesisRecordId === "string" && analysis.thesisRecordId.length > 0,
    "Thesis record was not persisted."
  );

  // 3. Verify persisted thesis record
  const { data: persistedThesis } = await requestJson(
    apiBaseUrl,
    `/api/theses/${encodeURIComponent(analysis.thesisRecordId)}`,
    {},
    reqConfig
  );
  assert(
    persistedThesis?.record?.id === analysis.thesisRecordId,
    "Persisted thesis record ID did not match analysis response."
  );
  assert(
    persistedThesis?.record?.traceId === analysis.traceId,
    "Persisted thesis record did not preserve traceId."
  );

  // 4. Verify live snapshot endpoint (source & candles)
  const { data: snapshot } = await requestJson(
    apiBaseUrl,
    "/api/market/snapshot",
    {
      method: "POST",
      body: JSON.stringify({
        symbol,
        assetClass: "crypto",
        timeframe: "5m",
      }),
    },
    reqConfig
  );
  assert(
    snapshot?.quote?.source === "coinbase-exchange",
    "Polling snapshot did not use Coinbase Exchange."
  );
  assert(
    snapshot?.meta?.candleSource === "coinbase-exchange",
    "Polling snapshot candleSource was not coinbase-exchange."
  );
  assert(
    Array.isArray(snapshot?.candles) && snapshot.candles.length >= 10,
    "Polling snapshot did not return at least 10 candles."
  );

  // 5. Save watchlist entry preserving REAL risk evidence & price levels
  const watchlistPayload = buildWatchlistPayloadFromAnalysis(analysis, symbol);
  const watchlist = await run.create(watchlistPayload);
  assert(watchlist.entry.status === "Watching", "Watchlist entry did not use Watching status.");
  assert(
    watchlist.entry.gateStatus === "APPROVED" || watchlist.entry.gateStatus === "REJECTED",
    `Unexpected gateStatus: "${watchlist.entry.gateStatus}".`
  );

  let paperTradeSummary = null;
  let ledgerSummary = null;

  if (watchlist.entry.gateStatus !== "APPROVED") {
    if (requireApprovedTrade) {
      throw new Error(
        `Setup was legitimately rejected by the risk gate (${(watchlist.entry.gateReasons ?? []).join("; ")}), but --require-approved was set.`
      );
    }
  } else {
    // 6. Open paper trade using the risk-gate calculated positionSize (never a hardcoded 1 unit)
    const approvedQty = watchlist.entry.positionSize;
    assert(
      typeof approvedQty === "number" && Number.isFinite(approvedQty) && approvedQty > 0,
      `Approved watchlist entry had invalid risk-sized positionSize: ${approvedQty}.`
    );

    const entryPrice = watchlist.entry.entryPrice ?? analysis.quote.price;
    const stopLoss = watchlist.entry.stopLoss ?? undefined;
    const takeProfit = watchlist.entry.takeProfit ?? undefined;

    const { data: paperTrade } = await requestJson(
      apiBaseUrl,
      `/api/watchlist/${encodeURIComponent(watchlist.entry.id)}/paper-trade`,
      {
        method: "POST",
        body: JSON.stringify({
          entryPrice,
          stopLoss,
          takeProfit,
          quantity: approvedQty,
          fees: 0,
          slippage: 0,
          notes: "BTC/USD e2e proof paper trade.",
        }),
      },
      reqConfig
    );

    assert(paperTrade?.entry?.id === watchlist.entry.id, "Paper trade ID changed.");
    assert(
      paperTrade?.entry?.status === "Triggered",
      "Paper trade did not open with Triggered status."
    );
    assert(
      paperTrade.entry.entryPrice === entryPrice,
      "Paper trade did not preserve entry price."
    );
    assert(
      paperTrade.entry.quantity === approvedQty,
      "Paper trade did not preserve risk-sized quantity."
    );

    // 7. Direction-aware mark-to-market price update & P&L check
    const markPrice = computeFavorableMarkPrice(
      entryPrice,
      paperTrade.entry.direction,
      paperTrade.entry.takeProfit
    );
    const { data: markedTrade } = await requestJson(
      apiBaseUrl,
      `/api/paper-trades/${encodeURIComponent(paperTrade.entry.id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ currentPrice: markPrice }),
      },
      reqConfig
    );

    assert(markedTrade?.entry?.currentPrice === markPrice, "Paper trade mark price was not updated.");
    assert(
      typeof markedTrade?.entry?.currentProfitLoss === "number" &&
        Number.isFinite(markedTrade.entry.currentProfitLoss) &&
        markedTrade.entry.currentProfitLoss > 0,
      `Expected positive mark-to-market P&L for favorable move, got ${markedTrade?.entry?.currentProfitLoss}.`
    );

    // 8. Close paper trade & verify ledger persistence
    const { data: closed } = await requestJson(
      apiBaseUrl,
      `/api/trade-list/${encodeURIComponent(paperTrade.entry.id)}/close`,
      {
        method: "PATCH",
        body: JSON.stringify({
          outcome: "Win",
          exitPrice: markPrice,
          notes: "Closed by BTC/USD e2e proof.",
        }),
      },
      reqConfig
    );

    assert(closed?.entry?.id === paperTrade.entry.id, "Ledger row ID changed.");
    assert(
      closed?.entry?.recordType === "Closed Trade",
      "Closed paper trade did not move to the ledger."
    );
    assert(closed?.entry?.outcome === "Win", "Closed trade outcome was not preserved.");
    assert(
      typeof closed?.entry?.profitLoss === "number" && closed.entry.profitLoss > 0,
      "Closed trade realized P&L was not positive."
    );

    // Verify ledger entry is retrievable from GET /api/trust-ledger
    const { data: ledgerList } = await requestJson(apiBaseUrl, "/api/trust-ledger", {}, reqConfig);
    const persistedLedger = (ledgerList?.entries ?? []).find(
      (item) => item.ledgerId === closed.entry.ledgerId
    );
    assert(persistedLedger, "Closed trade was not found in GET /api/trust-ledger.");

    paperTradeSummary = {
      id: paperTrade.entry.id,
      direction: paperTrade.entry.direction,
      quantity: paperTrade.entry.quantity,
      entryPrice: paperTrade.entry.entryPrice,
      stopLoss: paperTrade.entry.stopLoss,
      takeProfit: paperTrade.entry.takeProfit,
      markedPrice: markedTrade.entry.currentPrice,
      markProfitLoss: markedTrade.entry.currentProfitLoss,
    };
    ledgerSummary = {
      id: closed.entry.id,
      ledgerId: closed.entry.ledgerId,
      recordType: closed.entry.recordType,
      outcome: closed.entry.outcome,
      profitLoss: closed.entry.profitLoss,
      verifiedInLedgerList: true,
    };
  }

  const cleanup = await run.cleanup(analysis.thesisRecordId);

  const proof = {
    proofType: "crypto-btc-e2e",
    mode: proofMode,
    startedAt,
    completedAt: new Date().toISOString(),
    apiBaseUrl: sanitizeUrlForArtifact(apiBaseUrl),
    symbol: analysis.meta.symbol,
    health: { status: health.status },
    analysis: {
      agentStatus: analysis.agentStatus,
      traceId: analysis.traceId,
      thesisRecordId: analysis.thesisRecordId,
      thesisVerified: true,
      instrument: analysis.meta.instrument,
      quote: {
        source: analysis.quote.source,
        symbol: analysis.quote.symbol,
        price: analysis.quote.price,
        previousClose: analysis.quote.previousClose,
        timestamp: analysis.quote.timestamp,
      },
      candleCount: analysis.candles.length,
      signalTypes,
      setup: analysis.thesis.setup,
      riskFields: analysis.riskFields ?? null,
    },
    snapshot: {
      quoteSource: snapshot.quote.source,
      candleSource: snapshot.meta.candleSource,
      candleCount: snapshot.candles.length,
    },
    watchlist: {
      id: watchlist.entry.id,
      status: watchlist.entry.status,
      entryPrice: watchlist.entry.entryPrice ?? null,
      stopLoss: watchlist.entry.stopLoss ?? null,
      takeProfit: watchlist.entry.takeProfit ?? null,
      riskRewardRatio: watchlist.entry.riskRewardRatio ?? null,
      positionSize: watchlist.entry.positionSize ?? null,
      gateStatus: watchlist.entry.gateStatus,
      gateReasons: watchlist.entry.gateReasons ?? [],
    },
    paperTrade: paperTradeSummary,
    ledger: ledgerSummary,
    cleanup,
  };

  if (shouldWrite) {
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(proof, null, 2)}\n`);
  }

  console.log(JSON.stringify(proof, null, 2));
} catch (error) {
  await run.cleanupAfterFailure();
  console.error(
    `BTC/USD E2E proof failed: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exit(1);
}
