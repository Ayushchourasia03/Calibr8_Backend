# AGENTS.md: Calibr8 Backend

Repository knowledge for AI coding agents. Read this first, then open only the files a task needs. Verified against commit `ad2ef33` (2026-12-02), which includes the 2026-11-27 security remediation (rounds 1 and 2) and Continue with Google / GitHub sign-in. If the code disagrees with this file, the code wins. Fix this file when that happens.

---

## 1. Project overview

Calibr8 is a coding-practice platform. Its features:
- DSA problems with judged Run and Submit;
- tiered verdicts;
- score, rating and tier;
- coins and a daily login reward;
- a daily problem with streaks;
- a theme store paid with coins;
- leaderboards;
- CS study material with MCQs;
- sign-in and sign-up with Google or GitHub ("Continue with Google / GitHub");
- GitHub account linking.

| Concern | Technology |
|---|---|
| Runtime | Node.js 22, ES modules (`"type": "module"`), npm |
| HTTP | Express 5 (`req.body` is `undefined` when there is no body; the query parser is "simple") |
| Database | PostgreSQL on Neon, through Prisma Client 6.16 with driver adapters (`@prisma/adapter-neon` over WebSocket when the URL contains `neon.tech`, otherwise `@prisma/adapter-pg`) |
| Auth | JWT (HS256, `jsonwebtoken`) in an HttpOnly cookie for the web app or a Bearer header for other clients (`utils/sessionCookie.js`), bcrypt (`bcryptjs`, cost 12) |
| Code execution | External **CodeBox** service (Judge0-compatible API plus `/batches`, isolate sandbox). It is the only execution engine: no code ever runs locally. |
| Other services | Google OAuth (sign-in) and GitHub OAuth (sign-in and profile linking). `lib/storage.js` (Cloudflare R2) exists but is unused. |
| Scheduling | `node-cron` (IST timezone), `worker_threads` for the static complexity analyzer |

Sibling repositories in the parent folder, each with its own git repo:
- `../codebox`: the execution service. Express API, BullMQ/Redis queue, isolate worker, Docker Compose, Caddy.
- `../frontend`: React/Vite client. It keeps the JWT in `localStorage` (`../frontend/src/services/apiConfig.js`).

**CodeBox hosting (as of 2026-11-27):** the hosted CodeBox VPS was decommissioned. CodeBox now runs in Docker Desktop on the developer machine:
- defined by `../codebox/docker-compose.local.yml`, which binds the API to `127.0.0.1:2358`;
- isolate executor; the worker container is privileged, but its Node process runs as the unprivileged `codebox` user (`WORKER_USER`).

A hosted backend cannot reach it. Judging only works while that local stack is running. If Run or Submit returns `EXECUTION_UNAVAILABLE`, check `GET http://127.0.0.1:2358/health`. nodemon does not watch `.env`, so restart the backend after editing it.

To host CodeBox again, use `docker-compose.prod.yml`. It requires `DOMAIN` (HTTPS) and refuses weak tokens.

## 2. Repository structure

```
src/
  server.js            process entry: DB connect + topic upsert, listen, timers, graceful shutdown
  app.js               Express app: request id, security headers, CORS, body parsers, morgan, routes, errorHandler
  config/db.js         PrismaClient singleton (adapter choice by URL)
  config/jwt.js        secrets (fatal if short in production), JWT_EXPIRES_IN, SESSION_MAX_AGE_DAYS
  config/limits.js     ALL security/resource tunables: readLimit(name), defaults, bounds
  config/ananyaAi.js   Environment-only Ananya AI configuration
  config/topicAliases.js learner-catalog to canonical DsaTopic slug mapping
  config/validateEnv.js startup validation (fatal for unsafe production settings, never prints secrets)
  config/mockDb.js     UNUSED (not imported anywhere)
  routers/*.router.js  one router per feature; index.router.js mounts them under /api/*
  controllers/*.js     request handlers; most business logic lives here
  services/            coinService, dailyProblemService (+cron), streakService (IST dates),
                       ananyaRecommendationService and ananyaAiAdapter (daily AI recommendations),
                       complexityAnalyzer.service (static analysis), complexityPool/Worker (worker threads),
                       passwordPool/passwordWorker (bcrypt in bounded worker threads),
                       oauthProviders (Google/GitHub URLs, profile fetch, sealed one-time codes)
  middlewares/         auth.middleware (protect, optionalAuth), rateLimit.middleware, error.middleware
  utils/               judge helpers (codeBuilder, codeboxClient, multiCaseHarness, outputComparator,
                       judgeAdmission, testcaseResults), rewards, jwt, bcrypt, tokenBlacklist,
                       validation, clientIp, problemResolver (problem + catalog caches), ApiError,
                       securityLog (redacted, flood-limited security events)
  profiling/           optional empirical complexity profiling (DB-backed job queue, CodeBox runs)
  data/                static catalogs (topics, store themes) upserted at startup or on demand;
                       interviewTopicMap.js (175 source topic names -> 48 for company interview tags)
prisma/schema.prisma   data model; prisma/migrations/ = reference SQL (see §4); prisma/seed.js
prisma/sql/            owner-run SQL (least_privilege_runtime_role.sql: API role without DDL; not applied;
                       company_questions.sql: the company interview tables, applied 2026-12-06;
                       2026-12-31_performance_indexes.sql: leaderboard + solved-count indexes, applied
                       2026-12-31 with scripts/apply-performance-indexes.js, not `prisma db execute`)
problems/problems/*.json bundled problem definitions (may differ from the DB, see §14)
study-material/        bundled study JSON (synced with scripts/upload-study.js)
scripts/               operator CLIs (uploads, seeding, daily-problem ops, benchmarks); lib/dbGuard.js
tests/                 node:test suites; helpers/dbCleanup.js; fixtures/
public/index.html      developer API console (served only in development/test or with SERVE_API_CONSOLE=true)
*.md                   API contract (APIdetails.md), execution docs (CODE_EXECUTION_SYSTEM_DOCUMENTATION.md, "code exec system.md"), this file
```

## 3. Application architecture

**Request lifecycle:**

```
server.js startup: enforceEnvironment() (config/validateEnv.js; unsafe production settings exit 1)
Client (session cookie + X-Calibr8-Client: web, or Authorization: Bearer <jwt>)
 → app.js: X-Request-Id → security headers → CORS allow-list → apiLimiter (/api, per IP)
          → express.json/urlencoded (1 MB)
          → morgan (only status ≥ 400; path only, never bodies) → [static console if enabled]
 → routers/index.router.js → /api/<feature> router
 → protect | optionalAuth (middlewares/auth.middleware.js)
 → per-route limiter(s) (middlewares/rateLimit.middleware.js)
 → controller (validation inline + utils/validation.js) → services/utils
 → Prisma (config/db.js) and/or CodeBox (utils/codeboxClient.js)
 → JSON response | next(err) → middlewares/error.middleware.js
```

