-- Durable data-plane counter table for monotonic `__auto_number` allocation (T8850).
-- Avoids Amazon Aurora PostgreSQL sequence gaps caused by buffer cache eviction
-- discarding PostgreSQL's hardcoded SEQ_LOG_VALS=32 pre-logged values.
-- Keep aligned with community/packages/v2/adapter-table-repository-postgres/src/shared/autoNumberCounterGlobalsSql.ts.

CREATE TABLE IF NOT EXISTS "__auto_number_counter" (
  "table_name" TEXT PRIMARY KEY,
  "last_value" BIGINT NOT NULL DEFAULT 0,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE "__auto_number_counter" SET (
  fillfactor = 70,
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 50
);
