-- Durable ownership evidence for in-flight v1 provisioning. A stale row lets
-- the reconciler distinguish "the writer that left this resource pending is
-- gone" from "nobody knows who owns this row" (the latter is never converged).
CREATE TABLE "provision_attempt" (
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "base_id" TEXT,
    "attempt_id" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "started_time" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "heartbeat_time" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provision_attempt_pkey" PRIMARY KEY ("resource_type", "resource_id")
);

CREATE INDEX "provision_attempt_started_time_idx" ON "provision_attempt"("started_time");
