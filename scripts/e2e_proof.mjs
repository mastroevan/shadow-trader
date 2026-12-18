import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  assert,
  buildWatchlistPayloadFromAnalysis,
  createProofRun,
  normalizeApiBaseUrl,
  requestJson,
  resolveApiKey,
  sanitizeUrlForArtifact,
} from "./proof_helpers.mjs";

const apiBaseUrl = normalizeApiBaseUrl();
const symbol = (process.env.PROOF_SYMBOL ?? "NVDA").trim().toUpperCase();
const shouldWrite = process.argv.includes("--write");
const shouldCleanup =
  process.argv.includes("--cleanup") ||
  String(process.env.PROOF_CLEANUP ?? "").toLowerCase() === "true";
const proofMode = process.env.PROOF_MODE ?? "live";
const outputPath =
  process.env.PROOF_OUTPUT_PATH ?? path.join(process.cwd(), "docs", "proof", "latest-e2e-proof.json");

const { key: apiKey } = await resolveApiKey();
const reqConfig = { apiKey };
const startedAt = new Date().toISOString();
const run = createProofRun(apiBaseUrl, reqConfig, { cleanup: shouldCleanup });

try {
  // 1. API availability
  const { data: health } = await requestJson(apiBaseUrl, "/health", {}, reqConfig);
  assert(health?.status === "ok", "API health check did not return status: 'ok'.");

  // 2. Stock analysis (instrument resolution, market snapshot, signals, AI agent, persisted thesis)
  const { data: analysis } = await requestJson(
    apiBaseUrl,
    "/api/setups/analyze",
    {
      method: "POST",
      body: JSON.stringify({ symbol, assetClass: "stock", timeframe: "5m" }),
    },
    reqConfig
  );

  assert(
    analysis?.meta?.instrument?.assetClass === "stock",
    `Expected stock instrument for ${symbol}, got ${analysis?.meta?.instrument?.assetClass}.`
  );
  assert(
    typeof analysis?.meta?.symbol === "string" && analysis.meta.symbol.length > 0,
    "Resolved instrument symbol was missing."
  );

  // Strictly distinguish AI_AGENT from RULE_BASED_FALLBACK so fallback is never reported as live AI.
  if (analysis?.agentStatus !== "AI_AGENT") {
    const failureDetail = analysis?.agentFailure
      ? ` (${analysis.agentFailure.reason}: ${analysis.agentFailure.message})`
      : "";
    throw new Error(
      `AI agent did not complete; received agentStatus="${analysis?.agentStatus ?? "unknown"}"${failureDetail}.`
    );
  }

  assert(
    ["finnhub", "yahoo-chart-api"].includes(analysis?.quote?.source),
    `Unexpected stock quote source: ${analysis?.quote?.source}.`
  );
  assert(Number(analysis?.quote?.price) > 0, "Quote price was not populated.");
  assert(Array.isArray(analysis?.candles), "Candles array was not returned.");
  assert(Array.isArray(analysis?.news), "News array was not returned.");
  assert(Array.isArray(analysis?.signalDetails) && analysis.signalDetails.length > 0, "Technical signal details were not returned.");
  assert(
    typeof analysis?.traceId === "string" && analysis.traceId.length > 0,
    "Trace ID was not returned."
  );
  assert(
    typeof analysis?.thesisRecordId === "string" && analysis.thesisRecordId.length > 0,
    "Thesis record was not persisted."
  );

  // 3. Verify persisted ThesisRecord via API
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

  // 4. Create watchlist entry with real risk evidence & price levels (no fabrication)
  const watchlistPayload = buildWatchlistPayloadFromAnalysis(analysis, symbol);
  const watchlist = await run.create(watchlistPayload);

  assert(
    watchlist.entry.traceId === analysis.traceId,
    "Watchlist entry did not preserve trace ID."
  );
  assert(
    watchlist.entry.startPrice === analysis.quote.price,
    "Watchlist entry did not preserve start price."
  );
  assert(
    watchlist.entry.status === "Watching",
    `Expected Watching status, got "${watchlist.entry.status}".`
  );
  assert(
    watchlist.entry.gateStatus === "APPROVED" || watchlist.entry.gateStatus === "REJECTED",
    `Watchlist entry did not include a valid risk-gate evaluation (got "${watchlist.entry.gateStatus}").`
  );
  assert(
    Array.isArray(watchlist.entry.gateChecklist) && watchlist.entry.gateChecklist.length > 0,
    "Watchlist entry did not return a risk-gate checklist."
  );

  const cleanup = await run.cleanup(analysis.thesisRecordId);

  const proof = {
    proofType: "stock-e2e",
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
      quote: {
        source: analysis.quote.source,
        symbol: analysis.quote.symbol,
        price: analysis.quote.price,
        previousClose: analysis.quote.previousClose,
        timestamp: analysis.quote.timestamp,
      },
      candleCount: analysis.candles.length,
      newsCount: analysis.news.length,
      firstHeadline: analysis.news[0]?.headline ?? null,
      technicals: analysis.technicals ?? null,
      thesisDirection: analysis.thesis?.direction ?? null,
      suggestedAction: analysis.thesis?.suggestedAction ?? null,
      confidenceScore: analysis.thesis?.confidenceScore ?? null,
      riskFields: analysis.riskFields ?? null,
    },
    watchlist: {
      id: watchlist.entry.id,
      symbol: watchlist.entry.symbol,
      traceId: watchlist.entry.traceId,
      startPrice: watchlist.entry.startPrice,
      entryPrice: watchlist.entry.entryPrice ?? null,
      stopLoss: watchlist.entry.stopLoss ?? null,
      takeProfit: watchlist.entry.takeProfit ?? null,
      riskRewardRatio: watchlist.entry.riskRewardRatio ?? null,
      positionSize: watchlist.entry.positionSize ?? null,
      timeHorizon: watchlist.entry.timeHorizon,
      status: watchlist.entry.status,
      gateStatus: watchlist.entry.gateStatus,
      gateReasons: watchlist.entry.gateReasons ?? [],
    },
    cleanup,
  };

  if (shouldWrite) {
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(proof, null, 2)}\n`);
  }

  console.log(JSON.stringify(proof, null, 2));
} catch (error) {
  await run.cleanupAfterFailure();
  console.error(`Stock E2E proof failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
