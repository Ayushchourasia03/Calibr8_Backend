-- 2026-12-31 performance indexes (measured on 100k users / 2M submissions).
--
-- Additive first, then drops of indexes the new ones supersede. Every
-- statement is idempotent. CONCURRENTLY never blocks reads or writes, but it
-- cannot run inside a transaction: run the statements one by one
-- (scripts/apply-performance-indexes.js does), not with `prisma db execute`.
--
-- 1. Solved count, recomputed on every accepted submission:
--    294 ms -> 2 ms (index-only scan instead of reading every submission row).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "submissions_accepted_solver_idx"
  ON "submissions" ("problemId", "userId")
  WHERE "status" = 'ACCEPTED' AND "totalCount" > 0 AND "passedCount" = "totalCount";

-- 2. Leaderboard: indexes that match ORDER BY score DESC, createdAt, id.
--    Page 1: sort of the whole table -> 0.9 ms. Deep pages: 67 ms -> 12 ms.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_score_createdAt_id_idx" ON "users" ("score" DESC, "createdAt", "id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_college_score_createdAt_id_idx" ON "users" ("college", "score" DESC, "createdAt", "id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_branch_score_createdAt_id_idx" ON "users" ("branch", "score" DESC, "createdAt", "id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_batch_score_createdAt_id_idx" ON "users" ("batch", "score" DESC, "createdAt", "id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_state_score_createdAt_id_idx" ON "users" ("state", "score" DESC, "createdAt", "id");
CREATE INDEX CONCURRENTLY IF NOT EXISTS "users_country_score_createdAt_id_idx" ON "users" ("country", "score" DESC, "createdAt", "id");

-- 3. Superseded indexes (each is a prefix of a new or existing index).
DROP INDEX CONCURRENTLY IF EXISTS "users_score_idx";
DROP INDEX CONCURRENTLY IF EXISTS "users_college_score_idx";
DROP INDEX CONCURRENTLY IF EXISTS "users_branch_score_idx";
DROP INDEX CONCURRENTLY IF EXISTS "users_batch_score_idx";
DROP INDEX CONCURRENTLY IF EXISTS "users_state_score_idx";
DROP INDEX CONCURRENTLY IF EXISTS "users_country_score_idx";
DROP INDEX CONCURRENTLY IF EXISTS "submissions_userId_status_idx";
