-- AI coach: explanations and provider request log.
-- Additive only: two new tables; no existing table or column is changed.
-- Explanations cascade with position_analysis; ai_requests links are set NULL.

-- CreateTable
CREATE TABLE "move_explanations" (
    "id" UUID NOT NULL,
    "position_analysis_id" UUID NOT NULL,
    "cache_key" VARCHAR(100) NOT NULL,
    "kind" VARCHAR(20) NOT NULL,
    "prompt_id" VARCHAR(60) NOT NULL,
    "prompt_version" INTEGER NOT NULL,
    "schema_version" INTEGER NOT NULL,
    "provider" VARCHAR(30) NOT NULL,
    "model" VARCHAR(80) NOT NULL,
    "facts_hash" CHAR(64) NOT NULL,
    "content" JSONB NOT NULL,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "move_explanations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_requests" (
    "id" UUID NOT NULL,
    "user_id" UUID,
    "position_analysis_id" UUID,
    "feature" VARCHAR(40) NOT NULL,
    "kind" VARCHAR(20),
    "provider" VARCHAR(30) NOT NULL,
    "model" VARCHAR(80) NOT NULL,
    "prompt_id" VARCHAR(60),
    "prompt_version" INTEGER,
    "cache_key" VARCHAR(100),
    "outcome" VARCHAR(30) NOT NULL,
    "error_code" VARCHAR(60),
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "cache_read_tokens" INTEGER NOT NULL DEFAULT 0,
    "cache_write_tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_micro_usd" INTEGER NOT NULL DEFAULT 0,
    "latency_ms" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "uq_move_explanations_cache_key" ON "move_explanations"("cache_key");

-- CreateIndex
CREATE INDEX "idx_move_explanations_position" ON "move_explanations"("position_analysis_id");

-- CreateIndex
CREATE INDEX "idx_ai_requests_user_created" ON "ai_requests"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_ai_requests_created" ON "ai_requests"("created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_ai_requests_outcome" ON "ai_requests"("outcome", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "move_explanations" ADD CONSTRAINT "move_explanations_position_analysis_id_fkey" FOREIGN KEY ("position_analysis_id") REFERENCES "position_analysis"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_requests" ADD CONSTRAINT "ai_requests_position_analysis_id_fkey" FOREIGN KEY ("position_analysis_id") REFERENCES "position_analysis"("id") ON DELETE SET NULL ON UPDATE CASCADE;

