-- The AI review of a submission (explanation of the approach, AI-code check).
-- Only adds one new table: no existing table or row changes, and running it
-- twice is harmless.
CREATE TABLE IF NOT EXISTS "submission_reviews" (
  "submission_id" TEXT NOT NULL,
  "approach" TEXT NOT NULL,
  "result" JSONB NOT NULL,
  "tries" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "submission_reviews_pkey" PRIMARY KEY ("submission_id"),
  CONSTRAINT "submission_reviews_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
