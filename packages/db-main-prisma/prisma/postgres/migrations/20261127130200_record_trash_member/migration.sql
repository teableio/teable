CREATE TABLE IF NOT EXISTS "record_trash_member" (
    "operation_id" TEXT NOT NULL REFERENCES "table_trash"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "record_id" TEXT NOT NULL,
    "table_id" TEXT NOT NULL,
    "created_time" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("operation_id", "record_id")
);
CREATE INDEX IF NOT EXISTS "record_trash_member_table_id_record_id_idx"
    ON "record_trash_member" ("table_id", "record_id");
