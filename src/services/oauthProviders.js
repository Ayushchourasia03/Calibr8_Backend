// src/services/oauthProviders.js
//
// OAuth plumbing shared by GitHub account linking (social.controller.js) and
// "Continue with Google / GitHub" sign-in (oauthLogin.controller.js).
//
// Both flows use the same callback URL per provider:
//   ${BACKEND_URL}/api/social/<provider>/callback
// so each provider app needs exactly one registered redirect URI. The signed
// OAuth `state` says which flow a callback belongs to (purpose: link | login).
import crypto from "crypto";
import { OAUTH_STATE_SECRET } from "../config/jwt.js";
import { clipText } from "../utils/validation.js";

// Bound every outbound provider call so a slow upstream cannot hang the callback.
const PROVIDER_TIMEOUT_MS = 10_000;
const isProduction = process.env.NODE_ENV === "production";

/** Providers that can be linked to a signed-in account (profile page). */
export const LINK_PROVIDERS = ["github"];
/** Providers that can be used to sign in or create an account. */
export const LOGIN_PROVIDERS = ["google", "github"];

export const PROVIDER_LABELS = { github: "GitHub", google: "Google" };

const ENV_KEYS = {
  github: ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"],
  google: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
};

export function safeHttpsUrl(value, maxLen = 500) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:") return null;
    const normalized = parsed.toString();
    return normalized.length <= maxLen ? normalized : null;
  } catch {
    return null;
  }
}

/**
 * Validates frontend redirect URL against an allow-list to prevent open redirect vulnerabilities.
 */
export function getSafeFrontendRedirect(targetUrl) {
  const configured = (process.env.FRONTEND_URL || (isProduction ? "" : "http://localhost:5173"))
    .split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  const allowedOrigins = [
    ...configured,
    ...(isProduction ? [] : ["http://localhost:5173", "http://127.0.0.1:5173"]),
  ];

  if (targetUrl) {
    try {
      const parsed = new URL(targetUrl);
      const isAllowed = allowedOrigins.some((origin) => {
        try {
          return new URL(origin).origin === parsed.origin;
        } catch {
          return false;
        }
      });
      if (isAllowed) {
        return parsed.origin;
      }
    } catch {
      // Invalid URL
    }
  }

  return allowedOrigins[0] || "http://localhost:5173";
}

/** Client credentials and redirect URI for a provider, or null when not configured. */
export function oauthConfig(providerName) {
  const keys = ENV_KEYS[providerName];
  if (!keys) return null;
  const clientId = process.env[keys[0]];
  const clientSecret = process.env[keys[1]];
  const backendUrl = process.env.BACKEND_URL || (isProduction ? "" : "http://localhost:3000");
  if (!clientId || !clientSecret || !backendUrl) return null;
  return {
    clientId,
    clientSecret,
    redirectUri: `${backendUrl.replace(/\/+$/, "")}/api/social/${providerName}/callback`,
  };
}

/** The provider's authorization page URL. */
export function buildAuthorizeUrl(providerName, config, state) {
  if (providerName === "google") {
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      prompt: "select_account",
      access_type: "online",
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: "read:user user:email",
    state,
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

// Provider text is stored as is, but shortened and made storable (no NUL, no half emoji).
const clip = (v, n) => (typeof v === "string" ? clipText(v, n) : null);

async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
  return res.json();
}

async function fetchGithubProfile(config, code) {
  const token = await fetchJson("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code,
      redirect_uri: config.redirectUri,
    }),
  });
  if (!token?.access_token) return null;

  const headers = {
    Authorization: `Bearer ${token.access_token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "calibr8",
  };
  const gh = await fetchJson("https://api.github.com/user", { headers });
  if (!gh?.id) return null;

  // Only an address GitHub reports as verified can identify a Calibr8 account.
  const emails = await fetchJson("https://api.github.com/user/emails", { headers }).catch(() => null);
  const verifiedEmail = Array.isArray(emails)
    ? emails.find((e) => e?.primary && e?.verified)?.email ?? null
    : null;

  return {
    providerUserId: String(gh.id),
    username: clip(gh.login, 100),
    name: clip(gh.name || gh.login, 100),
    email: clip(gh.email || verifiedEmail, 254),
    verifiedEmail: clip(verifiedEmail, 254),
    avatarUrl: safeHttpsUrl(gh.avatar_url, 500),
    profileUrl: safeHttpsUrl(gh.html_url, 500),
    bio: clip(gh.bio, 500),
    headline: null,
    stats: {
      publicRepos: Number(gh.public_repos) || 0,
      followers: Number(gh.followers) || 0,
      following: Number(gh.following) || 0,
    },
  };
}

async function fetchGoogleProfile(config, code) {
  const token = await fetchJson("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: config.redirectUri,
      grant_type: "authorization_code",
    }).toString(),
  });
  if (!token?.access_token) return null;

  // The access token came straight from Google's token endpoint over TLS, so
  // the userinfo response can be trusted without verifying an ID token.
  const info = await fetchJson("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${token.access_token}`, Accept: "application/json" },
  });
  if (!info?.sub) return null;

  const emailVerified = info.email_verified === true || info.email_verified === "true";
  return {
    providerUserId: String(info.sub),
    username: null,
    name: clip(info.name || info.given_name, 100),
    email: clip(info.email, 254),
    verifiedEmail: emailVerified ? clip(info.email, 254) : null,
    avatarUrl: safeHttpsUrl(info.picture, 500),
    profileUrl: null,
    bio: null,
    headline: null,
    stats: null,
  };
}

