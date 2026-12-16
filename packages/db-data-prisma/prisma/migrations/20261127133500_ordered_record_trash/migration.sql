CREATE TABLE "record_trash_action" (
  "table_id" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "sequence" BIGSERIAL NOT NULL,
  "kind" TEXT NOT NULL,
  "actor_id" TEXT NOT NULL,
  "window_id" TEXT,
  "state" TEXT NOT NULL,
  "fence" TEXT,
  "lease_until" TIMESTAMP(3),
  "finished_at" TIMESTAMP(3),
  "result" JSONB,
  PRIMARY KEY ("table_id", "id")
);
CREATE INDEX "record_trash_action_table_id_state_sequence_idx"
  ON "record_trash_action" ("table_id", "state", "sequence");

-- Receipts outlive both the consumed operation head and its cascading member rows.
CREATE TABLE "record_trash_receipt" (
  "table_id" TEXT NOT NULL,
  "action_id" TEXT NOT NULL,
  "deletion_id" TEXT NOT NULL,
  "record_id" TEXT NOT NULL,
  "outcome" TEXT NOT NULL,
  "created_time" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("table_id", "action_id", "deletion_id", "record_id")
);
CREATE INDEX "record_trash_receipt_table_id_deletion_id_outcome_record_id_idx"
  ON "record_trash_receipt" ("table_id", "deletion_id", "outcome", "record_id");
CREATE INDEX "record_trash_receipt_table_id_action_id_outcome_deletion_id_idx"
  ON "record_trash_receipt" ("table_id", "action_id", "outcome", "deletion_id", "record_id");
CREATE INDEX "record_trash_receipt_table_id_action_id_record_id_outcome_idx"
  ON "record_trash_receipt" ("table_id", "action_id", "record_id", "outcome");
