-- CreateTable
CREATE TABLE "record_sync_session" (
    "id" TEXT NOT NULL,
    "table_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "access_token_id" TEXT,
    "expected_rows" INTEGER NOT NULL,
    "received_rows" INTEGER NOT NULL,
    "next_part" INTEGER NOT NULL,
    "payload_bytes" INTEGER NOT NULL,
    "match_fields" TEXT[],
    "committing" BOOLEAN NOT NULL DEFAULT false,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "record_sync_session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "record_sync_part" (
    "session_id" TEXT NOT NULL,
    "part" INTEGER NOT NULL,
    "payload" TEXT NOT NULL,

    CONSTRAINT "record_sync_part_pkey" PRIMARY KEY ("session_id", "part")
);

-- CreateIndex
CREATE INDEX "record_sync_session_table_id_idx" ON "record_sync_session"("table_id");
CREATE INDEX "record_sync_session_user_id_expires_at_idx" ON "record_sync_session"("user_id", "expires_at");
CREATE INDEX "record_sync_session_expires_at_idx" ON "record_sync_session"("expires_at");

-- AddForeignKey
ALTER TABLE "record_sync_session" ADD CONSTRAINT "record_sync_session_table_id_fkey" FOREIGN KEY ("table_id") REFERENCES "table_meta"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "record_sync_part" ADD CONSTRAINT "record_sync_part_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "record_sync_session"("id") ON DELETE CASCADE ON UPDATE CASCADE;
