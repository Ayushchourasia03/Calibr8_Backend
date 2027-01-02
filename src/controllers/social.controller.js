import crypto from "crypto";
import jwt from "jsonwebtoken";
import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { errorLabel } from "../utils/errorLabel.js";
import { OAUTH_STATE_SECRET } from "../config/jwt.js";
import { hasUsablePassword } from "../utils/bcrypt.js";
import { completeProfileLink, githubIntegration } from "../github/integration.js";
import { GithubError, statusFor } from "../github/errors.js";
import {
  LINK_PROVIDERS,
  LOGIN_PROVIDERS,
  OAUTH_CODE_TTL_MS,
  buildAuthorizeUrl,
  consumeCodeNonce,
  consumeStateNonce,
  fetchProviderProfile,
  getSafeFrontendRedirect,
  oauthConfig,
  openCode,
  sealCode,
  socialAccountFields,
} from "../services/oauthProviders.js";

// ---- one-time link codes ---------------------------------------------------
// The OAuth callback is a browser navigation and carries no Calibr8
// credentials, so it cannot tell whose browser completed the GitHub step. It
// therefore never links an account itself: it hands the fetched profile to
// the frontend as an encrypted, short-lived code, and the signed-in frontend
// completes the link. The completing user must be the user who started the
// flow. This defeats login/link CSRF: a victim sent an attacker's authorize
// URL lands back in their OWN session, which does not match the state's user.
//
// Sign-in ("Continue with Google / GitHub") shares the callback; its state
// carries purpose: "login" and it is completed by POST /api/auth/oauth/complete
// (see oauthLogin.controller.js).

/**
 * GET /api/social/:provider/link-url
 * Returns authorization URL for linking external social account (Protected).
 */
export const getLinkUrl = (req, res, next) => {
  try {
    const { provider } = req.params;
    const providerName = String(provider).toLowerCase();

    if (!LINK_PROVIDERS.includes(providerName)) {
      throw new ApiError(
        404,
        `Unknown OAuth provider '${provider}'.`,
        "UNKNOWN_PROVIDER",
      );
    }
    const config = oauthConfig(providerName);
    if (!config) {
      throw new ApiError(503, "GitHub linking is not configured.", "OAUTH_NOT_CONFIGURED");
    }

    // Uses OAUTH_STATE_SECRET strictly kept separate from JWT_SECRET
    const state = jwt.sign(
      { purpose: "link", userId: req.user.id, provider: providerName, nonce: crypto.randomUUID() },
      OAUTH_STATE_SECRET,
      { expiresIn: "10m", algorithm: "HS256" },
    );

    res.status(200).json({ url: buildAuthorizeUrl(providerName, config, state) });
  } catch (err) {
    next(err);
  }
};

/** Which flow a callback belongs to. Only picks the error parameter name before the state is verified. */
function statePurpose(state) {
  try {
    return jwt.decode(String(state))?.purpose === "login" ? "login" : "link";
  } catch {
    return "link";
  }
}

/**
 * GET /api/social/:provider/callback
 * OAuth redirect callback handler. Fetches the provider profile and redirects
 * to the frontend with a sealed one-time code:
 *   linking: ?link_code=<code>&provider=<name>  -> POST /api/social/:provider/complete
 *   sign-in: ?auth_code=<code>&provider=<name>  -> POST /api/auth/oauth/complete
 * Never links or signs in by itself.
 * SECURITY:
 * 1. Uses short error codes (CANCELLED, EXPIRED, etc.) instead of raw error messages.
 * 2. Enforces allow-list on redirect destination to prevent open redirect vulnerabilities.
 */
export const handleCallback = async (req, res) => {
  const safeFrontend = getSafeFrontendRedirect(process.env.FRONTEND_URL);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");

  const { code, state, error } = req.query;
  const errorParam = statePurpose(state) === "login" ? "auth_error" : "link_error";
  const fail = (reason) => res.redirect(`${safeFrontend}/?${errorParam}=${reason}`);

  try {
    if (error || !code || !state) {
      return fail("CANCELLED");
    }

    let payload;
    try {
      // Verify with OAUTH_STATE_SECRET
      payload = jwt.verify(String(state), OAUTH_STATE_SECRET, { algorithms: ["HS256"] });
    } catch {
      return fail("EXPIRED");
    }

    const isLogin = payload.purpose === "login";
    const providerName = String(req.params.provider).toLowerCase();
    const allowed = isLogin ? LOGIN_PROVIDERS : LINK_PROVIDERS;
    if (!allowed.includes(providerName) || payload.provider !== providerName) {
      return fail("UNKNOWN_PROVIDER");
    }
    if (!consumeStateNonce(payload)) {
      return fail("EXPIRED");
    }

    const config = oauthConfig(providerName);
    if (!config) {
      return fail("CONFIGURATION");
    }

    const profile = await fetchProviderProfile(providerName, config, code);
    if (!profile) {
      return fail("AUTH_FAILED");
    }

    if (isLogin) {
      const authCode = sealCode({
        purpose: "login",
        provider: providerName,
        challenge: payload.challenge,
        profile,
        nonce: crypto.randomUUID(),
        exp: Date.now() + OAUTH_CODE_TTL_MS,
      });
      return res.redirect(`${safeFrontend}/?auth_code=${encodeURIComponent(authCode)}&provider=${providerName}`);
    }

    const linkCode = sealCode({
      purpose: "link",
      uid: payload.userId,
      provider: providerName,
      profile: socialAccountFields(profile),
      nonce: crypto.randomUUID(),
      exp: Date.now() + OAUTH_CODE_TTL_MS,
    });
    res.redirect(`${safeFrontend}/?link_code=${encodeURIComponent(linkCode)}&provider=${providerName}`);
  } catch (err) {
    console.error("[OAuth Callback Error]", errorLabel(err));
    fail("SERVER_ERROR");
  }
};

