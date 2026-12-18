import { assert, createProofRun, normalizeApiBaseUrl, requestJson, resolveApiKey } from "./proof_helpers.mjs";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: bash demo/seed.sh [--cleanup]\nSee README.md for demo options.");
  process.exit(0);
}
if (args.some(arg => arg !== "--cleanup")) {
  console.error("Expected only --cleanup or --help.");
  process.exit(2);
}

async function main() {
  const env = process.env;
  const base = normalizeApiBaseUrl(env.API_URL || env.API_BASE_URL);
  assert(env.DEMO_ALLOW_REMOTE === "true" || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base),
    "Refusing to seed non-local API. Set DEMO_ALLOW_REMOTE=true only for an isolated deployment.");
  const symbol = (env.DEMO_SYMBOL || "BTC/USD").trim().toUpperCase();
  const timeoutMs = Number(env.DEMO_TIMEOUT_SECONDS || 20) * 1000;
  assert(Number.isFinite(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 120000,
    "DEMO_TIMEOUT_SECONDS must be between 0.5 and 120.");
  const config = { apiKey: (await resolveApiKey()).key, timeoutMs };
  const { data: health } = await requestJson(base, "/health", {}, config);
  assert(health?.status === "ok", "API health check failed.");

  let spot = env.DEMO_PRICE_OVERRIDE;
  if (!spot) {
    const url = new URL(env.COINBASE_SPOT_URL || "https://api.coinbase.com/v2/prices/BTC-USD/spot");
    // The public spot feed never receives internal credentials.
    const { data } = await requestJson(url.origin, url.pathname + url.search, {}, { timeoutMs });
    spot = data?.data?.amount;
  }
  const price = Number(spot);
  assert(Number.isFinite(price) && price > 0, "Expected a positive, finite price.");
  const level = factor => Number((price * factor).toFixed(2));
  const entryPrice = level(0.995), stopLoss = level(0.985), takeProfit = level(1.045);
  assert(stopLoss > 0 && stopLoss < entryPrice && entryPrice < price && price < takeProfit,
    "Invalid demo price levels.");

  const cleanup = args.includes("--cleanup");
  const run = createProofRun(base, config, { cleanup, demo: true });
  try {
    const { entry } = await run.create({
      symbol, direction: "BULLISH", suggestedAction: "WATCH", confidenceScore: 0.9,
      startPrice: price, entryPrice, stopLoss, takeProfit, timeHorizon: "1D",
      thesis: `[DEMO] Seeded ${symbol} breakout setup for risk-gate walkthrough`,
      volumeConfirmation: true, volumeRatio: 1.5, trendStrength: 0.85,
      marketCondition: "Demo bullish breakout", triggerType: "BREAKOUT",
      entryZone: `$${entryPrice}`, entryTrigger: `Buy above $${entryPrice}`,
      stopLossTrigger: `Stop at $${stopLoss}`, takeProfitTrigger: `Target $${takeProfit}`,
      invalidation: `Invalidated below $${stopLoss}`,
      watchConditions: ["[DEMO] Price holding above breakout trigger", "[DEMO] Volume confirmation"],
    });
    console.log(`[DEMO] ${symbol} entry ${entry.id} at ${entryPrice}, stop ${stopLoss}, target ${takeProfit}`);
    await run.triggerDemo();
    const { data } = await requestJson(base, "/api/watchlist", {}, config);
    const saved = data?.entries?.find(item => item.id === entry.id);
    assert(saved?.proofKind === "demo" && saved.symbol === symbol && saved.status === "Triggered Review",
      `Could not verify triggered demo entry ${entry.id}.`);
    if (saved.gateStatus === "REJECTED") {
      assert(Array.isArray(saved.gateReasons) && saved.gateReasons.length > 0 &&
        saved.gateReasons.every(reason => typeof reason === "string" && reason.trim().length > 0),
        "Unexpected demo risk-gate result.");
      console.log("[DEMO] Rejected by risk gate:", saved.gateReasons.join(", "));
    } else {
      assert(saved.gateStatus === "APPROVED" && Number.isFinite(saved.positionSize) && saved.positionSize > 0,
        "Unexpected demo risk-gate result.");
      console.log(`[DEMO] Verified ${saved.id}, APPROVED, positionSize=${saved.positionSize}, R:R=${saved.riskRewardRatio}`);
      if (!cleanup) console.log("[DEMO] Refresh the dashboard to confirm the paper trade.");
    }
    if (cleanup) {
      await run.cleanup();
      console.log("[DEMO] Removed this demo entry.");
    }
  } catch (error) {
    await run.cleanupAfterFailure();
    throw error;
  }
}

main().catch(error => {
  console.error("[DEMO]", error.message);
  process.exitCode = 1;
});
