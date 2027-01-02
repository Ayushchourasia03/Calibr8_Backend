-- prisma/baseline/schema_baseline.sql
--
-- The whole database schema in one file, generated from prisma/schema.prisma
-- (AUDIT-015). Production is built with `prisma db push`, so the files in
-- prisma/migrations are not a complete history and cannot rebuild it.
-- This file can, on an EMPTY database (a restore target, a new Neon branch,
-- a local Postgres):
--
--   psql "$EMPTY_DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/baseline/schema_baseline.sql
--   then apply prisma/sql/*.sql (partial unique indexes, CHECKs, roles); see AGENTS.md.
--
-- Never run it against Neon production: it only creates objects and fails on
-- the first one that exists. Never run `prisma migrate deploy` there either.
--
-- Proven 2027-01-02: applied to an empty Postgres 17, `prisma migrate diff`
-- from that database to schema.prisma was empty. From production (read-only)
-- it was empty too, apart from the two indexes that
-- prisma/sql/2027-01-02_integrity_checks.sql adds (not applied yet).
--
-- Regenerate after every schema.prisma change:
--   npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script > prisma/baseline/schema_baseline.sql
--   (then put this header back)

-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "public"."users" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "passwordHash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "difficulty" TEXT,
    "rating" INTEGER NOT NULL DEFAULT 800,
    "score" INTEGER NOT NULL DEFAULT 0,
    "streak" INTEGER NOT NULL DEFAULT 0,
    "strictPercent" INTEGER NOT NULL DEFAULT 0,
    "tier" TEXT NOT NULL DEFAULT 'Prism I',
    "college" TEXT,
    "branch" TEXT,
    "batch" TEXT,
    "state" TEXT,
    "country" TEXT DEFAULT 'India',
    "onboarded" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "preferred_language" TEXT NOT NULL DEFAULT 'cpp',
    "coins" INTEGER NOT NULL DEFAULT 100,
    "activeThemeId" TEXT,
    "lastStreakDate" TIMESTAMP(3),
    "longestStreak" INTEGER NOT NULL DEFAULT 0,
    "lastLoginISTDate" TEXT,
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."topics" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'CORE',

    CONSTRAINT "topics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."user_topics" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "topicId" TEXT NOT NULL,
    "level" TEXT NOT NULL DEFAULT 'Easy',
    "rating" INTEGER NOT NULL DEFAULT 800,
    "solves" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "user_topics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."social_accounts" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "providerUserId" TEXT NOT NULL,
    "username" TEXT,
    "name" TEXT,
    "email" TEXT,
    "avatarUrl" TEXT,
    "profileUrl" TEXT,
    "bio" TEXT,
    "headline" TEXT,
    "stats" JSONB,
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "social_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."github_accounts" (
    "user_id" TEXT NOT NULL,
    "github_id" BIGINT NOT NULL,
    "node_id" TEXT NOT NULL,
    "login" TEXT NOT NULL,
    "token_enc" TEXT,
    "scopes" TEXT,
    "token_valid" BOOLEAN NOT NULL DEFAULT true,
    "linked_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_fetched_at" TIMESTAMP(3),
    "last_manual_refresh_at" TIMESTAMP(3),
    "next_refresh_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_error" JSONB,
    "profile" JSONB,

    CONSTRAINT "github_accounts_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "public"."github_oauth_states" (
    "state" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_oauth_states_pkey" PRIMARY KEY ("state")
);

-- CreateTable
CREATE TABLE "public"."github_projects" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "repo_full_name" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "tech_stack" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "screenshots" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "demo_url" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "github_projects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."github_project_upvotes" (
    "project_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_project_upvotes_pkey" PRIMARY KEY ("project_id","user_id")
);

-- CreateTable
CREATE TABLE "public"."themes" (
    "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "price" INTEGER NOT NULL DEFAULT 0,
    "previewColor" TEXT,
    "cssVars" JSONB,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "themes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."user_themes" (
    "id" TEXT NOT NULL DEFAULT (gen_random_uuid())::text,
    "userId" TEXT NOT NULL,
    "themeId" TEXT NOT NULL,
    "purchasedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_themes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."problems" (
    "id" TEXT NOT NULL,
    "problemNumber" SERIAL NOT NULL,
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "difficulty" TEXT NOT NULL DEFAULT 'Easy',
    "points" INTEGER NOT NULL DEFAULT 10,
    "solvedCount" INTEGER NOT NULL DEFAULT 0,
    "timeLimit" INTEGER NOT NULL DEFAULT 1000,
    "memoryLimit" INTEGER NOT NULL DEFAULT 256,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "dsaTopicId" TEXT,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "summary" TEXT,
    "isPublished" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "problems_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."examples" (
    "id" TEXT NOT NULL,
    "problemId" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,
    "input" TEXT NOT NULL,
    "output" TEXT NOT NULL,
    "explanation" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "examples_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."user_problem_progress" (
    "userId" TEXT NOT NULL,
    "problemId" TEXT NOT NULL,
    "points" INTEGER NOT NULL,
    "scoreAwarded" INTEGER NOT NULL DEFAULT 0,
    "coinsAwarded" INTEGER NOT NULL DEFAULT 0,
    "solvedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_problem_progress_pkey" PRIMARY KEY ("userId","problemId")
);

-- CreateTable
CREATE TABLE "public"."dsa_topics" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "order" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "dsa_topics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."testcases" (
    "id" TEXT NOT NULL,
    "problemId" TEXT NOT NULL,
    "testIndex" INTEGER NOT NULL,
    "isVisible" BOOLEAN NOT NULL DEFAULT false,
    "stdinSmall" TEXT NOT NULL,
    "expectedSmall" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL DEFAULT 0,
    "r2Key" TEXT,

    CONSTRAINT "testcases_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."code_templates" (
    "id" TEXT NOT NULL,
    "problemId" TEXT NOT NULL,
    "language" TEXT NOT NULL,
    "code" TEXT NOT NULL,

    CONSTRAINT "code_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."submissions" (
    "id" TEXT NOT NULL,
    "problemId" TEXT NOT NULL,
    "userId" TEXT,
    "language" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "passedCount" INTEGER NOT NULL DEFAULT 0,
    "totalCount" INTEGER NOT NULL DEFAULT 0,
    "time" TEXT,
    "memory" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "mode" TEXT NOT NULL DEFAULT 'relaxed',

    CONSTRAINT "submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."StudySubject" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "icon" TEXT,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StudySubject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."StudyChapter" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "subjectId" TEXT NOT NULL,
    "order" INTEGER NOT NULL,

    CONSTRAINT "StudyChapter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."StudyTopic" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "chapterId" TEXT NOT NULL,
    "order" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "isPublished" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StudyTopic_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."StudyMCQ" (
    "id" TEXT NOT NULL,
    "topicId" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "options" JSONB NOT NULL,
    "correctIndex" INTEGER NOT NULL,
    "explanation" TEXT,
    "difficulty" TEXT NOT NULL DEFAULT 'Easy',
    "order" INTEGER NOT NULL,

    CONSTRAINT "StudyMCQ_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."coin_transactions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "referenceId" TEXT,
    "istDate" TEXT NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coin_transactions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."revoked_tokens" (
    "jti" TEXT NOT NULL,
    "userId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "revoked_tokens_pkey" PRIMARY KEY ("jti")
);

-- CreateTable
CREATE TABLE "public"."daily_problems" (
    "id" TEXT NOT NULL,
    "istDate" TEXT NOT NULL,
    "problemId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_problems_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."daily_problem_completions" (
    "userId" TEXT NOT NULL,
    "dailyProblemId" TEXT NOT NULL,
    "submissionId" TEXT,
    "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_problem_completions_pkey" PRIMARY KEY ("userId","dailyProblemId")
);

-- CreateTable
CREATE TABLE "public"."complexity_profiles" (
    "id" TEXT NOT NULL,
    "submissionId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "language" TEXT NOT NULL,
    "problemSlug" TEXT NOT NULL,
    "timeComplexity" TEXT,
    "timeConfidence" TEXT,
    "spaceComplexity" TEXT,
    "spaceConfidence" TEXT,
    "confidence" TEXT,
    "inputSizes" JSONB,
    "measurements" JSONB,
    "baseline" JSONB,
    "analysis" JSONB,
    "durationMs" INTEGER,
    "failureReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "complexity_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."companies" (
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "questionCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "companies_pkey" PRIMARY KEY ("slug")
);

-- CreateTable
CREATE TABLE "public"."interview_questions" (
    "slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "difficulty" TEXT NOT NULL,
    "topics" TEXT[] DEFAULT ARRAY[]::TEXT[],

    CONSTRAINT "interview_questions_pkey" PRIMARY KEY ("slug")
);

-- CreateTable
CREATE TABLE "public"."company_questions" (
    "companySlug" TEXT NOT NULL,
    "questionSlug" TEXT NOT NULL,
    "frequency" DOUBLE PRECISION,

    CONSTRAINT "company_questions_pkey" PRIMARY KEY ("companySlug","questionSlug")
);

-- CreateTable
CREATE TABLE "public"."ai_recommendations" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "istDate" TEXT NOT NULL,
    "problemId" TEXT NOT NULL,
    "reason" TEXT,
    "source" TEXT NOT NULL DEFAULT 'ai',
    "modelUsed" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_recommendations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."ai_call_logs" (
    "id" TEXT NOT NULL,
    "userId" TEXT,
    "istDate" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "latencyMs" INTEGER,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_call_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."user_documents" (
    "user_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "value" JSONB,
    "changed_at" TIMESTAMP(3) NOT NULL,
    "revision" BIGSERIAL NOT NULL,

    CONSTRAINT "user_documents_pkey" PRIMARY KEY ("user_id","kind","key")
);

-- CreateTable
CREATE TABLE "public"."password_reset_tokens" (
    "token_hash" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "password_reset_tokens_pkey" PRIMARY KEY ("token_hash")
);

-- CreateTable
CREATE TABLE "public"."problem_reports" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "problem_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "problem_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "public"."users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "users_phone_key" ON "public"."users"("phone");

-- CreateIndex
CREATE INDEX "users_college_score_createdAt_id_idx" ON "public"."users"("college", "score" DESC, "createdAt", "id");

-- CreateIndex
CREATE INDEX "users_branch_score_createdAt_id_idx" ON "public"."users"("branch", "score" DESC, "createdAt", "id");

-- CreateIndex
CREATE INDEX "users_batch_score_createdAt_id_idx" ON "public"."users"("batch", "score" DESC, "createdAt", "id");

-- CreateIndex
CREATE INDEX "users_state_score_createdAt_id_idx" ON "public"."users"("state", "score" DESC, "createdAt", "id");

-- CreateIndex
CREATE INDEX "users_country_score_createdAt_id_idx" ON "public"."users"("country", "score" DESC, "createdAt", "id");

-- CreateIndex
CREATE INDEX "users_score_createdAt_id_idx" ON "public"."users"("score" DESC, "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "topics_slug_key" ON "public"."topics"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "user_topics_userId_topicId_key" ON "public"."user_topics"("userId", "topicId");

-- CreateIndex
CREATE UNIQUE INDEX "social_accounts_userId_provider_key" ON "public"."social_accounts"("userId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "social_accounts_provider_providerUserId_key" ON "public"."social_accounts"("provider", "providerUserId");

-- CreateIndex
CREATE UNIQUE INDEX "github_accounts_github_id_key" ON "public"."github_accounts"("github_id");

-- CreateIndex
CREATE INDEX "github_accounts_next_refresh_at_idx" ON "public"."github_accounts"("next_refresh_at");

-- CreateIndex
CREATE INDEX "github_oauth_states_expires_at_idx" ON "public"."github_oauth_states"("expires_at");

-- CreateIndex
CREATE INDEX "github_projects_user_id_position_idx" ON "public"."github_projects"("user_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "github_projects_user_id_repo_full_name_key" ON "public"."github_projects"("user_id", "repo_full_name");

-- CreateIndex
CREATE INDEX "github_project_upvotes_user_id_idx" ON "public"."github_project_upvotes"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "themes_slug_key" ON "public"."themes"("slug");

-- CreateIndex
CREATE INDEX "user_themes_userId_idx" ON "public"."user_themes"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_themes_userId_themeId_key" ON "public"."user_themes"("userId", "themeId");

-- CreateIndex
CREATE UNIQUE INDEX "problems_problemNumber_key" ON "public"."problems"("problemNumber");

-- CreateIndex
CREATE UNIQUE INDEX "problems_slug_key" ON "public"."problems"("slug");

-- CreateIndex
CREATE INDEX "problems_dsaTopicId_difficulty_idx" ON "public"."problems"("dsaTopicId", "difficulty");

-- CreateIndex
CREATE INDEX "examples_problemId_order_idx" ON "public"."examples"("problemId", "order");

-- CreateIndex
CREATE INDEX "user_problem_progress_problemId_idx" ON "public"."user_problem_progress"("problemId");

-- CreateIndex
CREATE UNIQUE INDEX "dsa_topics_slug_key" ON "public"."dsa_topics"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "testcases_problemId_testIndex_key" ON "public"."testcases"("problemId", "testIndex");

-- CreateIndex
CREATE UNIQUE INDEX "code_templates_problemId_language_key" ON "public"."code_templates"("problemId", "language");

-- CreateIndex
CREATE INDEX "submissions_userId_problemId_idx" ON "public"."submissions"("userId", "problemId");

-- CreateIndex
CREATE INDEX "submissions_problemId_status_idx" ON "public"."submissions"("problemId", "status");

-- CreateIndex
CREATE INDEX "submissions_userId_status_createdAt_idx" ON "public"."submissions"("userId", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "StudySubject_slug_key" ON "public"."StudySubject"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "StudyChapter_subjectId_slug_key" ON "public"."StudyChapter"("subjectId", "slug");

-- CreateIndex
CREATE INDEX "StudyTopic_slug_idx" ON "public"."StudyTopic"("slug");

-- CreateIndex
CREATE UNIQUE INDEX "StudyTopic_chapterId_slug_key" ON "public"."StudyTopic"("chapterId", "slug");

-- CreateIndex
CREATE INDEX "StudyMCQ_topicId_idx" ON "public"."StudyMCQ"("topicId");

-- CreateIndex
CREATE INDEX "coin_transactions_userId_createdAt_idx" ON "public"."coin_transactions"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "coin_transactions_userId_type_istDate_idx" ON "public"."coin_transactions"("userId", "type", "istDate");

-- CreateIndex
CREATE INDEX "revoked_tokens_expiresAt_idx" ON "public"."revoked_tokens"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "daily_problems_istDate_key" ON "public"."daily_problems"("istDate");

-- CreateIndex
CREATE INDEX "daily_problems_problemId_idx" ON "public"."daily_problems"("problemId");

-- CreateIndex
CREATE INDEX "daily_problem_completions_dailyProblemId_idx" ON "public"."daily_problem_completions"("dailyProblemId");

-- CreateIndex
CREATE UNIQUE INDEX "complexity_profiles_submissionId_key" ON "public"."complexity_profiles"("submissionId");

-- CreateIndex
CREATE INDEX "complexity_profiles_status_nextAttemptAt_idx" ON "public"."complexity_profiles"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "company_questions_questionSlug_idx" ON "public"."company_questions"("questionSlug");

-- CreateIndex
CREATE UNIQUE INDEX "ai_recommendations_userId_istDate_key" ON "public"."ai_recommendations"("userId", "istDate");

-- CreateIndex
CREATE INDEX "ai_call_logs_istDate_idx" ON "public"."ai_call_logs"("istDate");

-- CreateIndex
CREATE INDEX "ai_call_logs_userId_istDate_idx" ON "public"."ai_call_logs"("userId", "istDate");

-- CreateIndex
CREATE INDEX "user_documents_user_id_revision_idx" ON "public"."user_documents"("user_id", "revision");

-- CreateIndex
CREATE INDEX "password_reset_tokens_user_id_idx" ON "public"."password_reset_tokens"("user_id");

-- CreateIndex
CREATE INDEX "password_reset_tokens_expires_at_idx" ON "public"."password_reset_tokens"("expires_at");

-- CreateIndex
CREATE INDEX "problem_reports_problem_id_created_at_idx" ON "public"."problem_reports"("problem_id", "created_at");

-- CreateIndex
CREATE INDEX "problem_reports_user_id_idx" ON "public"."problem_reports"("user_id");

-- AddForeignKey
ALTER TABLE "public"."users" ADD CONSTRAINT "users_activeThemeId_fkey" FOREIGN KEY ("activeThemeId") REFERENCES "public"."themes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_topics" ADD CONSTRAINT "user_topics_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "public"."dsa_topics"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_topics" ADD CONSTRAINT "user_topics_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."social_accounts" ADD CONSTRAINT "social_accounts_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."github_accounts" ADD CONSTRAINT "github_accounts_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."github_projects" ADD CONSTRAINT "github_projects_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."github_project_upvotes" ADD CONSTRAINT "github_project_upvotes_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "public"."github_projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."github_project_upvotes" ADD CONSTRAINT "github_project_upvotes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_themes" ADD CONSTRAINT "user_themes_themeId_fkey" FOREIGN KEY ("themeId") REFERENCES "public"."themes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_themes" ADD CONSTRAINT "user_themes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."problems" ADD CONSTRAINT "problems_dsaTopicId_fkey" FOREIGN KEY ("dsaTopicId") REFERENCES "public"."dsa_topics"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."examples" ADD CONSTRAINT "examples_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "public"."problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_problem_progress" ADD CONSTRAINT "user_problem_progress_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_problem_progress" ADD CONSTRAINT "user_problem_progress_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "public"."problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."testcases" ADD CONSTRAINT "testcases_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "public"."problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."code_templates" ADD CONSTRAINT "code_templates_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "public"."problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."submissions" ADD CONSTRAINT "submissions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."submissions" ADD CONSTRAINT "submissions_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "public"."problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."StudyChapter" ADD CONSTRAINT "StudyChapter_subjectId_fkey" FOREIGN KEY ("subjectId") REFERENCES "public"."StudySubject"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."StudyTopic" ADD CONSTRAINT "StudyTopic_chapterId_fkey" FOREIGN KEY ("chapterId") REFERENCES "public"."StudyChapter"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."StudyMCQ" ADD CONSTRAINT "StudyMCQ_topicId_fkey" FOREIGN KEY ("topicId") REFERENCES "public"."StudyTopic"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."coin_transactions" ADD CONSTRAINT "coin_transactions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."daily_problems" ADD CONSTRAINT "daily_problems_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "public"."problems"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."daily_problem_completions" ADD CONSTRAINT "daily_problem_completions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."daily_problem_completions" ADD CONSTRAINT "daily_problem_completions_dailyProblemId_fkey" FOREIGN KEY ("dailyProblemId") REFERENCES "public"."daily_problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."complexity_profiles" ADD CONSTRAINT "complexity_profiles_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "public"."submissions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."company_questions" ADD CONSTRAINT "company_questions_companySlug_fkey" FOREIGN KEY ("companySlug") REFERENCES "public"."companies"("slug") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."company_questions" ADD CONSTRAINT "company_questions_questionSlug_fkey" FOREIGN KEY ("questionSlug") REFERENCES "public"."interview_questions"("slug") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ai_recommendations" ADD CONSTRAINT "ai_recommendations_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ai_recommendations" ADD CONSTRAINT "ai_recommendations_problemId_fkey" FOREIGN KEY ("problemId") REFERENCES "public"."problems"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."ai_call_logs" ADD CONSTRAINT "ai_call_logs_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."user_documents" ADD CONSTRAINT "user_documents_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."problem_reports" ADD CONSTRAINT "problem_reports_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."problem_reports" ADD CONSTRAINT "problem_reports_problem_id_fkey" FOREIGN KEY ("problem_id") REFERENCES "public"."problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

