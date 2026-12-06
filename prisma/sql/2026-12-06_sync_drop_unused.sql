-- 2026-12-06: sync Neon with schema.prisma.
-- attempt_sessions / attempt_runs: not used by any code (1 test row backed up to ../db-backups/attempt_tables_2026-12-06.json).
-- company_questions.lastAsked: owner decided not to store time-related data.
-- DropForeignKey
ALTER TABLE "public"."attempt_runs" DROP CONSTRAINT "attempt_runs_sessionId_fkey";

-- DropForeignKey
ALTER TABLE "public"."attempt_sessions" DROP CONSTRAINT "attempt_sessions_problemId_fkey";

-- DropForeignKey
ALTER TABLE "public"."attempt_sessions" DROP CONSTRAINT "attempt_sessions_userId_fkey";

-- AlterTable
ALTER TABLE "public"."company_questions" DROP COLUMN "lastAsked";

-- DropTable
DROP TABLE "public"."attempt_runs";

-- DropTable
DROP TABLE "public"."attempt_sessions";

