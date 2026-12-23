-- AlterTable
ALTER TABLE "analysis" ADD COLUMN     "great_moves_black" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "great_moves_white" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "missed_wins_black" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "missed_wins_white" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "position_analysis" ADD COLUMN     "candidate_lines" JSONB,
ADD COLUMN     "evaluation_before" INTEGER,
ADD COLUMN     "fen_before" TEXT,
ADD COLUMN     "mate_in_before" INTEGER;

-- AlterTable
ALTER TABLE "analysis_jobs" ADD COLUMN     "queue_job_id" VARCHAR(120);

-- CreateIndex
CREATE INDEX "idx_analysis_jobs_queue_job" ON "analysis_jobs"("queue_job_id");

