import prisma from "../config/db.js";
import crypto from "crypto";
import {
  hashPassword,
  comparePassword,
  needsRehash,
  isPasswordInputTooLong,
  hasUsablePassword,
} from "../utils/bcrypt.js";
import { securityEvent } from "../utils/securityLog.js";
import { FIELD_LIMITS } from "../utils/validation.js";
import { signSessionToken, decodeToken, assertSessionWithinMaxAge, tokenAuthTime } from "../utils/jwt.js";
import { ApiError } from "../utils/ApiError.js";
import { blacklistToken } from "../utils/tokenBlacklist.js";
import { getUserHeaderStats } from "../utils/userHeaderStats.js";
import { requireEmail, requireText } from "../utils/validation.js";
import { clientIpKey } from "../utils/clientIp.js";
import {
  assertLoginAllowed,
  recordFailedLogin,
  clearFailedLogins,
} from "../middlewares/rateLimit.middleware.js";
import { grantDailyLoginReward, getCoinsEarnedToday, signupBonusTransaction } from "../services/coinService.js";
import { getISTDateString } from "../services/streakService.js";
import { clearSession, deliverSession } from "../utils/sessionCookie.js";
import { problemsSolvedBy, resyncSolvedCounts } from "../utils/problemSolvedCount.js";
import { updateCachedProblemSolvedCount } from "../utils/problemResolver.js";
import { githubIntegration } from "../github/integration.js";
import { errorLabel } from "../utils/errorLabel.js";

// Accounts without a password may delete themselves only this soon after signing in.
const RECENT_SIGN_IN_SECONDS = 15 * 60;

/** Account reference for security logs: never the email itself. */
export const accountRef = (email) =>
  crypto.createHash("sha256").update(String(email || "").trim().toLowerCase()).digest("base64url").slice(0, 22);

// Never sent to clients.
function stripSecrets(user) {
  if (!user) return user;
  const { passwordHash: _hash, tokenVersion: _tv, ...safe } = user;
  return safe;
}

// Keep sign-in working while the database is on either side of the additive topic migration.
export async function loadAuthUserTopics(userId, database = prisma) {
  const associations = await database.userTopic.findMany({
    where: { userId },
    select: { id: true, userId: true, topicId: true, level: true },
  });
  if (associations.length === 0) return [];

  const topicIds = [...new Set(associations.map(({ topicId }) => topicId))];
  const [learnerTopics, dsaTopics] = await Promise.all([
    database.topic.findMany({
      where: { id: { in: topicIds } },
      select: { id: true, slug: true, name: true, category: true },
    }),
    database.dsaTopic.findMany({
      where: { id: { in: topicIds } },
      select: { id: true, slug: true, name: true },
    }),
  ]);
  const topicsById = new Map(
    [...learnerTopics, ...dsaTopics].map((topic) => [topic.id, topic]),
  );
  return associations.map((association) => ({
    ...association,
    topic: topicsById.get(association.topicId) ?? null,
  }));
}

const COMMON_WEAK_PASSWORDS = new Set([
  "12345678",
  "123456789",
  "1234567890",
  "password",
  "password1",
  "password123",
  "qwerty123",
  "qwertyui",
  "abcdefgh",
  "letmein1",
  "welcome1",
  "admin123",
  "calibr8123",
]);

/**
 * Validate password strength:
 * - Minimum 8 characters
 * - Maximum 72 bytes (bcrypt limit)
 * - Must differ from email and display name, and not be trivial/repeated
 */
export function validatePassword(password, email, name) {
  if (typeof password !== "string" || password.length < 8) {
    throw new ApiError(400, "Password must be at least 8 characters long.", "WEAK_PASSWORD");
  }

  const byteLen = Buffer.byteLength(password, "utf-8");
  if (byteLen > 72) {
    throw new ApiError(400, "Password cannot exceed 72 bytes.", "PASSWORD_TOO_LONG");
  }

  const lower = password.toLowerCase();
  if (email && lower === email.trim().toLowerCase()) {
    throw new ApiError(400, "Password must differ from the email address.", "PASSWORD_EQUALS_EMAIL");
  }
  if (name && lower === String(name).trim().toLowerCase()) {
    throw new ApiError(400, "Password cannot be identical to your account name.", "WEAK_PASSWORD");
  }
  if (/^(.)\1+$/.test(password) || COMMON_WEAK_PASSWORDS.has(lower.trim())) {
    throw new ApiError(400, "Please choose a stronger, less predictable password.", "WEAK_PASSWORD");
  }
}

