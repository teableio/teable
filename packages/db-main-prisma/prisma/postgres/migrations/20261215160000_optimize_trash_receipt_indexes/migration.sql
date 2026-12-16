-- Keep the four-column identity. The primary key now also serves ordered cleanup pages.
-- Build it before taking the stronger lock needed to attach it to the constraint.
DO $$
BEGIN
  SET LOCAL lock_timeout = '5s';
  -- Historical reads and undo probe exact record IDs, then check table and generation.
  CREATE INDEX IF NOT EXISTS record_trash_receipt_record_id_idx
    ON record_trash_receipt USING hash (record_id);
  CREATE INDEX IF NOT EXISTS record_trash_receipt_pending_idx
    ON record_trash_receipt (table_id, action_id, outcome, deletion_id, record_id)
    WHERE outcome IN ('resetTarget', 'legacySnapshot');

  IF EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[2]
    WHERE i.indrelid = 'record_trash_receipt'::regclass AND i.indisprimary
      AND a.attname = 'deletion_id'
  ) THEN
    CREATE UNIQUE INDEX record_trash_receipt_by_record
      ON record_trash_receipt (table_id, action_id, record_id, deletion_id);
    ALTER TABLE record_trash_receipt DROP CONSTRAINT record_trash_receipt_pkey,
      ADD CONSTRAINT record_trash_receipt_pkey PRIMARY KEY USING INDEX record_trash_receipt_by_record;
  END IF;

  DROP INDEX IF EXISTS record_trash_receipt_table_id_deletion_id_outcome_record_id_idx;
  DROP INDEX IF EXISTS record_trash_receipt_table_id_action_id_outcome_deletion_id_idx;
  DROP INDEX IF EXISTS record_trash_receipt_table_id_action_id_record_id_outcome_idx;
END $$;
