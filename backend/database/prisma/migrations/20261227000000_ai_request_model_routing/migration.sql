-- Record which model answered an AI request and whether a refusal fallback ran.
-- Additive only: two new columns; existing rows get NULL / false.

-- AlterTable
ALTER TABLE "ai_requests" ADD COLUMN     "fallback_used" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "requested_model" VARCHAR(80);

