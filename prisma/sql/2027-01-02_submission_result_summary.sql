-- prisma/sql/2027-01-02_submission_result_summary.sql
--
-- AUDIT-023, second half: keep a compact copy of a finished submission's
-- details (per-case results of visible cases, first failure, tier, reward) so
-- GET /api/execution/submissions/:id still returns them after a restart.
-- Today they live only in the in-memory submissionCache.
--
-- NOT applied, and no code uses the column yet. Adding the field to
-- schema.prisma before the column exists would break every Prisma query on
-- submissions that returns whole rows, so the order is:
--   1. Run this file on a Neon branch, then on production (owner).
--   2. Add to model Submission in schema.prisma:
--        resultSummary Json? @map("result_summary")
--      and run `npx prisma generate` (never `migrate deploy` on Neon).
--   3. In execution.controller.js runEvaluation, write
--        { results: publicTestResults(results), firstFailure, tierReached,
--          reward, dailyProblemReward, rewardError }
--      in the same update that saves the verdict and rewards, and let
--      getSubmissionStatus fall back to it when the cache has no entry.
--   Size: only visible cases' results are kept (hidden ones carry no data for
--   the client), so a row grows by a few KB at most.
--
-- Rollback (drops only this column; the verdict columns are untouched):
--   ALTER TABLE submissions DROP COLUMN IF EXISTS result_summary;

\set ON_ERROR_STOP on

ALTER TABLE submissions ADD COLUMN IF NOT EXISTS result_summary JSONB;
