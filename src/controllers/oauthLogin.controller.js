// src/controllers/oauthLogin.controller.js
//
// "Continue with Google / GitHub": sign in, or create an account, with a
// provider-verified email address.
//
// Flow (no cookies; the frontend holds a PKCE-style verifier):
//   1. The frontend makes a random `verifier`, keeps it in sessionStorage and
//      POSTs /api/auth/oauth/:provider/start { challenge: SHA-256(verifier) }.
//      The challenge goes into the signed OAuth state; the frontend navigates
//      to the returned provider URL.
//   2. The provider redirects to /api/social/:provider/callback, which fetches
//      the profile and redirects to the frontend with ?auth_code=<sealed code>
//      (bound to the challenge, 2-minute lifetime).
//   3. The frontend POSTs /api/auth/oauth/complete { code, verifier } and gets
//      the same response as POST /api/auth/login.
//
// Step 3 only succeeds in the browser tab that started step 1, so a victim
// cannot be signed in to an attacker's account by being sent the attacker's
// provider URL or ?auth_code link (login CSRF).
//
// Account matching:
//   - a SocialAccount already linked to this provider account -> its user;
//   - otherwise a provider-verified email that belongs to no account -> new
//     account (no password; signs in with the provider);
//   - a verified email of an existing account that has no password (created
//     with the other provider) -> this provider is linked to it;
//   - a verified email of an existing password account -> refused. Calibr8
//     does not verify emails at registration, so linking it would hand an
//     account someone pre-registered with this email to its owner while the
//     registrant keeps the password (account pre-hijacking). The owner signs
//     in with the password and links GitHub from their profile.
import crypto from "crypto";
import jwt from "jsonwebtoken";
import prisma from "../config/db.js";
import { OAUTH_STATE_SECRET } from "../config/jwt.js";
import { ApiError } from "../utils/ApiError.js";
import { NO_PASSWORD_HASH, hasUsablePassword } from "../utils/bcrypt.js";
import { securityEvent } from "../utils/securityLog.js";
import { FIELD_LIMITS, cleanText, clipText, requireEmail } from "../utils/validation.js";
import { registerLimiter } from "../middlewares/rateLimit.middleware.js";
import {
  LOGIN_PROVIDERS,
  PROVIDER_LABELS,
  buildAuthorizeUrl,
  consumeCodeNonce,
  oauthConfig,
  openCode,
  socialAccountFields,
} from "../services/oauthProviders.js";
import { accountRef, sessionResponse } from "./auth.controller.js";
import { deliverSession } from "../utils/sessionCookie.js";
import { signupBonusTransaction } from "../services/coinService.js";

// base64url SHA-256 is 43 characters; verifiers are 43-128 (RFC 7636).
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_RE = /^[A-Za-z0-9_-]{43,128}$/;

const USER_INCLUDE = {
  socialAccounts: true,
};

const codeInvalid = () =>
  new ApiError(400, "This sign-in request is invalid or has expired. Please try again.", "OAUTH_CODE_INVALID");

function challengeMatches(verifier, challenge) {
  if (typeof verifier !== "string" || !VERIFIER_RE.test(verifier)) return false;
  if (typeof challenge !== "string" || !CHALLENGE_RE.test(challenge)) return false;
  const expected = crypto.createHash("sha256").update(verifier).digest("base64url");
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(challenge));
}

/** Display name for a new account: the provider's name, else the email's local part. */
function displayName(profile, email) {
  const fromProfile = clipText(cleanText(profile.name || ""), FIELD_LIMITS.name).trim();
  if (fromProfile) return fromProfile;
  const fromEmail = clipText(cleanText(email.split("@")[0] || ""), FIELD_LIMITS.name).trim();
  return fromEmail || "Calibr8 Learner";
}