**Authentication flow.** `protect` does the following:
1. Reads the `Bearer` header, or the session cookie (`requestToken` in `utils/sessionCookie.js`).
2. Calls `verifyToken`, which accepts only HS256 with `iss=calibr8` and `aud=calibr8-api`, and requires `exp` (round 2).
3. Checks the revocation list (`revoked_tokens` by `jti`, fails closed) and loads the user, in parallel.
4. Rejects the token if the user is missing or if the token's `tv` claim differs from `users.tokenVersion`.
5. Sets `req.user` (a lean select), `req.token` and `req.auth = { decoded, tokenVersion }`.

`optionalAuth` does the same, but treats any failure as anonymous.

**Judging flow** (`controllers/execution.controller.js`):
1. `runCode` and `submitSolution` validate the language and the code size (≤ 64 KB).
2. `resolveProblem(slug)` loads the problem with all testcases and templates. It is cached for 60 s.
3. `buildFinalCode(problem, userCode, lang)` (`utils/codeBuilder.js`) wraps the user's function in the template's header and footer.
4. Submit only:
   - an identical asynchronous submission that is still being judged returns the existing one (`deduplicated: true`);
   - `assertSubmissionCapacity` caps a user's PROCESSING rows across instances (database count, `429 SUBMISSION_IN_PROGRESS`).
5. A **judge session** (`openJudgeSession` in `utils/judgeAdmission.js`, one per Run or Submit) admits the job. Round 2 replaced whole-evaluation slots:
   - opening checks the user's concurrent sessions (`JUDGE_MAX_SESSIONS_PER_USER`, `429 JUDGE_USER_BUSY`) and sandbox-time budget per window (`JUDGE_USER_BUDGET_MS`, smaller for accounts younger than `JUDGE_NEW_ACCOUNT_AGE_MS`; `429 EXECUTION_BUDGET_EXHAUSTED`);
   - `session.reserve()` waits for the first slot synchronously (`503 JUDGE_BUSY` after `JUDGE_QUEUE_TIMEOUT_MS`);
   - a **slot covers one CodeBox request** (one chunk). Every CodeBox call goes through `withExecutionSlot()`, which uses the current session from AsyncLocalStorage (`runWithJudgeSession`); outside a session it uses a one-off anonymous one;
   - waiting requests are served **lightest user first**: fewest running requests, then least recent sandbox time (decaying, `JUDGE_COST_HALF_LIFE_MS`; new accounts weigh `JUDGE_NEW_ACCOUNT_COST_WEIGHT` times more), then arrival. Later slots of a session wait up to `JUDGE_CONTINUATION_TIMEOUT_MS`;
   - every CodeBox request carries `X-Codebox-Tenant` (`codeboxTenantFor`: HMAC of the user id), so CodeBox enforces its per-user cap, budget and priority across all backend instances.
6. `executeCodeBatch` picks an execution path, in this order:
   - C/C++ uses the multi-case harness (`utils/multiCaseHarness.js`), only when `isHarnessSafeUserCode` allows it;
   - otherwise CodeBox `POST /batches` (long-poll), then `DELETE /batches/:id` once read;
   - otherwise legacy `/submissions/batch`.

   Chunks are run by `runInChunks`. With `stopOnTimeout`, nothing starts after a TLE. Large tiers start with a small chunk (`JUDGE_FIRST_CHUNK_CASES`); later chunks are sized from the observed per-case cost so one request stays near `JUDGE_TARGET_CHUNK_MS`. **Costs are sandbox time: per case max(CPU, wall)** (`sandboxCostMs`), because sleeping code uses wall time, not CPU (FV-1). With `failure` (`createFailureControl`), after the first failure only `JUDGE_POST_FAILURE_CPU_BUDGET_MS` more sandbox time is spent on the tier. The whole evaluation shares one budget (`createEvaluationBudget`, `JUDGE_EVALUATION_BUDGET_MS`); when it runs out nothing else starts. **Every CodeBox batch request carries a duration cap** (`max_duration_ms`): `JUDGE_BLIND_REQUEST_MAX_MS` while the session has run nothing yet (`requestDurationCapMs`), then 2 × `JUDGE_TARGET_CHUNK_MS`. CodeBox starts no testcase after the cap and returns the rest as skipped; `runInChunks` re-runs such cases in a later request. **A tier with unexecuted cases never passes** (Time Limit Exceeded; `budgetExceeded` when the evaluation budget ran out).
7. `judgeTestcase` decides each case's verdict:
   - an oversized output (`exceedsOutputLimit`) is Output Limit Exceeded;
   - otherwise `areOutputsEqual` (`utils/outputComparator.js`, linear-time) compares the output.
   - Verdicts are computed once per case (`verdictOf`), and long loops yield to the event loop.
8. Submit evaluates three tiers by position: 35%, then 70%, then the rest. Tiers short-circuit when one fails. The one-shot all-tiers batch is used only when cases × time limit is at most `JUDGE_ONE_SHOT_MAX_COST_MS` (30 s; lowering it changes `passedCount` after a TLE for mid-size problems). It is always a blind request (cap `JUDGE_BLIND_REQUEST_MAX_MS`); a one-shot that comes back with skipped cases is re-run per tier.
9. The verdict is persisted first. Then rewards (`utils/acceptedSubmissionReward.js`) and the daily-problem completion (`services/dailyProblemService.js`) run, and the solved count is recomputed.
10. Async submits return 202 and run in the background, tracked for graceful shutdown. Clients poll `GET /api/execution/submissions/:id` (owner only). Per-case results live only in an in-memory cache (30 min, byte-bounded), with hidden cases stripped by `publicTestResults`.

## 4. Database architecture

