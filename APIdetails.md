# Calibr8 Backend — API Reference

> **Source of truth is the code in `src/`.** This document was rebuilt from the code on 2026-11-22 and last checked against it on 2026-12-06 (security rounds 1 and 2, Continue with Google / GitHub, company interview tags). If the code and this document disagree, the code wins. Please update this file in the same PR that changes an endpoint.
>
> Companion document: **[code exec system.md](code%20exec%20system.md)** explains in depth how Run / Submit execute code (CodeBox requests, harness, tiers, verdicts).

---

## Contents

1. [Quick endpoint index](#1-quick-endpoint-index)
2. [Server, stack and global request pipeline](#2-server-stack-and-global-request-pipeline)
3. [Authentication](#3-authentication)
4. [Response and error conventions](#4-response-and-error-conventions)
5. [Rate limiting and execution concurrency](#5-rate-limiting-and-execution-concurrency)
6. [Shared object shapes (TypeScript)](#6-shared-object-shapes-typescript)
7. [System and health](#7-system-and-health)
8. [Auth — `/api/auth`](#8-auth--apiauth)
9. [Users and profile — `/api/users`](#9-users-and-profile--apiusers)
10. [Topics — `/api/topics`](#10-topics--apitopics)
11. [Onboarding and calibration — `/api/onboarding`](#11-onboarding-and-calibration--apionboarding)
12. [Problems — `/api/problems`](#12-problems--apiproblems)
13. [Code execution — `/api/execution` (alias `/api/execute`)](#13-code-execution--apiexecution-alias-apiexecute)
14. [Daily problem — `/api/daily-problem`](#14-daily-problem--apidaily-problem)
15. [Coins — `/api/coins`](#15-coins--apicoins)
16. [Theme store — `/api/themes`](#16-theme-store--apithemes)
17. [Rankings — `/api/rankings`](#17-rankings--apirankings)
18. [Study material — `/api/study`](#18-study-material--apistudy)
19. [Social / GitHub OAuth — `/api/social`](#19-social--github-oauth--apisocial)
20. [Gamification rules (points, score, rating, tiers, coins, streaks)](#20-gamification-rules)
21. [Data model reference](#21-data-model-reference)
22. [Background jobs and startup behaviour](#22-background-jobs-and-startup-behaviour)
23. [Environment variables](#23-environment-variables)
24. [Caching and multi-instance behaviour](#24-caching-and-multi-instance-behaviour)
25. [Known quirks and gotchas](#25-known-quirks-and-gotchas)
26. [Company interview tags — `/api/companies`](#26-company-interview-tags--apicompanies)
27. [Ananya AI — `/api/ananya`](#27-ananya-ai--apiananya)
28. [AI review of a submission](#28-ai-review-of-a-submission)

---

## 1. Quick endpoint index

**Auth legend**

- **Public**: no token needed.
- **Optional**: a valid token is used when present. A missing, invalid, expired or revoked token silently makes the request anonymous.
- **Protected**: requires a valid, non-revoked `Authorization: Bearer <token>` for a user that still exists.
- **Owner**: Protected, and the resource must belong to the caller. Otherwise the response is 404.

**Limit legend**: `auth` = 600 sign-in requests and 100 **failed** sign-ins per 15 min per IP (IPv6: per /64), plus 10 failed logins per 15 min per account and IP · `reset` = 30 per 15 min per IP · `register` = 30 new accounts per hour per IP · `session` = 20 per 15 min per user · `run` = 10 per min · `submit` = 6 per min · `quiz` = 6 per min · `analyze` = 20 per min · `poll` = 240 per min per user · `health` = 120 per min per IP · `oauth-cb` = 20 per 15 min per IP · `2⇉` = at most 2 execution jobs in flight per user, and every run/submit also goes through the backend-wide judge scheduler (see [§5](#5-rate-limiting-and-execution-concurrency)). Every `/api` request also counts against the global API limit (§5). `auth`, `reset`, `register`, `poll`, `health` and `oauth-cb` are configurable (defaults shown); the others are fixed in code.

| Method | Path | Auth | Limits | Purpose |
|---|---|---|---|---|
| GET | `/` | Public | – | HTML landing page or JSON service info (content-negotiated) |
| GET | `/health`, `/api/health` | Public | – | Liveness check JSON |
| GET | `/health/ready`, `/api/health/ready` | Public | health | Readiness: database (and CodeBox) reachable; 503 when degraded ([§7](#7-system-and-health)) |
| GET | `/ping`, `/api/ping` | Public | – | Plain-text `pong` |
| POST | `/api/auth/register` | Public | auth, register | Create account, returns token |
| POST | `/api/auth/login` | Public | auth | Log in, returns token |
| POST | `/api/auth/oauth/:provider/start` | Public | – | Continue with Google / GitHub: returns the provider sign-in URL ([§8.10](#810-continue-with-google--github)) |
| POST | `/api/auth/oauth/complete` | Public | auth (+ register when it creates an account) | Continue with Google / GitHub: signs in or creates the account, returns token |
| POST | `/api/auth/logout` | Protected | – | Revoke current token |
| POST | `/api/auth/logout-all` | Protected | session | End every session of the account (all devices) |
| POST | `/api/auth/refresh` | Protected | session | New token, old one revoked; at most `SESSION_MAX_AGE_DAYS` (90) after login |
| GET | `/api/auth/me`, `/api/auth/verify` | Protected | – | Current user + header stats (+ daily login coin) |
| POST | `/api/auth/change-password` | Protected | session | Change password; ends all other sessions, returns a new `token` |
| POST | `/api/auth/forgot-password` | Public | reset | Email a one-time reset link ([§8.11](#811-password-reset)) |
| POST | `/api/auth/reset-password` | Public | reset | Set a new password with the link; ends every session |
| DELETE | `/api/users/me` | Protected | session | Delete the account (`{ password, confirm: "DELETE" }`; accounts without a password: `{ confirm }` within 15 min of signing in) |
| GET | `/api/users/me` (alias `GET /api/users`) | Protected | – | Profile |
| GET | `/api/users/me/overview` | Protected | – | Profile + submission activity heatmap |
| GET | `/api/users/me/activity` | Protected | – | Submission activity heatmap only |
| GET | `/api/users/me/data` | Protected | 60/min | Saved notes, drafts and progress since a cursor ([§9.9](#99-saved-notes-drafts-and-progress)) |
| PUT | `/api/users/me/data` | Protected | 60/min | Save up to 50 items |
| GET | `/api/users/me/export` | Protected | 5/h | Download everything stored about the account |
| PUT | `/api/users/me` (alias `PUT /api/users`) | Protected | – | Update name |
| PATCH | `/api/users/me` | Protected | – | Update name + academic fields |
| PATCH | `/api/users/me/language` (alias `PATCH /api/users/language`) | Protected | – | Preferred language |
| PATCH | `/api/users/me/academic` (alias `PATCH /api/users/academic`) | Protected | – | Academic fields |
| GET | `/api/users/all` | Protected | – | All problems with solve status + solved % |
| GET | `/api/topics` | Public | – | Calibration topics (`?category=dsa\|core`) |
| GET | `/api/topics/dsa` | Public | – | DSA calibration topics |
| GET | `/api/topics/categories` | Public | – | DSA problem categories with counts |
| GET | `/api/topics/dsa/categories` | **Protected** | – | Same as above |
| GET | `/api/topics/dsa/:slug/problems` | Public | – | Problems in one DSA category |
| GET | `/api/topics/:identifier` | Protected | – | One calibration topic by id or slug |
| POST | `/api/onboarding` (alias `PUT /api/onboarding/levels`) | Protected | – | Save calibration, compute rating |
| GET | `/api/onboarding/status` | Protected | – | Calibration status |
| PATCH | `/api/onboarding/language` | Protected | – | Preferred language |
| GET | `/api/problems` | Optional | – | Problem catalogue with filters |
| GET | `/api/problems/:slug` | Public | – | Problem detail, visible testcases, starter code |
| GET | `/api/problems/:slug/starter` (alias `/template`) | Public | – | Starter template(s) |
| GET | `/api/problems/:slug/hints` | Public | – | Nudge, idea and approach for the problem's pattern |
| POST | `/api/problems/:slug/report` | Protected | 10/h | Report a mistake in a problem |
| GET | `/api/problems/:slug/companies` | Public | – | Companies whose interviews reported this problem ([§26](#26-company-interview-tags--apicompanies)) |
| GET | `/api/companies` | Public | – | Companies with problem counts ([§26](#26-company-interview-tags--apicompanies)) |
| GET | `/api/companies/:slug/problems` | Public | – | A company's problems, with topic, difficulty and recency filters ([§26](#26-company-interview-tags--apicompanies)) |
| POST | `/api/problems/:slug/run` | Protected | run, 2⇉ | Run visible testcases |
| POST | `/api/problems/:slug/submit` | Protected | submit, 2⇉ | Submit (async 202 by default) |
| GET | `/api/execution/languages` | Public | – | Supported languages |
| POST | `/api/execution/run` (alias `/runs`) | Protected | run, 2⇉ | Run visible testcases / custom stdin |
| POST | `/api/execution/submit` | Protected | submit, 2⇉ | Submit, **synchronous** 200 |
| POST | `/api/execution/submissions` | Protected | submit, 2⇉ | Submit, **asynchronous** 202 |
| GET | `/api/execution/submissions` | Protected | poll | The caller's finished submissions |
| GET | `/api/execution/submissions/:id` | Owner | poll | Poll a submission |
| GET | `/api/execution/submissions/:id/complexity` | Owner | poll | Empirical complexity profile |
| GET | `/api/execution/submissions/:id/review` | Owner | poll | The AI review, or `null` (§28) |
| POST | `/api/execution/submissions/:id/review` | Owner | 6/min per user | Explain the approach and get it reviewed (§28) |
| POST | `/api/execution/analyze-complexity` | Protected | analyze | Static complexity analysis of code (≤ 64 KB, worker thread, 2 s budget) |
| GET | `/api/daily-problem` | Optional | – | Today's daily problem + user status |
| GET | `/api/daily-problem/history` | Optional | – | Past daily problems (up to today) |
| POST | `/api/ananya/daily-recommendation` | Protected | 5/min per user | One personalized problem per IST day; AI response is cached |
| GET | `/api/coins/balance` | Protected | – | Coins and streak |
| GET | `/api/coins/history` | Protected | – | Coin transaction log |
| GET | `/api/themes` | Protected | – | Theme catalogue with ownership |
| GET | `/api/themes/me` | Protected | – | Active and owned themes |
| POST | `/api/themes/:slug/buy` | Protected | session | Buy a theme (also applies it) |
| PUT | `/api/themes/apply` | Protected | session | Apply an owned theme |
| GET | `/api/rankings` | Optional | 60/min | Leaderboard; regional fields and scopes need a token |
| GET | `/api/study/subjects` | Public | – | Study subjects |
| GET | `/api/study/subjects/:subjectSlug` (alias `/chapters`) | Public | – | Subject with chapters |
| GET | `/api/study/chapters/:chapterId/topics` | Public | – | Topics of a chapter |
| GET | `/api/study/topics/:topicSlug` | Public | – | Topic content + MCQs |
| POST | `/api/study/topics/:topicSlug/submit` | Protected | submit | Grade MCQ answers |
| GET | `/api/social/:provider/link-url` | Protected | session | GitHub OAuth authorize URL |
| GET | `/api/social/:provider/callback` | Public | oauth-cb | OAuth redirect target (browser) for linking and sign-in; redirects with a one-time `link_code` or `auth_code` |
| POST | `/api/social/:provider/complete` | Protected | session | Link the provider using the `link_code` (must be the user who started) |
| DELETE | `/api/social/:provider` | Protected | session | Unlink provider |

Every route in the execution router is mounted twice, so **every `/api/execution/...` path also works as `/api/execute/...`** (for example `/api/execute/run` and `/api/execute/submissions/:id`).

---

## 2. Server, stack and global request pipeline

### 2.1 Stack

| Concern | Implementation |
|---|---|
| Runtime | Node.js, ES modules (`"type": "module"`) |
| HTTP | Express 5 ([src/app.js](src/app.js), [src/server.js](src/server.js)) |
| Database | PostgreSQL via Prisma 6 ([prisma/schema.prisma](prisma/schema.prisma)). [src/config/db.js](src/config/db.js) uses the Neon serverless adapter when `DATABASE_URL` contains `neon.tech`, otherwise the `pg` adapter. |
| Auth | JWT (`jsonwebtoken`), bcrypt (`bcryptjs`, cost 12, run in a bounded worker-thread pool: [src/services/passwordPool.js](src/services/passwordPool.js)); OAuth sign-in with Google and GitHub ([§8.10](#810-continue-with-google--github)) |
| Scheduling | `node-cron` (daily-problem assignment hourly, streak decay 00:05 Asia/Kolkata; off when `ENABLE_CRON_JOBS=false`) |
| Code execution | External CodeBox service (Judge0-compatible API plus `/batches`). See [code exec system.md](code%20exec%20system.md). |
| Pattern | `routers/*.router.js` → middlewares → `controllers/*.controller.js` → `services/` and `utils/` → Prisma |

The server listens on `0.0.0.0:${PORT}` (default **3000**).

### 2.2 Router mounting ([src/routers/index.router.js](src/routers/index.router.js))

| Mount path | Router file |
|---|---|
| `/api/auth` | [auth.router.js](src/routers/auth.router.js) |
| `/api/users` | [user.router.js](src/routers/user.router.js) |
| `/api/topics` | [topic.router.js](src/routers/topic.router.js) |
| `/api/onboarding` | [onboarding.router.js](src/routers/onboarding.router.js) |
| `/api/problems` | [problem.router.js](src/routers/problem.router.js) |
| `/api/social` | [social.router.js](src/routers/social.router.js) |
| `/api/study` | [study.router.js](src/routers/study.router.js) |
| `/api/themes` | [theme.router.js](src/routers/theme.router.js) |
| `/api/rankings` | [ranking.router.js](src/routers/ranking.router.js) |
| `/api/execution` **and** `/api/execute` | [execution.router.js](src/routers/execution.router.js) |
| `/api/coins` | [coin.router.js](src/routers/coin.router.js) |
| `/api/daily-problem` | [dailyProblem.router.js](src/routers/dailyProblem.router.js) |
| `/api/ananya` | [ananya.router.js](src/routers/ananya.router.js) |

### 2.3 Global pipeline (order matters, from [src/app.js](src/app.js))

1. **`trust proxy`**: from `TRUST_PROXY` (a hop count, `true`/`false`, or an Express trust string). The default is `1` in production and off elsewhere. This decides `req.ip`, which keys the IP-based rate limits. It must equal the number of proxies in front of the app; `TRUST_PROXY=true` is refused at startup in production.
2. **Request id**: every response carries `X-Request-Id` (a valid incoming one is reused). Error logs include it.
3. **Logging**: `morgan` logs `:method :path :status :response-time ms :code :id` **only for responses with status ≥ 400**, within a per-minute budget per status class (`LOG_HTTP_4XX_MAX_PER_MINUTE`, `LOG_HTTP_5XX_MAX_PER_MINUTE`; the rest is summarised once a minute). `:code` is the error code set by the error handler. Request bodies (submitted code) are never logged.
4. **Security headers** on every response (`X-Powered-By` is disabled):
   - `Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
   - `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy: same-origin`
   - `Referrer-Policy: strict-origin-when-cross-origin`
   - While the API console is served (step 7), `frame-ancestors 'self'` replaces `'none'` and `X-Frame-Options` is not sent.
   - In production: `Strict-Transport-Security: max-age=31536000; includeSubDomains`
5. **CORS** (`cors` package, `credentials: true`, exposed headers `X-Request-Id` and `Retry-After`):
   - Allowed origins are every comma-separated entry of `FRONTEND_URL`, each normalised to its origin. When `NODE_ENV` is `development` or `test`, `http://localhost:5173` and `http://127.0.0.1:5173` are also allowed.
   - Requests without an `Origin` header (curl, server-to-server) are allowed.
   - A disallowed origin gets no CORS headers, so the browser blocks the response. The server still runs the handler.
6. **Global API limit** on every `/api` request, before body parsing (`apiLimiter`, [§5](#5-rate-limiting-and-execution-concurrency)).
7. **Body parsing**: `express.json({ limit: "1mb" })` and `express.urlencoded({ extended: false, limit: "1mb" })`.
8. **Static files**: the API console in `public/` is served (with `index: false`) when `NODE_ENV` is `development` or `test` (unless `SERVE_API_CONSOLE=false`), or in any environment when `SERVE_API_CONSOLE=true`.
9. **Routers** (above).
10. **Error handler**: [src/middlewares/error.middleware.js](src/middlewares/error.middleware.js) (see [§4](#4-response-and-error-conventions)).
11. **Unknown routes** answer **404** `NOT_FOUND` in the JSON error shape, with the message `Cannot <METHOD> this address.` (an HTML page before 2027-01-02; the web app matches the `Cannot <METHOD> ` prefix, so keep it).
12. **Caching**: `/api` answers carry `Cache-Control: private, no-cache` and an ETag, unless a route sets `no-store`. CORS preflight answers may be reused for 10 minutes.
13. **NUL characters** (`%00`, `\u0000`) in an identifier, query or body field that reaches the database give 400 `BAD_REQUEST`; in a problem identifier, 404.

---

## 3. Authentication

### 3.1 Tokens

| Property | Value |
|---|---|
| Transport | **Web app** (sends `X-Calibr8-Client: web`): HttpOnly cookie `calibr8_session` (`Path=/api`, `SameSite=Lax`, `Secure` in production). Every answer that starts or renews a session then has `"session": "cookie"` **instead of** `token`. **Other clients**: `Authorization: Bearer <token>`, with `token` in the body; the header wins when both are sent. A web page on an unrelated domain (`Sec-Fetch-Site: cross-site`) also gets the token, unless `SESSION_COOKIE_SAMESITE=none`. |
| CSRF | A request that authenticates with the cookie and is not GET, HEAD or OPTIONS must carry `X-Calibr8-Client: web`; otherwise it is treated as signed out (401). Another site cannot send that header without a preflight, which CORS refuses. Source: [src/utils/sessionCookie.js](src/utils/sessionCookie.js). |
| Algorithm | HS256 only (pinned on sign and verify), signed with `JWT_SECRET`. Issuer `calibr8` and audience `calibr8-api` are set on sign and required on verify; a token without `exp` is rejected. |
| Payload | `{ id: <userId>, tv: <tokenVersion>, auth_time: <login time, s>, jti: <random UUID>, iat, exp, iss, aud }`. No email. |
| Lifetime | `JWT_EXPIRES_IN`, default `"14d"` (in production, an unparsable value or more than 14 days stops startup). The frontend renews on app open or tab focus once the token is over 1 hour old. A session can be refreshed for at most `SESSION_MAX_AGE_DAYS` (default 90) after login. |
| Issued by (as cookie or body) | `register`, `login`, `oauth/complete`, `refresh`, `change-password` |
| Revoked by | `logout`, `refresh` (the old token); **all** tokens of a user by `change-password`, `reset-password`, `logout-all` and account deletion (`users.tokenVersion` is incremented) |

**Secret handling** ([src/config/jwt.js](src/config/jwt.js)):

- In production `JWT_SECRET` must be at least 32 characters. If it is not, **the server refuses to start**.
- Outside production the minimum is 24 characters. A missing or shorter value is replaced by a random secret for the life of the process, so every token stops working after a restart.
- `OAUTH_STATE_SECRET` follows the same rules and **must differ from `JWT_SECRET`**. The process throws at startup if they are equal.

### 3.2 `protect` middleware ([src/middlewares/auth.middleware.js](src/middlewares/auth.middleware.js))

1. Reads `Authorization: Bearer <token>`, or the session cookie (§3.1). Without either: **401 `UNAUTHORIZED`** "No token provided. Please log in."
2. `jwt.verify` (HS256, issuer and audience pinned, `exp` required). An expired token gives **401 `TOKEN_EXPIRED`**. A malformed, badly signed, wrong-issuer/audience, `exp`-less or not-yet-valid token gives **401 `INVALID_TOKEN`**.
3. In parallel, it runs the revocation check and the user lookup.
4. A revoked token gives **401 `TOKEN_REVOKED`**. A deleted user gives **401 `UNAUTHORIZED`** "Account no longer exists. Please log in again." Accounts are never recreated from token claims.
5. A token whose `tv` claim (missing = 0) differs from the user's current `tokenVersion` gives **401 `TOKEN_REVOKED`** "Your session was ended. Please log in again."
6. It sets `req.token`, `req.auth = { decoded, tokenVersion }` and `req.user` to `{ id, email, name, difficulty, rating, score, streak, longestStreak, tier, coins, onboarded, preferredLanguage, lastLoginISTDate, createdAt, updatedAt }`.

Database errors propagate to the error handler, which returns 503 `DATABASE_UNAVAILABLE` or 500.

### 3.3 `optionalAuth` middleware

Same checks, but **never fails**. If anything is wrong (no header, bad or expired token, revoked token, unknown user, DB error), the request continues as anonymous with `req.user` undefined.

### 3.4 Revocation store ([src/utils/tokenBlacklist.js](src/utils/tokenBlacklist.js))

- Revoked tokens are stored in table `revoked_tokens`, keyed by `jti`, or by `sha256:<hash>` for legacy tokens without a `jti`, together with the token's expiry. The raw token is never stored.
- In-memory caches:
  - **revoked**: entries are kept until the token expires.
  - **confirmed not revoked**: entries live 10 seconds (at most 50,000 entries).

  A token revoked on one instance can therefore still be accepted by another instance for up to 10 s.
- A database error during the revocation lookup **fails closed** (the request errors instead of treating the token as not revoked).
- Expired rows are purged every hour (see [§22](#22-background-jobs-and-startup-behaviour)).
- If the table does not exist (Prisma `P2021`), revocation silently degrades to in-memory only.

### 3.5 Password rules (register and change-password)

Checked in this order:

| Rule | Error |
|---|---|
| A string with at least 8 characters | 400 `WEAK_PASSWORD` "Password must be at least 8 characters long." |
| At most 72 **bytes** in UTF-8 (bcrypt limit) | 400 `PASSWORD_TOO_LONG` "Password cannot exceed 72 bytes." |
| Not equal to the email (case-insensitive, trimmed) | 400 `PASSWORD_EQUALS_EMAIL` "Password must differ from the email address." |
| Not equal to the account name (case-insensitive, trimmed) | 400 `WEAK_PASSWORD` "Password cannot be identical to your account name." |
| Not one repeated character (`aaaaaaaa`), and not on the built-in list of common passwords (`12345678`, `password`, `password123`, `qwerty123`, `calibr8123`, …) | 400 `WEAK_PASSWORD` "Please choose a stronger, less predictable password." |

### 3.6 Daily-login side effect

`register`, `login`, `oauth/complete`, `refresh`, `GET /api/auth/me` and `GET /api/auth/verify` all call `grantDailyLoginReward`. It grants **+1 coin the first time per IST calendar day** (idempotent, race-safe). It never changes the streak, and it never fails the request. `refresh`, `me` and `verify` skip the database write when today's login is already recorded.

---

## 4. Response and error conventions

### 4.1 Success bodies

Most JSON success bodies contain `"success": true`. **These do not:**

| Endpoint | Body |
|---|---|
| `GET /ping`, `/api/ping` | plain text `pong` |
| `GET /health`, `/api/health` | `{ status, service, timestamp }` |
| `GET /api/topics/categories`, `/api/topics/dsa/categories` | bare JSON **array** |
| `GET /api/topics/dsa/:slug/problems` | `{ topic, count, problems }` |
| `GET /api/study/subjects`, `/chapters/:chapterId/topics` | bare JSON **array** |
| `GET /api/study/subjects/:subjectSlug`, `/topics/:topicSlug` | bare JSON **object** |
| `GET /api/social/:provider/link-url` | `{ url }` |
| `GET /api/social/:provider/callback` | HTTP **302 redirect** to `FRONTEND_URL/?link_code=…&provider=github` or `?link_error=<CODE>` |
| `GET /health/ready` | `{ status: "ready" \| "degraded", checks: { database, codebox }, judge, timestamp }` |

**Verdict endpoints (run, submit, poll) return HTTP 200 even when the user's code fails** (Wrong Answer, Compilation Error, TLE, and so on). Read the `verdict`/`status` field. Non-2xx responses mean the request itself failed.

### 4.2 Error body

```json
{
  "success": false,
  "code": "MACHINE_READABLE_CODE",
  "message": "Human readable message.",
  "details": { "optional": "extra data" }
}
```

`details` is present only on some errors, for example `{ "retryAfterSeconds": 42 }` on rate limits, `{ "required": 450, "have": 120 }` on `INSUFFICIENT_COINS`, and `{ "owned": true }` on `ALREADY_OWNED`.

### 4.3 How the error handler maps errors (in order)

| Case | Status | `code` | `message` |
|---|---|---|---|
| `ApiError` thrown by app code | `err.status` | `err.code` | `err.message` (shown even for 5xx) |
| URL-encoded body with too many parameters | 413 | `TOO_MANY_PARAMETERS` | "Request has too many parameters." |
| Body larger than 1 MB | 413 | `PAYLOAD_TOO_LARGE` | "Request body is too large." |
| Malformed JSON body | 400 | `INVALID_JSON` | "Request body is not valid JSON." |
| Prisma unique violation `P2002` | 409 | `CONFLICT` | "A record with these details already exists." |
| Prisma validation error (malformed query input) | 400 | `BAD_REQUEST` | "Invalid request parameters." |
| Prisma init error, `P1000`–`P1003`, `P1008`, `P1017`, `P2024`, or a message containing "No database host" / "connection string" / "DATABASE_URL" | 503 | `DATABASE_UNAVAILABLE` | "Database service is unavailable." |
| Anything else | `err.status`, or 400 for `ValidationError`, else 500 | `err.code` or the status default | for ≥ 500: "Internal server error."; otherwise `err.message` |

Consequences:

- Unexpected 5xx errors always use the status default code and a hidden message. They are logged server-side with the request id, within the per-minute 5xx log budget (Prisma errors by class and code only, because their messages embed query arguments). 4xx errors are not logged by the handler; the request log line carries their code.

Default codes by status ([src/utils/ApiError.js](src/utils/ApiError.js)):

| Status | Code |
|---|---|
| 400 | `BAD_REQUEST` |
| 401 | `UNAUTHORIZED` |
| 403 | `FORBIDDEN` |
| 404 | `NOT_FOUND` |
| 409 | `CONFLICT` |
| 413 | `CODE_TOO_LARGE` |
| 422 | `UNPROCESSABLE_ENTITY` |
| 429 | `RATE_LIMITED` |
| 503 | `JUDGE_UNAVAILABLE` |
| other | `INTERNAL_ERROR` |

### 4.4 Error code catalogue

| Code | Status | Raised by |
|---|---|---|
| `UNAUTHORIZED` | 401 | `protect` (no token, deleted account), study submit |
| `TOKEN_EXPIRED` / `INVALID_TOKEN` / `TOKEN_REVOKED` | 401 | `protect` (`TOKEN_REVOKED` also after password change / logout-all) |
| `SESSION_EXPIRED` | 401 | refresh more than `SESSION_MAX_AGE_DAYS` after login |
| `AUTH_RATE_LIMITED` | 429 | register, login, `oauth/complete` (shared counters per IP); forgot-password and reset-password (their own counter) |
| `REGISTER_RATE_LIMITED` | 429 | register, or an `oauth/complete` that would create an account, beyond the per-IP account-creation limit |
| `ACCOUNT_LOGIN_LOCKED` | 429 | login after 10 failed attempts for the account from the same IP within 15 min (`details.retryAfterSeconds`) |
| `INVALID_CREDENTIALS_FORMAT` | 400 | login with an email over 254 characters or a password over 1024 bytes (rejected before any lookup) |
| `AUTH_BUSY` | 503 | register / login / change-password / account deletion when the password-hashing pool is saturated (`details.retryAfterSeconds`) |
| `RATE_LIMITED` | 429 | run / submit / analyze / session / rankings / poll / health / OAuth-callback / global API / in-flight limiters |
| `JUDGE_BUSY` | 503 | run / submit when the backend-wide judge queue is full or the wait exceeds `JUDGE_QUEUE_TIMEOUT_MS` (`details.retryAfterSeconds`) |
| `JUDGE_USER_BUSY` | 429 | run / submit when the user already has `JUDGE_MAX_SESSIONS_PER_USER` (2) runs or submits being judged (`details.retryAfterSeconds`) |
| `EXECUTION_BUDGET_EXHAUSTED` | 429 | run / submit after the user used their sandbox-time budget for the current window (`details.retryAfterSeconds`) |
| `SUBMISSION_IN_PROGRESS` | 429 | submit while the user already has `JUDGE_MAX_PROCESSING_PER_USER` (2) submissions `PROCESSING` (database count, all instances) |
| `STDIN_TOO_LARGE` | 413 | custom-input run with `stdin` over 64 KB |
| `INVALID_STDIN` | 400 | custom-input run with non-string `stdin` |
| `PAYLOAD_TOO_LARGE`, `INVALID_JSON` | 413, 400 | body parser |
| `TOO_MANY_PARAMETERS` | 413 | URL-encoded body with too many parameters |
| `OAUTH_NOT_CONFIGURED` | 503 | social link-url or `oauth/:provider/start` without that provider's client id/secret, or without `BACKEND_URL` in production |
| `UNKNOWN_PROVIDER` | 404 | social link-url for a provider other than `github`; `oauth/:provider/start` for a provider other than `google` / `github` |
| `OAUTH_CODE_INVALID` | 400 | `oauth/complete`: tampered, expired or already used `auth_code`, or wrong `verifier` |
| `OAUTH_EMAIL_UNVERIFIED` | 400 | `oauth/complete`: the provider gave no verified email |
| `OAUTH_EMAIL_IN_USE` | 409 | `oauth/complete`: the verified email belongs to an account with a password |
| `OAUTH_ACCOUNT_MISMATCH` | 409 | `oauth/complete`: the matching account is already linked to a different account at this provider |
| `OAUTH_CONFLICT` | 409 | `oauth/complete`: lost a race with a concurrent sign-up for the same email or provider account |
| `LINK_CODE_INVALID` | 400 | social complete: invalid, expired or reused `link_code`, a sign-in code, or a provider mismatch |
| `LINK_ACCOUNT_MISMATCH` | 403 | social complete by a different user than the one who started the flow |
| `ALREADY_LINKED` | 409 | social complete: the GitHub account is linked to another user |
| `LAST_SIGN_IN_METHOD` | 400 | social unlink of the last sign-in provider of an account without a password |
| `NO_PASSWORD_SET` | 400 | change-password on an account without a password |
| `REAUTH_REQUIRED` | 403 | account deletion without a password more than 15 minutes after signing in |
| `CONFIRMATION_REQUIRED` | 400 | account deletion without `confirm: "DELETE"` |
| `TOO_MANY_TOPICS` | 400 | onboarding with more than 100 entries in `topicSelections`, `topicLevels` or `topicIds` |
| `INVALID_PARAMETER` | 400 | `GET /api/topics/:identifier` and `GET /api/topics/dsa/:slug/problems` with an identifier that is not 1–100 of `A–Z a–z 0–9 _ -` |
| `INVALID_SCOPE` | 400 | rankings with an unknown `scope` |
| `INVALID_ANSWERS`, `NO_ANSWERS` | 400 | study submit with a non-object answer sheet or an answer that is not a valid option index / with no answered question |
| `VALIDATION_ERROR` | 400 | register (missing fields), name/profile fields that are not strings or too long, `oauth/:provider/start` without a valid `challenge` |
| `INVALID_EMAIL` | 400 | register (also an email over 254 characters) |
| `WEAK_PASSWORD`, `PASSWORD_TOO_LONG`, `PASSWORD_EQUALS_EMAIL` | 400 | register, change-password |
| `EMAIL_ALREADY_EXISTS` | 409 | register |
| `MISSING_CREDENTIALS` | 400 | login (missing or non-string `email` / `password`) |
| `INVALID_CREDENTIALS` | 401 | login |
| `MISSING_FIELDS`, `INVALID_CURRENT_PASSWORD` | 400 | change-password |
| `CONFLICT` | 409 | any Prisma unique violation |
| `DATABASE_UNAVAILABLE` | 503 | DB down or misconfigured |
| `FEATURE_UNAVAILABLE` | 503 | A table this feature needs does not exist in this database yet |
| `EMAIL_NOT_CONFIGURED` | 503 | Password reset without `EMAIL_API_KEY` / `EMAIL_FROM` |
| `RESET_LINK_INVALID` | 400 | Reset link unknown, used or expired |
| `DATA_LIMIT_REACHED` | 409 | More than 3,000 saved items, or more than 10 MB of saved items, on one account. Deleted items do not count, and deleting always works |
| `BAD_REQUEST` | 400 | default for many validations (onboarding, profile, theme apply, …) |
| `NOT_FOUND` | 404 | problem, topic, subject, theme, template not found |
| `INVALID_STATUS` | 400 | `GET /api/problems?status=` other than `solved`/`todo` |
| `UNSUPPORTED_LANGUAGE` | 422 | run / submit / analyze-complexity |
| `MISSING_CODE` | 400 | run / submit / analyze-complexity |
| `CODE_TOO_LARGE` | 413 | run / submit (> 64 KB), body > 1 MB |
| `FUNCTION_ONLY_REQUIRED` | 400 | run / submit (code contains `main`) |
| `NO_TESTCASES` | 422 or 400 | run / submit (problem has no testcases / no visible testcases) |
| `EXECUTION_UNAVAILABLE` | 503 | CodeBox not configured, unreachable, timed out or returned errors |
| `EXECUTION_AUTH_FAILED` | 500 | CodeBox rejected `CODEBOX_TOKEN` (HTTP 401/403) |
| `SUBMISSION_STORAGE_UNAVAILABLE` | 503 | submission row or verdict could not be saved (logged-in users) |
| `SUBMISSION_NOT_FOUND` | 404 | poll / complexity of a missing or someone else's submission |
| `NO_ELIGIBLE_PROBLEMS` | 503 | daily problem when no problem has testcases |
| `ALREADY_OWNED`, `INSUFFICIENT_COINS` | 400 | theme buy (`ALREADY_OWNED` also for the default or a free theme) |
| `USER_NOT_FOUND` | 404 | theme buy |
| `FORBIDDEN` | 403 | theme apply when the theme is not owned |

---

## 5. Rate limiting and execution concurrency

Source: [src/middlewares/rateLimit.middleware.js](src/middlewares/rateLimit.middleware.js). All limiters are **in-memory, per process**.

| Limiter | Applied to | Key | Window | Max | On exceed |
|---|---|---|---|---|---|
| `apiLimiter` (global) | every `/api` request, before body parsing | requests with a validly signed, unexpired session token (signature check only, no database): `apiuser:<userId>` **and** `apiip:<ip>`; all others: `api:<ip>` | `API_RATE_LIMIT_WINDOW_MS` (60 s) | per user `API_USER_RATE_LIMIT_MAX` (900) plus a per-IP ceiling `API_AUTHENTICATED_IP_RATE_LIMIT_MAX` (30,000); unauthenticated per IP `API_RATE_LIMIT_MAX` (1,200) | 429 `RATE_LIMITED` |
| `loginFailureLimiter` | login and `oauth/complete`; only answers with a 4xx status count | `login-failure:<ip or IPv6 /64>` | 15 min | 100 (`LOGIN_FAILURE_RATE_LIMIT_MAX`) | 429 `AUTH_RATE_LIMITED` |
| `passwordResetLimiter` | forgot-password and reset-password | `password-reset:<ip or IPv6 /64>` | 15 min | 30 (`PASSWORD_RESET_RATE_LIMIT_MAX`) | 429 `AUTH_RATE_LIMITED` |
| `quizLimiter` | study MCQ submit | `quiz:<userId or ip>` | 60 s | 6 | 429 `RATE_LIMITED` |
| `authLimiter` | register, login **and** `oauth/complete` (one shared counter) | `auth:<ip or IPv6 /64>` | 15 min | 600 (`AUTH_RATE_LIMIT_MAX`) | 429 `AUTH_RATE_LIMITED` "Too many login or registration attempts. Please try again in a few minutes." |
| `registerLimiter` | register, and `oauth/complete` when it creates an account | `register:<ip>` | `REGISTER_RATE_LIMIT_WINDOW_MS` (1 h) | `REGISTER_RATE_LIMIT_MAX` (30) | 429 `REGISTER_RATE_LIMITED` "Too many accounts were created from this network. Please try again later." |
| per-account login throttle | login (failed attempts only) | hash of the normalized email **plus** the client IP | 15 min | 10 | 429 `ACCOUNT_LOGIN_LOCKED` (`details.retryAfterSeconds`) |
| `sessionLimiter` | refresh, logout-all, change-password, account deletion, theme buy and apply, social link-url, complete and unlink | `session:<userId>` | 15 min | 20 | 429 `RATE_LIMITED` |
| `runLimiter` | every run route | `run:<userId>` | 60 s | 10 | 429 `RATE_LIMITED` "Run rate limit exceeded. You can perform at most 10 runs per minute." |
| `analyzeLimiter` | `analyze-complexity` | `analyze:<userId>` | 60 s | 20 | 429 `RATE_LIMITED` |
| rankings limiter | `GET /api/rankings` | `rankings:<userId or ip>` | 60 s | 60 | 429 `RATE_LIMITED` |
| `submitLimiter` | every code submit route (one shared counter) | `submit:<userId or ip>` | 60 s | 6 | 429 `RATE_LIMITED` "Submission rate limit exceeded. You can submit at most 6 times per minute." |
| `pollLimiter` | `GET /api/execution/submissions`, `…/:id` and `…/complexity` | `poll:<userId>` | 60 s | `POLL_RATE_LIMIT_MAX` (240) | 429 `RATE_LIMITED` |
| `userDataLimiter` | `GET` and `PUT /api/users/me/data` (one shared counter) | `user-data:<userId>` | 60 s | 60 | 429 `RATE_LIMITED` |
| `exportLimiter` | `GET /api/users/me/export` | `export:<userId>` | 1 h | 5 | 429 `RATE_LIMITED` |
| `reportLimiter` | `POST /api/problems/:slug/report` | `report:<userId>` | 1 h | 10 | 429 `RATE_LIMITED` |
| `healthLimiter` | `/health/ready`, `/api/health/ready` | `health:<ip>` | 60 s | `HEALTH_RATE_LIMIT_MAX` (120) | 429 `RATE_LIMITED` |
| `oauthCallbackLimiter` | `GET /api/social/:provider/callback` | `oauth-callback:<ip>` | 15 min | `OAUTH_CALLBACK_RATE_LIMIT_MAX` (20) | 429 `RATE_LIMITED` |
| `inFlightLimiter` | every run **and** submit route (not analyze) | `user:<id>` or `ip:<ip>` | concurrent | 2 | 429 `RATE_LIMITED` "Maximum 2 code execution jobs in flight simultaneously." |

Behaviour details:

- **Fixed windows.** A window starts at the first request for a key and resets `windowMs` later. Requests that get rejected still increment the counter.
- **Headers on every rate-limited route**: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (seconds until the window resets). On a 429 the response also has a `Retry-After` header (seconds) and `details.retryAfterSeconds`. The in-flight limiter sets neither.
- **Order** on run and submit routes is auth → rate limiter → in-flight limiter. A request rejected by the in-flight limiter has already used one rate-limit unit.
- **In-flight slot lifetime**: released when the HTTP response finishes or the connection closes. Asynchronous submissions (202) **keep the slot until background judging completes**, so two queued submissions block a third run or submit from the same user.
- Every execution route requires a token, so execution limits are always per user.
- **Judge admission** ([src/utils/judgeAdmission.js](src/utils/judgeAdmission.js)). Each Run or Submit opens one judge session:
  - Opening it checks the user's concurrent sessions (`JUDGE_MAX_SESSIONS_PER_USER`, default 2; 429 `JUDGE_USER_BUSY`) and the user's sandbox-time budget on this instance (`JUDGE_USER_BUDGET_MS`, default 15 min per `JUDGE_USER_BUDGET_WINDOW_MS` of 1 h; accounts younger than `JUDGE_NEW_ACCOUNT_AGE_MS` (1 day) get `JUDGE_NEW_ACCOUNT_BUDGET_MS` (5 min); 429 `EXECUTION_BUDGET_EXHAUSTED`).
  - A slot covers **one CodeBox request** (one chunk of testcases), not a whole evaluation. At most `JUDGE_MAX_CONCURRENT` (default 4) requests run against CodeBox at once per instance. Waiting requests are served lightest user first (fewest running requests, then least recent sandbox time).
  - A session's first request waits at most `JUDGE_QUEUE_TIMEOUT_MS` (default 30 s), and at most `JUDGE_MAX_QUEUE` (default 40) first requests may wait; otherwise 503 `JUDGE_BUSY`. A user may have at most `JUDGE_MAX_QUEUED_PER_USER` (default 2) first requests waiting (429 `JUDGE_USER_BUSY`).
  - One evaluation may use at most `JUDGE_EVALUATION_BUDGET_MS` (default 120 s) of sandbox time (per case: max(CPU, wall)). Cases that never ran because the budget or CodeBox's duration cap ran out make the tier fail as Time Limit Exceeded (`firstFailure.budgetExceeded` tells which).
  - Submit also checks the user's `PROCESSING` submissions in the database (all instances): at `JUDGE_MAX_PROCESSING_PER_USER` (default 2) it answers 429 `SUBMISSION_IN_PROGRESS`.
  - Every CodeBox request carries `X-Codebox-Tenant` (an HMAC of the user id), so CodeBox also applies its own per-user cap and budget across all backend instances.
- **Byte budgets**: code ≤ 64 KB, custom `stdin` ≤ 64 KB, program output/error text kept per testcase ≤ 4 KB after comparison. Large C/C++ harness requests are deleted from CodeBox right after their results are read.
- With several backend instances, each instance has its own counters: put an edge/WAF rate limit in front of the API as well.

---

## 6. Shared object shapes (TypeScript)

```ts
type ISODate = string;   // "2026-11-22T10:15:30.123Z"
type ISTDate = string;   // "2026-11-22" (calendar day in Asia/Kolkata)
type Lang = "cpp" | "c" | "java" | "python" | "javascript";

/** Returned as `stats` by auth, theme buy and submit rewards. See utils/userHeaderStats.js */
interface UserHeaderStats {
  rating: number;        // users.rating (default 800)
  tier: string;          // COMPUTED from rating, e.g. "Pulse II" (not the stored users.tier)
  score: number;         // floor(scoreUnits / 10) = sum of problem points earned
  scoreUnits: number;    // raw users.score (points × 10)
  coins: number;         // falls back to 100 if null
  streak: number;
  longestStreak: number;
}

/** Calibration topic (table `topics`) */
interface Topic { id: string; slug: string; name: string; category: "DSA" | "CORE" | string; }

/** User's calibrated canonical DSA topic (table `user_topics`) */
interface UserTopic { id: string; userId: string; topicId: string; level: "Easy" | "Medium" | "Hard"; rating: number; solves: number; topic: DsaTopic; }
interface DsaTopic { id: string; slug: string; name: string; }

/** Linked social account (table `social_accounts`). Google accounts (from sign-in) have
 *  username, profileUrl, bio and stats null. */
interface SocialAccount {
  id: string; userId: string; provider: "github" | "google";
  providerUserId: string; username: string | null; name: string | null; email: string | null;
  avatarUrl: string | null; profileUrl: string | null; bio: string | null; headline: null;
  stats: { publicRepos: number; followers: number; following: number } | null;
  connectedAt: ISODate;
}

/** Full user row minus passwordHash and tokenVersion (returned by register, login and oauth/complete only) */
interface SafeUser {
  id: string; email: string; phone: string | null; name: string;
  difficulty: "easy" | "medium" | "hard" | null; rating: number; score: number;
  streak: number; longestStreak: number; strictPercent: number; tier: string;
  college: string | null; branch: string | null; batch: string | null;
  state: string | null; country: string | null;            // country defaults to "India"
  onboarded: boolean; preferredLanguage: Lang;              // default "cpp"
  coins: number;                                            // default 100
  activeThemeId: string | null; lastStreakDate: ISODate | null; lastLoginISTDate: ISTDate | null;
  createdAt: ISODate; updatedAt: ISODate;
  socialAccounts: SocialAccount[]; topics: UserTopic[];
}

/** Profile user returned by /api/users/me, /overview, PATCH /me */
interface ProfileUser {
  id: string; email: string; name: string; difficulty: string | null; rating: number;
  score: number; streak: number; strictPercent: number; tier: string;
  college: string | null; branch: string | null; batch: string | null;
  state: string | null; country: string | null; coins: number; onboarded: boolean;
  preferredLanguage: Lang; createdAt: ISODate; updatedAt: ISODate;
  socialAccounts: SocialAccount[]; topics: UserTopic[];
}

/** Static complexity summary attached to run/submit/poll responses */
interface ComplexitySummary {
  time:  { bestEstimate: string; confidence: "low" | "medium" | "high" | "unknown" } | null;
  space: { bestEstimate: string; confidence: "low" | "medium" | "high" | "unknown" } | null;
  summary: string | null;  // e.g. "Time: O(n), Space: O(n) auxiliary, O(1) output (O(n) total)"
}

/** Per-testcase status strings (run results, submit results, firstFailure.status) */
type CaseStatus =
  | "Accepted" | "Wrong Answer" | "Time Limit Exceeded" | "Memory Limit Exceeded"
  | "Runtime Error" | "Compilation Error" | "Output Limit Exceeded" | "Cancelled";

/** Final submission verdict (submit, poll) */
type SubmissionVerdict =
  | "ACCEPTED" | "WRONG_ANSWER" | "TIME_LIMIT_EXCEEDED" | "MEMORY_LIMIT_EXCEEDED"
  | "RUNTIME_ERROR" | "COMPILATION_ERROR"
  | "PROCESSING"   // stored while judging
  | "QUEUED"       // only in the 202 response, never stored
  | "ERROR";       // background judging crashed (async submissions only)

type TierReached = "Tier 0 (Failed)" | "Tier 1 (Brute Force)" | "Tier 2 (Better)" | "Tier 3 (Optimal)";

/** Reward for an accepted submission (null when not accepted) */
interface SolveReward {
  awarded: boolean;          // false = problem was already solved before
  points: number;            // the problem's stored points (0 when not awarded)
  scoreDelta: number;        // points × 10 (scoreUnits added)
  coinsEarned: number;       // 0, or 2 if this also completed today's daily problem
  stats: UserHeaderStats;    // stats AFTER the update
}

interface DailyProblemReward { granted: boolean; coins: 0 | 2; }
```

---

## 7. System and health

### `GET /` — Public

The response is content-negotiated with `req.accepts(["html","json"])`:

- **HTML preferred** (browsers) **and the API console is enabled** (same rule as [§2.3](#23-global-pipeline-order-matters-from-srcappjs) step 8): sends `public/index.html`.
- **Otherwise**: 200 JSON `{ service: "Calibr8 Backend API", status: "online", version: "1.2.0", architecture, features[], apiGroups{}, endpoints[] }`.

The `endpoints` list there is hard-coded and **partly out of date**. For example, it marks `/api/execution/languages` as protected and omits several routes. Use this document instead.

### `GET /health` · `GET /api/health` — Public

```json
{ "status": "ok", "service": "Calibr8 Backend", "timestamp": "2026-11-22T10:15:30.123Z" }
```

This does **not** check the database or CodeBox.

### `GET /health/ready` · `GET /api/health/ready` — Public · `healthLimiter` (120 per minute per IP)

Readiness: checks the database (`SELECT 1`, 2 s timeout) and CodeBox (`GET <CODEBOX_URL>/health`, 3 s timeout, its result reused for 30 s).

```json
{ "status": "ready", "checks": { "database": true, "codebox": true }, "checkedAt": "2026-12-02T10:15:29.900Z", "timestamp": "2026-12-02T10:15:30.123Z" }
```

- **200** `status: "ready"` when the database is reachable and CodeBox is not known to be down. `checks.codebox` is `null` when no usable `CODEBOX_URL` is configured; that still counts as ready.
- **503** `status: "degraded"` otherwise.
- One check runs at a time and its result is reused for `READINESS_CACHE_MS` (default 5 s), so `checkedAt` can be a few seconds older than `timestamp`.

### `GET /ping` · `GET /api/ping` — Public

200 with `text/html` body `pong`.

---

## 8. Auth — `/api/auth`

Controller: [src/controllers/auth.controller.js](src/controllers/auth.controller.js)

### 8.1 `POST /api/auth/register`

| | |
|---|---|
| Auth | Public |
| Middleware | `authLimiter` → `registerLimiter` |

**Body**

| Field | Type | Rules |
|---|---|---|
| `email` | string | required; trimmed and lowercased; at most 254 characters; must match `^[^\s@]+@[^\s@]+\.[^\s@]+$` |
| `password` | string | required; see [§3.5](#35-password-rules-register-and-change-password) |
| `name` | string | required; Unicode-normalised, control characters removed, whitespace collapsed and trimmed; 1–60 characters |

**What the backend does**

1. Checks that all 3 fields are present, otherwise 400 `VALIDATION_ERROR` "email, password, and name are required."
2. Normalises the email and checks its length and the regex, otherwise 400 `INVALID_EMAIL`. Validates the name, otherwise 400 `VALIDATION_ERROR` (`details.field: "name"`).
3. Validates the password ([§3.5](#35-password-rules-register-and-change-password)), otherwise `WEAK_PASSWORD` / `PASSWORD_TOO_LONG` / `PASSWORD_EQUALS_EMAIL`.
4. Looks up the email. If it exists: 409 `EMAIL_ALREADY_EXISTS`. A concurrent duplicate insert instead gives 409 `CONFLICT`.
5. Hashes the password with bcrypt (cost 12, in the password worker pool; 503 `AUTH_BUSY` when the pool is saturated) and inserts into `users`. All defaults apply: rating 800, coins 100, tier "Prism I", country "India", preferredLanguage "cpp".
6. Signs a JWT.
7. Grants the daily login reward: +1 coin, writes `coin_transactions` (`DAILY_LOGIN`), sets `lastLoginISTDate`.
8. Removes `passwordHash` and responds.

**201 response**

```json
{
  "success": true,
  "user": {
    "id": "6b1d8c2e-…", "email": "asha@example.com", "phone": null, "name": "Asha",
    "difficulty": null, "rating": 800, "score": 0, "streak": 0, "strictPercent": 0,
    "tier": "Prism I", "college": null, "branch": null, "batch": null, "state": null,
    "country": "India", "onboarded": false, "createdAt": "…", "updatedAt": "…",
    "preferredLanguage": "cpp", "coins": 101, "activeThemeId": null,
    "lastStreakDate": null, "longestStreak": 0, "lastLoginISTDate": "2026-11-22",
    "socialAccounts": [], "topics": []
  },
  "stats": { "rating": 800, "tier": "Pulse II", "score": 0, "scoreUnits": 0, "coins": 101, "streak": 0, "longestStreak": 0 },
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9…",
  "isNewUser": true,
  "rewards": { "coinsEarnedToday": 1, "loginCoins": 1, "streak": 0, "longestStreak": 0, "isNewDay": true }
}
```

**Errors**: 400 (validation codes above), 409, 429 `AUTH_RATE_LIMITED` / `REGISTER_RATE_LIMITED`, 503 (`AUTH_BUSY`, `DATABASE_UNAVAILABLE`).

### 8.2 `POST /api/auth/login`

| | |
|---|---|
| Auth | Public |
| Middleware | `authLimiter` (shares its counter with register and `oauth/complete`) → `loginFailureLimiter` |

**Body**: `{ "email": string, "password": string }`. The email is trimmed and lowercased.

**What the backend does**

1. If either field is missing or not a string: 400 `MISSING_CREDENTIALS` ("email and password are required." / "email and password must be strings.").
2. An email over 254 characters or a password over 1024 bytes: 400 `INVALID_CREDENTIALS_FORMAT` "Invalid email or password.", before any database or bcrypt work.
3. Checks the per-account-and-IP lockout ([§8.9](#89-login-hardening)), otherwise 429 `ACCOUNT_LOGIN_LOCKED`.
4. Loads the user with `socialAccounts` and resolves topic associations separately using only shared scalar columns. This keeps sign-in compatible while the additive topic migration is rolling out. An unknown email gives **404 `USER_NOT_FOUND`** "No user found with this email." (product decision: it reveals which emails are registered). A wrong password gives **401 `INVALID_CREDENTIALS`** "Invalid email or password." So does an account created with Continue with Google / GitHub, which has no password ([§8.10](#810-continue-with-google--github)).
5. Signs a new JWT. Old tokens stay valid; login does not revoke them.
6. Grants the daily login reward (+1 coin the first time per IST day). Reward failures are swallowed and reported as zeros.

**200 response**: same shape as register, but with `"isNewUser": false`. `rewards` contains `{ coinsEarnedToday, loginCoins, streak, longestStreak, isNewDay }`. On the second login of a day, `coinsEarnedToday: 0, loginCoins: 0, isNewDay: false`.

### 8.3 `POST /api/auth/logout`

| | |
|---|---|
| Auth | Protected |
| Body | none |

Revokes the current token: its `jti` and expiry go into `revoked_tokens` and the local cache.

**200**: `{ "success": true, "message": "Logged out successfully." }`

Because the route uses `protect`, an already expired token gets 401 `TOKEN_EXPIRED`. The frontend should simply discard the token in that case.

### 8.4 `POST /api/auth/refresh`

| | |
|---|---|
| Auth | Protected (the current token must still be valid) · `sessionLimiter` |
| Body | none |

**What the backend does**: refuses sessions older than `SESSION_MAX_AGE_DAYS` (default 90) since the original login (401 `SESSION_EXPIRED`), loads the user, grants the daily login reward (no write if already granted today), signs a new token that keeps the original login time, revokes the old token, then responds. Refreshing never extends a session beyond the maximum age.

**200**

```json
{
  "success": true,
  "token": "eyJ…new",
  "user": {
    "id": "…", "email": "…", "name": "…", "difficulty": "medium", "rating": 1230, "score": 350,
    "streak": 3, "longestStreak": 5, "tier": "Prism II", "coins": 142, "onboarded": true,
    "preferredLanguage": "cpp", "createdAt": "…", "updatedAt": "…",
    "socialAccounts": [], "topics": [ /* UserTopic[] */ ]
  },
  "stats": { /* UserHeaderStats */ },
  "rewards": { "coinsEarnedToday": 0, "loginCoins": 0, "isNewDay": false }
}
```

**Errors**: 401 (all `protect` codes, `SESSION_EXPIRED`, and "Account no longer exists"), 429.

### 8.5 `GET /api/auth/me` · `GET /api/auth/verify`

| | |
|---|---|
| Auth | Protected |

**What the backend does**: grants the daily login reward first, so opening the app counts as today's login. It then reads the user and today's earned coins (the sum of positive `coin_transactions.amount` for today's IST date) in parallel.

**200**

```json
{
  "success": true,
  "user": {
    "id": "…", "email": "…", "name": "…", "difficulty": "easy", "rating": 830, "score": 100,
    "streak": 1, "longestStreak": 1, "coins": 104,
    "lastStreakDate": "2026-11-22T05:01:12.000Z", "lastLoginISTDate": "2026-11-22",
    "tier": "Pulse II", "onboarded": true, "preferredLanguage": "cpp",
    "createdAt": "…", "updatedAt": "…", "socialAccounts": [], "topics": [],
    "todayISTDate": "2026-11-22",
    "coinsEarnedToday": 3,
    "loginCoins": 0
  },
  "stats": { /* UserHeaderStats */ }
}
```

`loginCoins` is 1 only on the call that actually granted today's login coin. `coinsEarnedToday` includes login, daily-problem and any other positive transactions of the IST day.

### 8.6 `POST /api/auth/change-password`

| | |
|---|---|
| Auth | Protected · `sessionLimiter` |

**Body**: `{ "currentPassword": string, "newPassword": string }` (`oldPassword` is accepted as an alias of `currentPassword`)

**Order of checks**

1. Both fields present, otherwise 400 `MISSING_FIELDS`.
2. User exists, otherwise 404 `NOT_FOUND`.
3. The account has a password, otherwise 400 `NO_PASSWORD_SET` (accounts created with Continue with Google / GitHub, [§8.10](#810-continue-with-google--github)).
4. `newPassword` rules ([§3.5](#35-password-rules-register-and-change-password), compared with the account's email and name), otherwise 400 `WEAK_PASSWORD` / `PASSWORD_TOO_LONG` / `PASSWORD_EQUALS_EMAIL`. These are checked **before** the current password.
5. `currentPassword` matches, otherwise 400 `INVALID_CURRENT_PASSWORD` "Current password is incorrect."
6. Saves the new bcrypt hash (cost 12), increments `tokenVersion` and cancels password reset links sent earlier.

**200**: `{ "success": true, "message": "Password updated successfully. Other sessions have been signed out.", "token": "eyJ…" }`

**Every earlier token, on every device, is revoked** (401 `TOKEN_REVOKED`). Store the returned `token` to keep the current session.

### 8.7 `POST /api/auth/logout-all`

| | |
|---|---|
| Auth | Protected · `sessionLimiter` |

Increments the user's `tokenVersion`, which revokes every token of the account, including the current one. **200**: `{ "success": true, "message": "Logged out of all sessions." }`

### 8.8 `DELETE /api/users/me`

| | |
|---|---|
| Auth | Protected · `sessionLimiter` |

**Body**: `{ "password": string, "confirm": "DELETE" }`. Without `confirm` → 400 `CONFIRMATION_REQUIRED`; wrong password → 400 `INVALID_CURRENT_PASSWORD`.

Accounts without a password (created with Continue with Google / GitHub) send only `{ "confirm": "DELETE" }`; instead of the password, the session must have been signed in within the last **15 minutes**, otherwise 403 `REAUTH_REQUIRED` (sign in again with the provider, then retry).

Permanently deletes the account. Submissions, solve progress, coin transactions, owned themes, daily-problem completions, social accounts and complexity profiles are removed by `ON DELETE CASCADE`. Afterwards `problems.solvedCount` is recomputed for the problems the account had solved, and Calibr8's authorization at GitHub is revoked (best effort, in the background). **200**: `{ "success": true, "message": "Your account has been deleted." }`

### 8.9 Login hardening

- Unknown emails, and accounts without a password, still cost one bcrypt comparison, so response time does not reveal whether an account exists.
- 10 failed logins for one account **from one IP** (IPv6: per /64) within 15 minutes lock that account's logins from that IP for the rest of the window (429 `ACCOUNT_LOGIN_LOCKED`, `details.retryAfterSeconds`). Other IPs can still sign in to the account, so a third party cannot lock the owner out. A successful login clears the counter for that IP; a password change clears it for every IP.
- Hashes created with a lower bcrypt cost are upgraded to cost 12 on the next successful login.
- `email` and `password` must be strings (400 `MISSING_CREDENTIALS`). Oversized values get 400 `INVALID_CREDENTIALS_FORMAT` before any work.
- bcrypt runs in a bounded worker pool (`PASSWORD_HASH_*` limits). When it is saturated, password endpoints answer 503 `AUTH_BUSY` instead of queueing without bound.
- Failed logins, lockouts, rejected tokens and session revocations are written to the security log without emails, passwords or tokens.

### 8.10 Continue with Google / GitHub

Controller: [src/controllers/oauthLogin.controller.js](src/controllers/oauthLogin.controller.js), providers in [src/services/oauthProviders.js](src/services/oauthProviders.js). Providers: `google`, `github`. Needs `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` and `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET`; the redirect URI to register with each provider is `<BACKEND_URL>/api/social/<provider>/callback` (shared with GitHub linking, §19.2).

| Route | Auth | Middleware |
|---|---|---|
| `POST /api/auth/oauth/:provider/start` | Public | none besides the global API limit (it only signs a state) |
| `POST /api/auth/oauth/complete` | Public | `authLimiter` and `loginFailureLimiter` (shared with login); `registerLimiter` too when it creates an account |

The provider pages request: Google `openid email profile` (with `prompt=select_account`), GitHub `read:user user:email`. Provider access tokens are never stored.

**Flow** (no cookies; the browser tab holds a PKCE-style verifier):

1. The frontend generates a random `verifier` (43–128 base64url characters), stores it in `sessionStorage`, and calls `POST /api/auth/oauth/:provider/start` with `{ "challenge": base64url(SHA-256(verifier)) }`. **200**: `{ "url": "<provider sign-in page>" }`. The frontend navigates the browser there.
2. The provider redirects to `GET /api/social/:provider/callback` (§19.2), which redirects to `<frontend>/?auth_code=<code>&provider=<name>` or `<frontend>/?auth_error=<CODE>` (same codes as `link_error`). The code is sealed (AES-256-GCM), bound to the challenge, valid for 2 minutes and single use.
3. The frontend calls `POST /api/auth/oauth/complete` with `{ "code": "<auth_code>", "verifier": "<verifier>" }`. The response has the same shape as login (§8.2); status **201** with `isNewUser: true` when an account was created, else **200**.

Because step 3 needs the verifier of the tab that started step 1, sending someone a provider URL or an `?auth_code` link cannot sign them in to another account (login CSRF).

**Which account**

| Situation | Result |
|---|---|
| This provider account is already linked to a Calibr8 account | signs in to that account (and refreshes the stored provider profile) |
| The provider's **verified** email matches no account | creates an account with no password (counts against the register limit). Its name is the provider's display name, else the email's local part, else "Calibr8 Learner" (at most 60 characters). |
| The verified email belongs to an account without a password (created with the other provider) | links this provider to it and signs in |
| The verified email belongs to an account **with a password** | 409 `OAUTH_EMAIL_IN_USE`: sign in with the password (GitHub can then be linked from the profile, §19). Registration does not verify emails, so linking here would let whoever pre-registered the email keep access. |
| No verified email from the provider (and the provider account is not linked yet) | 400 `OAUTH_EMAIL_UNVERIFIED` |

A verified email means: GitHub's primary email marked verified; Google's `email` with `email_verified: true`.

| Error | Meaning |
|---|---|
| 400 `VALIDATION_ERROR` (start) | missing or malformed `challenge` |
| 404 `UNKNOWN_PROVIDER` (start) | provider is not `google` or `github` |
| 503 `OAUTH_NOT_CONFIGURED` (start) | that provider's client id/secret (or, in production, `BACKEND_URL`) is unset |
| 400 `OAUTH_CODE_INVALID` | tampered, expired or already used code, or wrong verifier |
| 409 `OAUTH_ACCOUNT_MISMATCH` | the matching account is linked to a different account at this provider |
| 409 `OAUTH_CONFLICT` | lost a race with a concurrent sign-up for the same email; retry |
| 429 `AUTH_RATE_LIMITED` / `REGISTER_RATE_LIMITED` (complete) | the shared sign-in limit, or the account-creation limit when a new account would be created |

Accounts created this way store a non-bcrypt marker as `passwordHash`: password login fails like a wrong password, change-password returns `NO_PASSWORD_SET`, account deletion needs a recent sign-in (§8.8), and their last provider cannot be unlinked (§19.4).

---

### 8.11 Password reset

Needs `EMAIL_API_KEY` and `EMAIL_FROM`, and the table `password_reset_tokens`. Without them: 503 `EMAIL_NOT_CONFIGURED` / `FEATURE_UNAVAILABLE`.

**`POST /api/auth/forgot-password`** · body `{ "email": string }` · always **202** `{ success, message }`, sent before the account is looked up, so the answer never says whether the email has an account. The email links to `<first FRONTEND_URL origin>/reset-password#token=…`. The link works once, for 30 minutes; an account gets at most 3 links in that time. Only the SHA-256 of the token is stored.

**`POST /api/auth/reset-password`** · body `{ "token": string, "newPassword": string }` · **200** `{ success, message }`. Ends every session and starts none. Also sets a first password on a Google / GitHub account. Errors: 400 `RESET_LINK_INVALID`, or a password rule (§3.5; the link stays usable).

---

## 9. Users and profile — `/api/users`

Controller: [src/controllers/user.controller.js](src/controllers/user.controller.js). All routes are **Protected**.

### 9.1 `GET /api/users/me` · alias `GET /api/users`

**200**: `{ "success": true, "user": ProfileUser }` (see [§6](#6-shared-object-shapes-typescript)).

404 "User not found." (code `NOT_FOUND`) is practically unreachable because `protect` already checked the user.

### 9.2 `GET /api/users/me/overview`

Runs the profile read and the activity aggregation in parallel.

**200**

```json
{
  "success": true,
  "user": { /* ProfileUser */ },
  "activity": { "2026-11-20": 2, "2026-11-22": 1 },
  "total": 3,
  "activeDays": 2
}
```

**Activity definition** (shared with 9.3):

- Counts rows in `submissions` for the user with `status = 'ACCEPTED'`, `totalCount > 0` and `passedCount = totalCount`, created in the **last 371 days**.
- Rows are grouped by **UTC** calendar day (`YYYY-MM-DD`). The counts are submissions, not distinct problems: re-solving counts again.
- Raw SQL is used. If raw SQL fails, the same aggregation is computed in JS.

### 9.3 `GET /api/users/me/activity`

**200**: `{ "success": true, "activity": { "YYYY-MM-DD": number }, "total": number, "activeDays": number }`

Days are India dates (IST), like the streak and the daily problem.

### 9.4 `PUT /api/users/me` · alias `PUT /api/users`

**Body**: `{ "name": string }`. The name is Unicode-normalised, control characters are removed, whitespace is collapsed and trimmed. It must be a string of 1–60 characters, otherwise 400 `VALIDATION_ERROR` ("name must be a string." / "name cannot be empty." / "name must be at most 60 characters.", with `details.field`).

**200**: `{ "success": true, "user": ProfileUser }`, but **without** `socialAccounts`.

### 9.5 `PATCH /api/users/me`

Updates any subset of the profile fields in one request.

| Field | Type | Rule |
|---|---|---|
| `name` | string | if present, same rules as 9.4 |
| `college`, `branch`, `batch`, `state`, `country` | string or number | if present, cleaned like `name` and limited to 120 / 80 / 20 / 60 / 60 characters (400 `VALIDATION_ERROR` otherwise). `null` or `""` clears the field (saved as `""`). Other types give 400 `VALIDATION_ERROR`. |

At least one field is required, otherwise 400 `BAD_REQUEST` "At least one profile field must be provided."

**200**: `{ "success": true, "user": ProfileUser }` (with `socialAccounts`).

### 9.6 `PATCH /api/users/me/language` · alias `PATCH /api/users/language`

**Body**: `{ "language": "cpp" | "c" | "java" | "python" | "javascript" }`. The value is trimmed and lowercased. Aliases such as `c++` or `py` are **not** accepted here.

**200**: `{ "success": true, "language": "python" }`

**400**: "Invalid language. Allowed options: cpp, c, java, python, javascript"

### 9.7 `PATCH /api/users/me/academic` · alias `PATCH /api/users/academic`

**Body**: any of `college`, `branch`, `batch`, `state`, `country`, with the same rules as in 9.5 (`null` or `""` clears a field).

At least one field is required, otherwise 400 `BAD_REQUEST` "At least one academic field (college, branch, batch, state, country) must be provided."

**200**

```json
{
  "success": true,
  "message": "Academic profile saved",
  "user": { "id": "…", "name": "…", "email": "…", "college": "IIT X", "branch": "CSE", "batch": "2027", "state": "MH", "country": "India", "updatedAt": "…" }
}
```

These fields drive the scopes of `GET /api/rankings`.

### 9.8 `GET /api/users/all`

Lists every problem with the caller's solve status. It counts users and loads problems, with the caller's `ACCEPTED` submissions, in parallel.

**200**

```json
{
  "success": true,
  "message": "Problems fetched successfully",
  "data": [
    {
      "name": "Two Sum", "slug": "two-sum", "number": 1,
      "topic": "Array", "topicSlug": "arrays",
      "level": "easy", "levelDisplay": "easy",
      "solvedPercentage": 12,
      "isSolved": true
    }
  ]
}
```

- `level` is the lowercased problem difficulty. `levelDisplay` is the same, except `"medium"` becomes `"mid"`.
- `topic` and `topicSlug` come from the `dsa_topics` relation and are `null` when the problem has none.
- `solvedPercentage = round(problem.solvedCount / totalUsers × 100)`.
- `isSolved` is true when the caller has an `ACCEPTED` submission with `totalCount > 0 && passedCount === totalCount`.

---

### 9.9 Saved notes, drafts and progress

One row per item in `user_documents`. `kind` is one of `note` (20,000 characters of JSON), `draft` (70,000), `lesson` (100), `prep` (60,000) or `strict-consent` (100). `key` has 1 to 160 characters from letters, digits and `. _ - + #`.

**`GET /api/users/me/data?since=<cursor>`** · **200** `{ success, items: [{ kind, key, value, changedAt }], nextCursor, hasMore }`, oldest first, 200 per page. `value: null` means deleted. Start with no cursor; keep `nextCursor` for the next call.

**`PUT /api/users/me/data`** · body `{ "items": [{ kind, key, value, changedAt }] }`, 1 to 50 items · **200** `{ success, saved }`. The newest `changedAt` of an item wins; an older one is ignored without an error. A time in the future counts as now. Errors: 400 `VALIDATION_ERROR`, 413 `PAYLOAD_TOO_LARGE` (`details.kind`, `details.key`), 409 `DATA_LIMIT_REACHED` (nothing of the request is saved). NUL characters and lone surrogates are removed from text values.

### 9.10 `GET /api/users/me/export`

A JSON file (`Content-Disposition: attachment`) with the profile, submissions (newest 5,000 and at most 20 MB of code; `submissionsTruncated` says whether some are missing), solved problems, coins, daily problems, themes, GitHub profile and projects, recommendations, saved items and reports. Never the password hash or provider tokens.

---

## 10. Topics — `/api/topics`

Controller: [src/controllers/topic.controller.js](src/controllers/topic.controller.js)

There are **two different topic systems**:

- **Calibration topics** (table `topics`) are used by onboarding. They are seeded at startup from [src/data/topicCatalog.js](src/data/topicCatalog.js): 10 DSA topics (`dsa-arrays`, `dsa-strings`, `dsa-recursion`, `dsa-graphs`, `dsa-sliding-window`, `dsa-dp`, `dsa-graphs-dp`, `dsa-linked-list`, `dsa-stack-queue`, `dsa-trees`) and 4 CORE topics (`aptitude`, `dbms`, `oops`, `system-design`).
- **DSA problem categories** (table `dsa_topics`) group problems via `problems.dsaTopicId`. `UserTopic` now references this canonical table; [src/config/topicAliases.js](src/config/topicAliases.js) maps learner-catalog slugs to `DsaTopic.slug`. Ananya AI only uses canonical slugs, and CORE topics are not recommendation topics.
- When multiple learner aliases map to the same canonical topic, the migration consolidates duplicate user-topic rows, keeping the highest level/rating and combining their solve counts.

### 10.1 `GET /api/topics` — Public

**Query**: `category` (optional). `dsa` returns topics whose category is `DSA` (case-insensitive). `core` returns everything else. Any other value, or no value, returns all topics. Topics are ordered by name.

**200**

```json
{ "message": "Topics fetched successfully", "success": true, "count": 14,
  "topics": [ { "id": "uuid", "slug": "aptitude", "name": "Aptitude", "category": "CORE" },
              { "id": "uuid", "slug": "dsa-arrays", "canonicalSlug": "array", "name": "Arrays", "category": "DSA" } ] }
```

DSA learner-catalog rows include `canonicalSlug`, the mapped `dsa_topics.slug` used for stored user calibration and recommendations.

### 10.2 `GET /api/topics/dsa` — Public

**200**: `{ "success": true, "count": 10, "topics": Topic[], "dsaTopics": Topic[] }`. Both arrays are identical.

### 10.3 `GET /api/topics/categories` (Public) · `GET /api/topics/dsa/categories` (**Protected**)

Returns DSA problem categories with problem counts as a **bare array**:

```json
[ { "id": "cm…", "slug": "arrays", "name": "Array", "order": 1, "totalProblems": 42 } ]
```

- Categories are read from `dsa_topics` ordered by `order`.
- **If that table is empty**, a built-in list is used, with ids `dsa-<slug>`: arrays, linked-list, strings, math, two-pointers, sliding-window, stack, binary-search, trees, graphs, dynamic-programming. Any other `topicSlug` found on problems is added to it.
- `totalProblems` counts catalogue problems where `problem.topicSlug === slug`, or the problem topic equals the category name (case-insensitive), or the slug is `arrays` and the topic contains "array".

### 10.4 `GET /api/topics/dsa/:slug/problems` — Public

**Query**: `difficulty` (exact, case-insensitive) and `search` (same semantics as `GET /api/problems`).

**200** (no `success` field)

```json
{
  "topic": { "id": "cm…", "slug": "arrays", "name": "Array" },
  "count": 2,
  "problems": [ { "id": "cm…", "problemNumber": 1, "slug": "two-sum", "title": "Two Sum", "difficulty": "Easy", "tags": ["Array"] } ]
}
```

An unknown slug **never returns 404**. A topic object is synthesised from the slug (for example `two-pointers` becomes "Two Pointers") and the problem list is usually empty. A slug that is not 1–100 characters of `A–Z a–z 0–9 _ -` gives 400 `INVALID_PARAMETER` "Invalid topic slug."

### 10.5 `GET /api/topics/:identifier` — Protected

Looks up a calibration topic by `id` first, then by `slug`.

- **200**: `{ "success": true, "topic": Topic }`
- **404**: "Topic '<identifier>' not found." (code `NOT_FOUND`)
- **400** `INVALID_PARAMETER` "Invalid topic identifier." when the identifier is not 1–100 characters of `A–Z a–z 0–9 _ -`.

---

## 11. Onboarding and calibration — `/api/onboarding`

Controller: [src/controllers/onboarding.controller.js](src/controllers/onboarding.controller.js). All routes are **Protected**.

### 11.1 `POST /api/onboarding` · alias `PUT /api/onboarding/levels`

Saves the user's calibration: which DSA topics, at which level. It also computes `rating` and `difficulty`.

**Body**: every field is optional, but at least one topic must result.

| Field | Type | Meaning |
|---|---|---|
| `beginner` | `true` | One-click preset: `difficulty = "easy"` and **all** DSA topics |
| `difficulty` | string | Base level for topics without their own level. Accepted: `easy`/`beginner`, `medium`/`mid`/`intermediate`, `hard`/`advanced`. Default `easy`. |
| `topicIds` | `string[]` or `"all"` | Topic ids **or** slugs, all at the base level. `"all"` selects every DSA topic. |
| `topicSelections` | `Array<string or { topicId, difficulty? , level? }>` | Per-topic levels. Strings get level `easy`. |
| `topicLevels` | `Array<{ topicId, level? , difficulty? }>` | Dashboard alias. When non-empty it **replaces** `topicSelections`. |

**What the backend does**

1. If `beginner === true`, it forces `difficulty = "easy"` and `topicIds = "all"`.
2. It builds the list of topic identifiers from `topicSelections` (or `topicLevels`), else from `topicIds`. More than 100 entries in any of these arrays gives 400 `TOO_MANY_TOPICS`. An identifier that is not a non-empty string of at most 100 characters gives 400 "One or more topic IDs are invalid."
3. If `topicIds === "all"`, **or** a `difficulty` was given with no topics, it selects every DSA topic.
4. An empty list gives 400 "Please select at least 1 topic."
5. It resolves learner-catalog identifiers to canonical `DsaTopic` slugs through `src/config/topicAliases.js`, then requires a published problem for each selected topic. Any unknown, CORE, or unmapped topic gives 400.
6. It normalises the base difficulty. An invalid value gives 400 "difficulty must be one of: easy (beginner), medium (mid), hard (advanced)."
7. Topics without an explicit level inherit the base difficulty.
8. **Rating** is the average of the per-topic level scores, where easy = 800, medium = 1200, hard = 1600. The result is rounded. Per-topic levels must be one of the accepted level names (400 otherwise) and are stored as `Easy`, `Medium` or `Hard`. Canonical user-topic rows also have their own rating and solve count.
   **The rating (and the stored `tier`, computed from it) is only written while the user has not solved any problem yet.** After the first solve the rating is earned; recalibrating then only updates topic levels and `difficulty`.
9. **Difficulty** is `hard` if the rating is at least 1400, `medium` if at least 1000, otherwise `easy`.
10. In one transaction: update `users` (`difficulty`, `onboarded = true`, and before the first solve `rating` and `tier`), delete **all** existing `user_topics` of the user, insert the new ones, and re-read the user.

**200**

```json
{
  "success": true,
  "user": {
    "id": "…", "email": "…", "name": "…", "difficulty": "medium", "rating": 1067,
    "onboarded": true, "preferredLanguage": "cpp", "createdAt": "…", "updatedAt": "…",
    "topics": [ { "id": "…", "userId": "…", "topicId": "…", "level": "medium", "topic": { "id": "…", "slug": "dsa-arrays", "name": "DSA - Arrays", "category": "DSA" } } ]
  }
}
```

Notes:

- `user_topics.level` is always one of `easy`, `medium`, `hard`: a level sent as `"mid"` is stored as `"medium"`, `"advanced"` as `"hard"`.
- Once the user has solved a problem, onboarding no longer changes `rating` or `tier` (the response then shows the earned rating).

Errors: 400 (`TOO_MANY_TOPICS`; other codes default to `BAD_REQUEST`), 401, 503.

### 11.2 `GET /api/onboarding/status`

**200**

```json
{ "success": true, "user": { "id": "…", "email": "…", "name": "…", "difficulty": "easy", "rating": 800, "onboarded": true, "preferredLanguage": "cpp", "topics": [ /* UserTopic[] */ ] } }
```

### 11.3 `PATCH /api/onboarding/language`

Identical to [§9.6](#96-patch-apiusersmelanguage--alias-patch-apiuserslanguage). **Body**: `{ "language": "cpp" }`. **200**: `{ "success": true, "language": "cpp" }`.

---

## 12. Problems — `/api/problems`

Controller: [src/controllers/problem.controller.js](src/controllers/problem.controller.js). Data access: [src/utils/problemResolver.js](src/utils/problemResolver.js).

### 12.1 `GET /api/problems` — Optional

**Query**

| Param | Meaning |
|---|---|
| `difficulty` | Exact, case-insensitive match against `Easy` / `Medium` / `Hard` |
| `search` | Case-insensitive substring match on title, slug, problem number, computed topic, difficulty or any tag |
| `topic` | Exact (trimmed, case-insensitive) match on the computed `topic` name, for example `Array` |
| `status` | `solved` or `todo`. Any other value gives 400 `INVALID_STATUS` "Status must be either 'solved' or 'todo'." Without a token every problem counts as unsolved, so `solved` returns `[]`. |
| `company` | Company slug (see [§26](#26-company-interview-tags--apicompanies)): only problems reported for it, its most asked first unless `sort` is given. Each row then also has `companyFrequency` (0 to 100 within that company). The answer also has `company`: `{ slug, name, problemCount, topics: { "Array": 200 } }`, counted without the other filters. An unknown company returns `[]` with `company: null`; a malformed slug gives 400 `INVALID_PARAMETER` |
| `page`, `limit` | Optional paging (limit default 50, max 100). With either one, the response also has `page`, `limit` and `totalPages`. Without them every problem is returned. `total` is always the number of matches. |

**What the backend does**

1. Loads the **catalogue**, which is cached for 30 s (`CATALOG_CACHE_TTL_MS`). An expired copy is still served while one background refresh replaces it, so only the first request after a start waits for the database; a published or edited problem shows up on the request after that refresh. Concurrent loads are de-duplicated. The catalogue holds all problems ordered by `problemNumber` plus acceptance statistics from `submissions` grouped by `(problemId, status)`.
2. If the caller is authenticated, loads the set of problem ids where they have an `ACCEPTED` submission with `totalCount > 0`.
3. Applies the filters.

**200**

```json
{
  "success": true,
  "count": 1,
  "data": [
    {
      "id": "cm…", "problemNumber": 1, "slug": "two-sum", "title": "Two Sum", "difficulty": "Easy",
      "tags": ["Array"], "solvedCount": 37, "createdAt": "…",
      "dsaTopic": { "name": "Array", "slug": "arrays" },
      "timeLimit": 1000, "memoryLimit": 256,
      "_count": { "examples": 3, "testcases": 5, "templates": 5 },
      "topic": "Array", "topicSlug": "arrays",
      "acceptanceRate": 41.7,
      "points": 10,
      "isSolved": false,
      "companies": [ { "slug": "google", "name": "Google" } ], "companyCount": 135, "companyMatch": "same"
    }
  ]
}
```

| Field | Derivation |
|---|---|
| `topic` | `dsaTopic.name`, else `tags[0]`, else the `topic` (or first tag) in the bundled `problems/<slug>.json`, else `"Other"` |
| `topicSlug` | `dsaTopic.slug`, else the slugified `topic` |
| `tags` | the stored tags, or `[topic]` when there are none (and the topic is not "Other") |
| `acceptanceRate` | accepted ÷ all submissions of the problem (every status, including PROCESSING and ERROR) × 100, rounded to one decimal; `null` when there are no submissions |
| `points` | `problems.points` (also returned by `GET /api/problems/:slug`) |
| `timeLimit` | milliseconds |
| `companies` | up to 5 companies where the problem ranks highest among their own reported questions ([src/services/companyTags.js](src/services/companyTags.js); companies with few reports count less). `companyCount` is the full number |
| `companyMatch` | `same`, `variant` (word it as "similar to a question asked at…") or `null` when nobody reported it |
| `memoryLimit` | megabytes |

### 12.2 `GET /api/problems/:slug` — Public

`:slug` can be a slug (`two-sum`), a numeric `problemNumber` (`1`), a slug with a numeric suffix that resolves to its base slug (`two-sum-2` → `two-sum`), or a problem `id`. All of them share the cache entry of the slug. Resolved problems are cached for 60 s (`PROBLEM_CACHE_TTL_MS`, at most 300 entries).

**200**

```json
{
  "success": true,
  "data": {
    "id": "cm…", "problemNumber": 1, "slug": "two-sum", "title": "Two Sum",
    "description": "Given an array of integers nums …",
    "difficulty": "Easy", "timeLimit": 1000, "memoryLimit": 256, "solvedCount": 37,
    "tags": ["Array"],
    "examples": [ { "id": "cm…", "order": 0, "input": "nums = [2, 7, 11, 15], target = 9", "output": "[0, 1]", "explanation": "Because nums[0] + nums[1] == 9, we return [0, 1]." } ],
    "testcases": [ { "testIndex": 0, "isVisible": true, "input": "4 9\n2 7 11 15", "output": "0 1", "stdinSmall": "4 9\n2 7 11 15", "expectedSmall": "0 1" } ],
    "templates":     { "cpp": "class Solution {\npublic:\n    vector<int> twoSum(vector<int>& nums, int target) {\n …", "python": "…", "java": "…", "c": "…", "javascript": "…" },
    "userTemplates": { "…": "same as templates" },
    "templatesArray": [ { "language": "cpp", "code": "class Solution {\npublic:\n    vector<int> twoSum(vector<int>& nums, int target) {\n …" } ]
  }
}
```

- `testcases` contains **visible testcases only**. Hidden ones are never returned. `input`/`stdinSmall` are raw stdin and `output`/`expectedSmall` are the expected stdout.
- `examples` are display examples for the statement, sorted by `order`. They are **not** what Run executes.
- `templates` and `userTemplates` are identical. They map each language that has a stored template to the starter code for the editor (the `userTemplate` only, without header or footer). A stored template without starter code falls back to a generic default.
- `templatesArray` lists the same starter code as `[{ language, code }]`. The judge header and footer (the driver `main()`) are **never** returned.

**404**: "Problem '<slug>' not found." (code `NOT_FOUND`)

### 12.3 `GET /api/problems/:slug/starter` · `GET /api/problems/:slug/template` — Public

**Query**: `language` (optional).

- Without `language`: `{ "success": true, "data": { "slug": "two-sum", "templates": { "cpp": "…", "python": "…" } } }`
- With `language`: `{ "success": true, "data": { "slug": "two-sum", "language": "cpp", "template": "class Solution { … }" } }`

The language is normalised for the lookup (`c++`, `py`, `js` work), but the response echoes the lowercased input. A supported language with no stored template returns a generic default template.

**404**: problem not found, or "No <language> template found for this problem." The latter happens only for unsupported language names.

### 12.4 `POST /api/problems/:slug/run` — Protected · run limiter · 2⇉

Same as [§13.2](#132-run--post-apiexecutionrun), with the problem taken from the URL. Requires a token (401 otherwise): the shared judge is never available anonymously. The `stdin` custom-input mode is **not** available here, because a slug is always present.

### 12.5 `POST /api/problems/:slug/submit` — Protected · submit limiter · 2⇉

Same as [§13.3](#133-submit), with the problem taken from the URL.

- **Asynchronous by default**: returns 202 with a `pollUrl`. Send `"wait": true` in the body, or `?wait=true`, to get the full verdict synchronously.
- Requires a token (401 otherwise). There are no anonymous submissions.

### 12.5b Hints and reports

**`GET /api/problems/:slug/hints`** — Public. `{ success, pattern, hints: [{ level: 1|2|3, name, text }] }`. General to the pattern in the problem's tags ([src/data/patternHints.js](src/data/patternHints.js)), free, and never a solution.

**`POST /api/problems/:slug/report`** — Protected · body `{ "kind": "statement"|"tests"|"starter-code"|"other", "text": string (10 to 1000) }` · **201**. Stored in `problem_reports`.

### 12.6 `GET /api/problems/:slug/companies` — Public

Companies whose interviews reported this problem. See [§26.3](#263-get-apiproblemsslugcompanies--public).

---

## 13. Code execution — `/api/execution` (alias `/api/execute`)

Router: [src/routers/execution.router.js](src/routers/execution.router.js). Controller: [src/controllers/execution.controller.js](src/controllers/execution.controller.js). **Internals** (CodeBox requests, harness, fallbacks, tiers) are in [code exec system.md](code%20exec%20system.md). This section is the HTTP contract.

### 13.1 `GET /api/execution/languages` — Public

**200**

```json
{
  "success": true,
  "languages": [
    { "key": "python",     "label": "Python 3",       "version": "Python 3.10",    "judge0Id": 71, "starterAvailable": true, "monacoLanguage": "python" },
    { "key": "javascript", "label": "JavaScript",     "version": "Node.js 22",     "judge0Id": 63, "starterAvailable": true, "monacoLanguage": "javascript" },
    { "key": "cpp",        "label": "C++ (GCC)",      "version": "GCC 13 (C++20)", "judge0Id": 54, "starterAvailable": true, "monacoLanguage": "cpp" },
    { "key": "c",          "label": "C (GCC)",        "version": "GCC 13",         "judge0Id": 50, "starterAvailable": true, "monacoLanguage": "c" },
    { "key": "java",       "label": "Java (OpenJDK)", "version": "OpenJDK 17",     "judge0Id": 62, "starterAvailable": true, "monacoLanguage": "java" }
  ]
}
```

The list is static. `judge0Id` is the `language_id` the backend sends to CodeBox.

### 13.2 Run — `POST /api/execution/run`

**Routes**

| Route | Auth | Middleware |
|---|---|---|
| `POST /api/execution/run`, `/api/execution/runs`, `/api/execute/run`, `/api/execute/runs` | **Protected** | `protect` → `runLimiter` → `inFlightLimiter` |
| `POST /api/problems/:slug/run` | **Protected** | `protect` → `runLimiter` → `inFlightLimiter` |

**Body**

| Field | Type | Required | Notes |
|---|---|---|---|
| `slug` / `problemSlug` / `problemId` | string | yes, unless using custom-input mode | Precedence: URL `:slug`, then `slug`, then `problemSlug`, then `problemId`. Accepts a slug, problem number or id (see §12.2). |
| `language` / `lang` | string | no, default `"cpp"` | `?language=` also works. Accepted (case-insensitive): `cpp`, `c++`, `c`, `java`, `python`, `py`, `python3`, `javascript`, `js`, `node`, `nodejs` |
| `userCode` / `code` / `source_code` / `sourceCode` | string | **yes** | Precedence in that order. At most **64 KB** in UTF-8. Must be **function-only**: no `main`. |
| `stdin` | string | no | Selects **custom-input mode**, used only when **no** problem identifier is sent. Otherwise it is ignored. |

**Function-only rule.** Unless the problem is a stdio problem (none currently are), the code is rejected with **400 `FUNCTION_ONLY_REQUIRED`** "Do not write main(), only write the required function solution." when it matches any of `\bmain\s*\(`, `\bint\s+main\b`, `\bvoid\s+main\b` or `\bdef\s+main\b`. This includes occurrences inside comments or strings.

**What the backend does** (problem mode)

1. Normalises the language, otherwise 422 `UNSUPPORTED_LANGUAGE`.
2. Validates the code: missing gives 400 `MISSING_CODE`; over 64 KB gives 413 `CODE_TOO_LARGE`.
3. Resolves the problem (cached), otherwise 404 `NOT_FOUND`. A problem with no testcases at all gives 422 `NO_TESTCASES`.
4. Builds the executable program (header + your code + driver footer), otherwise 400 `FUNCTION_ONLY_REQUIRED`.
5. Selects the **visible** testcases. None gives 400 `NO_TESTCASES` "No sample test cases configured for this problem."
6. Opens a judge session ([§5](#5-rate-limiting-and-execution-concurrency): 429 `JUDGE_USER_BUSY` / `EXECUTION_BUDGET_EXHAUSTED`, 503 `JUDGE_BUSY`) and executes the cases on CodeBox (time limit = `problem.timeLimit` ms, default 2000; memory = `problem.memoryLimit` MB, default 256).
7. Compares each output with the expected output ([src/utils/outputComparator.js](src/utils/outputComparator.js)): whitespace-tolerant; JSON arrays and space- or comma-separated number lists compare by value (`[0,1]` equals `0 1`); a one-element list equals its element; integers compare exactly at any size; `true`/`false` are case-insensitive, but `yes`/`no` are **not** booleans. An output longer than max(`JUDGE_MAX_OUTPUT_CHARS` (65,536), 2 × expected length + 1,024) characters is Output Limit Exceeded without being compared.
8. Responds. **Nothing is saved to the database**, Run gives no rewards, and Run does **not** run complexity analysis.

**200 response** (problem mode)

```json
{
  "success": true,
  "verdict": "Wrong Answer",
  "status": "Wrong Answer",
  "passedCount": 1,
  "totalCount": 2,
  "results": [
    {
      "index": 0, "testIndex": 0, "isVisible": true,
      "input": "4 9\n2 7 11 15", "expected": "0 1", "actual": "0 1", "studentStdout": "",
      "status": "Accepted", "passed": true,
      "timeMs": 3, "cpuTimeMs": 3, "wallTimeMs": 4, "memoryKb": 3520, "inputBytes": 13,
      "errorText": null
    },
    {
      "index": 1, "testIndex": 1, "isVisible": true,
      "input": "3 6\n3 2 4", "expected": "1 2", "actual": "0 2", "studentStdout": "",
      "status": "Wrong Answer", "passed": false,
      "timeMs": 2, "cpuTimeMs": 2, "wallTimeMs": 3, "memoryKb": 3480, "inputBytes": 9,
      "errorText": null
    }
  ]
}
```

Field notes:

- `verdict` and `status` are identical: `"Accepted"` when every case passes, otherwise the **first** failing case's status.
- `results[].status` is one of the `CaseStatus` values in [§6](#6-shared-object-shapes-typescript).
- `actual` is the program's stdout, trimmed.
- `errorText` holds stderr, compiler output or a sandbox message, for example the compiler errors on a Compilation Error.
- `studentStdout` is always `""` (reserved).
- `timeMs` and `cpuTimeMs` are CPU time; `wallTimeMs` is wall-clock time; `memoryKb` is peak memory.
- `actual` and `errorText` are clipped to 4 KB.
- There is no `complexity` field: complexity is only analysed for accepted submissions (§13.3) or on request (§13.6).

**Custom-input mode** (`/api/execution/run` with `stdin` and no problem identifier): `stdin` must be a string (400 `INVALID_STDIN`) of at most 64 KB (413 `STDIN_TOO_LARGE`). The code is wrapped by a generic driver and run once with your `stdin` (3 s time limit, 256 MB), inside a judge session like any Run. There is no expected output.

```json
{
  "success": true, "verdict": "Accepted", "status": "Accepted", "passedCount": 1, "totalCount": 1,
  "results": [ { "index": 0, "testIndex": 0, "input": "5\n", "expected": "", "actual": "25", "studentStdout": "",
                 "status": "Accepted", "passed": true, "timeMs": 12, "memoryKb": 9100, "errorText": null } ]
}
```

In this mode, code-building errors (including `main()` present or an unsupported language) are returned as `status: "Compilation Error"` with the reason in `errorText`, still with HTTP 200. Without problem templates only the generic Python/JavaScript drivers actually call your function. C, C++ and Java code without a `main` will fail to link or compile.

**Errors**

| Status | Code | When |
|---|---|---|
| 400 | `MISSING_CODE` | no or empty code |
| 400 | `FUNCTION_ONLY_REQUIRED` | code contains `main` |
| 400 | `INVALID_STDIN` | custom-input mode with a non-string `stdin` |
| 400 / 422 | `NO_TESTCASES` | no visible testcases (400) / no testcases at all (422) |
| 401 | `UNAUTHORIZED` etc. | no or invalid token (every Run route is Protected) |
| 404 | `NOT_FOUND` | unknown problem (also "Problem 'undefined' not found." when no identifier and no `stdin` are sent) |
| 413 | `CODE_TOO_LARGE` | code over 64 KB (or body over 1 MB) |
| 413 | `STDIN_TOO_LARGE` | custom-input `stdin` over 64 KB |
| 422 | `UNSUPPORTED_LANGUAGE` | unknown language |
| 429 | `RATE_LIMITED` | more than 10 runs per minute, or 2 jobs already in flight |
| 429 | `JUDGE_USER_BUSY` / `EXECUTION_BUDGET_EXHAUSTED` | too many of your runs/submits being judged, or your sandbox-time budget is used up ([§5](#5-rate-limiting-and-execution-concurrency)) |
| 500 | `EXECUTION_AUTH_FAILED` | CodeBox rejected the backend token |
| 503 | `JUDGE_BUSY` | the judge queue is full, or the wait for a slot timed out |
| 503 | `EXECUTION_UNAVAILABLE` | CodeBox not configured, down, timed out or erroring |

### 13.3 Submit

**Routes and mode**

| Route | Auth | Mode |
|---|---|---|
| `POST /api/execution/submit` | Protected | **synchronous** (200 with verdict) |
| `POST /api/execute/submit` | Protected | synchronous |
| `POST /api/execute/submissions` | Protected | synchronous (its URL contains `/execute/submit`) |
| `POST /api/execution/submissions` | Protected | **asynchronous** (202, then poll) |
| `POST /api/problems/:slug/submit` | Protected | asynchronous |

On any route, body `"wait": true` (a boolean) or query `?wait=true` forces synchronous mode. Middleware on all routes: auth → `submitLimiter` (6 per minute) → `inFlightLimiter` (2).

**Body**: the same fields as Run (`slug`/`problemSlug`/`problemId`, `language`/`lang`, `userCode`/`code`/`source_code`/`sourceCode`), plus optional `wait: boolean`. `stdin` is not supported.

**What the backend does**

1. Runs the same validation as Run (language, code, problem, testcases, function-only build). A request without a user gives 401 `UNAUTHORIZED`.
2. **Asynchronous mode only**: if the same user is already having the same code (same problem and language) judged in the background on this instance, it returns that submission's 202 response again with `"deduplicated": true` and judges nothing.
3. Checks the user's `PROCESSING` submissions in the database (429 `SUBMISSION_IN_PROGRESS` at `JUDGE_MAX_PROCESSING_PER_USER`, default 2), then opens a judge session and waits for its first slot (429 `JUDGE_USER_BUSY` / `EXECUTION_BUDGET_EXHAUSTED`, 503 `JUDGE_BUSY`; [§5](#5-rate-limiting-and-execution-concurrency)). Nothing is stored before this point.
4. Creates a `submissions` row with `status: "PROCESSING"` and `totalCount` = the number of **all** testcases, in both modes before any code runs. If the insert fails: 503 `SUBMISSION_STORAGE_UNAVAILABLE`.
5. In parallel with execution, checks whether the user already solved this problem and prefetches the data the reward needs.
6. **Tiered judging** over all testcases in `testIndex` order:
   - **Tier 1** is the first 35%: `max(1, floor(n × 0.35))` cases.
   - **Tier 2** runs up to the 70% mark: `max(tier1 + 1, floor(n × 0.7))`.
   - **Tier 3** is the rest.
   - A tier runs only if every earlier tier fully passed. The first failing case decides the verdict.
   - The whole evaluation has a sandbox-time budget (`JUDGE_EVALUATION_BUDGET_MS`, default 120 s). A tier with cases that never ran (budget used up, or CodeBox's per-request duration cap reached) never passes: the verdict is Time Limit Exceeded, with `firstFailure.testIndex: null` and `firstFailure.budgetExceeded` telling whether the budget was the reason.
7. **Verdict mapping** from the first failure: `Time Limit Exceeded` → `TIME_LIMIT_EXCEEDED`; `Memory Limit Exceeded` → `MEMORY_LIMIT_EXCEEDED`; `Compilation Error` → `COMPILATION_ERROR`; `Runtime Error` and `Output Limit Exceeded` → `RUNTIME_ERROR`; anything else (`Wrong Answer`, `Cancelled`) → `WRONG_ANSWER`. No failure gives `ACCEPTED`.
8. For an accepted submission, **static complexity analysis** starts as soon as judging ends (other verdicts are not analysed). Meanwhile the verdict is saved on the submission row first (`status`, `passedCount`, `totalCount`, `time` = `"<maxCpuMs>ms"`, `memory` = max KB); a failure there is 503 `SUBMISSION_STORAGE_UNAVAILABLE`. Then, for an accepted submission only, these run in parallel:
   - **Rewards chain**: on a first solve, insert `user_problem_progress` and raise score, rating and tier ([§20](#20-gamification-rules)). Then, first solve or not, try the daily-problem reward: +2 coins and the streak, if this problem is today's daily problem and it is the user's first completion of it.
   - **Solved count**: on a **first** solve, recomputes `problems.solvedCount`.
9. If the submission is accepted and profiling is enabled for the problem and language, it queues an empirical complexity profile (background job).
10. Caches the full result in memory for 30 minutes so polling can return per-testcase results.

**Synchronous 200 response**

```json
{
  "success": true,
  "submissionId": "cm3x9…",
  "verdict": "ACCEPTED",
  "status": "ACCEPTED",
  "tierReached": "Tier 3 (Optimal)",
  "passedCount": 5,
  "totalCount": 5,
  "time": "4ms",
  "memory": 3584,
  "results": [
    { "testIndex": 0, "input": "4 9\n2 7 11 15", "expected": "0 1", "actual": "0 1", "passed": true, "isVisible": true,
      "time": 3, "timeMs": 3, "cpuTimeMs": 3, "wallTimeMs": 4, "memory": 3520, "memoryKb": 3520, "inputBytes": 13,
      "status": "Accepted", "errorText": null },
    { "testIndex": 2, "isVisible": false, "passed": true, "status": "Accepted", "time": 2, "memory": 3500 }
  ],
  "firstFailure": null,
  "complexity": { "time": { "bestEstimate": "O(n)", "confidence": "high" }, "space": { "bestEstimate": "O(n)", "confidence": "medium" }, "summary": "…" },
  "complexityProfile": null,
  "reward": {
    "awarded": true, "points": 10, "scoreDelta": 100, "coinsEarned": 0,
    "stats": { "rating": 830, "tier": "Pulse II", "score": 10, "scoreUnits": 100, "coins": 101, "streak": 0, "longestStreak": 0 }
  },
  "rewardError": false,
  "dailyProblemReward": { "granted": false, "coins": 0 },
  "problem": { "slug": "two-sum", "title": "Two Sum" }
}
```

**Field reference**

| Field | Meaning |
|---|---|
| `submissionId` | `submissions.id` (cuid) |
| `verdict` / `status` | `SubmissionVerdict` |
| `tierReached` | Highest fully passed tier: `Tier 0 (Failed)` → `Tier 1 (Brute Force)` → `Tier 2 (Better)` → `Tier 3 (Optimal)`. Small problems have empty tiers: with 1 testcase an accepted submission shows `Tier 1 (Brute Force)`, and with 2 it shows `Tier 2 (Better)`. |
| `passedCount` / `totalCount` | Passed cases / **all** testcases. Cases in tiers that never ran count as not passed. |
| `time` | String `"<n>ms"`: the maximum CPU time over the executed cases |
| `memory` | Number: the maximum KB over the executed cases |
| `results` | **Only the executed cases**, in order. The failing tier is included in full; later tiers are omitted, as are cases that never ran (skipped after a definitive TLE, or after the evaluation budget ran out). **Hidden cases are redacted** to `{ testIndex, isVisible: false, passed, status, time, memory }`. Visible cases carry everything. |
| `firstFailure` | `null` when accepted. Otherwise `{ testIndex, status, errorText, input?, expected?, actual?, message }`. For a hidden case, `input`, `expected` and `actual` are omitted, `errorText` is `null`, and `message` is `"Failed on hidden evaluation test case #<k>."`, where `k` is the 1-based position among executed results. For a visible case, `message` is `"Failed sample test <k>: expected '<e>', got '<a>'"`. When the tier failed only because cases never ran: `{ testIndex: null, status: "Time Limit Exceeded", budgetExceeded: boolean, errorText: null, message }`. |
| `complexity` | `ComplexitySummary` (static analysis). **Present only when the verdict is `ACCEPTED`** (and the analysis produced a result); the key is absent otherwise. |
| `complexityProfile` | `null`, or `{ "status": "PENDING", "url": "/api/execution/submissions/<id>/complexity" }` when an empirical profile was queued |
| `reward` | `SolveReward`, or `null` when not accepted. On a re-solve: `{ awarded: false, points: 0, scoreDelta: 0, coinsEarned: 0, stats }`. When the daily-problem reward was granted too, `coinsEarned` includes the +2, and `stats.coins`, `stats.streak` and `stats.longestStreak` are the new values. |
| `rewardError` | `true` if saving the reward failed. The verdict itself is still valid. |
| `dailyProblemReward` | `{ granted, coins }`. `granted: true, coins: 2` only on the first accepted submission of the daily problem of the IST day the code was **submitted** on (judging may finish after midnight). |

**Failing example** (hidden case, Wrong Answer in tier 2)

```json
{
  "success": true, "submissionId": "cm3y…", "verdict": "WRONG_ANSWER", "status": "WRONG_ANSWER",
  "tierReached": "Tier 1 (Brute Force)", "passedCount": 2, "totalCount": 5, "time": "3ms", "memory": 3500,
  "results": [ { "testIndex": 0, "isVisible": true, "passed": true, "status": "Accepted", "…": "…" },
               { "testIndex": 1, "isVisible": true, "passed": true, "status": "Accepted", "…": "…" },
               { "testIndex": 2, "isVisible": false, "passed": false, "status": "Wrong Answer", "time": 2, "memory": 3480 } ],
  "firstFailure": { "testIndex": 2, "status": "Wrong Answer", "errorText": null, "message": "Failed on hidden evaluation test case #3." },
  "complexityProfile": null,
  "reward": null, "rewardError": false, "dailyProblemReward": { "granted": false, "coins": 0 },
  "problem": { "slug": "two-sum", "title": "Two Sum" }
}
```

**Asynchronous 202 response**

```json
{
  "success": true,
  "submissionId": "cm3x9…",
  "verdict": "QUEUED",
  "status": "QUEUED",
  "pollUrl": "/api/execution/submissions/cm3x9…",
  "message": "Submission received and queued for execution.",
  "problem": { "slug": "two-sum", "title": "Two Sum" }
}
```

A duplicate of a submission that is still being judged gets that submission's 202 body with `"deduplicated": true` added.

Judging continues in the same backend process; there is no external queue. The request keeps its in-flight slot until background judging ends. If background judging crashes, the row becomes `status: "ERROR"`.

**Errors**: everything listed for Run, plus 503 `SUBMISSION_STORAGE_UNAVAILABLE` (submission row or verdict could not be saved), 429 `RATE_LIMITED` for more than 6 submissions per minute, and 429 `SUBMISSION_IN_PROGRESS` when 2 of your submissions are already `PROCESSING`. In synchronous mode, CodeBox failures surface as HTTP 503 or 500 and the submission row is marked `ERROR`.

### 13.3b `GET /api/execution/submissions?problem=<slug>&limit=`

The caller's finished submissions, newest first: `{ success, submissions: [{ id, language, mode, status, passedCount, totalCount, createdAt, tier, problem: { slug, title }, code? }] }`. `code` is included only with `problem`. `limit`: default 50; at most 50 with `problem`, 300 without. `mode` (`relaxed` or `strict`) is what the client sent in the submit body: it is shown in the history and never changes a reward.

### 13.4 `GET /api/execution/submissions/:id` — Owner · `pollLimiter` (240 per minute per user)

Polls a submission. It returns **404 `SUBMISSION_NOT_FOUND`** "Submission not found." when the id does not exist **or** belongs to someone else. Submissions without an owner (`userId = null`) can never be polled.

**200**

```json
{
  "success": true,
  "submission": {
    "id": "cm3x9…", "problemId": "cm…", "language": "cpp", "mode": "strict",
    "verdict": "ACCEPTED", "status": "ACCEPTED",
    "tierReached": "Tier 3 (Optimal)",
    "passedCount": 5, "totalCount": 5, "time": "4ms", "memory": 3584, "createdAt": "…",
    "firstFailure": null,
    "results": [ /* same redaction as submit */ ],
    "complexity": { /* ComplexitySummary */ },
    "complexityProfile": { "status": "COMPLETED", "timeComplexity": "O(n)", "spaceComplexity": "O(1)", "confidence": "High", "url": "/api/execution/submissions/cm3x9…/complexity" },
    "reward": { /* SolveReward */ },
    "rewardError": false,
    "dailyProblemReward": { "granted": false, "coins": 0 },
    "problem": { "slug": "two-sum", "title": "Two Sum" }
  }
}
```

**Polling guidance**: poll about every 1 s while `status === "PROCESSING"`. Terminal statuses are `ACCEPTED`, `WRONG_ANSWER`, `TIME_LIMIT_EXCEEDED`, `MEMORY_LIMIT_EXCEEDED`, `RUNTIME_ERROR`, `COMPILATION_ERROR` and `ERROR`.

Data sources:

- `id`, `status`, counts, `time`, `memory` and `createdAt` come from the **database**.
- `results`, `firstFailure`, `tierReached`, `reward`, `dailyProblemReward` and `complexity` come from an **in-memory cache** (30 minutes, at most 2,000 entries and 32 MB, per backend instance). After it expires, after a restart, or on another instance:
  - `results` is `[]`, `firstFailure` and `reward` are `null`, and `complexity` is absent;
  - `tierReached` is re-derived from the counts: ACCEPTED → Tier 3; `passed ≥ floor(total × 0.7)` → Tier 2; `passed ≥ floor(total × 0.35)` → Tier 1; else Tier 0.
- `complexity` is only ever present for `ACCEPTED` submissions.
- `complexityProfile` comes from the cache, or for ACCEPTED submissions from the `complexity_profiles` table: `{ status, timeComplexity, spaceComplexity, confidence, url }`.
- `rewardError` is currently always `false` in poll responses, because it is not copied from the cache.
- `time` defaults to `"0ms"` and `memory` to `0` while the submission is processing.

### 13.5 `GET /api/execution/submissions/:id/complexity` — Owner · `pollLimiter`

Returns the **empirical** complexity profile of an accepted submission. The profile is measured by running the solution on growing generated inputs in the background. It is enabled only when `COMPLEXITY_PROFILING_ENABLED=true`, and currently only for problem `add-two-numbers` in `cpp`. Ownership rules are the same as 13.4.

**200 when no profile exists**

```json
{ "success": true, "submissionId": "cm…", "status": "UNAVAILABLE",
  "reason": "Complexity profiling is disabled." }
```

The `reason` is one of:

- "Only accepted submissions are profiled."
- "Complexity profiling is disabled."
- "Complexity profiling is not available for this problem/language yet."
- "Profiling was not scheduled for this submission."

**200 when a profile exists**

```json
{
  "success": true,
  "submissionId": "cm…",
  "status": "COMPLETED",
  "language": "cpp",
  "time":  { "complexity": "O(n)", "confidence": "High", "method": "reference-normalized" },
  "space": { "complexity": "O(1)", "confidence": "High", "kind": "auxiliary (estimate)", "outputSpace": "O(n)" },
  "confidence": "High",
  "worstCase": true,
  "notes": [ "Worst-case inputs: All-9 digit lists: a carry at every position and an n+1 node result.", "Space is an estimate: …" ],
  "inputSizes": [250, 500, 1000, 2000, 4000, 8000, 16000],
  "measurements": {
    "time":  [ { "n": 250, "functionNs": 4100, "referenceNs": 3900, "repetitionsNs": [4100, 4200, 4150], "spread": 0.02 } ],
    "space": [ { "n": 250, "auxiliaryBytes": 0, "heapBytes": 4016, "stackBytes": 96, "outputBytes": 4016, "peakRssKb": 3600, "baselineRssKb": 3550 } ],
    "fits":  { "time": [ /* model fits */ ], "space": [ /* model fits */ ] },
    "raw":   [ /* per-size raw measurements */ ]
  },
  "failureReason": null,
  "attempts": 1,
  "durationMs": 2400,
  "createdAt": "…", "updatedAt": "…"
}
```

- `status` is `PENDING`, `RUNNING`, `COMPLETED`, `INCONCLUSIVE` or `FAILED`.
- `time` and `space` are `null` until known. `time.method` is `"reference-normalized"` (timed against a reference O(n) implementation) or `"raw"`.
- `measurements` is `null` until the status is `COMPLETED`, `INCONCLUSIVE` or `FAILED`.
- The confidence values here are capitalised: `High`, `Medium`, `Low` or `Inconclusive`.

### 13.6 `POST /api/execution/analyze-complexity` — Protected · analyze limiter (20/min)

Static (no execution) time and space complexity estimate. It is **not** subject to the in-flight limit.

The analyzer runs in a worker-thread pool ([src/services/complexityPool.js](src/services/complexityPool.js)) with a hard per-job budget (`COMPLEXITY_TIMEOUT_MS`, default 2000 ms). Inputs that would take longer return `status: "unknown"` with the limitation "Analysis exceeded … ms"; they never block the API. The same applies to the analysis attached to accepted submit responses.

**Body**: `{ "code" | "userCode" | "source_code": string, "language" | "lang": string (default "python"), "slug" | "problemSlug": string (accepted but unused) }`. Code over 64 KB gives 413 `CODE_TOO_LARGE`. The language accepts the same names as Run (§13.2); any other value gives 422 `UNSUPPORTED_LANGUAGE`.

**200**

```json
{
  "success": true,
  "complexity": {
    "version": "3.0.1",
    "status": "completed",
    "summary": "Time: O(n), Space: O(n) auxiliary, O(1) output (O(n) total)",
    "time":  { "bestEstimate": "O(n)", "confidence": "high", "asymptoticClass": "LINEAR" },
    "detectedPatterns": ["linear_traversal"],
    "space": { "bestEstimate": "O(n)", "auxiliary": "O(n)", "output": "O(1)", "total": "O(n)", "confidence": "medium" }
  }
}
```

When the analyzer cannot parse the code: `{ "version": "3.0.1", "status": "unknown", "summary": "Complexity analysis unavailable", "limitations": ["<reason>"] }`.

**400 `MISSING_CODE`** when the code is empty. Results are cached in memory by SHA-256 of the normalised code, language and analyzer version.

---

## 14. Daily problem — `/api/daily-problem`

Service: [src/services/dailyProblemService.js](src/services/dailyProblemService.js). Handlers: [src/controllers/dailyProblem.controller.js](src/controllers/dailyProblem.controller.js). Ops script: `node scripts/dailyProblem.js status | ensure | prune-future [--apply]`.

**How it works**

- **One problem per IST calendar day**, the same for every user (table `daily_problems`, unique `istDate`). A row is never changed or deleted by the app once created, so history shows exactly what users saw. Problems that were a daily problem cannot be deleted (`ON DELETE RESTRICT`).
- **Selection** (`pickDailyProblem`): only problems with at least one testcase. A problem featured in the last 7 days (or tomorrow, if already assigned) is skipped; with a small pool the window shrinks, but yesterday's problem is avoided whenever 2+ problems exist. Among the rest, the least-featured problems win, at random. So every problem is featured once, in random order, before any repeats, and new problems come up soon after they are added.
- **Assignment**: the scheduler creates **today's and tomorrow's** rows at startup and at the top of every hour (Asia/Kolkata), so the next day's problem exists before midnight. A request for a day without a row creates it on the spot. Creation is safe across instances (`INSERT … ON CONFLICT DO NOTHING`, then read back).
- **Refresh**: the day changes at 00:00 IST. Rows are cached in memory for 5 minutes per instance.
- **Completion**: the first **ACCEPTED** submission of a day's problem by a logged-in user, *submitted* during that IST day, grants +2 coins and advances the streak ([§20](#20-gamification-rules)), once per user per day. Enforced by the `daily_problem_completions` primary key and the partial unique index `coin_transactions_daily_problem_unique`.
- **Streak decay**: at 00:05 IST (and at startup), streaks whose last completion is older than yesterday are set to 0, so `users.streak` is always the live value.

### 14.1 `GET /api/daily-problem` — Optional

**200**

```json
{
  "success": true,
  "istDate": "2026-11-23",
  "problem": { "id": "cm…", "slug": "two-sum", "title": "Two Sum", "difficulty": "Easy", "tags": ["Array"], "solvedCount": 37 },
  "reward": { "coins": 2, "streak": 1 },
  "completed": false,
  "completedAt": null,
  "streak": 3,
  "longestStreak": 5,
  "nextRefreshAt": "2026-11-23T18:30:00.000Z",
  "nextRefreshMs": 41234567
}
```

- `completed` is true when the caller has a `daily_problem_completions` row for today's problem; `completedAt` is when it was recorded, or `null`.
- `streak` and `longestStreak` are the caller's (0 for anonymous callers).
- `nextRefreshAt` is the next 00:00 IST; `nextRefreshMs` is the milliseconds until then.
- Use `problem.slug` to open the problem with `GET /api/problems/:slug`.

**Errors**: 503 `NO_ELIGIBLE_PROBLEMS` (no problem has testcases).

### 14.2 `GET /api/daily-problem/history` — Optional

**Query**: `page` (default 1, range 1–10000) and `limit` (default 30, range 1–100).

**200**

```json
{
  "success": true, "page": 1, "limit": 30, "total": 45, "totalPages": 2,
  "history": [
    { "istDate": "2026-11-23", "completed": true, "completedAt": "…",
      "problem": { "id": "cm…", "slug": "two-sum", "title": "Two Sum", "difficulty": "Easy", "tags": ["Array"], "solvedCount": 37 } }
  ]
}
```

Only days up to and including today are listed (tomorrow's row already exists and is never shown). Entries are ordered newest first. `completed` is false for anonymous callers.

---

## 15. Coins — `/api/coins`

Controller: [src/controllers/coin.controller.js](src/controllers/coin.controller.js). Service: [src/services/coinService.js](src/services/coinService.js). This service is the only code that writes `users.coins` and `coin_transactions`.

### 15.1 `GET /api/coins/balance` — Protected

**200**: `{ "success": true, "coins": 142, "streak": 3, "longestStreak": 5, "lastLoginISTDate": "2026-11-22" }`

`lastLoginISTDate` falls back to the IST date of `lastStreakDate` when it is null.

### 15.2 `GET /api/coins/history` — Protected

**Query**: `limit` (default 20, clamped to 1–50; non-numeric values become 20) and `offset` (default 0, minimum 0).

The response also has `hasMore`: `true` when older entries exist past this page.

**200**

```json
{
  "success": true,
  "transactions": [
    { "id": "cm…", "amount": 2,    "type": "DAILY_PROBLEM",  "referenceId": "cm3x9…(submissionId)", "istDate": "2026-11-22", "balanceAfter": 104, "createdAt": "…" },
    { "id": "cm…", "amount": 1,    "type": "DAILY_LOGIN",    "referenceId": "2026-11-22",           "istDate": "2026-11-22", "balanceAfter": 102, "createdAt": "…" },
    { "id": "cm…", "amount": -450, "type": "THEME_PURCHASE", "referenceId": "<themeId>",            "istDate": "2026-11-21", "balanceAfter": 12,  "createdAt": "…" }
  ]
}
```

Entries are ordered newest first. The transaction types are `DAILY_LOGIN` (+1), `DAILY_PROBLEM` (+2) and `THEME_PURCHASE` (−price).

---

## 16. Theme store — `/api/themes`

Controller: [src/controllers/theme.controller.js](src/controllers/theme.controller.js). The catalogue is defined in [src/data/storeThemes.js](src/data/storeThemes.js) and upserted into the `themes` table once per process, on first use. All routes are **Protected**; buy and apply also use `sessionLimiter` (20 per 15 min).

| slug | name | price | previewColor |
|---|---|---|---|
| `default` | Default | 0 (`isDefault`) | `#2F7BFF` |
| `orbit` | Orbit | 450 | `#35E6FF` |
| `frost` | Frost | 400 | `#EEF0FA` |
| `editorial` | Editorial | 400 | `#F7F4EE` |
| `mono` | Monochrome | 350 | `#161616` |
| `pearl` | Pearl | 350 | `#ECECEE` |
| `arcade` | Arcade | 800 | `#FF2E97` |
| `racer` | Racer | 800 | `#FF1E1E` |
| `anime` | Sakura Manga | 700 | `#FF4F8B` |
| `comic` | Hero Comic | 700 | `#E5232B` |
| `storybook` | Storybook Kingdom | 700 | `#C9922E` |

### 16.1 `GET /api/themes`

**200**

```json
{
  "success": true,
  "coins": 142,
  "themes": [
    { "id": "…", "slug": "default", "name": "Default", "price": 0, "previewColor": "#2F7BFF", "isDefault": true,
      "owned": true, "applied": true, "canAfford": true }
  ]
}
```

- Themes are ordered by price ascending.
- `owned` is true for the default theme or a purchased theme.
- `applied` is true when the theme is the user's `activeThemeId`. If the user has no active theme, the default theme is applied.
- `canAfford` is `coins >= price`.

### 16.2 `GET /api/themes/me`

**200**: `{ "success": true, "coins": 142, "activeTheme": "orbit", "ownedThemes": ["orbit"] }`

`activeTheme` is `"default"` when none is set. `ownedThemes` lists purchased slugs only; the default theme is not included unless it was bought.

### 16.3 `POST /api/themes/:slug/buy`

**What the backend does**

1. The slug must be in the static catalogue, otherwise 404 `NOT_FOUND` "Theme not found".
2. The default theme and any free theme cannot be bought: 400 `ALREADY_OWNED` "Default or free themes cannot be purchased."
3. In one transaction:
   - If the theme is already owned: 400 `ALREADY_OWNED` with `details: { owned: true }`.
   - An atomic conditional debit (`coins >= price`) **also sets `activeThemeId`**, so buying automatically applies the theme. Insufficient coins give 400 `INSUFFICIENT_COINS` with `details: { required, have }`.
   - Writes a `THEME_PURCHASE` coin transaction with `amount = −price`.
   - Creates the `user_themes` row.

**200**

```json
{
  "success": true,
  "message": "Bought Orbit",
  "theme": { "slug": "orbit", "applied": true, "owned": true },
  "coins": 12,
  "stats": { /* UserHeaderStats */ }
}
```

A concurrent double-buy that hits the unique index is also reported as 400 `ALREADY_OWNED`. A missing user gives 404 `USER_NOT_FOUND`.

### 16.4 `PUT /api/themes/apply`

**Body**: `{ "slug": "orbit" }`

| Status | Code | When |
|---|---|---|
| 400 | `BAD_REQUEST` | "slug required" |
| 404 | `NOT_FOUND` | unknown slug |
| 403 | `FORBIDDEN` | "You don't own this theme, buy first" (the default theme is always allowed) |

**200**: `{ "success": true, "activeTheme": "orbit", "message": "Orbit applied" }`

---

## 17. Rankings — `/api/rankings`

Controller: [src/controllers/ranking.controller.js](src/controllers/ranking.controller.js).

### `GET /api/rankings` — Optional auth · 60 requests per minute

**Query**

| Param | Meaning |
|---|---|
| `scope` | `global` (default), `college`, `batch`, `state` or `country`. Non-global scopes **require a token** (401 otherwise); an unknown scope is 400 `INVALID_SCOPE`. A scope filters only when the matching value param is also sent. |
| `college` / `batch` / `state` / `country` | Exact, case-sensitive value for the chosen scope |
| `limit` | Default 50, clamped to 1–100 |
| `page` | Default 1. `rank` continues across pages. The response also has `total`, `page`, `limit` and `totalPages`. |

**200 (anonymous)**: a minimal public view

```json
{
  "success": true,
  "count": 2,
  "data": [
    { "rank": 1, "name": "Asha", "score": 1850, "rating": 1310, "streak": 4, "strictPercent": 0, "tier": "Aurora I", "isCurrentUser": false }
  ]
}
```

**200 (with a token)**: the caller's own row has `isCurrentUser: true` and always shows its own `college`, `branch`, `batch`, `state`, `country`. Other users' rows show the regional fields chosen by `LEADERBOARD_REGIONAL_FIELDS`: `all` (default, all five), `none`, or a comma-separated subset such as `college,batch`.

- Internal user ids and account creation dates are never returned.
- Users are sorted by `score` descending (`score` is **scoreUnits**; divide by 10 for points), ties by account age. `rank` is the position in this list.
- No pagination offset is available.
- `tier` here is the **stored** tier, updated on each first solve, which can differ from the computed `stats.tier`.
- There is no `branch` scope.

---

## 18. Study material — `/api/study`

Controller: [src/controllers/study.controller.js](src/controllers/study.controller.js). Content is loaded from `study-material/**.json` by `npm run study:sync` ([scripts/upload-study.js](scripts/upload-study.js)).

### 18.1 `GET /api/study/subjects` — Public

**200** (bare array, ordered by `order`)

```json
[ { "id": "cm…", "slug": "dbms", "name": "DBMS", "description": "…", "icon": "…", "order": 1, "createdAt": "…", "_count": { "chapters": 16 } } ]
```

### 18.2 `GET /api/study/subjects/:subjectSlug` · alias `/api/study/subjects/:subjectSlug/chapters` — Public

**200** (bare object)

```json
{ "id": "cm…", "slug": "dbms", "name": "DBMS", "description": "…", "icon": "…", "order": 1, "createdAt": "…",
  "chapters": [ { "id": "cm…", "slug": "01-er-model", "name": "ER Model", "subjectId": "cm…", "order": 1, "_count": { "topics": 2 },
    "topics": [ { "id": "cm…", "slug": "what-is-er-model", "name": "What is ER Model", "order": 1 } ] } ] }
```

`topics` lists the **published** topics of each chapter, so a contents list needs only this request. `_count.topics` also counts unpublished ones.

**404**: "Subject not found." (code `NOT_FOUND`)

### 18.3 `GET /api/study/chapters/:chapterId/topics` — Public

**200** (bare array of **published** topics, ordered by `order`): `[ { "id": "cm…", "slug": "what-is-er-model", "name": "What is ER Model", "order": 1 } ]`

An unknown chapter id returns `[]`, not 404.

### 18.4 `GET /api/study/topics/:topicSlug` — Public

**200** (bare object)

```json
{
  "id": "cm…", "slug": "what-is-er-model", "name": "…", "chapterId": "cm…", "order": 1,
  "content": "# Markdown lesson …", "isPublished": true, "createdAt": "…",
  "mcqs": [ { "id": "cm…", "question": "…", "options": ["A", "B", "C", "D"], "difficulty": "Easy", "order": 1 } ],
  "chapter": { "id": "cm…", "slug": "…", "name": "…", "subjectId": "…", "order": 1,
               "subject": { "id": "…", "slug": "dbms", "name": "DBMS", "description": "…", "icon": "…", "order": 1, "createdAt": "…" } }
}
```

- Neither `correctIndex` nor `explanation` is returned here; both come back from submit (18.5) for the answered questions.
- Topic slugs are unique only within a chapter, so the first match wins.
- Only published topics are returned. An unpublished or unknown slug gives **404** "Topic not found."

### 18.5 `POST /api/study/topics/:topicSlug/submit` — Protected · `quizLimiter`

**Body**: `{ "answers": { "<mcqId>": <optionIndex: number> } }`. Each answer must be an integer **number** from 0 to (number of options − 1); a string, a fraction or an out-of-range index gives 400 `INVALID_ANSWERS`. Keys that are not MCQ ids of the topic are ignored. The `submitLimiter` counter (6 per minute) is shared with code submissions.

**200**

```json
{
  "success": true, "userId": "…", "topicSlug": "what-is-er-model", "score": 3, "answered": 4, "total": 5,
  "result": [ { "mcqId": "cm…", "isCorrect": true, "correctIndex": 2, "explanation": "…" } ]
}
```

`result` (and so `correctIndex`) covers **only the questions that were answered**; an empty answer sheet cannot read out the answer key. Grading only: **no progress is persisted**.

**Errors**: 400 `INVALID_ANSWERS` (not an object, or an invalid option index), 400 `NO_ANSWERS` (no question of the topic answered), 401 `UNAUTHORIZED`, 404 `NOT_FOUND` "Topic not found." (also for unpublished topics), 429 `RATE_LIMITED`.

---

## 19. Social / GitHub OAuth — `/api/social`

Controller: [src/controllers/social.controller.js](src/controllers/social.controller.js). Only provider `github` can be linked. The callback (§19.2) is shared with Continue with Google / GitHub sign-in ([§8.10](#810-continue-with-google--github)), which also uses `google`.

### 19.1 `GET /api/social/:provider/link-url` — Protected · `sessionLimiter`

**200**: `{ "url": "https://github.com/login/oauth/authorize?client_id=…&redirect_uri=<BACKEND_URL>/api/social/github/callback&scope=read%3Auser+user%3Aemail&state=<jwt>" }`

- `state` is an HS256 JWT `{ purpose: "link", userId, provider, nonce }` signed with `OAUTH_STATE_SECRET`, valid for **10 minutes**.
- **503 `OAUTH_NOT_CONFIGURED`** when `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` (or, in production, `BACKEND_URL`) is unset.
- **404 `UNKNOWN_PROVIDER`** for any provider other than `github`.

The frontend should navigate the browser to `url`.

### 19.2 `GET /api/social/:provider/callback` — Public · `oauthCallbackLimiter` (20 per 15 min per IP) (the provider redirects the browser here)

**Query**: `code`, `state`, and optionally `error`.

**What the backend does**

1. The redirect target is the first `FRONTEND_URL` origin (outside production, `http://localhost:5173` when `FRONTEND_URL` is unset). No caller-supplied redirect is accepted. Responses carry `Referrer-Policy: no-referrer` and `Cache-Control: no-store`.
2. Validates `code` and `state`, verifies the state JWT, and checks the provider and configuration. A state with `purpose: "login"` belongs to sign-in (§8.10, providers `google` and `github`); any other state is linking (`github` only).
3. Exchanges the code with the provider and reads the profile. GitHub: `https://github.com/login/oauth/access_token`, then `/user` and `/user/emails` (the primary verified email). Google: `https://oauth2.googleapis.com/token`, then the OpenID `userinfo` endpoint (`email_verified` must be true for the email to count as verified). Each provider call has a 10 s timeout.
4. **Does not link or sign in.** The callback is a plain browser navigation and cannot prove which Calibr8 session or tab completed the provider step, so it seals the profile into an encrypted (AES-256-GCM), 2-minute, one-time code.

**Result**: always a **302 redirect**:

- linking success: `<frontend>/?link_code=<code>&provider=github` → the frontend calls §19.3
- sign-in success: `<frontend>/?auth_code=<code>&provider=<name>` → the frontend calls `POST /api/auth/oauth/complete` (§8.10)
- failure: `<frontend>/?link_error=<CODE>`, or `?auth_error=<CODE>` for a sign-in state

| `link_error` | Meaning |
|---|---|
| `CANCELLED` | user denied, or `code`/`state` missing |
| `EXPIRED` | state JWT invalid, older than 10 minutes, or already used (each state is accepted once per instance) |
| `UNKNOWN_PROVIDER` | provider not allowed for this flow (linking: github; sign-in: google, github) |
| `CONFIGURATION` | that provider's client id / secret missing |
| `AUTH_FAILED` | token exchange failed, or the provider returned no account id |
| `SERVER_ERROR` | anything else (network) |

### 19.3 `POST /api/social/:provider/complete` — Protected · `sessionLimiter`

**Body**: `{ "code": "<link_code>" }`

Links the GitHub account to the **signed-in** user, who must be the user that called `link-url` (this defeats link CSRF: a victim sent an attacker's authorize URL comes back in their own session, which does not match).

**200**: `{ "success": true, "linked": "github", "account": SocialAccount }`

| Error | Meaning |
|---|---|
| 400 `LINK_CODE_INVALID` | tampered, expired (2 min) or already used code, a sign-in code, or provider mismatch |
| 403 `LINK_ACCOUNT_MISMATCH` | the code was issued for a different user |
| 409 `ALREADY_LINKED` | this GitHub account belongs to another Calibr8 user |

### 19.4 `DELETE /api/social/:provider` — Protected · `sessionLimiter`

Deletes the caller's link for that provider (lowercased). An account without a password (§8.10) must keep at least one sign-in provider: removing its last one is 400 `LAST_SIGN_IN_METHOD`.

**200**: `{ "success": true, "count": { "count": 1 } }`. ⚠ `count` is the Prisma result object: read `count.count`. It is `0` when nothing was linked; that is not an error.

---

## 20. Gamification rules

### 20.1 Points and score (first accepted solve of a problem only)

Source: [src/utils/acceptedSubmissionReward.js](src/utils/acceptedSubmissionReward.js).

- "First solve" means the `user_problem_progress` row does not exist yet; its primary key is `(userId, problemId)`. Later accepted submissions of the same problem award nothing.

A solve awards `problems.points`, editable per problem. The values below are only the starting values for new problems.

| Difficulty | `points` | `users.score` increment (scoreUnits = points × 10) |
|---|---|---|
| Easy (or unknown) | 10 | +100 |
| Medium | 15 | +150 |
| Hard | 25 | +250 |

`stats.score` is `floor(scoreUnits / 10)`, the sum of points.

### 20.2 Rating (Elo-style, first solve only)

```
problemRating = { easy: 800, medium: 1200, hard: 1600 }[difficulty] ?? 800
expected      = 1 / (1 + 10 ^ ((problemRating − userRating) / 400))
K             = 60 if solvedProblems (including this one) ≤ 10, else 32
newRating     = max(0, round(userRating + K × (1 − expected)))
```

Rating only goes up when solving. Examples starting from 800: Easy gives 830, Medium gives 855, Hard gives 859.

Before the first solve, onboarding sets the rating to the calibration average; after it, onboarding no longer changes the rating ([§11.1](#111-post-apionboarding--alias-put-apionboardinglevels)).

### 20.3 Tier labels (from rating)

`tierIndex = clamp(floor((rating − 700) / 200), 0, 5)`. Division = `clamp(floor((rating − tierFloor) / 66.67), 0, 2)`, where `tierFloor = 700 + 200 × tierIndex`.

| Rating | Tier | Divisions |
|---|---|---|
| < 900 | Pulse | I ≤ 766 · II 767–833 · III 834–899 (below 700 is always I) |
| 900–1099 | Flux | I +0–66 · II +67–133 · III +134–199 |
| 1100–1299 | Prism | same offsets |
| 1300–1499 | Aurora | same offsets |
| 1500–1699 | Eclipse | same offsets |
| ≥ 1700 | Zenith | I 1700–1766 · II 1767–1833 · III ≥ 1834 |

`stats.tier` is always computed from the rating. `users.tier` is stored, defaults to `"Prism I"`, and is rewritten on a first solve and by onboarding before the first solve.

### 20.4 Coins

| Event | Amount | Rule |
|---|---|---|
| New account | starts at **100** | DB default |
| Daily login | **+1** | first register/login/OAuth sign-in/refresh/me/verify of the IST day; atomic claim on `users.lastLoginISTDate` |
| Daily problem | **+2** | first ACCEPTED submission of today's daily problem; one `daily_problem_completions` row per user per day |
| Theme purchase | **−price** | atomic conditional debit |
| Solving a normal problem | 0 | `coinsAwarded` is always 0 |

Every change is audited in `coin_transactions` with `balanceAfter`.

### 20.5 Streak (daily problem only)

Source: `computeDailyProblemStreak` in [src/services/streakService.js](src/services/streakService.js). All days are **IST** (Asia/Kolkata).

| Last daily-problem completion | New streak |
|---|---|
| never | 1 |
| today | unchanged (no second reward) |
| yesterday | streak + 1 |
| older | reset to 1 |

`longestStreak = max(longestStreak, streak)`. Logging in never changes the streak. The day is the IST day the code was **submitted** on, and `lastStreakDate` is that submission time; a late-judged completion for an earlier day earns coins but never moves the streak backwards. At 00:05 IST a job sets `streak = 0` for users whose last completion is older than yesterday, so the stored value is always current.

---

## 21. Data model reference

Source: [prisma/schema.prisma](prisma/schema.prisma). Table names are in parentheses.

| Model (table) | Key fields | Notes |
|---|---|---|
| `User` (`users`) | `id` uuid, `email` unique, `phone` unique?, `passwordHash` (bcrypt, or the marker `!oauth-only` for accounts created with Continue with Google / GitHub), `tokenVersion`, `name`, `difficulty?`, `rating`=800, `score`=0, `streak`=0, `longestStreak`=0, `strictPercent`=0, `tier`="Prism I", `college?`, `branch?`, `batch?`, `state?`, `country?`="India", `onboarded`=false, `preferredLanguage`="cpp" (column `preferred_language`), `coins`=100, `activeThemeId?`, `lastStreakDate?`, `lastLoginISTDate?` | indexes on `(college,score)`, `(branch,score)`, `(batch,score)`, `(state,score)`, `(country,score)`, `(score)` |
| `Topic` (`topics`) | `id` uuid, `slug` unique, `name`, `category`="CORE" | calibration topics |
| `UserTopic` (`user_topics`) | `userId`, `topicId`, `level`="easy" | unique `(userId, topicId)` |
| `SocialAccount` (`social_accounts`) | `provider`, `providerUserId`, profile fields, `stats` Json, `connectedAt` | unique `(userId, provider)` and `(provider, providerUserId)` |
| `Theme` (`themes`) | `slug` unique, `name`, `price`, `previewColor`, `cssVars?`, `isDefault` | |
| `UserTheme` (`user_themes`) | `userId`, `themeId`, `purchasedAt` | unique `(userId, themeId)` |
| `Problem` (`problems`) | `id` cuid, `problemNumber` unique autoincrement, `slug` unique, `title`, `description`, `difficulty`="Easy", `solvedCount`, `timeLimit`=1000 (ms), `memoryLimit`=256 (MB), `dsaTopicId?`, `tags` String[] | |
| `Example` (`examples`) | `problemId`, `order`, `input`, `output`, `explanation?` | statement examples |
| `Testcase` (`testcases`) | `problemId`, `testIndex`, `isVisible`, `stdinSmall`, `expectedSmall`, `sizeBytes`, `r2Key?` | unique `(problemId, testIndex)`; `r2Key` is not used at runtime |
| `CodeTemplate` (`code_templates`) | `problemId`, `language`, `code` (JSON string `{userTemplate, header, footer}` or plain code) | unique `(problemId, language)` |
| `DsaTopic` (`dsa_topics`) | `slug` unique, `name`, `order` | problem categories |
| `Submission` (`submissions`) | `id` cuid, `problemId`, `userId?`, `language`, `code`, `status`, `passedCount`, `totalCount`, `time?` ("12ms"), `memory?` (KB), `createdAt` | indexes `(problemId,status)`, `(userId,status)`, `(userId,status,createdAt)` |
| `UserProblemProgress` (`user_problem_progress`) | PK `(userId, problemId)`, `points`, `scoreAwarded`, `coinsAwarded`=0, `solvedAt` | one row per solved problem |
| `StudySubject` / `StudyChapter` / `StudyTopic` / `StudyMCQ` | slug/name/order hierarchy; `StudyMCQ.options` Json, `correctIndex` | default Prisma table names |
| `CoinTransaction` (`coin_transactions`) | `userId`, `amount`, `type`, `referenceId?`, `istDate`, `balanceAfter`, `createdAt` | indexes `(userId,createdAt)`, `(userId,type,istDate)`; partial unique `(userId,istDate)` for `DAILY_LOGIN` and for `DAILY_PROBLEM` (SQL-managed) |
| `RevokedToken` (`revoked_tokens`) | `jti` PK, `userId?`, `expiresAt` | also records used one-time OAuth codes: `oauth-nonce:<uuid>` (linking) and `oauth-login:<uuid>` (sign-in) |
| `DailyProblem` (`daily_problems`) | `istDate` unique, `problemId` (FK `ON DELETE RESTRICT`) | rows are never updated once created |
| `DailyProblemCompletion` (`daily_problem_completions`) | PK `(userId, dailyProblemId)`, `submissionId?`, `completedAt` | |
| `ComplexityProfile` (`complexity_profiles`) | `submissionId` unique, `status`, `language`, `problemSlug`, time/space complexity and confidence, `inputSizes`/`measurements`/`baseline`/`analysis` Json, `attempts`, `nextAttemptAt`, `failureReason?` | doubles as the profiling job queue |

| `Company` (`companies`) | `slug` PK, `name`, `questionCount` | company interview tags ([§26](#26-company-interview-tags--apicompanies)) |
| `InterviewQuestion` (`interview_questions`) | `slug` PK (LeetCode slug), `title`, `difficulty`, `topics` String[] (mapped to 48 names) | **not** a foreign key to `Problem`: a question is "hosted" when a `Problem` maps to its slug (see [src/data/companySlugAliases.js](src/data/companySlugAliases.js)) |
| `CompanyQuestion` (`company_questions`) | PK `(companySlug, questionSlug)`, `frequency?` Float (no time-related data is stored) | index on `questionSlug`; cascades from both parents |

All user-owned rows cascade on user delete.

> The production database (Neon) was built with `prisma db push`, and since 2026-12-06 it matches `schema.prisma` exactly (the unused `attempt_sessions` / `attempt_runs` tables were dropped: [prisma/sql/2026-12-06_sync_drop_unused.sql](prisma/sql/2026-12-06_sync_drop_unused.sql)). Apply schema changes as reviewed SQL from the drift diff (for example [prisma/sql/company_questions.sql](prisma/sql/company_questions.sql)), not with `db push`. `npm test` uses `DATABASE_URL` (the real database); tests tag and delete only their own rows.

---

## 22. Background jobs and startup behaviour

From [src/server.js](src/server.js):

| When | What |
|---|---|
| Boot, first | `enforceEnvironment()` ([src/config/validateEnv.js](src/config/validateEnv.js)): unsafe production settings stop the process (for example `TRUST_PROXY=true`, `JWT_EXPIRES_IN` over 14 days or unparsable, `NODE_TLS_REJECT_UNAUTHORIZED=0`, out-of-range limits); other problems are logged. Secret values are never printed. |
| Boot, if `DATABASE_URL` is set | `prisma.$connect()` and upsert of the 14 calibration topics from `TOPIC_CATALOG`. A failure is **fatal in production** (exit 1) and a warning elsewhere. |
| After listen | `startDailyProblemScheduler()` (skipped when `ENABLE_CRON_JOBS=false`): creates today's and tomorrow's daily problem now and at `0 * * * *` (hourly); resets broken streaks now (unless within 5 min after midnight) and at `5 0 * * *`. Both in `Asia/Kolkata`, idempotent, safe on several instances. |
| After listen | Every **1 hour**: delete expired `revoked_tokens` rows |
| After listen | `startProfilingWorker()`: no-op unless `COMPLEXITY_PROFILING_ENABLED`. Recovers stale jobs, then processes the queue. |
| After listen | CodeBox health check: `GET ${CODEBOX_URL}/health` with a 3 s timeout. **Log only.** |
| After listen, then every **5 min** | Submissions still `PROCESSING` 15 minutes after creation (abandoned by a crash/restart) are marked `ERROR` |
| Process level | `unhandledRejection` is logged; `uncaughtException` is logged and exits 1 (let the process manager restart) |
| `SIGINT` / `SIGTERM` | Stop the cron jobs and timers, stop accepting connections, wait up to **10 s** for in-flight requests, wait up to **25 s** for background (202) evaluations to store their verdicts, stop the analyzer workers, disconnect Prisma, exit 0. |
| Boot warnings | `NODE_ENV` unset; CodeBox reached over plain HTTP |
| HTTP server | `keepAliveTimeout` 65 s, `headersTimeout` 66 s, `requestTimeout` `REQUEST_TIMEOUT_MS` (default 120 s) |

---

## 23. Environment variables

See [.env.example](.env.example).

| Variable | Default | Used for |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `NODE_ENV` | – | `production` turns on the secret minimums (startup fails on weak/missing secrets), startup validation, `trust proxy`, HSTS, strict CodeBox TLS and the OAuth `BACKEND_URL` requirement. `development` / `test` add the localhost CORS origins and serve the API console. Set it explicitly. |
| `DATABASE_URL` | – | PostgreSQL. Neon adapter if the URL contains `neon.tech`. |
| `JWT_SECRET` | random per process outside production | token signing (≥ 32 characters in production, else the server refuses to start; ≥ 24 elsewhere) |
| `JWT_EXPIRES_IN` | `14d` | token lifetime |
| `SESSION_MAX_AGE_DAYS` | 90 | absolute session lifetime across refreshes |
| `OAUTH_STATE_SECRET` | random per process outside production | OAuth state and one-time link / sign-in codes; must differ from `JWT_SECRET`; ≥ 32 characters in production |
| `FRONTEND_URL` | – | comma-separated CORS origins and OAuth redirect allow-list |
| `BACKEND_URL` | `http://localhost:3000` outside production; required in production for OAuth linking and sign-in | OAuth `redirect_uri` base |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | – | GitHub OAuth (profile linking and Continue with GitHub) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | – | Google OAuth (Continue with Google) |
| `TRUST_PROXY` | 1 in production, else off | client IP for rate limits (`true` is refused in production) |
| `ENABLE_CRON_JOBS` | on | `false` disables the daily-problem scheduler; set it on every replica but one |
| `AI_PROVIDER_NAME`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | – | Server-side OpenAI-compatible Ananya adapter; provider name is a log label only |
| `AI_TIMEOUT_MS` / `AI_MAX_CANDIDATES` / `AI_DAILY_CALL_LIMIT` | 10000 / 10 / 500 | Ananya request timeout, candidate bound, and global AI-call cap per `APP_TIMEZONE` day |
| `AI_USER_DAILY_CALL_LIMIT` | 6 | AI calls per learner per day, failed ones included; beyond it 503 `AI_DAILY_LIMIT` |
| `AUTH_RATE_LIMIT_MAX` / `LOGIN_FAILURE_RATE_LIMIT_MAX` / `PASSWORD_RESET_RATE_LIMIT_MAX` | 600 / 100 / 30 | Per IP per 15 min (§5) |
| `USER_DATA_MAX_ITEMS` / `USER_DATA_MAX_BYTES` / `EXPORT_MAX_SUBMISSION_BYTES` | 3000 / 10 MB / 20 MB | Saved items per account; code in one data export |
| `DB_POOL_MAX` | 10 | Database connections per instance |
| `APP_TIMEZONE` | `Asia/Kolkata` | Timezone used for Ananya recommendation dates and AI-call accounting |
| `LEADERBOARD_REGIONAL_FIELDS` | `all` | regional fields shown in other users' leaderboard rows: `all`, `none`, or a comma-separated subset of `college,branch,batch,state,country` |
| `PROBLEM_CACHE_TTL_MS` | 60000 | resolved-problem cache (0 disables) |
| `CATALOG_CACHE_TTL_MS` | 30000 | problem catalogue cache (0 disables) |
| `CATALOG_STATS_CACHE_TTL_MS` | 300000 | acceptance-rate stats (a scan of all submissions) |
| `PROBLEM_CACHE_MAX_BYTES` | 64 MB | byte budget of the resolved-problem cache |
| `SUBMISSION_CACHE_MAX_BYTES` | 32 MB | byte budget of the submission-result cache |
| `JUDGE_MAX_CONCURRENT` / `JUDGE_MAX_QUEUE` / `JUDGE_QUEUE_TIMEOUT_MS` | 4 / 40 / 30000 | backend-wide judge admission control |
| Other security and resource limits: `JUDGE_*` (sessions, budgets, chunking, output size), `API_RATE_LIMIT_*`, `API_USER_RATE_LIMIT_MAX`, `API_AUTHENTICATED_IP_RATE_LIMIT_MAX`, `REGISTER_RATE_LIMIT_*`, `POLL_RATE_LIMIT_MAX`, `HEALTH_RATE_LIMIT_MAX`, `OAUTH_CALLBACK_RATE_LIMIT_MAX`, `PASSWORD_HASH_*`, `READINESS_CACHE_MS`, `REQUEST_TIMEOUT_MS`, `LOG_HTTP_*_MAX_PER_MINUTE`, … | see [src/config/limits.js](src/config/limits.js) | defaults and allowed ranges are in `limits.js` and documented in [.env.example](.env.example); an out-of-range value stops startup in production |
| `COMPLEXITY_WORKERS` / `COMPLEXITY_TIMEOUT_MS` / `COMPLEXITY_MAX_QUEUE` | 1 / 2000 / 50 | static analyzer worker pool |
| `SERVE_API_CONSOLE` | unset | `true` serves the `public/` API console in any environment; `false` never serves it; unset serves it only when `NODE_ENV` is `development` or `test` |
| `CODEBOX_URL`, `CODEBOX_TOKEN` | – | **required** for Run and Submit (otherwise 503) |
| `CODEBOX_ALLOW_INSECURE_HTTP` | false | allow an `http://` CodeBox URL, but only to a loopback host (any environment) or, outside production, to a private address or single-label Docker service name. Plain HTTP to any other host is refused (503). |
| `CODEBOX_MULTICASE_ENABLED` | true | C/C++ multi-case harness |
| `CODEBOX_MULTICASE_MAX_CASES` | 500 | cases per harness request |
| `CODEBOX_BATCH_EXECUTION_ENABLED` | `auto` in code (`false` in `.env.example`) | CodeBox `/batches` API: `auto` / `true` / `false` |
| `CODEBOX_BATCH_WAIT_MS` | 20000 | long-poll wait for `/batches` |
| `CODEBOX_BATCH_MAX_CASES` | 200 | maximum cases in the "all tiers in one batch" fast path |
| `CODEBOX_MAX_CONCURRENT_BATCHES` | 2 | parallel chunks per execution |
| `CODEBOX_MAX_CPU_TIME_LIMIT`, `CODEBOX_MAX_WALL_TIME_LIMIT` | 15, 20 (seconds) | sandbox limits for harness runs |
| `COMPLEXITY_PROFILING_ENABLED` | false | background empirical profiling |
| `COMPLEXITY_PROFILING_CONCURRENCY` / `_MAX_INPUT_SIZE` / `_REPETITIONS` / `_TIMEOUT_MS` / `_MAX_PENDING` / `_MAX_ATTEMPTS` | 1 / 16000 / 3 / 90000 / 50 / 3 | profiling job tuning |
| `COMPLEXITY_PROFILING_CPU_LIMIT_SEC` / `_WALL_LIMIT_SEC` / `_MEMORY_LIMIT_MB` / `_PER_RUN_LIMIT_MS` / `_STOP_ABOVE_MS` | 15 / 20 / 512 / 3000 / 1200 | profiling sandbox limits |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | – | [lib/storage.js](lib/storage.js) (Cloudflare R2). **Not imported by any runtime code.** |

---

## 24. Caching and multi-instance behaviour

Every cache below is **in-process memory**. With more than one backend instance, each instance has its own copy.

| Cache | TTL / size | Effect |
|---|---|---|
| Resolved problem (testcases + templates) | 60 s / 300 / 64 MB | Problem edits can take up to 60 s to appear in detail, run and submit. `solvedCount` is patched in place on first solves. |
| Problem catalogue | 30 s | List and categories can lag by up to 30 s. |
| Acceptance stats | 5 min | Acceptance rates can lag by up to 5 min (not rebuilt on every solve). |
| Bundled `problems/*.json` topic | forever | topic fallback |
| Submission results | 30 min / 2,000 / 32 MB | Public (hidden-stripped, clipped) per-testcase results in poll responses |
| Daily-problem rows | 5 min / 8 days | `GET /api/daily-problem` and the "is this the daily problem?" check on submit. Rows never change, so the TTL only bounds how long a manual DB edit takes to show. |
| Token revocation | revoked until expiry; not-revoked 10 s | cross-instance delay of up to 10 s for single-token logout. `tokenVersion` revocation (password change, logout-all) is immediate. |
| Theme catalogue seed | once per process | |
| Static complexity analyzer | 500 parsed / 1,000 results, keyed by hash, inside the worker threads | |
| Rate limiter and in-flight counters | windows | limits are per instance |
| Judge scheduler (sessions, slots, per-user budgets) | windows | per instance; CodeBox applies its own per-user cap and budget across instances |
| Readiness result | `READINESS_CACHE_MS` (5 s) | `/health/ready` reports a dependency change within this time plus the check timeout |
| Used OAuth states and one-time codes | until they expire (10 min / 2 min) | per instance; used codes are also recorded in `revoked_tokens`, which all instances share |
| Company list and hosted problem slugs (`/api/companies`) | 5 min | After the import or after adding a problem, `hostedCount` and `hosted` can lag by up to 5 min |
| One company's rows (`/api/companies/:slug/problems`) | 10 min / 100 companies | Filters, sorting and pages are computed from the cached rows (about 5 ms instead of about 0.5–1 s). After an import, a company page can show old data for up to 10 min (or until restart). Unknown companies are cached too |
| One problem's companies (`/api/problems/:slug/companies`) | 10 min / 2,000 problems | Same lag after an import |

---

## 25. Known quirks and gotchas

1. **Unknown routes return HTML 404**, not the JSON error shape.
2. `POST /api/problems/:slug/submit` returns 202 by default. Use `wait: true` for a synchronous verdict.
3. `POST /api/execute/submissions` is **synchronous**, unlike `POST /api/execution/submissions`, because sync mode is detected by the substring `/execute/submit` in the URL.
4. The in-flight cap (2) is shared between Run and Submit. `analyze-complexity` has its own budget.
5. `stats.tier` (computed) and `users.tier` / rankings `tier` (stored) can differ. New users show `"Prism I"` stored but `"Pulse II"` computed.
6. Poll responses lose per-test details after 30 minutes, after a restart, or on another instance. `rewardError` is always `false` in poll responses.
7. A submit whose judging fails (synchronous or asynchronous) is marked `ERROR`; rows abandoned by a crash are marked `ERROR` by the stale sweep after 15 minutes.
8. Profile text fields are trimmed, stripped of control characters and length-limited (name 60, college 120, branch 80, batch 20, state 60, country 60). `null` or `""` clears a field.
9. `DELETE /api/social/:provider` returns `count` as an object: `{ "count": { "count": 1 } }`.
10. Study MCQ submission does not persist progress, and answers must be numbers.
11. Password change revokes every existing token (store the returned `token`).
12. `GET /api/problems/:slug` → `templatesArray` exposes the judge driver (header/footer) code.
13. The JSON returned by `GET /` lists endpoints that are partly outdated.
14. `GET /api/problems` counts a problem as solved on any ACCEPTED submission with `totalCount > 0`. `GET /api/users/all` additionally requires `passedCount === totalCount`. Both conditions hold for every submission the judge marks ACCEPTED.


---

## 26. Company interview tags — `/api/companies`

Source: [src/controllers/company.controller.js](src/controllers/company.controller.js), [src/routers/company.router.js](src/routers/company.router.js).

These endpoints say which companies reported a problem in their interviews. The data is **community-reported**. It comes from two public GitHub repos, merged into `clean/company_questions_full.csv`:

- liquidslr/leetcode-company-wise-problems (snapshot 2026-10-20)
- snehasishroy/leetcode-companywise-interview-questions (snapshot 2026-08-16)

It shows that a problem was reported for a company, **not which round** it came in (online test, coding round or onsite). Word it as "Reported in X interviews".

- **Keys:** questions are keyed by **LeetCode slug**. A question is `hosted` when a `Problem` maps to it: by the same `slug`, or through [src/data/companySlugAliases.js](src/data/companySlugAliases.js) (our slug → LeetCode slug, or `null` for a problem that must show no tags). `GET /api/problems/:slug/companies` applies the same mapping. Questions not on Calibr8 yet are stored too.
- **No dates:** the source CSV has a "last asked" window, but it is deliberately not stored or returned (owner decision, 2026-12-06).
- **`frequency`:** 0 to 100, or `null`. Compare it only within one company, because the two sources use different scales.
- **Access:** all three endpoints are public and count only against the global API limit.
- **Slugs:** must match `^[a-z0-9][a-z0-9-]{0,119}$` (case-insensitive). Otherwise the response is 400 `INVALID_PARAMETER`.

### 26.1 `GET /api/companies` — Public

| Query | Default | Meaning |
|---|---|---|
| `search` | – | Substring of the name or slug, case-insensitive |
| `minQuestions` | 1 | Hide companies with fewer problems (319 of the 662 have 3 or fewer) |
| `page`, `limit` | – | Optional paging (limit max 100). Without them the whole list is returned; `total` is always the number of matches. |
| `sort` | `questions` | `questions` (most first) or `name` |
| `hostedOnly` | – | `true`: only companies with at least one problem on Calibr8 |

```json
{ "success": true, "count": 27,
  "companies": [ { "slug": "google", "name": "Google", "questionCount": 2416, "hostedCount": 9, "problemCount": 9 } ] }
```

`hostedCount` counts reported questions that we host; `problemCount` counts our problems listed by `GET /api/problems?company=<slug>`. It can be a little higher, because two of our problems may map to one question.

### 26.2 `GET /api/companies/:slug/problems` — Public

| Query | Default | Meaning |
|---|---|---|
| `topic` | – | Comma-separated topic names (case-insensitive); a problem must have **all** of them. An unknown name returns 400 |
| `difficulty` | – | Comma-separated: `Easy`, `Medium`, `Hard` |
| `hosted` | – | `true` (on Calibr8) or `false` (not yet) |
| `search` | – | Substring of the title |
| `sort` | `frequency` | `frequency`, `difficulty` (easiest first) or `title` |
| `page` / `limit` | 1 / 50 | `limit` is at most 100 |

An unknown company returns 404 `COMPANY_NOT_FOUND`.

```json
{ "success": true,
  "company": { "slug": "google", "name": "Google", "questionCount": 2416 },
  "total": 21, "page": 1, "limit": 50, "totalPages": 1,
  "problems": [ {
    "slug": "two-sum", "title": "Two Sum", "difficulty": "Easy", "topics": ["Array", "Hash Table"],
    "frequency": 100, "hosted": true,
    "problem": { "slug": "two-sum", "problemNumber": 10, "title": "Two Sum", "difficulty": "Easy" } } ],
  "filters": {
    "topics": [ { "name": "Array", "count": 81 } ],
    "difficulties": [ { "name": "Easy", "count": 21 }, { "name": "Medium", "count": 0 }, { "name": "Hard", "count": 0 } ] },
  "note": "Community-reported interview data; ..." }
```

- **`problem`:** `null` when `hosted` is `false`.
- **`filters` counts:** use every filter **except** `topic`, so they show how many problems each topic choice would give.
- **Topic names:** the 48 in [src/data/interviewTopicMap.js](src/data/interviewTopicMap.js). The source data's 175 names are mapped onto them at import, for example "Dijkstra's Algorithm" → "Shortest Path" and "Sort" → "Sorting".

### 26.3 `GET /api/problems/:slug/companies` — Public

```json
{ "success": true, "problemSlug": "two-sum", "count": 135, "match": "same",
  "top": [ { "slug": "google", "name": "Google" } ],
  "companies": [ { "slug": "google", "name": "Google", "frequency": 100 } ],
  "related": null }
```

- **`match`, `top`:** as `companyMatch` and `companies` in the problem list ([§12.1](#121-get-apiproblems--optional)).
- **`related`:** only for a problem nobody reported: `{ "topic": "Array", "difficulty": "Easy", "companies": [...] }`, the companies that ask most about that topic at that level. Never word these as having asked the problem.

Well-known companies come first: sorted by how many questions the data holds for each company (most first), then frequency, then name. Any slug works; a slug with no data returns `count: 0`.

### 26.4 Loading and refreshing the data

[scripts/import-company-questions.js](scripts/import-company-questions.js) reads `../clean/company_questions_full.csv` (or `--file=<path>`). It stores only the columns above and drops `sources`, `leetcode_number` and `last_asked`.

```bash
node scripts/import-company-questions.js --dry-run            # validate the CSV, database untouched
node scripts/import-company-questions.js --confirm=<db host>  # replace the three tables
```

- **Validation:** it refuses to load if the CSV has a duplicate pair, an empty required field, an unknown difficulty, or a question whose details differ between rows.
- **What it changes:** it replaces `company_questions`, `interview_questions` and `companies` in one transaction, so readers see either the old or the new data, never a mix. It touches nothing else.
- **Check:** afterwards it compares the row counts with the CSV.
- **Last load (2026-12-06):** 662 companies, 3,468 questions, 19,096 links.
- **Caching:** the API keeps company data in memory for up to 10 minutes (§24). After an import, restart the backend to see the new data at once.
- **Table creation:** the tables were created with [prisma/sql/company_questions.sql](prisma/sql/company_questions.sql) (additive, `IF NOT EXISTS`).

---

## 27. Ananya AI — `/api/ananya`

Router: [src/routers/ananya.router.js](src/routers/ananya.router.js); implementation: [src/services/ananyaRecommendationService.js](src/services/ananyaRecommendationService.js). The endpoint is **Protected** and limited to 5 requests per minute per user. The request body is ignored; the user id always comes from the authenticated session.

### `POST /api/ananya/daily-recommendation`

Returns the same saved recommendation for a user throughout an `APP_TIMEZONE` calendar day. It excludes previously submitted and unpublished problems, filters by the user's canonical DSA topics and per-topic rating, then asks the configured AI adapter to choose from a randomly ordered bounded candidate list. Only an AI pick is returned or saved; there is no fallback. If the AI is not configured (`AI_NOT_CONFIGURED`), the daily global AI-call limit is reached (`AI_DAILY_LIMIT`), or the AI times out or returns an invalid answer after one retry (`AI_UNAVAILABLE`), the endpoint answers 503 and saves nothing. No candidates returns without saving.

The AI receives recent result labels, topic ratings, and candidate metadata only; it is never sent testcases, expected outputs, account details, or data belonging to other users. Provider errors and credentials are not returned to the client.

**200 recommendation**

```json
{
  "status": "ok",
  "date": "2026-12-22",
  "problemId": "problem-id",
  "slug": "two-sum",
  "title": "Two Sum",
  "topic": "Array",
  "difficulty": "Medium",
  "reason": "A good next step for your practice.",
  "source": "ai"
}
```

When no published problem matches, returns `{ "status": "no_candidates", "message": "..." }`. Errors use `{ "error": "CODE", "message": "..." }`; 401 when there is no valid session and 429 when the user has exceeded the endpoint limit.

`AI_PROVIDER_NAME`, `AI_BASE_URL`, `AI_API_KEY`, and `AI_MODEL` are read only by [src/config/ananyaAi.js](src/config/ananyaAi.js). Providers must expose an OpenAI-compatible `POST {AI_BASE_URL}/chat/completions` endpoint; the built-in adapter uses `fetch` and does not add a provider SDK.

---

## 28. AI review of a submission

Implementation: [src/services/codeReviewService.js](src/services/codeReviewService.js). It uses the same AI settings as Ananya (§27).

### `POST /api/execution/submissions/:id/review`

Body: `{ "approach": "<80 to 4000 characters>" }`, the student's own explanation. The code, verdict and mode come from the stored submission, never from the request.

```json
{
  "success": true,
  "review": {
    "status": "done",
    "approach": {
      "score": 78,
      "parts": { "idea": 22, "steps": 20, "edgeCases": 14, "complexity": 22 },
      "matchesCode": true,
      "feedback": "Clear idea and a correct complexity. Say what happens with an empty list.",
      "missing": ["Empty input"]
    },
    "ai": { "score": 18, "level": "own", "reasons": ["Plain names and no comments"] },
    "explanation": "...",
    "held": false,
    "verified": true,
    "triesLeft": 0
  }
}
```

- **`approach.score`:** the sum of four parts of 25. At most 40 when the explanation does not match the code.
- **`ai`:** strict submissions only, `null` in relaxed. `score` is how likely the code was written by an AI: `own` below 40, `unsure` below 70, `likely` from 70. It is an opinion, not proof.
- **`held`:** true when `ai.score` is 70 or more and `approach.score` is below 60. Explaining the same code again (3 tries in all) can release it; the `ai` score stays as it was. Points, rating and coins never change.
- **`verified`:** strict, accepted and not held.
- **Repeats:** a strict submission is reviewed once unless it is held. A relaxed one can be reviewed again.
- **Errors:** 400 `APPROACH_TOO_SHORT`, 404 `SUBMISSION_NOT_FOUND`, 409 `SUBMISSION_NOT_JUDGED`, 429 `REVIEW_DAILY_LIMIT` (20 AI calls per user per day), 503 `AI_NOT_CONFIGURED`, `AI_DAILY_LIMIT` (reviews may use 80% of `AI_DAILY_CALL_LIMIT`) or `AI_UNAVAILABLE`.
- **Sent to the AI provider:** problem title and statement, language, verdict, code and explanation. Never the name, email or testcases.

### `GET /api/execution/submissions/:id/review`

The same `review`, `{ "status": "running" }` while it is being written, or `null`.