/** The daily login coin is granted at most once per IST day; skip the write otherwise. */
async function grantLoginRewardIfNewDay(user) {
  if (user?.lastLoginISTDate && user.lastLoginISTDate === getISTDateString()) {
    return null;
  }
  return grantDailyLoginReward(user.id);
}

/**
 * POST /api/auth/register
 * Registers a new user account with strong password enforcement and issues a JWT token.
 */
export const register = async (req, res, next) => {
  try {
    const { email, password, name } = req.body ?? {};

    // 1. Validate required input fields
    if (!email || !password || !name) {
      throw new ApiError(400, "email, password, and name are required.", "VALIDATION_ERROR");
    }

    // 2. Normalize email address and profile name
    const normalizedEmail = requireEmail(email);
    const cleanName = requireText(name, "name");

    // 3. Enforce password strength (min 8, max 72 bytes, non-trivial, != email/name)
    validatePassword(password, normalizedEmail, cleanName);

    // 4. Check if user already exists
    const existing = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existing) {
      throw new ApiError(409, "An account with this email already exists.", "EMAIL_ALREADY_EXISTS");
    }

    // 5. Hash password with bcrypt
    const passwordHash = await hashPassword(password);

    // 6. Create user record in database
    const user = await prisma.user.create({
      data: {
        email: normalizedEmail,
        passwordHash,
        name: cleanName,
        // The starting balance (users.coins default) gets its ledger row, so
        // balances can be reconciled from coin_transactions (AUDIT-045).
        coinTransactions: { create: signupBonusTransaction() },
      },
      include: { socialAccounts: true },
    }).catch((err) => {
      // Another request registered this email since the check above.
      if (err?.code === "P2002") throw new ApiError(409, "An account with this email already exists.", "EMAIL_ALREADY_EXISTS");
      throw err;
    });

    // 7. Generate authentication JWT token with jti
    const token = signSessionToken(user);

    // 7b. Registration day counts as a daily login (FR-05); idempotent per IST day.
    const loginReward = await grantDailyLoginReward(user.id);
    if (loginReward?.user) {
      user.coins = loginReward.user.coins;
      user.lastLoginISTDate = loginReward.user.lastLoginISTDate;
    }

    // 8. Strip secrets before sending
    const safeUser = stripSecrets({
      ...user,
      topics: await loadAuthUserTopics(user.id),
    });

    res.status(201).json(deliverSession(req, res, {
      success: true,
      user: safeUser,
      stats: getUserHeaderStats(safeUser),
      token,
      isNewUser: true,
      rewards: {
        coinsEarnedToday: loginReward?.coinsEarnedToday ?? 0,
        loginCoins: loginReward?.loginCoins ?? 0,
        streak: user.streak ?? 0,
        longestStreak: user.longestStreak ?? 0,
        isNewDay: loginReward?.isNewDay ?? false,
      },
    }));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/login
 * Authenticates user credentials and returns a fresh JWT token.
 */
export const login = async (req, res, next) => {
  try {
    const { email, password } = req.body ?? {};

    if (!email || !password) {
      throw new ApiError(400, "email and password are required.", "MISSING_CREDENTIALS");
    }
    if (typeof email !== "string" || typeof password !== "string") {
      throw new ApiError(400, "email and password must be strings.", "MISSING_CREDENTIALS");
    }
    // SA-M1: oversized input is rejected before any database query, bcrypt
    // work or throttle bookkeeping (which would keep it in memory).
    if (email.length > FIELD_LIMITS.email + 32 || isPasswordInputTooLong(password)) {
      throw new ApiError(400, "Invalid email or password.", "INVALID_CREDENTIALS_FORMAT");
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (normalizedEmail.length > FIELD_LIMITS.email) {
      throw new ApiError(400, "Invalid email or password.", "INVALID_CREDENTIALS_FORMAT");
    }
    const ipKey = clientIpKey(req);
    // Per-(account, IP) throttle on top of the per-IP limiter (credential stuffing).
    assertLoginAllowed(normalizedEmail, ipKey);

    const user = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      include: {
        socialAccounts: true,
      },
    });

    // Same bcrypt cost whether or not the account exists (no timing oracle).
    const isMatch = await comparePassword(password, user?.passwordHash);
    if (!user || !isMatch) {
      recordFailedLogin(normalizedEmail, ipKey);
      securityEvent("login_failed", { req, account: accountRef(normalizedEmail), knownAccount: Boolean(user) });
      // Product decision: tell the user when no account exists for this email.
      // (This reveals which emails are registered; the per-IP and per-account throttles above still apply.)
      if (!user) throw new ApiError(404, "No user found with this email.", "USER_NOT_FOUND");
      throw new ApiError(401, "Invalid email or password.", "INVALID_CREDENTIALS");
    }
    clearFailedLogins(normalizedEmail, ipKey);

    // Upgrade hashes created with an older cost factor.
    if (needsRehash(user.passwordHash)) {
      hashPassword(password)
        .then((passwordHash) =>
          prisma.user.updateMany({
            where: { id: user.id, passwordHash: user.passwordHash },
            data: { passwordHash },
          }),
        )
        .catch(() => {});
    }

    res.status(200).json(deliverSession(req, res, await sessionResponse(user, { isNewUser: false })));
  } catch (err) {
    next(err);
  }
};

