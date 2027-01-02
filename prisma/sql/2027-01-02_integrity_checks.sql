-- prisma/sql/2027-01-02_integrity_checks.sql
--
-- Database-level guards for values the code already keeps valid (AUDIT-035),
-- so a bug or a script can no longer store them broken, and two indexes on
-- foreign keys that are read by them.
--
-- Checked read-only on production 2027-01-02 before writing this file: every
-- existing row already satisfies every CHECK below (lowest coins 97,650,
-- lowest score 0, longestStreak >= streak everywhere, passedCount never above
-- totalCount, lowest problem points 10, lowest theme price 0).
--
-- NOT applied by any code path. Owner action, as the database owner:
--   1. On a Neon branch first:
--        psql "$OWNER_DATABASE_URL" -f prisma/sql/2027-01-02_integrity_checks.sql
--      then run the test suite against the branch.
--   2. Then production. Each CHECK is added NOT VALID (no table scan while
--      holding a lock) and then validated; the indexes are built CONCURRENTLY,
--      so writes are not blocked. Run it outside a transaction (psql default).
--
-- Status columns get no CHECK on purpose: verdict names come from several
-- code paths, and a missed one would make a valid write fail.
--
-- Order: apply this file BEFORE the next `prisma db push`. schema.prisma now
-- declares both indexes, so a db push run first would build them itself,
-- without CONCURRENTLY (blocking writes to those two tables while it builds).
--
-- Rollback (lossless: drops only guards and indexes, never data):
--   ALTER TABLE users DROP CONSTRAINT IF EXISTS users_coins_nonnegative,
--     DROP CONSTRAINT IF EXISTS users_score_nonnegative,
--     DROP CONSTRAINT IF EXISTS users_streaks_valid;
--   ALTER TABLE submissions DROP CONSTRAINT IF EXISTS submissions_counts_valid;
--   ALTER TABLE problems DROP CONSTRAINT IF EXISTS problems_points_positive;
--   ALTER TABLE themes DROP CONSTRAINT IF EXISTS themes_price_nonnegative;
--   ALTER TABLE coin_transactions DROP CONSTRAINT IF EXISTS coin_transactions_balance_nonnegative;
--   DROP INDEX CONCURRENTLY IF EXISTS "StudyMCQ_topicId_idx";
--   DROP INDEX CONCURRENTLY IF EXISTS "github_project_upvotes_user_id_idx";
--   and remove the two @@index lines added to schema.prisma with this file.

\set ON_ERROR_STOP on

-- Safe to run again: a CHECK that already exists is skipped, and VALIDATE on
-- an already valid constraint does nothing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_coins_nonnegative') THEN
    ALTER TABLE users ADD CONSTRAINT users_coins_nonnegative CHECK (coins >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_score_nonnegative') THEN
    ALTER TABLE users ADD CONSTRAINT users_score_nonnegative CHECK (score >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_streaks_valid') THEN
    ALTER TABLE users ADD CONSTRAINT users_streaks_valid CHECK (streak >= 0 AND "longestStreak" >= streak) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'submissions_counts_valid') THEN
    ALTER TABLE submissions ADD CONSTRAINT submissions_counts_valid CHECK ("passedCount" >= 0 AND "totalCount" >= 0 AND "passedCount" <= "totalCount") NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'problems_points_positive') THEN
    ALTER TABLE problems ADD CONSTRAINT problems_points_positive CHECK (points > 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'themes_price_nonnegative') THEN
    ALTER TABLE themes ADD CONSTRAINT themes_price_nonnegative CHECK (price >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'coin_transactions_balance_nonnegative') THEN
    ALTER TABLE coin_transactions ADD CONSTRAINT coin_transactions_balance_nonnegative CHECK ("balanceAfter" >= 0) NOT VALID;
  END IF;
END $$;

ALTER TABLE users VALIDATE CONSTRAINT users_coins_nonnegative;
ALTER TABLE users VALIDATE CONSTRAINT users_score_nonnegative;
ALTER TABLE users VALIDATE CONSTRAINT users_streaks_valid;
ALTER TABLE submissions VALIDATE CONSTRAINT submissions_counts_valid;
ALTER TABLE problems VALIDATE CONSTRAINT problems_points_positive;
ALTER TABLE themes VALIDATE CONSTRAINT themes_price_nonnegative;
ALTER TABLE coin_transactions VALIDATE CONSTRAINT coin_transactions_balance_nonnegative;

-- Study topic pages load their MCQs by topicId; the export and the upvote
-- list read upvotes by user.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "StudyMCQ_topicId_idx" ON "StudyMCQ" ("topicId");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "github_project_upvotes_user_id_idx" ON github_project_upvotes (user_id);
