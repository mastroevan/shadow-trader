-- Read-only guard for the pre-Prisma public schema created by ensureSchema.
-- Refuse to mark an initial migration applied on a fresh, managed or drifted DB.
DO $$
DECLARE
  expected RECORD;
BEGIN
  IF current_schema() IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'Only the legacy public schema is supported';
  END IF;
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    IF EXISTS (SELECT FROM public._prisma_migrations) THEN
      RAISE EXCEPTION 'Prisma history already exists. Check migrate status instead';
    END IF;
  END IF;

  IF EXISTS (
    WITH expected_columns(tbl, col, typ, required) AS (VALUES
      ('TradeLifecycleEntry','id','text',true),
      ('TradeLifecycleEntry','kind','text',true),
      ('TradeLifecycleEntry','symbol','text',true),
      ('TradeLifecycleEntry','status','text',true),
      ('TradeLifecycleEntry','ledgerId','text',false),
      ('TradeLifecycleEntry','payloadJson','text',true),
      ('TradeLifecycleEntry','createdAt','timestamp(3) without time zone',true),
      ('TradeLifecycleEntry','updatedAt','timestamp(3) without time zone',true),
      ('ThesisRecord','id','text',true),
      ('ThesisRecord','symbol','text',true),
      ('ThesisRecord','status','text',true),
      ('ThesisRecord','payloadJson','text',true),
      ('ThesisRecord','generatedAt','timestamp(3) without time zone',true),
      ('ThesisRecord','updatedAt','timestamp(3) without time zone',true)
    ), actual AS (
      SELECT c.relname::text AS tbl, a.attname::text AS col,
             CASE WHEN NOT a.atthasdef THEN format_type(a.atttypid, a.atttypmod) END AS typ, a.attnotnull AS required
      FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        AND c.relname IN ('TradeLifecycleEntry', 'ThesisRecord')
        AND a.attnum > 0 AND NOT a.attisdropped
    )
    SELECT FROM expected_columns e FULL JOIN actual a USING (tbl, col, typ, required)
    WHERE e.col IS NULL OR a.col IS NULL
  ) THEN
    RAISE EXCEPTION 'Legacy columns differ from the initial migration';
  END IF;

  FOR expected IN SELECT * FROM (VALUES
    ('TradeLifecycleEntry', 'pkey', 'id', true),
    ('TradeLifecycleEntry', 'ledgerId_key', '"ledgerId"', true),
    ('TradeLifecycleEntry', 'kind_status_idx', 'kind,status', false),
    ('TradeLifecycleEntry', 'kind_symbol_idx', 'kind,symbol', false),
    ('TradeLifecycleEntry', 'updatedAt_idx', '"updatedAt"', false),
    ('ThesisRecord', 'pkey', 'id', true),
    ('ThesisRecord', 'symbol_idx', 'symbol', false),
    ('ThesisRecord', 'status_idx', 'status', false),
    ('ThesisRecord', 'generatedAt_idx', '"generatedAt"', false)
  ) AS spec(tbl, suffix, cols, is_unique)
  LOOP
    IF NOT EXISTS (
      SELECT FROM pg_index i
      WHERE i.indrelid = format('public.%I', expected.tbl)::regclass
        AND i.indexrelid = to_regclass(format('public.%I', expected.tbl || '_' || expected.suffix))
        AND i.indisvalid AND i.indisunique = expected.is_unique
        AND i.indisprimary = (expected.suffix = 'pkey')
        AND (i.indpred IS NULL OR (expected.suffix = 'ledgerId_key'
          AND pg_get_expr(i.indpred, i.indrelid) = '("ledgerId" IS NOT NULL)'))
        AND (SELECT string_agg(pg_get_indexdef(i.indexrelid, k, true), ',' ORDER BY k)
             FROM generate_series(1, i.indnatts) k) = expected.cols
    ) THEN
      RAISE EXCEPTION 'Missing or incompatible legacy index %_%', expected.tbl, expected.suffix;
    END IF;
  END LOOP;
END $$;
