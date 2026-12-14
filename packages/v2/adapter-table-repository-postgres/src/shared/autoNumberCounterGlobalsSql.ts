export const AUTO_NUMBER_COUNTER_TABLE = '__auto_number_counter';

export const autoNumberCounterGlobalStatements = [
  `
    CREATE TABLE IF NOT EXISTS "__auto_number_counter" (
      "table_name" TEXT PRIMARY KEY,
      "last_value" BIGINT NOT NULL DEFAULT 0,
      "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `,
  `
    ALTER TABLE "__auto_number_counter" SET (
      fillfactor = 70,
      autovacuum_vacuum_scale_factor = 0.01,
      autovacuum_vacuum_threshold = 50
    )
  `,
] as const;