/** Runs a middleware-style rate limiter inside a handler (only on the account-creation path). */
function applyLimiter(limiter, req, res) {
  return new Promise((resolve, reject) => {
    limiter(req, res, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * POST /api/auth/oauth/:provider/start  { challenge }
 * Returns { url }: the provider's sign-in page (Public).
 */
export const startOAuthLogin = (req, res, next) => {
  try {
    const providerName = String(req.params.provider).toLowerCase();
    if (!LOGIN_PROVIDERS.includes(providerName)) {
      throw new ApiError(404, `Unknown sign-in provider '${req.params.provider}'.`, "UNKNOWN_PROVIDER");
    }
    const challenge = req.body?.challenge;
    if (typeof challenge !== "string" || !CHALLENGE_RE.test(challenge)) {
      throw new ApiError(400, "A valid challenge is required.", "VALIDATION_ERROR");
    }
    const config = oauthConfig(providerName);
    if (!config) {
      throw new ApiError(
        503,
        `${PROVIDER_LABELS[providerName]} sign-in isn't set up on this server yet.`,
        "OAUTH_NOT_CONFIGURED",
      );
    }

    const state = jwt.sign(
      { purpose: "login", provider: providerName, challenge, nonce: crypto.randomUUID() },
      OAUTH_STATE_SECRET,
      { expiresIn: "10m", algorithm: "HS256" },
    );

    res.status(200).json({ url: buildAuthorizeUrl(providerName, config, state) });
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/oauth/complete  { code, verifier }
 * Signs in (or creates) the account for the provider profile in `code`.
 * Responds like POST /api/auth/login (201 when an account was created).
 */
export const completeOAuthLogin = async (req, res, next) => {
  try {
    const payload = openCode(req.body?.code);
    if (!payload || payload.purpose !== "login" || !LOGIN_PROVIDERS.includes(payload.provider)) {
      throw codeInvalid();
    }
    if (!challengeMatches(req.body?.verifier, payload.challenge)) {
      securityEvent("oauth_login_failed", { req, provider: payload.provider, reason: "challenge_mismatch" });
      throw codeInvalid();
    }
    if (!consumeCodeNonce(payload)) {
      throw new ApiError(400, "This sign-in request was already used. Please try again.", "OAUTH_CODE_INVALID");
    }

    const providerName = payload.provider;
    const label = PROVIDER_LABELS[providerName];
    const profile = payload.profile || {};
    const accountFields = socialAccountFields(profile);
    if (!profile.providerUserId) throw codeInvalid();

    // 1. Provider account already linked to a Calibr8 account.
    const linked = await prisma.socialAccount.findUnique({
      where: {
        provider_providerUserId: { provider: providerName, providerUserId: profile.providerUserId },
      },
      select: { id: true, userId: true },
    });

    let userId = linked?.userId ?? null;
    let newUser = null; // { email, name } when an account is created
    let linkedNow = false;

    if (!userId) {
      // 2. Otherwise identify the account by a provider-verified email.
      let email;
      try {
        email = requireEmail(profile.verifiedEmail ?? "");
      } catch {
        throw new ApiError(
          400,
          `Your ${label} account has no verified email address. Verify one with ${label}, or register with email and password.`,
          "OAUTH_EMAIL_UNVERIFIED",
        );
      }

      const existing = await prisma.user.findUnique({
        where: { email },
        select: { id: true, passwordHash: true, socialAccounts: { select: { provider: true } } },
      });

      if (existing && hasUsablePassword(existing.passwordHash)) {
        securityEvent("oauth_login_refused", { req, provider: providerName, reason: "password_account", account: accountRef(email) });
        throw new ApiError(
          409,
          providerName === "github"
            ? "An account with this email already exists. Sign in with your email and password, then connect GitHub from your profile."
            : `An account with this email already exists. Sign in with your email and password.`,
          "OAUTH_EMAIL_IN_USE",
        );
      }
      if (existing?.socialAccounts?.some((a) => a.provider === providerName)) {
        throw new ApiError(
          409,
          `Your Calibr8 account is connected to a different ${label} account. Continue with that one instead.`,
          "OAUTH_ACCOUNT_MISMATCH",
        );
      }

      if (existing) {
        userId = existing.id;
        linkedNow = true;
      } else {
        await applyLimiter(registerLimiter, req, res);
        newUser = { email, name: displayName(profile, email) };
      }
    }

    // Record the code as used, and create the account / link, atomically.
    const finish = async (store) => {
      const jti = `oauth-login:${payload.nonce}`;
      if (store.revokedToken?.create) {
        try {
          await store.revokedToken.create({
            data: { jti, userId, expiresAt: new Date(payload.exp) },
          });
        } catch (nonceErr) {
          if (nonceErr?.code === "P2002") {
            throw new ApiError(400, "This sign-in request was already used. Please try again.", "OAUTH_CODE_INVALID");
          }
          if (nonceErr?.code !== "P2021") throw nonceErr;
        }
      }

      if (newUser) {
        const user = await store.user.create({
          data: {
            email: newUser.email,
            name: newUser.name,
            passwordHash: NO_PASSWORD_HASH,
            socialAccounts: { create: { provider: providerName, ...accountFields } },
            // Ledger row for the starting balance (AUDIT-045).
            coinTransactions: { create: signupBonusTransaction() },
          },
          select: { id: true },
        });
        // Tie the used-code row to the new user so account cleanup removes it.
        await store.revokedToken?.updateMany?.({ where: { jti }, data: { userId: user.id } });
        return user.id;
      }

      if (linkedNow) {
        await store.socialAccount.create({
          data: { userId, provider: providerName, ...accountFields },
        });
      } else {
        // Keep the stored profile (name, avatar, stats) current.
        await store.socialAccount.update({ where: { id: linked.id }, data: accountFields });
      }
      return userId;
    };

    try {
      userId =
        typeof prisma.$transaction === "function"
          ? await prisma.$transaction((tx) => finish(tx))
          : await finish(prisma);
    } catch (err) {
      if (err?.code === "P2002") {
        // Lost a race with a concurrent sign-in or registration for this email / provider account.
        throw new ApiError(409, "This account was just set up from another request. Please try again.", "OAUTH_CONFLICT");
      }
      throw err;
    }

    const user = await prisma.user.findUnique({ where: { id: userId }, include: USER_INCLUDE });
    if (!user) throw codeInvalid();

    const created = Boolean(newUser);
    securityEvent(created ? "oauth_account_created" : "oauth_login", { req, provider: providerName, linked: linkedNow });
    res.status(created ? 201 : 200).json(deliverSession(req, res, await sessionResponse(user, { isNewUser: created })));
  } catch (err) {
    next(err);
  }
};