/**
 * POST /api/social/:provider/complete  { code }
 * Completes linking for the signed-in user (Protected). The user must be the
 * one who started the flow (GET /link-url).
 */
export const completeLink = async (req, res, next) => {
  try {
    const providerName = String(req.params.provider).toLowerCase();
    const payload = openCode(req.body?.code);
    // Sign-in codes are never accepted here (and carry no uid).
    if (!payload || payload.purpose === "login" || payload.provider !== providerName) {
      throw new ApiError(400, "This link request is invalid or has expired. Please try again.", "LINK_CODE_INVALID");
    }
    if (payload.uid !== req.user.id) {
      throw new ApiError(403, "This link request was started by a different account.", "LINK_ACCOUNT_MISMATCH");
    }
    if (!consumeCodeNonce(payload)) {
      throw new ApiError(400, "This link request was already used.", "LINK_CODE_INVALID");
    }

    // Developer-profile linking (GET /api/auth/github/start): the GitHub code
    // is exchanged only now that the owner of the flow has been confirmed.
    if (payload.flow === "github-profile") {
      await completeProfileLink(payload);
      return res.status(200).json({ success: true, linked: providerName });
    }

    const { profile } = payload;
    const consumeAndLink = async (store) => {
      if (store.revokedToken?.create) {
        try {
          await store.revokedToken.create({
            data: {
              jti: `oauth-nonce:${payload.nonce}`,
              userId: req.user.id,
              expiresAt: new Date(payload.exp),
            },
          });
        } catch (nonceErr) {
          if (nonceErr?.code === "P2002") {
            throw new ApiError(400, "This link request was already used.", "LINK_CODE_INVALID");
          }
          if (nonceErr?.code !== "P2021") throw nonceErr;
        }
      }

      const existing = await store.socialAccount.findUnique({
        where: {
          provider_providerUserId: {
            provider: providerName,
            providerUserId: profile.providerUserId,
          },
        },
        select: { userId: true },
      });
      if (existing && existing.userId !== req.user.id) {
        throw new ApiError(409, "This GitHub account is already linked to another Calibr8 account.", "ALREADY_LINKED");
      }

      return store.socialAccount.upsert({
        where: {
          userId_provider: {
            userId: req.user.id,
            provider: providerName,
          },
        },
        create: {
          userId: req.user.id,
          provider: providerName,
          ...profile,
        },
        update: {
          ...profile,
          connectedAt: new Date(),
        },
      });
    };

    const account =
      typeof prisma.$transaction === "function"
        ? await prisma.$transaction((tx) => consumeAndLink(tx))
        : await consumeAndLink(prisma);

    res.status(200).json({ success: true, linked: providerName, account });
  } catch (err) {
    if (err?.code === "P2002") {
      return next(new ApiError(409, "This GitHub account is already linked to another Calibr8 account.", "ALREADY_LINKED"));
    }
    next(err);
  }
};

/**
 * DELETE /api/social/:provider
 * Unlinks the given social provider from the authenticated user (Protected).
 * An account without a password must keep at least one sign-in provider.
 */
export const unlinkProvider = async (req, res, next) => {
  try {
    const providerName = String(req.params.provider).toLowerCase();

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { passwordHash: true, socialAccounts: { select: { provider: true } } },
    });
    if (user && !hasUsablePassword(user.passwordHash)) {
      const providers = (user.socialAccounts || []).map((a) => a.provider);
      const remaining = providers.filter((p) => p !== providerName && LOGIN_PROVIDERS.includes(p));
      if (providers.includes(providerName) && remaining.length === 0) {
        throw new ApiError(
          400,
          "This is the only way you sign in to Calibr8, so it can't be disconnected.",
          "LAST_SIGN_IN_METHOD",
        );
      }
    }

    if (providerName === "github" && githubIntegration) {
      let importedAccount = null;
      try {
        importedAccount = await prisma.githubAccount.findUnique({
          where: { userId: req.user.id },
          select: { userId: true },
        });
      } catch (err) {
        if (err?.code !== "P2021") throw err;
        console.warn("[github] Profile migration is not applied; using legacy unlink.");
      }

      if (importedAccount) {
        try {
          await githubIntegration.service.unlink(req.user.id);
        } catch (err) {
          if (err instanceof GithubError) {
            throw new ApiError(statusFor(err), err.message, err.code);
          }
          throw err;
        }
        return res.status(200).json({ success: true, count: { count: 1 } });
      }
    }

    const count = await prisma.socialAccount.deleteMany({
      where: {
        userId: req.user.id,
        provider: providerName,
      },
    });

    res.status(200).json({ success: true, count });
  } catch (err) {
    next(err);
  }
};
