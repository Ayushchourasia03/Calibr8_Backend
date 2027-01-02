-- prisma/sql/2027-01-02_signup_bonus_backfill.sql
--
-- Ledger rows for the starting balance of accounts created before the signup
-- bonus was recorded (AUDIT-045). New accounts get this row from the code
-- (src/services/coinService.js signupBonusTransaction).
--
-- Measured 2027-01-02 (read-only): for most accounts users.coins was exactly
-- 100 more than the sum of coin_transactions, i.e. the starting balance had
-- no ledger row. Two accounts differed by far more (about 97,650 and 996,150
-- coins): grants made directly in the database. This file does NOT touch
-- those: the owner decides whether they were intended (then add a ledger row
-- of type ADMIN_GRANT) or not (then correct the balance).
--
-- DATA CHANGE on production. NOT applied by any code path. Owner action:
--   1. Back up first (Neon branch or pg_dump of coin_transactions).
--   2. psql "$OWNER_DATABASE_URL" -f prisma/sql/2027-01-02_signup_bonus_backfill.sql
-- Idempotent: accounts that already have a SIGNUP_BONUS row are skipped.
--
-- Rollback: DELETE FROM coin_transactions WHERE type = 'SIGNUP_BONUS' AND "referenceId" = 'backfill-2027-01-02';
-- (balances are not changed by this file, so nothing else needs undoing).

\set ON_ERROR_STOP on

BEGIN;

INSERT INTO coin_transactions (id, "userId", amount, type, "referenceId", "istDate", "balanceAfter", "createdAt")
SELECT gen_random_uuid()::text, u.id, 100, 'SIGNUP_BONUS', 'backfill-2027-01-02',
       to_char(u."createdAt" + interval '330 minutes', 'YYYY-MM-DD'), 100, u."createdAt"
FROM users u
WHERE NOT EXISTS (
  SELECT 1 FROM coin_transactions t WHERE t."userId" = u.id AND t.type = 'SIGNUP_BONUS'
);

-- Accounts whose balance still does not match the ledger after this (expected:
-- only the manual grants above). Read the result before COMMIT.
SELECT u.id, u.coins, COALESCE(SUM(t.amount), 0) AS ledger, u.coins - COALESCE(SUM(t.amount), 0) AS difference
FROM users u LEFT JOIN coin_transactions t ON t."userId" = u.id
GROUP BY u.id, u.coins
HAVING u.coins <> COALESCE(SUM(t.amount), 0);

COMMIT;