/**
 * Exchanges an authorization code for the provider's profile.
 * Returns null when the provider rejects the code or returns no account.
 * `verifiedEmail` is set only when the provider says it verified the address.
 */
export function fetchProviderProfile(providerName, config, code) {
  if (providerName === "google") return fetchGoogleProfile(config, String(code));
  if (providerName === "github") return fetchGithubProfile(config, String(code));
  return Promise.resolve(null);
}

/** Profile fields stored on a SocialAccount row (drops verifiedEmail). */
export function socialAccountFields(profile) {
  const { verifiedEmail: _verifiedEmail, ...fields } = profile;
  return fields;
}

// ---- sealed one-time codes ---------------------------------------------------
// The OAuth callback is a browser navigation that carries no Calibr8
// credentials. It never links or signs in by itself: it hands the fetched
// profile to the frontend as an encrypted, short-lived code, and the frontend
// completes the flow with a second request (see the controllers).

export const OAUTH_CODE_TTL_MS = 2 * 60 * 1000;

const codeKey = Buffer.from(
  crypto.hkdfSync(
    "sha256",
    OAUTH_STATE_SECRET,
    Buffer.from("calibr8-oauth-link-salt"),
    Buffer.from("aes-256-gcm"),
    32,
  ),
);

export function sealCode(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", codeKey, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/** The payload of an untampered, unexpired code, or null. */
export function openCode(code) {
  try {
    const raw = Buffer.from(String(code), "base64url");
    if (raw.length < 29 || raw.length > 8192) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", codeKey, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const json = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    const payload = JSON.parse(json);
    if (!payload || typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---- single-use bookkeeping ----------------------------------------------------
// In-process and best effort (the controllers also record used codes in the
// database). OAuth `state` values are single-use too (SA-L6): a state can start
// one provider code exchange, not one per replay during its 10-minute lifetime.

const usedCodes = new Map(); // nonce -> expiry (ms)
const usedStateNonces = new Map(); // nonce -> expiry (ms)
const MAX_TRACKED_NONCES = 50_000;
setInterval(() => {
  const now = Date.now();
  for (const [nonce, exp] of usedCodes) if (exp < now) usedCodes.delete(nonce);
  for (const [nonce, exp] of usedStateNonces) if (exp < now) usedStateNonces.delete(nonce);
}, 60_000).unref?.();

function consume(map, nonce, expMs) {
  if (typeof nonce !== "string" || !nonce || map.has(nonce)) return false;
  if (map.size >= MAX_TRACKED_NONCES) map.delete(map.keys().next().value);
  map.set(nonce, expMs);
  return true;
}

/** Marks a state nonce as used; false when it was already used. */
export function consumeStateNonce(payload) {
  return consume(usedStateNonces, payload?.nonce, (Number(payload?.exp) || Date.now() / 1000 + 600) * 1000);
}

/** Marks a sealed code's nonce as used; false when it was already used. */
export function consumeCodeNonce(payload) {
  return consume(usedCodes, payload?.nonce, Number(payload?.exp) || Date.now() + OAUTH_CODE_TTL_MS);
}