/**
 * Body of a successful sign-in (password or OAuth): a new session token, the
 * daily login reward and the user without secrets. Topic associations are
 * loaded separately using only columns shared by the old and new schemas.
 */
export async function sessionResponse(user, { isNewUser }) {
  const token = signSessionToken(user);

  // Execute daily login reward grant (server-side, idempotent, audited per FR-05)
  let rewards = {
    coinsEarnedToday: 0,
    loginCoins: 0,
    streak: user.streak ?? 0,
    longestStreak: user.longestStreak ?? 0,
    isNewDay: false,
  };

  try {
    const loginReward = await grantDailyLoginReward(user.id);
    if (loginReward) {
      rewards = {
        coinsEarnedToday: loginReward.coinsEarnedToday,
        loginCoins: loginReward.loginCoins,
        streak: loginReward.streak ?? user.streak ?? 0,
        longestStreak: loginReward.longestStreak ?? user.longestStreak ?? 0,
        isNewDay: loginReward.isNewDay,
      };

      if (loginReward.user) {
        user.coins = loginReward.user.coins;
        user.lastLoginISTDate = loginReward.user.lastLoginISTDate;
      }
    }
  } catch (rewardErr) {
    console.warn("[Auth Login Reward Warning]:", errorLabel(rewardErr));
  }

  const safeUser = stripSecrets({
    ...user,
    topics: await loadAuthUserTopics(user.id),
  });

  return {
    success: true,
    user: safeUser,
    stats: getUserHeaderStats(safeUser),
    token,
    isNewUser,
    rewards,
  };
}

/**
 * POST /api/auth/logout
 * Revokes current bearer token by adding its jti and expiry to persistent storage.
 */
