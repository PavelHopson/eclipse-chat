-- Old approvals have no session proof and must never be backfilled.
ALTER TABLE "QrLoginAttempt" ADD COLUMN IF NOT EXISTS "approvedBySessionId" TEXT;
