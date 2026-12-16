-- CreateIndex
CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_symbol_updatedAt_idx" ON "TradeLifecycleEntry"("kind", "symbol", "updatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "TradeLifecycleEntry_kind_updatedAt_idx" ON "TradeLifecycleEntry"("kind", "updatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ThesisRecord_symbol_generatedAt_idx" ON "ThesisRecord"("symbol", "generatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "ThesisRecord_status_generatedAt_idx" ON "ThesisRecord"("status", "generatedAt");
