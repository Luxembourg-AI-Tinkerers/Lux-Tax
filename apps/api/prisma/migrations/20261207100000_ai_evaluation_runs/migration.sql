-- CreateTable
CREATE TABLE "public"."ai_evaluation_runs" (
    "id" VARCHAR(64) NOT NULL,
    "model_id" VARCHAR(64) NOT NULL,
    "dataset_name" VARCHAR(128) NOT NULL,
    "total_examples" INTEGER NOT NULL,
    "exact_match_rate" DOUBLE PRECISION NOT NULL,
    "schema_valid_rate" DOUBLE PRECISION NOT NULL,
    "hallucination_rate" DOUBLE PRECISION NOT NULL,
    "avg_latency_ms" INTEGER NOT NULL,
    "passed_threshold" BOOLEAN NOT NULL,
    "details_json" JSONB,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_evaluation_runs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ai_evaluation_runs_created_at_idx" ON "public"."ai_evaluation_runs"("created_at");

-- CreateIndex
CREATE INDEX "ai_evaluation_runs_model_id_idx" ON "public"."ai_evaluation_runs"("model_id");
