-- Additive field-scoped computed controls. Existing pause rows retain mode=pause and table_id NULL.
ALTER TABLE "computed_update_pause_scope"
  ADD COLUMN IF NOT EXISTS "mode" TEXT NOT NULL DEFAULT 'pause',
  ADD COLUMN IF NOT EXISTS "table_id" TEXT;

ALTER TABLE "computed_update_pause_scope"
  DROP CONSTRAINT IF EXISTS "computed_update_pause_scope_scope_type_check",
  DROP CONSTRAINT IF EXISTS "computed_update_pause_scope_mode_check",
  ADD CONSTRAINT "computed_update_pause_scope_scope_type_check"
    CHECK ("scope_type" IN ('space', 'base', 'table', 'field')) NOT VALID,
  ADD CONSTRAINT "computed_update_pause_scope_mode_check"
    CHECK ("mode" IN ('pause', 'cancel')) NOT VALID;

ALTER TABLE "computed_update_pause_scope"
  VALIDATE CONSTRAINT "computed_update_pause_scope_scope_type_check";
ALTER TABLE "computed_update_pause_scope"
  VALIDATE CONSTRAINT "computed_update_pause_scope_mode_check";
