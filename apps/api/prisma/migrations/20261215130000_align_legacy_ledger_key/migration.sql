-- Only legacy ensureSchema databases used a partial key. Standard PostgreSQL
-- UNIQUE indexes also allow multiple NULLs, as required for pending trades.
DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_index
    WHERE indrelid = '"TradeLifecycleEntry"'::regclass
      AND indexrelid = '"TradeLifecycleEntry_ledgerId_key"'::regclass
      AND pg_get_expr(indpred, indrelid) = '("ledgerId" IS NOT NULL)'
  ) THEN
    CREATE UNIQUE INDEX "TradeLifecycleEntry_ledgerId_full_key" ON "TradeLifecycleEntry" ("ledgerId");
    DROP INDEX "TradeLifecycleEntry_ledgerId_key";
    ALTER INDEX "TradeLifecycleEntry_ledgerId_full_key" RENAME TO "TradeLifecycleEntry_ledgerId_key";
  END IF;
END $$;
