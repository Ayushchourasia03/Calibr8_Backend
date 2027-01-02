-- prisma/sql/2027-01-02_runtime_role_timeouts.sql
--
-- Server-side time limits for the API's database role (AUDIT-011).
--
-- Measured 2027-01-02 (read-only): statement_timeout = 0 (no limit) for the
-- role the API uses today. One slow or stuck query can therefore hold a pooled
-- connection indefinitely and make every other request wait. Limits sent by
-- the client are ignored by Neon's connection pooler, so they are set on the
-- role; every new server connection of that role then starts with them.
--
-- NOT applied by any code path. Owner action, as the database owner:
--   1. On a Neon branch first:   psql "$OWNER_DATABASE_URL" -f prisma/sql/2027-01-02_runtime_role_timeouts.sql
--      then run the test suite with DATABASE_URL pointing at that branch.
--   2. Then the same on production. Takes effect for new connections
--      (restart the API to renew its pool).
--
-- The values fit the API: its longest statements are the user-data save
-- (transaction timeout 15 s in the code) and the leaderboard page. Scripts and
-- migrations run as the owner role and are not affected.
--
-- Rollback (lossless, no data involved):
--   ALTER ROLE calibr8_app RESET statement_timeout;
--   ALTER ROLE calibr8_app RESET lock_timeout;
--   ALTER ROLE calibr8_app RESET idle_in_transaction_session_timeout;

\set ON_ERROR_STOP on

-- The least-privilege role from least_privilege_runtime_role.sql (AUDIT-010).
-- Until the API uses that role, replace calibr8_app by the role in its
-- DATABASE_URL (the owner role: then scripts run as it are limited too).
ALTER ROLE calibr8_app SET statement_timeout = '30s';
ALTER ROLE calibr8_app SET lock_timeout = '10s';
ALTER ROLE calibr8_app SET idle_in_transaction_session_timeout = '60s';

-- Check (as calibr8_app, on a new connection):
--   SHOW statement_timeout;   -- 30s