- **Connection:** `src/config/db.js` exports one `PrismaClient`. Raw SQL is always written as a `$queryRaw` tagged template.
- **Schema:** `prisma/schema.prisma`. Partial indexes are managed in SQL and are invisible to Prisma: `coin_transactions_daily_login_unique`, `coin_transactions_daily_problem_unique`, and `submissions_accepted_solver_idx` (serves the solved count in `utils/problemSolvedCount.js`; keep its query's `"status" = 'ACCEPTED'` predicate exact, never `UPPER(status)`). The users leaderboard indexes are `(score DESC, createdAt, id)`, alone and after each regional field, matching the leaderboard's ORDER BY. **Query performance (measured 2026-12-31 at 100k users / 2M submissions):** the leaderboard reads deep pages id-first (`DEFERRED_JOIN_MIN_SKIP`); user totals are cached 30 s (`utils/userCount.js`); catalog acceptance stats are served stale-while-revalidate; `/api/users/all` reuses the catalog cache (`listCatalogRows`).
- **Migrations:** the production Neon database was built with `prisma db push`. `prisma/migrations/` is historical and reference SQL (`migrations_backup/` is older still). **Never run `prisma migrate deploy` against Neon.** To change the schema:
  1. Write additive SQL.
  2. Run a drift check: `npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script`. Prisma ignores partial indexes in this diff.
  3. Apply with `npx prisma db execute --file <sql>`, only with owner approval.
- **Waiting for the owner:** `prisma/migrations/20270102000000_submission_reviews/migration.sql` (table `submission_reviews`). Until it is applied to Neon, `codeReviewService` keeps reviews in memory, so they are lost on a restart; everything else works.
- **Applied 2027-01-01:** `prisma/migrations/20270101000000_user_data_and_password_reset/migration.sql` (tables `user_documents`, `password_reset_tokens`, `problem_reports`). In a database without it, the endpoints that need them answer 503 `FEATURE_UNAVAILABLE`.
- **Apart from that, Neon matches `schema.prisma` since 2026-12-06** (empty drift diff). The unused `attempt_sessions` / `attempt_runs` tables (planned strict-mode telemetry, never referenced by any code; 1 test row) were dropped by `prisma/sql/2026-12-06_sync_drop_unused.sql`; their row is saved in `../db-backups/attempt_tables_2026-12-06.json`. Keep changing the schema through reviewed SQL from the drift diff rather than `db push`.
- **Key tables:**
  - `users`: profile, rating, score, coins, streak, `tokenVersion`, `lastLoginISTDate`. `passwordHash` is a bcrypt hash, or the marker `!oauth-only` (`NO_PASSWORD_HASH`) for accounts created with Google / GitHub; test with `hasUsablePassword()` from `utils/bcrypt.js`.
  - `submissions`: code, status, counts; `userId` nullable, cascade on delete.
  - `problems`, `testcases` (`isVisible`; hidden cases are never sent to clients), `code_templates` (JSON header/footer/userTemplate), `examples`.
  - `user_problem_progress`: PK `(userId, problemId)`, the first-solve gate.
  - `coin_transactions`: audit log, `istDate`.
  - `daily_problems`: one row per IST day, never updated; problem FK `RESTRICT`.
  - `daily_problem_completions`: PK `(userId, dailyProblemId)`.
  - `themes`, `user_themes` (unique `(userId, themeId)`), `revoked_tokens` (also stores used one-time OAuth codes: `oauth-nonce:<uuid>` for linking, `oauth-login:<uuid>` for sign-in), `social_accounts` (provider `github` or `google`), `topics` (learner catalog), `user_topics` (references canonical `dsa_topics`; level, rating and solves), `dsa_topics`, `ai_recommendations`, `ai_call_logs`, `Study*`, `complexity_profiles` (row doubles as job record).
- **Ananya topic mapping:** `config/topicAliases.js` is the explicit mapping from learner-catalog DSA slugs to canonical `DsaTopic.slug`. Onboarding writes only canonical `dsa_topics` associations, and Ananya uses only canonical slugs. Keep its database coverage test current when either catalog changes.
  - `companies`, `interview_questions`, `company_questions`: company interview tags (community-reported). Keyed by LeetCode slug with **no foreign key to `problems`**: a question counts as hosted when a problem maps to its slug: its own slug, unless `src/data/companySlugAliases.js` maps it elsewhere or to `null` (no tags). Add an entry there for a new problem whose slug differs from LeetCode's. Loaded only by `scripts/import-company-questions.js`, which replaces all three tables in one transaction. No time-related data ("last asked") is stored, by owner decision.
- **Transactions and idempotency conventions:**
  - Interactive `prisma.$transaction(async (tx) => …)`.
  - Idempotency through unique keys: `createMany({ skipDuplicates: true })` followed by "count === 0 means already done".
  - Conditional `updateMany` claims, for example a coin decrement guarded by `coins >= price`.
  - `SELECT … FOR UPDATE` on the user row before writing an absolute rating.
  - Balance changes use atomic `{ increment }`.

## 5. API architecture

- Everything is under `/api/<group>`. Groups: `auth`, `users`, `topics`, `onboarding`, `problems`, `execution` (alias `execute`), `social`, `study`, `themes`, `rankings`, `coins`, `daily-problem`, `ananya`, `companies` (plus `GET /api/problems/:slug/companies`).
- There is no versioning.
- Health endpoints: `/health` and `/api/health` (liveness), `/health/ready` (database and CodeBox).
- `GET /` returns the endpoint list.
- The full contract is in `APIdetails.md` (checked against the code on 2026-12-06); it may lag behind later changes. Update it in the same change as an endpoint.
- **Success shape:** `{ success: true, ... }`. A few study endpoints return bare arrays or objects.
- `POST /api/ananya/daily-recommendation` is a documented exception: success is `{ status: "ok", ... }` or `{ status: "no_candidates", message }`; errors are `{ error, message }`. It uses `protect`, ignores the body, and has a 5/min per-user limiter.
- **Error shape** (`middlewares/error.middleware.js`): `{ success: false, code, message, details? }`. Throw `new ApiError(status, message, CODE, details?)` from `utils/ApiError.js` and pass errors to `next(err)`. 5xx responses carry generic messages, and Prisma errors are logged as class and code only.
- **Validation:** inline checks plus `utils/validation.js` (`requireText`, `optionalText`, `requireEmail`, `queryString`, `FIELD_LIMITS`). There is no schema library. Guard `req.body ?? {}`.
- **Rate limiting:** in-memory and per instance. Available limiters:
  - `apiLimiter` (global, every `/api` request, per IP);
  - `authLimiter` (register, login and `oauth/complete`, successful or not), `loginFailureLimiter` (failed sign-ins only, refunded through the `refund` option), `passwordResetLimiter`, `quizLimiter`, `registerLimiter` (register, and `oauth/complete` when it creates an account), `sessionLimiter`;
  - `runLimiter`, `submitLimiter`, `analyzeLimiter`, `inFlightLimiter`, `oauthCallbackLimiter`;
  - `createRateLimiter({ ..., name })` for custom ones.

  Every 429 emits a `rate_limited` security event. Client IPs come from `utils/clientIp.js` (IPv6 grouped per /64), which depends on `trust proxy` (`app.js`).
- **`apiLimiter` is identity-aware (round 2):** a request with a validly signed, unexpired session token (HMAC check only, no database) is budgeted per user (`API_USER_RATE_LIMIT_MAX`) plus a high per-IP ceiling (`API_AUTHENTICATED_IP_RATE_LIMIT_MAX`); everything else per IP (`API_RATE_LIMIT_MAX`). Submission polling has its own per-user `pollLimiter` (`POLL_RATE_LIMIT_MAX`); readiness probes have `healthLimiter`.
- **Readiness** (`utils/readiness.js`): single flight, result reused for `READINESS_CACHE_MS`; liveness `/health` has no dependencies.
- **Request logging** (`utils/logLimiter.js`): one morgan line per failed request (registered before the limiters), within `LOG_HTTP_4XX_MAX_PER_MINUTE` / `LOG_HTTP_5XX_MAX_PER_MINUTE` (checked before formatting; the rest summarized once a minute); request-derived text goes through `sanitizeLogText`. The error handler never logs 4xx itself; it sets `res.locals.errorCode` for the request line.
- **Error codes added by the remediation:** `JUDGE_USER_BUSY` (429), `SUBMISSION_IN_PROGRESS` (429), `AUTH_BUSY` (503), `INVALID_CREDENTIALS_FORMAT` (400), `TOO_MANY_TOPICS` (400), `REGISTER_RATE_LIMITED` (429); round 2: `EXECUTION_BUDGET_EXHAUSTED` (429, `details.retryAfterSeconds`), `TOO_MANY_PARAMETERS` (413). A Submit stopped by its evaluation budget is `TIME_LIMIT_EXCEEDED` with `firstFailure.budgetExceeded: true`.
- **Error codes added by Google / GitHub sign-in:** `OAUTH_CODE_INVALID` (400), `OAUTH_EMAIL_UNVERIFIED` (400), `OAUTH_EMAIL_IN_USE` (409), `OAUTH_ACCOUNT_MISMATCH` (409), `OAUTH_CONFLICT` (409), `NO_PASSWORD_SET` (400), `REAUTH_REQUIRED` (403), `LAST_SIGN_IN_METHOD` (400).

## 6. Authentication and authorization

- **Tokens:**
  - Claims: `id`, `tv` (tokenVersion), `auth_time`, `jti`, `iat`, `exp`.
  - Issued by `signSessionToken` (`utils/jwt.js`). Lifetime `JWT_EXPIRES_IN` (default 14d, sliding: the frontend renews on app open / tab visible once the token is over 1h old).
  - `/api/auth/refresh` rotates the token and carries `auth_time` forward, up to `SESSION_MAX_AGE_DAYS` (default 90).
- **Revocation:**
  - logout revokes the current `jti` (`utils/tokenBlacklist.js`);
  - logout-all and change-password increment `users.tokenVersion`;
  - account deletion cascades.
- **Login protection:**
  - `authLimiter` and `loginFailureLimiter` (per IP; a campus shares one IP, so successful sign-ins must not use up the failure limit) plus a per-(email, IP) lockout (`assertLoginAllowed`, `recordFailedLogin`; keys are a hash of the email);
  - oversized input (email over 254, password over 1024 bytes) is rejected before any work;
  - bcrypt runs in a bounded worker pool (`services/passwordPool.js`; `503 AUTH_BUSY` when saturated; after 5 worker crashes within 60 s it hashes in-thread);
  - unknown emails still cost one bcrypt compare (constant dummy hash in `utils/bcrypt.js`);
  - failed logins, lockouts, rejected tokens and session revocations are logged by `utils/securityLog.js` (no emails, passwords or tokens).
- **Authorization model:** there are no roles and no admin API. Every resource is scoped to `req.user.id`. Submission reads are owner-only and return 404 to other users. Administrative work happens only through `scripts/` with database credentials.
- **OAuth** (`services/oauthProviders.js`, shared by both flows). Both flows use one redirect URI per provider, `${BACKEND_URL}/api/social/<provider>/callback`, and a state JWT signed with `OAUTH_STATE_SECRET` (10 min) whose `purpose` (`link` or `login`) tells the callback which flow it belongs to. The callback (unauthenticated, `oauthCallbackLimiter`, each state usable once per instance) exchanges the code, fetches the profile and **never links or signs in by itself**: it redirects to the frontend with a sealed AES-256-GCM one-time code (2 min). Provider access tokens are never stored.
  - **Linking (GitHub only, `controllers/social.controller.js`):** `GET /api/social/github/link-url` binds the state to the signed-in user; the callback returns `?link_code=`; `POST /api/social/github/complete` links only for that same user (single-use nonce, also recorded in `revoked_tokens`).
  - **Sign-in / sign-up, "Continue with Google / GitHub" (`controllers/oauthLogin.controller.js`):** the frontend keeps a PKCE-style `verifier` in `sessionStorage` and sends `challenge = base64url(SHA-256(verifier))` to `POST /api/auth/oauth/:provider/start`, which returns the provider URL. The callback returns `?auth_code=` (bound to the challenge). `POST /api/auth/oauth/complete { code, verifier }` returns the same body as login (201 with `isNewUser: true` when it created the account). The verifier requirement stops login CSRF.
  - **Account matching on sign-in:** an already linked provider account signs in to its user; otherwise only a provider-**verified** email counts. No account with that email: a new account without a password (`registerLimiter` applies). An account without a password: the provider is linked to it. An account **with** a password: refused, 409 `OAUTH_EMAIL_IN_USE` (registration does not verify emails, so auto-linking would allow account pre-hijacking). No verified email: 400 `OAUTH_EMAIL_UNVERIFIED`.
  - **Accounts without a password:** password login fails like a wrong password, change-password returns 400 `NO_PASSWORD_SET`, account deletion needs a sign-in within the last 15 minutes instead of the password (403 `REAUTH_REQUIRED`), and unlinking their last sign-in provider returns 400 `LAST_SIGN_IN_METHOD`.
  - **Provider text** (names, usernames, bios, emails) is stored through `clipText` (`utils/validation.js`), which drops NUL and lone surrogates and never cuts an emoji in half: Postgres text cannot hold either, and a provider name containing one used to fail sign-up.

## 7. Environment configuration

Names only; never put values here. `.env.example` lists most of them. In the Req. column, ✔ means required and "prod" means required in production.

| Variable | Req. | Purpose |
|---|---|---|
| `DATABASE_URL` | ✔ | PostgreSQL / Neon connection string (choice of adapter) |
| `JWT_SECRET`, `OAUTH_STATE_SECRET` | ✔ prod | HMAC keys. Must differ from each other. Minimum 32 characters in production (startup throws otherwise), 24 elsewhere; outside production a missing or shorter value gets a random per-process secret. |
| `JWT_EXPIRES_IN`, `SESSION_MAX_AGE_DAYS` | – | Token lifetime (default `14d`; unparsable or over 14d is fatal in production) and absolute session cap (default 90) |
| `NODE_ENV` | ✔ prod | `production` enables HSTS, trust proxy (default 1), strict secrets and strict CodeBox TLS. `development`/`test` enable localhost CORS and the API console. |
| `PORT` / `APP_PORT` | – | Listen port (default 3000) |
| `FRONTEND_URL` | ✔ | Comma-separated CORS allow-list; also the OAuth redirect target |
| `BACKEND_URL` | prod | Public base URL, used to build the OAuth `redirect_uri` for linking and sign-in (503 `OAUTH_NOT_CONFIGURED` without it in production; `http://localhost:3000` elsewhere) |
| `EMAIL_API_KEY`, `EMAIL_FROM`, `EMAIL_API_URL` | for password reset | Email provider in Resend's request format (`services/mailer.js`). Without them `forgot-password` answers 503 `EMAIL_NOT_CONFIGURED` |
| `SESSION_COOKIE_SAMESITE` | – | `lax` (default), `strict` or `none` (site and API on unrelated domains; needs HTTPS) |
| `TRUST_PROXY` | prod | Hop count, `true`/`false`, or an Express trust string. Must match the real proxy chain. |
| `CODEBOX_URL`, `CODEBOX_TOKEN` | ✔ | Execution service URL and `X-Auth-Token` |
| `CODEBOX_ALLOW_INSECURE_HTTP` | – | Allows `http://` to loopback (any environment) and to private addresses or Docker service names (outside production only). Plain HTTP to a public host is always refused. |
| Security/resource limits (`JUDGE_*`, `PASSWORD_HASH_*`, `API_RATE_LIMIT_*`, `REGISTER_RATE_LIMIT_*`, `OAUTH_CALLBACK_RATE_LIMIT_MAX`, `REQUEST_TIMEOUT_MS`, `CODEBOX_MAX_RESPONSE_BYTES`, `COMPLEXITY_WORKER_MAX_HEAP_MB`, `SECURITY_LOG_MAX_PER_MINUTE`) | – | Defaults and bounds live in `src/config/limits.js` (documented in `.env.example`). Out-of-range values are fatal in production. |
| `CODEBOX_BATCH_EXECUTION_ENABLED`, `CODEBOX_MULTICASE_ENABLED`, `CODEBOX_MULTICASE_MAX_CASES`, `CODEBOX_MAX_CONCURRENT_BATCHES`, `CODEBOX_BATCH_WAIT_MS`, `CODEBOX_BATCH_MAX_CASES`, `CODEBOX_MAX_CPU_TIME_LIMIT`, `CODEBOX_MAX_WALL_TIME_LIMIT` | – | Execution-path tuning |
| `JUDGE_MAX_CONCURRENT`, `JUDGE_MAX_QUEUE`, `JUDGE_QUEUE_TIMEOUT_MS` | – | Judge scheduler per instance: concurrent CodeBox requests, waiting first requests, first-slot wait (4 / 40 / 30000) |
| `COMPLEXITY_WORKERS`, `COMPLEXITY_TIMEOUT_MS`, `COMPLEXITY_MAX_QUEUE` | – | Static-analyzer worker pool |
| `COMPLEXITY_PROFILING_ENABLED` (+ `_CONCURRENCY`, `_MAX_INPUT_SIZE`, `_REPETITIONS`, `_TIMEOUT_MS`, `_MAX_PENDING`, `_MAX_ATTEMPTS`, `_CPU_LIMIT_SEC`, `_WALL_LIMIT_SEC`, `_PER_RUN_LIMIT_MS`, `_STOP_ABOVE_MS`, `_MEMORY_LIMIT_MB`) | – | Background empirical profiling; off by default |
| `PROBLEM_CACHE_TTL_MS`, `PROBLEM_CACHE_MAX_BYTES`, `CATALOG_CACHE_TTL_MS`, `CATALOG_STATS_CACHE_TTL_MS`, `SUBMISSION_CACHE_MAX_BYTES` | – | In-memory cache tuning |
| `ENABLE_CRON_JOBS` | – | Set to `false` on all replicas except one |
| `AI_PROVIDER_NAME`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL`, `AI_TIMEOUT_MS`, `AI_MAX_CANDIDATES`, `AI_DAILY_CALL_LIMIT`, `APP_TIMEZONE` | – | Ananya AI config, parsed only in `config/ananyaAi.js`; keep credentials server-side |
| `SERVE_API_CONSOLE` | – | `true` serves `public/` in production too; `false` never serves it |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | for GitHub linking and sign-in | GitHub OAuth app (callback `${BACKEND_URL}/api/social/github/callback`) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | for Google sign-in | Google OAuth client (redirect URI `${BACKEND_URL}/api/social/google/callback`) |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | – | Unused R2 client (`lib/storage.js`) |
| `LEADERBOARD_REGIONAL_FIELDS` | – | Regional fields shown in other users' leaderboard rows: `all` (default), `none`, or a list (SA-L10 is a product decision) |
| Round-2 limits (`JUDGE_MAX_SESSIONS_PER_USER`, `JUDGE_CONTINUATION_TIMEOUT_MS`, `JUDGE_COST_HALF_LIFE_MS`, `JUDGE_USER_BUDGET_*`, `JUDGE_NEW_ACCOUNT_*`, `JUDGE_EVALUATION_BUDGET_MS`, `JUDGE_TARGET_CHUNK_MS`, `JUDGE_BLIND_REQUEST_MAX_MS`, `API_USER_RATE_LIMIT_MAX`, `API_AUTHENTICATED_IP_RATE_LIMIT_MAX`, `POLL_RATE_LIMIT_MAX`, `READINESS_CACHE_MS`, `HEALTH_RATE_LIMIT_MAX`, `LOG_HTTP_*_MAX_PER_MINUTE`) | – | `src/config/limits.js`, documented in `.env.example` |

## 8. Important business logic

| Workflow | Where |
|---|---|
| Register / login / refresh / logout / change password / delete account | `src/controllers/auth.controller.js` (routes in `auth.router.js`, `user.router.js`) |
| Daily login coin (+1, once per IST day) | `src/services/coinService.js` `grantDailyLoginReward` (called by register, login, OAuth sign-in, `/me`, refresh) |
| Run / submit / tiered judging / submission polling | `src/controllers/execution.controller.js` (also mounted in `problem.router.js`) |
| User code → executable source | `src/utils/codeBuilder.js` `buildFinalCode`, plus templates in the DB (`code_templates`) |
| C/C++ multi-case harness and its safety gate | `src/utils/multiCaseHarness.js` |
| Output comparison | `src/utils/outputComparator.js` (exact BigInt integers; `[x]` equals `x`; case-insensitive `true`/`false`) |
| First-solve reward (score = points × 10, Elo-style rating, tier) | `src/utils/acceptedSubmissionReward.js`; tiers in `src/utils/userHeaderStats.js` |
| Daily problem (selection, cron, completion +2 coins, streak) | `src/services/dailyProblemService.js`, `src/services/streakService.js`, `scripts/dailyProblem.js` |
| Ananya AI daily recommendation (candidate filtering, idempotency, AI-only picks with no fallback (503 on AI failure), AI-call accounting) | `src/config/ananyaAi.js`, `src/config/topicAliases.js`, `src/services/ananyaAiAdapter.js`, `src/services/ananyaRecommendationService.js`, `src/routers/ananya.router.js` |
| Theme store (buy and apply with coins) | `src/controllers/theme.controller.js`, `coinService.debitThemePurchase`, `src/data/storeThemes.js` |
| Onboarding calibration (seeds the rating only before the first solve) | `src/controllers/onboarding.controller.js` |
| Leaderboard (guests get a minimal view; signed-in users get regional fields and scopes) | `src/controllers/ranking.controller.js` |
| Problem catalog, solve status, caches | `src/utils/problemResolver.js`, `src/controllers/problem.controller.js`, `src/controllers/topic.controller.js` |
| Study material and MCQ grading (not persisted) | `src/controllers/study.controller.js`, `scripts/upload-study.js` |
| GitHub linking | `src/controllers/social.controller.js`, `src/services/oauthProviders.js` |
| Continue with Google / GitHub (sign-in, sign-up, account matching) | `src/controllers/oauthLogin.controller.js`, `src/services/oauthProviders.js`, `sessionResponse` in `src/controllers/auth.controller.js` |
| Complexity analysis (static, worker pool) / profiling (CodeBox, DB queue) | `src/services/complexity*.js` / `src/profiling/*` |

## 9. Testing

- **Framework:** built-in `node:test` with `node:assert/strict`. Files are `tests/*.test.js` plus `tests/codeboxComparison.e2e.js`.
- **`npm test` uses the real `.env` `DATABASE_URL` (the production Neon database) and `CODEBOX_URL` (currently the local Docker CodeBox), by owner decision.** Do not add test-database overrides or guards that block it. Rules for any test that writes to the database:
  - tag everything it creates with a per-run id (`RUN_TAG`, a per-run far-future `TEST_YEAR` for daily problems);
  - delete only its own rows (`tests/helpers/dbCleanup.js`);
  - never clean up by a bare prefix, a fixed id or a fixed date;
  - keep CodeBox traffic small, and do not retry on `EXECUTION_UNAVAILABLE`;
  - before a run, make sure no other test run is active.
- **Fully local runs (how the 2026-11-27 remediation was verified):**
  1. Start a throwaway Postgres: `docker run -d -p 127.0.0.1:55432:5432 -e POSTGRES_PASSWORD=… postgres:16-alpine`.
  2. Export `DATABASE_URL` pointing at it. Environment variables override `.env`, and dotenv never overwrites them.
  3. Run `npx prisma db push --skip-generate`, then apply each SQL-managed migration with `npx prisma db execute --file prisma/migrations/<name>/migration.sql --schema prisma/schema.prisma`.
  4. Run `node --test --test-concurrency=1 tests/*.test.js tests/*.e2e.js`.
  5. Optionally set `CODEBOX_URL`, `CODEBOX_TOKEN` and `CODEBOX_ALLOW_INSECURE_HTTP=true` for a loopback CodeBox.

  This changes nothing in the repository defaults.
- **Backend audit 2027-01-02:** `auditUnits` (GitHub refresh, AI cap, sign-in limits, log redaction; no database) and `auditPlatform` (saved-data limits, problem lookup, HTTP answers, shutdown, account deletion; real database, RUN_TAG-tagged, judge stubbed).
- **Remediation regression tests:**
  - `remediationJudge` (comparator, admission, judging cost; no database);
  - `remediationPlatform` (transport policy, password pool, login bounds, OAuth state, startup validation, security log; no database writes);
  - `remediationApiLimit` (global limiter);
  - `remediationPasswordPool` (password-pool circuit breaker; no database);
  - `remediationSubmissionLimits` (database writes, RUN_TAG-tagged);
  - `oauthLogin` (Continue with Google / GitHub through the app: start, callback, complete, account matching, the password-less account rules, unlinking and deletion; the provider token and profile endpoints are mocked with a `fetch` stub, the database is real and rows are RUN_TAG-tagged);
  - round 2: `remediationRound2Judge` (wall-time accounting, evaluation budget, scheduler fairness, tenant header; CodeBox mocked) and `remediationRound2Platform` (identity-aware limits, campus NAT, polling, readiness, log flood, FV-7/FV-9, leaderboard switch).
- **Real-sandbox attack tests (opt-in; never against a CodeBox other people use):** `tests/judgeDos.e2e.js` skips unless `JUDGE_DOS_E2E=1`, a loopback `CODEBOX_URL` and `JUDGE_DOS_WORKER=<worker container>` are set; `JUDGE_DOS_DISRUPT=1` with `JUDGE_DOS_REDIS` also stops Redis and kills the worker. CodeBox has its own suite, `../codebox/tests/e2e/sandbox.e2e.test.js` (`CODEBOX_E2E_URL`, `CODEBOX_E2E_TOKEN`, `CODEBOX_E2E_WORKER`, optionally `CODEBOX_E2E_DISRUPT=1` with `CODEBOX_E2E_REDIS`). Run both against a separate compose project with its own isolate `cg_root` (see `SECURITY_REMEDIATION_ROUND2.md`, a local file, §13).
- **Suites that need neither the database nor CodeBox** (verified):
  - `unitUtilities`, `complexityAnalyzer`, `streakService`, `dailyProblemSelection`, `testcaseResults`, `problemSolvedCount`, `multiCaseHarness`, `securityHardening`;
  - `judgingVerdicts` (mocks `fetch`).
  - Run them with `node --test tests/<name>.test.js`.
  - Note: `npm run test:unit` also includes `cors` and `securityAndMiddleware`, which import the app; `cors` performs a real login lookup.
- **OAuth:** `npm run test:oauth` runs `tests/oauthFeatures.test.js`, which covers every OAuth feature. Google and GitHub are faked in process; the database is the real one, with `oauth-full-<run>-` accounts deleted afterwards. It also drives the real frontend in headless Chrome or Edge on a spare port; `OAUTH_BROWSER_E2E=0` skips that part. `npm run test:oauth:live` also asks the real Google and GitHub whether the `.env` keys and redirect URI are accepted (fake code, no account). Under plain `npm test` only the API part runs.
- **Single suite:** `node --test tests/<file>.test.js`, or one of the `npm run test:<name>` shortcuts in `package.json`.
- **Ananya:** `node --test tests/ananyaDailyRecommendation.test.js` uses mocked Prisma and AI; `node --test tests/topicAliases.test.js` requires the reviewed migration to be present in the selected database and checks every learner DSA topic against a published problem. Neither suite makes real AI calls.
- **Auth schema compatibility:** `node --test tests/authTopicCompatibility.test.js` verifies sign-in topic loading across the old and canonical topic relations without a database connection.

## 10. Development commands (from `package.json`)

| Task | Command |
|---|---|
| Install (runs `prisma generate` on postinstall) | `npm install` |
| Development server (nodemon) | `npm run dev` |
| Production start | `npm start` (`node src/server.js`) |
| Tests | `npm test` (see §9), `npm run test:unit`, `npm run test:integration`, `npm run test:coverage` |
| "Lint" (syntax check only, `node --check` over `src/` and `tests/`; there is no ESLint) | `npm run lint` |
| Build (no-op) | `npm run build` |
| Prisma client | `npm run prisma:generate` |
| Schema push (**writes the `.env` database; owner approval required; prefer reviewed SQL, see §4**) | `npm run db:push` |
| Company interview tags (replaces 3 tables from `../clean/company_questions_full.csv`) | `node scripts/import-company-questions.js --dry-run`, then `--confirm=<host>` |
| Seed topics and themes (upsert) | `npm run seed` / `npm run db:seed` |
| Problems / study upload | `node scripts/upload-problem.js <path> [--update \| --testcases-only]`, `npm run problems:seed`, `npm run study:sync` |
| Daily-problem operations | `npm run daily:status`, `npm run daily:ensure`, `node scripts/dailyProblem.js prune-future [--apply]` |
| Solved-count resync | `npm run problems:sync-solved-counts` |
| Local CodeBox (Docker Desktop) | `docker compose -f ../codebox/docker-compose.local.yml up -d --build` (API on `127.0.0.1:2358`). `scripts/devStack.js` is untracked work in progress from another session; the `npm run up`/`down` scripts it mentions do not exist in `package.json`. |

Destructive scripts (`reset-and-upload`, `bulk-push`, `seedProblems --update`, `seedRanking`) refuse a remote database unless given `--confirm=<host>` (`scripts/lib/dbGuard.js`). No migration-deploy, Docker or CI pipeline exists in this repository.

## 11. Important architectural decisions

- **CodeBox is the only execution engine.** If it is unavailable, the API answers 503 `EXECUTION_UNAVAILABLE`, and judging never falls back to local execution. Its Redis keeps payloads, so keep requests small. Harness submissions are deleted after reading.
- **Verdicts are never guessed.** Only infrastructure errors fall through to the next execution path. Hidden-case data never leaves the server.
- **In-process state:** limits, caches, judge admission and OAuth nonces exist per instance. Scheduled jobs are idempotent, so several instances are safe; set `ENABLE_CRON_JOBS=false` on all but one.
- **Day boundaries use IST** (`Asia/Kolkata`, via `streakService.js`). Daily-problem rows are never updated after creation.
- **Rewards derive only from a persisted ACCEPTED verdict,** and only on the first solve.
- **The web app's session is an HttpOnly cookie.** Cookie-authenticated writes must carry `X-Calibr8-Client: web` (CSRF protection); answers that start a session go through `deliverSession`, and those that end one through `clearSession`. CORS uses an exact-origin allow-list.
- **Schema is managed with `db push` plus additive SQL** (§4).
- **Tunables are centralised** in `src/config/limits.js`. Read them with `readLimit(name)`; never parse `process.env` ad hoc for a limit. `src/config/validateEnv.js` validates them at startup.
- **Judge fairness over raw throughput:** capacity is scheduled per CodeBox request, lightest user first; every evaluation has a total sandbox-time budget; costs count wall time. Slow or sleeping code is cut off (post-failure budget, evaluation budget), and it can hold a slot only for one bounded chunk. Fast failures are still judged across the whole tier, so `passedCount` keeps its meaning.
- **CodeBox owns the sandbox boundary** (isolate: no network, per-box uid and cgroup). Its static source filter is not a security boundary; trivial run-time path building bypasses it.

## 12. Security rules (must be preserved)

- Derive ownership only from `req.user.id`. Never accept a user id, a role, or a score, coin or rating value from the client.
- Every new route that reads or writes user data uses `protect`. Every new route that runs code, or does expensive work, also needs a limiter and must stay authenticated.
- Never weaken `protect`: the user must exist, `tokenVersion` must match, revocation fails closed, and HS256/`iss`/`aud` are pinned.
- SQL goes through Prisma methods or `$queryRaw` tagged templates. Never use `$queryRawUnsafe`, and never concatenate strings into SQL.
- Never expose hidden testcases, template header/footer, `passwordHash` or `tokenVersion`. Use `publicTestResults` and the existing `select` lists.
- Reward, coin and streak writes stay inside transactions with their idempotency keys and conditional updates. Never use read-modify-write on balances.
- Never measure judging cost in CPU time alone: use `sandboxCostMs` (max of CPU and wall per case). Never hold a judge slot across more than one CodeBox request; new CodeBox calls go through `withExecutionSlot()` inside a judge session.
- Keep CPU-heavy work off the event loop. Anything that processes user-controlled text (comparator, analyzer, regexes) must be linear or run in a bounded worker. Bound every user-controlled size before using it. Program output is compared only through `judgeTestcase` (size limit first). Password hashing goes only through `utils/bcrypt.js` (worker pool).
- Never write a regex in which two quantifiers can match the same characters (`\d+\.?\d*`, `(a+)+`, `.*.*`) when it is applied to user input. Add a 64 KB adversarial timing test with it.
- CodeBox calls go only through `utils/codeboxClient.js`, which enforces TLS or loopback and bounded responses. Never set `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- In `../codebox`, root-owned code must never follow paths that sandboxed code can influence. Use `readBoxFile` / `writeBoxFile` / `assertNoLinks` (`src/executor/IsolateExecutor.js`). Authenticate before parsing bodies or spending rate-limit budget (`src/api/server.js`).
- Security events go through `utils/securityLog.js`, which drops credential-like fields. Never log emails, passwords, tokens, code or testcase input.
- Validate input at the server boundary. Do not relax validation to make a test pass.
- Never log request bodies, code, tokens or Prisma error messages (log `errorLabel(err)` from `utils/errorLabel.js`, never `err.message` of an unknown error). Never print or commit secrets, and do not add values to `.env.example`.
- Do not run destructive scripts, `db:push`, or raw SQL against the `.env` database without explicit owner approval. Do not commit `SECURITY_AUDIT.md` or other audit material to a public repository.

## 13. Important files reference

| Task | Files to inspect |
|---|---|
| Add an API endpoint | `src/routers/<feature>.router.js`, `src/routers/index.router.js`, `src/controllers/<feature>.controller.js`, `src/middlewares/*`, `src/utils/validation.js`, `APIdetails.md` |
| Modify authentication / sessions | `src/controllers/auth.controller.js`, `src/controllers/oauthLogin.controller.js`, `src/services/oauthProviders.js`, `src/middlewares/auth.middleware.js`, `src/utils/jwt.js`, `src/config/jwt.js`, `src/utils/tokenBlacklist.js`, `src/utils/bcrypt.js`, `src/middlewares/rateLimit.middleware.js` |
| Modify authorization | Ownership checks inside controllers (no central RBAC); `protect` / `optionalAuth` in routers |
| Change the database schema | `prisma/schema.prisma`, additive SQL (see §4), `prisma/migrations/` (reference), `tests/helpers/dbCleanup.js` |
| Judging / execution | `src/controllers/execution.controller.js` (`judgeTestcase`, `runInChunks`, `createFailureControl`, `assertSubmissionCapacity`), `src/utils/codeBuilder.js`, `src/utils/codeboxClient.js`, `src/utils/multiCaseHarness.js`, `src/utils/outputComparator.js`, `src/utils/judgeAdmission.js`, `CODE_EXECUTION_SYSTEM_DOCUMENTATION.md`, `../codebox/src/` |
| Limits / configuration validation | `src/config/limits.js`, `src/config/validateEnv.js`, `.env.example` |
| CodeBox security (auth, budgets, sandbox files) | `../codebox/src/api/server.js`, `../codebox/src/api/middleware/{auth,rateLimit,errorHandler}.js`, `../codebox/src/executor/IsolateExecutor.js`, `../codebox/docker/worker/{Dockerfile,entrypoint.sh}`, `../codebox/docker-compose.*.yml`, `../codebox/Caddyfile`, `../codebox/tests/security.test.js` |
| Rewards / coins / daily problem | `src/utils/acceptedSubmissionReward.js`, `src/services/coinService.js`, `src/services/dailyProblemService.js`, `src/services/streakService.js`, `APIdetails.md` §20 |
| AI review of a submission (approach score, strict AI-code check, held verified mark) | `src/services/codeReviewService.js`, `src/controllers/codeReview.controller.js`, `src/routers/execution.router.js`, `tests/codeReview.test.js`, `APIdetails.md` §28 |
| Ananya AI / topic canonicalization | `src/config/ananyaAi.js`, `src/config/topicAliases.js`, `src/services/ananyaAiAdapter.js`, `src/services/ananyaRecommendationService.js`, `src/routers/ananya.router.js`, `tests/ananyaDailyRecommendation.test.js`, `tests/topicAliases.test.js`, `APIdetails.md` §27 |
| Problems / catalog / uploads | `src/utils/problemResolver.js`, `src/controllers/problem.controller.js`, `scripts/upload-problem.js`, `problems/problems/*.json` |
| Company interview tags | `src/controllers/company.controller.js`, `src/services/companyTags.js` (marks and the `company` filter of the problem list, `tests/companyTags.test.js`), `src/routers/company.router.js`, `src/data/interviewTopicMap.js`, `src/data/companySlugAliases.js`, `scripts/import-company-questions.js`, `prisma/sql/company_questions.sql`, `APIdetails.md` §26 |
| Add tests | `tests/*.test.js` (follow `RUN_TAG` tagging), `tests/helpers/dbCleanup.js`, `package.json` scripts |
| Configuration / startup / shutdown | `src/server.js`, `src/app.js`, `src/config/*`, `.env.example` |
| Security posture / open issues | §14 below. The assessment files `SECURITY_AUDIT.md` (Appendices B and C: status per finding), `SECURITY_REMEDIATION.md`, `FINAL_SECURITY_VERIFICATION.md` and `SECURITY_REMEDIATION_ROUND2.md` are git-ignored and were **not in the working tree** on 2026-12-02: ask the owner for them. `BACKEND_PRODUCTION_AUDIT.md` (previous audit) was removed from the repository in `eafb94f` but remains in git history. |

## 14. Known issues and technical debt

The full status of every finding is in `SECURITY_AUDIT.md` Appendices B and C and `SECURITY_REMEDIATION_ROUND2.md` §10 (local files, see §13). After the 2026-11-27 remediation (rounds 1 and 2, now committed), what remains is:
- **Owner actions:**
  - rotate the credentials kept in `.env` notes (SA-H6);
  - check hosted environments for the released CodeBox IP (SA-H3);
  - all three GitHub repositories are **public**; the previous audit is still in the backend's git history (SA-M7);
  - set `NODE_ENV`/`TRUST_PROXY`/`JWT_EXPIRES_IN=14d` on the host (SA-M3, SA-L3);
  - apply `prisma/sql/least_privilege_runtime_role.sql` and confirm PITR (SA-M5).
- **Residual design risks:**
  - many free accounts each still get a bounded share of judge capacity (SA-M4: email verification or CAPTCHA is a product decision);
  - a slow but correct submission costs at most `JUDGE_EVALUATION_BUDGET_MS` of sandbox time, then is judged Time Limit Exceeded;
  - rate limits, OAuth nonces and the backend scheduler are per instance; the per-user cap, budget and priority are cross-instance only inside CodeBox (SA-I7);
  - tokens are in frontend `localStorage` (SA-L3).
- **CodeBox:** no production host. Re-host only with `docker-compose.prod.yml` (TLS, firewall, new token), size it for the expected load, and set `JUDGE_MAX_CONCURRENT` to match. The local stack's default token is public: set `CODEBOX_LOCAL_TOKEN` (and the backend's `CODEBOX_TOKEN`) to a private value.
- **Dependencies:** the Prisma CLI chain needs a major upgrade (with the 6.16/7.10 alignment) on staging.
- **Debt:**
  - `src/config/mockDb.js` and `lib/storage.js` are unused;
  - `@prisma/client` 6.16 is paired with adapters 7.10;
  - `problems/problems/*.json` is not an exact mirror of the DB (use `upload-problem.js --testcases-only` when only testcases change, and compare field by field before `--update`);
  - company interview tags have no automated tests yet;
  - `daily_problems` history contains inconsistencies from earlier test runs, plus pre-seeded future rows. Do not "repair" production rows without owner approval.

## 15. Instructions for future AI agents

- Read AGENTS.md before beginning any repository-related task.
- Do not scan the entire repository by default.
- Use the file references in this document to locate relevant implementation files.
- Inspect only the files necessary for the requested task.
- Follow the actual architecture and existing coding conventions.
- Before modifying anything, understand its dependencies and side effects.
- Do not assume that documentation is more accurate than the implementation.
- If the task involves an undocumented area, inspect the relevant source files and update AGENTS.md with verified knowledge.
- Update AGENTS.md whenever meaningful architectural changes are made.
- Never store secrets or sensitive user information in AGENTS.md.
- Do not repeatedly reread unrelated files.
- Do not blindly trust outdated documentation.
