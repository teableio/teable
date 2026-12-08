-- Persist the producing worker lane on schema_operation; historical rows belong to production.
-- A constant default avoids a table rewrite on PostgreSQL 11+.
-- Rollout: run migration, then upgrade staging and production deployments.
-- Once staging upgrades it stops claiming production rows immediately; once production upgrades
-- full bidirectional lane isolation is active.
BEGIN;

ALTER TABLE "schema_operation"
    ADD COLUMN IF NOT EXISTS "worker_lane" TEXT NOT NULL DEFAULT 'production';

CREATE INDEX IF NOT EXISTS "schema_operation_worker_lane_status_next_run_at_idx"
    ON "schema_operation"("worker_lane", "status", "next_run_at");

COMMIT;
