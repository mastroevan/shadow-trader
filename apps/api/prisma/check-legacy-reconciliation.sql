-- Read-only audit of Shadow Trader Prisma migration history and legacy tables.
-- Safe to run against any environment; performs zero DDL or DML modifications.

SELECT
  migration_name,
  finished_at IS NOT NULL AS applied,
  rolled_back_at IS NOT NULL AS rolled_back,
  applied_steps_count,
  CASE
    WHEN migration_name IN (
      '20260703034147_init_postgres',
      '20261215120000_p2_indexes_and_alignment',
      '20261215130000_align_legacy_ledger_key',
      '20261223150000_adaptive_strategy_engine'
    ) THEN 'TRACKED_IN_REPO'
    ELSE 'HISTORICAL_EXTRA_MIGRATION'
  END AS classification
FROM public._prisma_migrations
ORDER BY migration_name;

SELECT
  tablename AS table_name,
  CASE
    WHEN tablename IN (
      'TradeLifecycleEntry',
      'ThesisRecord',
      'TradeIntelligenceRecord',
      'AutonomousAccountConfig',
      'StrategyProfile',
      'OptimizationActivityEvent',
      'AutonomousDecisionAudit',
      'PortfolioEquitySnapshot',
      'AiUsageLedger',
      'ShadowTradeEvaluation'
    ) THEN 'ACTIVE_APP_TABLE'
    WHEN tablename = '_prisma_migrations' THEN 'PRISMA_METADATA'
    WHEN tablename IN ('BrokerOrder', 'TradingControl') THEN 'LEGACY_UNREFERENCED_TABLE'
    ELSE 'OTHER_TABLE'
  END AS classification
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;
