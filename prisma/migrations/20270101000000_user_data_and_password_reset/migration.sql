-- Notes, drafts and progress kept on the account, password reset links and
-- problem reports. Only adds three new tables: no existing table or row
-- changes, and running it twice is harmless.
BEGIN;

CREATE TABLE IF NOT EXISTS "user_documents" (
  "user_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "value" JSONB,
  "changed_at" TIMESTAMP(3) NOT NULL,
  "revision" BIGSERIAL NOT NULL,
  CONSTRAINT "user_documents_pkey" PRIMARY KEY ("user_id", "kind", "key"),
  CONSTRAINT "user_documents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "user_documents_user_id_revision_idx" ON "user_documents"("user_id", "revision");

CREATE TABLE IF NOT EXISTS "password_reset_tokens" (
  "token_hash" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("token_hash"),
  CONSTRAINT "password_reset_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "password_reset_tokens_user_id_idx" ON "password_reset_tokens"("user_id");
CREATE INDEX IF NOT EXISTS "password_reset_tokens_expires_at_idx" ON "password_reset_tokens"("expires_at");

CREATE TABLE IF NOT EXISTS "problem_reports" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "problem_id" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "problem_reports_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "problem_reports_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "problem_reports_problem_id_fkey" FOREIGN KEY ("problem_id") REFERENCES "problems"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "problem_reports_problem_id_created_at_idx" ON "problem_reports"("problem_id", "created_at");
CREATE INDEX IF NOT EXISTS "problem_reports_user_id_idx" ON "problem_reports"("user_id");

COMMIT;