export const logout = async (req, res, next) => {
  try {
    // Only report success once the revocation is stored: the in-memory copy is
    // lost on restart. On failure the cookie is kept, so the web app's pending
    // log-out (frontend/src/api/client.js endServerSession) can retry with it.
    if (req.token) {
      try {
        await blacklistToken(req.token, req.auth?.decoded || decodeToken(req.token), { required: true });
      } catch {
        throw new ApiError(
          503,
          "We could not finish logging you out. Please try again, or use Log out everywhere.",
          "LOGOUT_NOT_SAVED",
          { retryAfterSeconds: 5 },
        );
      }
    }
    clearSession(req, res);

    res.status(200).json({
      success: true,
      message: "Logged out successfully.",
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/logout-all
 * Ends every session of the account (all devices) by bumping tokenVersion.
 */
export const logoutAll = async (req, res, next) => {
  try {
    await prisma.user.update({
      where: { id: req.user.id },
      data: { tokenVersion: { increment: 1 } },
      select: { id: true },
    });
    if (req.token) {
      await blacklistToken(req.token, req.auth?.decoded || decodeToken(req.token));
    }
    clearSession(req, res);
    securityEvent("sessions_revoked", { req, reason: "logout_all" });
    res.status(200).json({
      success: true,
      message: "Logged out of all sessions.",
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/refresh
 * Refreshes active JWT session: issues a new token and revokes the old one.
 * A session can be refreshed for at most SESSION_MAX_AGE_DAYS after login.
 */
export const refreshToken = async (req, res, next) => {
  try {
    const oldToken = req.token;
    const authTime = assertSessionWithinMaxAge(req.auth?.decoded);

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        email: true,
        name: true,
        difficulty: true,
        rating: true,
        score: true,
        streak: true,
        longestStreak: true,
        tier: true,
        coins: true,
        onboarded: true,
        preferredLanguage: true,
        createdAt: true,
        updatedAt: true,
        tokenVersion: true,
        socialAccounts: true,
      },
    });
    if (!user) {
      throw new ApiError(401, "Account no longer exists. Please log in again.", "UNAUTHORIZED");
    }
    // A password change or "log out everywhere" between authentication and this
    // read ended the session: never sign a new token with the newer version.
    if ((Number(user.tokenVersion) || 0) !== req.auth?.tokenVersion) {
      throw new ApiError(401, "This session has ended. Please log in again.", "TOKEN_REVOKED");
    }

    // Users who stay signed in via refresh still earn their daily login coin.
    const loginReward = await grantLoginRewardIfNewDay(req.user);
    if (loginReward?.user) user.coins = loginReward.user.coins;

    // Fresh token, same session (original login time is carried over).
    const newToken = signSessionToken(user, { authTime });

    // Revoke old token. If that cannot be stored, no new token is handed out:
    // otherwise both would stay valid.
    if (oldToken) {
      await blacklistToken(oldToken, req.auth?.decoded || decodeToken(oldToken), { required: true });
    }

    const safeUser = stripSecrets({
      ...user,
      topics: await loadAuthUserTopics(user.id),
    });
    res.status(200).json(deliverSession(req, res, {
      success: true,
      token: newToken,
      user: safeUser,
      stats: getUserHeaderStats(safeUser),
      rewards: {
        coinsEarnedToday: loginReward?.coinsEarnedToday ?? 0,
        loginCoins: loginReward?.loginCoins ?? 0,
        isNewDay: loginReward?.isNewDay ?? false,
      },
    }));
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/auth/me or GET /api/auth/verify
 * Returns current authenticated user's profile details.
 */
export const verifyAuth = async (req, res, next) => {
  try {
    const todayISTDate = getISTDateString();
    // Opening the app with a still-valid token counts as today's login
    // (idempotent per IST day; no write once today's login is recorded).
    // Runs first so the user read and coinsEarnedToday below include the reward.
    const loginReward = await grantLoginRewardIfNewDay(req.user);
    // Topics depend only on the user id: start them now instead of after the
    // user read, saving one sequential database round trip on every app open.
    // The no-op catch only prevents an unhandled rejection if we return 404
    // first; awaiting topicsPromise below still throws its error.
    const topicsPromise = loadAuthUserTopics(req.user.id);
    topicsPromise.catch(() => {});
    // getCoinsEarnedToday never throws, so both queries can run concurrently.
    const [user, coinsEarnedToday] = await Promise.all([
      prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        email: true,
        name: true,
        difficulty: true,
        rating: true,
        score: true,
        streak: true,
        longestStreak: true,
        coins: true,
        lastStreakDate: true,
        lastLoginISTDate: true,
        tier: true,
        onboarded: true,
        preferredLanguage: true,
        createdAt: true,
        updatedAt: true,
        socialAccounts: true,
      },
      }),
      getCoinsEarnedToday(req.user.id, todayISTDate),
    ]);

    if (!user) {
      throw new ApiError(404, "User not found.", "NOT_FOUND");
    }

    const enrichedUser = {
      ...user,
      topics: await topicsPromise,
      todayISTDate,
      coinsEarnedToday,
      loginCoins: loginReward?.loginCoins ?? 0,
    };

    res.status(200).json({
      success: true,
      user: enrichedUser,
      stats: getUserHeaderStats(enrichedUser),
    });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/change-password
 * Changes the current authenticated user's password with strength validation.
 * Revokes every existing session and returns a new token for this one.
 * Body: { currentPassword (or oldPassword), newPassword }
 */
export const changePassword = async (req, res, next) => {
  try {
    const { newPassword } = req.body ?? {};
    const currentPassword = req.body?.currentPassword ?? req.body?.oldPassword;

    if (!currentPassword || !newPassword) {
      throw new ApiError(400, "currentPassword and newPassword are required.", "MISSING_FIELDS");
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, email: true, name: true, passwordHash: true },
    });
    if (!user) {
      throw new ApiError(404, "User not found.", "NOT_FOUND");
    }
    if (!hasUsablePassword(user.passwordHash)) {
      throw new ApiError(
        400,
        "This account signs in with Google or GitHub and has no password to change.",
        "NO_PASSWORD_SET",
      );
    }

    validatePassword(newPassword, user.email, user.name);

    const isMatch = await comparePassword(currentPassword, user.passwordHash);
    if (!isMatch) {
      securityEvent("password_change_failed", { req });
      throw new ApiError(400, "Current password is incorrect.", "INVALID_CURRENT_PASSWORD");
    }

    const newHash = await hashPassword(newPassword);
    const [updated] = await prisma.$transaction([
      prisma.user.update({
        where: { id: req.user.id },
        // Bumping tokenVersion invalidates every token issued before now,
        // including any stolen ones.
        data: { passwordHash: newHash, tokenVersion: { increment: 1 } },
        select: { id: true, tokenVersion: true },
      }),
      // A reset link sent earlier must not undo this change.
      prisma.passwordResetToken.deleteMany({ where: { userId: req.user.id } }),
    ]);
    clearFailedLogins(user.email);
    securityEvent("sessions_revoked", { req, reason: "password_changed" });

    res.status(200).json(deliverSession(req, res, {
      success: true,
      message: "Password updated successfully. Other sessions have been signed out.",
      token: signSessionToken(updated),
    }));
  } catch (err) {
    next(err);
  }
};

/** What a deleted account leaves behind outside its own rows. Never blocks or fails the deletion. */
async function cleanUpAfterDeletion(solvedProblemIds, revokeGithub) {
  const note = (what) => (err) => console.warn(`[Account deletion] ${what} failed:`, errorLabel(err));
  revokeGithub?.().catch(note("Revoking GitHub access")); // in the background: GitHub may be slow
  await resyncSolvedCounts(prisma, solvedProblemIds)
    .then((rows) => rows.forEach((row) => updateCachedProblemSolvedCount(row.id, row.solvedCount)))
    .catch(note("Updating solved counts"));
}

/**
 * DELETE /api/users/me
 * Permanently deletes the authenticated account and its data.
 * Body: { password, confirm: "DELETE" }
 */
export const deleteAccount = async (req, res, next) => {
  try {
    const { password, confirm } = req.body ?? {};
    if (confirm !== "DELETE") {
      throw new ApiError(400, 'Send confirm: "DELETE" to delete your account.', "CONFIRMATION_REQUIRED");
    }
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { id: true, passwordHash: true },
    });
    if (!user) throw new ApiError(404, "User not found.", "NOT_FOUND");
    if (!hasUsablePassword(user.passwordHash)) {
      // No password to re-enter: a recent sign-in with Google / GitHub stands in for it.
      const signedInSecondsAgo = Date.now() / 1000 - tokenAuthTime(req.auth?.decoded);
      if (!(signedInSecondsAgo >= 0 && signedInSecondsAgo <= RECENT_SIGN_IN_SECONDS)) {
        throw new ApiError(
          403,
          "For your security, sign in again with Google or GitHub, then delete your account within 15 minutes.",
          "REAUTH_REQUIRED",
        );
      }
    } else if (!(await comparePassword(password, user.passwordHash))) {
      throw new ApiError(400, "Password is incorrect.", "INVALID_CURRENT_PASSWORD");
    }

    // Related rows (submissions, progress, coins, themes, daily completions,
    // social accounts, profiles) are removed by ON DELETE CASCADE.
    const [solvedProblemIds, revokeGithub] = await Promise.all([
      problemsSolvedBy(prisma, user.id).catch(() => []),
      githubIntegration?.service.prepareRevocation(user.id).catch(() => null),
    ]);
    await prisma.user.delete({ where: { id: user.id } });
    await cleanUpAfterDeletion(solvedProblemIds, revokeGithub);
    if (req.token) {
      await blacklistToken(req.token, req.auth?.decoded || decodeToken(req.token));
    }
    clearSession(req, res);
    securityEvent("account_deleted", { req });

    res.status(200).json({ success: true, message: "Your account has been deleted." });
  } catch (err) {
    next(err);
  }
};
