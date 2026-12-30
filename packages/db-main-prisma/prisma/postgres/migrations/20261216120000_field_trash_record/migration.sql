CREATE TABLE IF NOT EXISTS "field_trash_record" (
    "trash_id" TEXT NOT NULL REFERENCES "table_trash"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "record_id" TEXT NOT NULL,
    "table_id" TEXT NOT NULL,
    "fields" JSONB NOT NULL,
    "created_time" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("trash_id", "record_id")
);
CREATE INDEX IF NOT EXISTS "field_trash_record_table_id_idx"
    ON "field_trash_record" ("table_id");
