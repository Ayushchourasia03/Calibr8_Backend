// tests/oauthFeatures.test.js
//
// Every OAuth feature of Calibr8 in one suite:
//   - "Continue with Google / GitHub" (sign-up and sign-in),
//   - "Connect GitHub" from the profile (linking) and "Disconnect",
//   - what Google/GitHub accounts can and cannot do afterwards: sessions,
//     password features, account deletion, rate limits.
//
// Parts
//   1-11  API and unit tests. Always run. Google's and GitHub's servers are
//         replaced by an in-process fake (no network); everything else is
//         real: Express app, controllers, Prisma, the .env database.
//   12    Browser end to end: headless Chrome/Edge clicks through the real
//         frontend (Vite, started here) against this backend. Runs with
//         `npm run test:oauth` or OAUTH_BROWSER_E2E=1; skipped when no
//         Chrome/Edge or no frontend dependencies are found.
//   13    Live provider check: asks the real Google (and GitHub, when its keys
//         are set) whether backend/.env's client id, secret and redirect URI
//         are accepted. Runs with `npm run test:oauth:live` or OAUTH_LIVE_CHECK=1.
//
// Database: like the other suites it uses the .env DATABASE_URL. Every account
// it creates has an email starting with oauth-full-<run tag>-, and only those
// accounts and their rows are deleted at the end.
//
// Run from backend/:   npm run test:oauth
import { cleanupTestUsers } from "./helpers/dbCleanup.js"; // keep first: snapshots the DB before this test writes
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import jwt from "jsonwebtoken";

// ---------------------------------------------------------------------------
// Run identity, paths and optional parts
// ---------------------------------------------------------------------------
const RUN_TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`;
const EMAIL_PREFIX = `oauth-full-${RUN_TAG}-`;
const tagEmail = (label) => `${EMAIL_PREFIX}${label}@example.com`.toLowerCase();

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(TESTS_DIR, "..", "..", "frontend");

// The real configuration (backend/.env, loaded by src/config/db.js), kept for
// the live check before test values replace it below.
const REAL_ENV = { ...process.env };

const lifecycle = process.env.npm_lifecycle_event || "";
const optIn = (name, byScript) =>
  process.env[name] === "1" ? true : process.env[name] === "0" ? false : byScript;
const BROWSER_WANTED = optIn("OAUTH_BROWSER_E2E", lifecycle.startsWith("test:oauth"));
const LIVE_WANTED = optIn("OAUTH_LIVE_CHECK", lifecycle === "test:oauth:live");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(fn, label, timeout = 20_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${typeof label === "function" ? label() : label}`);
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

let browserSetup = { skip: "opt-in: run `npm run test:oauth` (or set OAUTH_BROWSER_E2E=1)" };
if (BROWSER_WANTED) {
  const chromePath = findChrome();
  const viteBin = path.join(FRONTEND_DIR, "node_modules", "vite", "bin", "vite.js");
  if (typeof WebSocket !== "function") browserSetup = { skip: "needs Node 22+ (global WebSocket)" };
  else if (!chromePath) browserSetup = { skip: "no Chrome or Edge found (set CHROME_PATH)" };
  else if (!fs.existsSync(viteBin)) browserSetup = { skip: "frontend dependencies missing (run npm install in frontend/)" };
  else browserSetup = { chromePath, viteBin, vitePort: await freePort(), devtoolsPort: await freePort() };
}

const liveSetup = !LIVE_WANTED
  ? { skip: "opt-in: run `npm run test:oauth:live` (or set OAUTH_LIVE_CHECK=1)" }
  : !(REAL_ENV.GOOGLE_CLIENT_ID && REAL_ENV.GOOGLE_CLIENT_SECRET)
    ? { skip: "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set in backend/.env" }
    : { backendUrl: (REAL_ENV.BACKEND_URL || "http://localhost:3000").replace(/\/+$/, "") };

// ---------------------------------------------------------------------------
// Test configuration (set before the app is imported)
// ---------------------------------------------------------------------------
const FRONTEND = browserSetup.vitePort ? `http://localhost:${browserSetup.vitePort}` : "http://localhost:5173";
const BACKEND_URL = "http://localhost:3000";
const REDIRECT_URI = {
  google: `${BACKEND_URL}/api/social/google/callback`,
  github: `${BACKEND_URL}/api/social/github/callback`,
};
const TEST_KEYS = {
  GOOGLE_CLIENT_ID: "test-google-client.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-google-client-secret",
  GITHUB_CLIENT_ID: "test-github-client-id",
  GITHUB_CLIENT_SECRET: "test-github-client-secret",
};
Object.assign(process.env, {
  JWT_SECRET: "oauth-features-test-jwt-secret-00000000000000",
  OAUTH_STATE_SECRET: "oauth-features-test-state-secret-0000000000",
  JWT_EXPIRES_IN: "14d",
  FRONTEND_URL: FRONTEND,
  BACKEND_URL,
  // Like production behind one proxy: X-Forwarded-For names the client, so
  // every test client gets its own rate-limit buckets.
  TRUST_PROXY: "1",
  // Small, so the account-creation limit can be tested with few accounts.
  REGISTER_RATE_LIMIT_MAX: "3",
  ...TEST_KEYS,
});
const restoreKeys = () => Object.assign(process.env, { BACKEND_URL, ...TEST_KEYS });

// ---------------------------------------------------------------------------
// Fake Google / GitHub servers (only their server-to-server endpoints)
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
const providerCalls = [];
const providerCodes = new Map(); // authorization code -> { provider, userinfo | user + emails, failure flags }
const accessTokens = new Map(); // access token -> same entry
let codeSeq = 0;

/** Registers what the provider returns for a new authorization code. */
function providerCode(provider, data = {}) {
  codeSeq += 1;
  const code = `mock-${provider}-${RUN_TAG}-${codeSeq}`;
  providerCodes.set(code, { provider, ...data });
  return code;
}

const jsonReply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const htmlReply = (status = 502) =>
  new Response("<html><body>Bad gateway</body></html>", { status, headers: { "Content-Type": "text/html" } });

function issueAccessToken(provider, params) {
  const prefix = provider === "google" ? "GOOGLE" : "GITHUB";
  // A real provider refuses a token request with the wrong client or redirect URI.
  if (
    params.client_id !== process.env[`${prefix}_CLIENT_ID`] ||
    params.client_secret !== process.env[`${prefix}_CLIENT_SECRET`] ||
    params.redirect_uri !== REDIRECT_URI[provider] ||
    (provider === "google" && params.grant_type !== "authorization_code")
  ) {
    return jsonReply({ error: "invalid_client" }, 401);
  }
  const entry = providerCodes.get(params.code);
  if (!entry || entry.provider !== provider) {
    return provider === "google"
      ? jsonReply({ error: "invalid_grant", error_description: "Bad Request" }, 400)
      : jsonReply({ error: "bad_verification_code" });
  }
  if (entry.networkError) throw new TypeError("fetch failed");
  if (entry.tokenHtml) return htmlReply();
  const token = `at-${randomUUID()}`;
  accessTokens.set(token, entry);
  return jsonReply({ access_token: token, token_type: "bearer", scope: "test" });
}

function entryForBearer(options) {
  const headers = options.headers || {};
  const auth = String(headers.Authorization || headers.authorization || "");
  return accessTokens.get(auth.replace(/^Bearer\s+/, ""));
}

globalThis.fetch = async (input, options = {}) => {
  const url = String(typeof input === "string" ? input : input?.url ?? input);
  const record = (endpoint, extra = {}) =>
    providerCalls.push({
      endpoint,
      url,
      method: options.method || "GET",
      headers: options.headers || {},
      hasTimeout: options.signal instanceof AbortSignal,
      ...extra,
    });

  if (url.startsWith("https://oauth2.googleapis.com/token")) {
    const params = Object.fromEntries(new URLSearchParams(String(options.body ?? "")));
    record("google.token", { params });
    return issueAccessToken("google", params);
  }
  if (url.startsWith("https://openidconnect.googleapis.com/v1/userinfo")) {
    record("google.userinfo");
    const entry = entryForBearer(options);
    return entry ? jsonReply(entry.userinfo ?? {}) : jsonReply({ error: "invalid_token" }, 401);
  }
  if (url.startsWith("https://github.com/login/oauth/access_token")) {
    let params = {};
    try {
      params = JSON.parse(String(options.body ?? "{}"));
    } catch {
      params = {};
    }
    record("github.token", { params });
    return issueAccessToken("github", params);
  }
  if (url.startsWith("https://api.github.com/user/emails")) {
    record("github.emails");
    const entry = entryForBearer(options);
    if (!entry) return jsonReply({ message: "Bad credentials" }, 401);
    return entry.emailsHtml ? htmlReply(500) : jsonReply(entry.emails ?? []);
  }
  if (url.startsWith("https://api.github.com/user")) {
    record("github.user");
    const entry = entryForBearer(options);
    return entry ? jsonReply(entry.user ?? {}) : jsonReply({ message: "Bad credentials" }, 401);
  }
  return realFetch(input, options);
};

let identitySeq = 0;
/** A Google account (what Google's userinfo endpoint returns). */
function googleIdentity(label, overrides = {}) {
  identitySeq += 1;
  return {
    userinfo: {
      sub: `1${Date.now()}${identitySeq}${Math.floor(Math.random() * 1e6)}`,
      email: tagEmail(label),
      email_verified: true,
      name: `Google ${label}`,
      given_name: "Google",
      picture: "https://lh3.googleusercontent.com/a/test-photo",
      ...overrides,
    },
  };
}
/** A GitHub account (what /user and /user/emails return). */
function githubIdentity(label, { user = {}, emails } = {}) {
  identitySeq += 1;
  return {
    user: {
      id: 7_000_000_000_000 + Math.floor(Math.random() * 1e12) + identitySeq,
      login: `gh-${label}`,
      name: `GitHub ${label}`,
      email: null,
      avatar_url: "https://avatars.githubusercontent.com/u/1",
      html_url: `https://github.com/gh-${label}`,
      bio: "Test bio",
      public_repos: 3,
      followers: 5,
      following: 1,
      ...user,
    },
    emails: emails ?? [{ email: tagEmail(label), primary: true, verified: true }],
  };
}
const providerIdOf = (identity) => String(identity.userinfo?.sub ?? identity.user?.id);
const emailOf = (identity) =>
  String(identity.userinfo?.email ?? identity.emails?.find((e) => e.primary && e.verified)?.email).toLowerCase();

// ---------------------------------------------------------------------------
// The app under test
// ---------------------------------------------------------------------------
const { default: app } = await import("../src/app.js");
const { default: prisma } = await import("../src/config/db.js");
const { signSessionToken } = await import("../src/utils/jwt.js");
const { JWT_SECRET, OAUTH_STATE_SECRET, SESSION_MAX_AGE_DAYS } = await import("../src/config/jwt.js");
const oauth = await import("../src/services/oauthProviders.js");
const { NO_PASSWORD_HASH, hasUsablePassword, comparePassword } = await import("../src/utils/bcrypt.js");
const { readLimit } = await import("../src/config/limits.js");

const server = app.listen(0, "127.0.0.1");
await new Promise((resolve, reject) => {
  if (server.listening) return resolve();
  server.once("listening", resolve);
  server.once("error", reject);
});
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const API = `${ORIGIN}/api`;

after(async () => {
  globalThis.fetch = realFetch;
  restoreKeys();
  await cleanupTestUsers({ email: { startsWith: EMAIL_PREFIX } });
  const left = await prisma.user.count({ where: { email: { startsWith: EMAIL_PREFIX } } }).catch(() => -1);
  if (left !== 0) console.error(`[oauthFeatures] cleanup left ${left} test accounts (prefix ${EMAIL_PREFIX})`);
  await prisma.$disconnect().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
let ipSeq = 0;
/** A new client address: each gets its own rate-limit buckets. */
const nextIp = () => {
  ipSeq += 1;
  return `10.${100 + ((ipSeq >> 16) & 127)}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
};

/** One request to the API. Fails the test on any 5xx unless allow5xx. */
async function api(pathname, { method = "GET", body, raw, token, ip = nextIp(), headers = {}, allow5xx = false } = {}) {
  const sent = { "X-Forwarded-For": ip, ...headers };
  if (token) sent.Authorization = `Bearer ${token}`;
  let payload;
  if (raw !== undefined) payload = raw;
  else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (!sent["Content-Type"]) sent["Content-Type"] = "application/json";
  }
  const res = await realFetch(`${API}${pathname}`, { method, headers: sent, body: payload, redirect: "manual" });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!allow5xx) {
    assert.ok(res.status < 500, `${method} ${pathname.slice(0, 120)} answered ${res.status}: ${text.slice(0, 300)}`);
  }
  return { status: res.status, headers: res.headers, data, text, location: res.headers.get("location") };
}

/** A PKCE verifier and its challenge, made like the frontend makes them. */
function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function start(provider, { ip, challenge = pkce().challenge } = {}) {
  const res = await api(`/auth/oauth/${provider}/start`, { method: "POST", body: { challenge }, ip });
  assert.equal(res.status, 200, res.text);
  const url = new URL(res.data.url);
  return { url, state: url.searchParams.get("state") };
}

/** What the provider does after the user signs in: send the browser to the callback. */
async function callback(provider, query, { ip, headers } = {}) {
  const qs = typeof query === "string" ? query : new URLSearchParams(query).toString();
  const res = await api(`/social/${provider}/callback?${qs}`, { ip, headers });
  assert.equal(res.status, 302, `callback answered ${res.status}: ${res.text.slice(0, 200)}`);
  const to = new URL(res.location);
  return { ...res, to, params: to.searchParams };
}

const complete = (code, verifier, ip) => api("/auth/oauth/complete", { method: "POST", body: { code, verifier }, ip });

/** Start -> provider page -> callback, without finishing. */
async function prepareSignIn(provider, identity, { ip = nextIp() } = {}) {
  const keys = pkce();
  const { state } = await start(provider, { ip, challenge: keys.challenge });
  const cb = await callback(provider, { code: providerCode(provider, identity), state }, { ip });
  const authCode = cb.params.get("auth_code");
  assert.ok(authCode, `the callback did not issue a code: ${cb.location}`);
  return { authCode, verifier: keys.verifier, challenge: keys.challenge, ip, cb };
}

/** The whole "Continue with ..." flow as the browser runs it. */
async function signIn(provider, identity, { ip = nextIp() } = {}) {
  const flow = await prepareSignIn(provider, identity, { ip });
  const res = await complete(flow.authCode, flow.verifier, ip);
  return { ...res, ...flow };
}

async function signInOk(provider, identity, expectedStatus) {
  const res = await signIn(provider, identity);
  if (expectedStatus) assert.equal(res.status, expectedStatus, res.text);
  else assert.ok(res.status === 200 || res.status === 201, res.text);
  return res;
}

async function registerPassword(label, ip = nextIp()) {
  const email = tagEmail(label);
  const password = `Pw-${RUN_TAG}-Strong9!`;
  const res = await api("/auth/register", { method: "POST", body: { name: `Password ${label}`, email, password }, ip });
  assert.equal(res.status, 201, res.text);
  return { email, password, token: res.data.token, user: res.data.user };
}

/** Connect GitHub from the profile, up to the link code. */
async function startLink(token, identity, { ip = nextIp() } = {}) {
  const res = await api("/social/github/link-url", { token, ip });
  assert.equal(res.status, 200, res.text);
  const url = new URL(res.data.url);
  const state = url.searchParams.get("state");
  const cb = await callback("github", { code: providerCode("github", identity), state }, { ip });
  const linkCode = cb.params.get("link_code");
  assert.ok(linkCode, `the callback did not issue a link code: ${cb.location}`);
  return { linkCode, url, state, cb };
}
const completeLink = (token, code, provider = "github") =>
  api(`/social/${provider}/complete`, { method: "POST", body: { code }, token });

async function linkGithub(token, identity) {
  const { linkCode } = await startLink(token, identity);
  const res = await completeLink(token, linkCode);
  assert.equal(res.status, 200, res.text);
  return res;
}

const dbUser = (where) => prisma.user.findUnique({ where, include: { socialAccounts: true } });
const nowSeconds = () => Math.floor(Date.now() / 1000);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const stateToken = (claims, secret = OAUTH_STATE_SECRET, options = { expiresIn: "10m" }) =>
  jwt.sign(claims, secret, { algorithm: "HS256", ...options });
const sealLogin = (fields = {}) =>
  oauth.sealCode({
    purpose: "login",
    provider: "google",
    challenge: pkce().challenge,
    profile: { providerUserId: `crafted-${randomUUID()}`, verifiedEmail: tagEmail("crafted") },
    nonce: randomUUID(),
    exp: Date.now() + 60_000,
    ...fields,
  });

// ===========================================================================
// 1. Provider plumbing
// ===========================================================================
describe("1. Provider plumbing (src/services/oauthProviders.js)", () => {
  it("offers Google and GitHub for sign-in, and GitHub for linking", () => {
    assert.deepEqual(oauth.LOGIN_PROVIDERS, ["google", "github"]);
    assert.deepEqual(oauth.LINK_PROVIDERS, ["github"]);
    assert.deepEqual(oauth.PROVIDER_LABELS, { github: "GitHub", google: "Google" });
  });

  it("a provider is configured only with both keys; the redirect URI comes from BACKEND_URL", () => {
    try {
      assert.deepEqual(oauth.oauthConfig("google"), {
        clientId: TEST_KEYS.GOOGLE_CLIENT_ID,
        clientSecret: TEST_KEYS.GOOGLE_CLIENT_SECRET,
        redirectUri: REDIRECT_URI.google,
      });
      assert.equal(oauth.oauthConfig("github").redirectUri, REDIRECT_URI.github);
      assert.equal(oauth.oauthConfig("gitlab"), null);

      process.env.BACKEND_URL = "https://api.example.com///";
      assert.equal(oauth.oauthConfig("google").redirectUri, "https://api.example.com/api/social/google/callback");
      restoreKeys();

      delete process.env.GOOGLE_CLIENT_SECRET;
      assert.equal(oauth.oauthConfig("google"), null);
      restoreKeys();
      delete process.env.GITHUB_CLIENT_ID;
      assert.equal(oauth.oauthConfig("github"), null);
    } finally {
      restoreKeys();
    }
  });

  it("Google's sign-in URL asks for openid email profile and shows the account chooser", () => {
    const url = new URL(oauth.buildAuthorizeUrl("google", oauth.oauthConfig("google"), "STATE"));
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      client_id: TEST_KEYS.GOOGLE_CLIENT_ID,
      redirect_uri: REDIRECT_URI.google,
      response_type: "code",
      scope: "openid email profile",
      state: "STATE",
      prompt: "select_account",
      access_type: "online",
    });
  });

  it("GitHub's sign-in URL asks for read:user user:email", () => {
    const url = new URL(oauth.buildAuthorizeUrl("github", oauth.oauthConfig("github"), "STATE"));
    assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      client_id: TEST_KEYS.GITHUB_CLIENT_ID,
      redirect_uri: REDIRECT_URI.github,
      scope: "read:user user:email",
      state: "STATE",
    });
  });

  it("only https links of sane length are kept from provider profiles", () => {
    assert.equal(oauth.safeHttpsUrl("https://a.example/x.png"), "https://a.example/x.png");
    const bad = [
      "http://a.example/x.png",
      "javascript:alert(1)",
      "data:text/html,hi",
      "ftp://a.example/x",
      "not a url",
      "",
      "   ",
      null,
      undefined,
      42,
      {},
      `https://a.example/${"x".repeat(600)}`,
    ];
    for (const value of bad) assert.equal(oauth.safeHttpsUrl(value), null, String(value).slice(0, 40));
  });

  it("redirects back only to FRONTEND_URL (no open redirect)", () => {
    assert.equal(oauth.getSafeFrontendRedirect(FRONTEND), FRONTEND);
    assert.equal(oauth.getSafeFrontendRedirect(`${FRONTEND}/some/path?x=1`), FRONTEND);
    for (const value of ["https://evil.example", "javascript:alert(1)", "not a url", "", undefined]) {
      assert.equal(oauth.getSafeFrontendRedirect(value), FRONTEND, String(value));
    }
  });

  it("one-time codes are encrypted, tamper-proof, expiring and size-limited", () => {
    const payload = {
      purpose: "login",
      provider: "google",
      nonce: "n-1",
      exp: Date.now() + 60_000,
      profile: { providerUserId: "1", verifiedEmail: "someone@example.com" },
    };
    const code = oauth.sealCode(payload);
    assert.match(code, /^[A-Za-z0-9_-]+$/);
    assert.ok(!code.includes("someone"), "profile data is not readable in the code");
    assert.deepEqual(oauth.openCode(code), payload);

    const flipped = code.slice(0, 40) + (code[40] === "A" ? "B" : "A") + code.slice(41);
    assert.equal(oauth.openCode(flipped), null, "a modified code is refused");
    assert.equal(oauth.openCode(oauth.sealCode({ ...payload, exp: Date.now() - 1 })), null, "expired");
    assert.equal(oauth.openCode(oauth.sealCode({ purpose: "login" })), null, "no expiry");
    for (const value of [undefined, null, "", "short", 42, {}, "A".repeat(20_000)]) {
      assert.equal(oauth.openCode(value), null);
    }
    assert.ok(oauth.OAUTH_CODE_TTL_MS > 0 && oauth.OAUTH_CODE_TTL_MS <= 5 * 60_000);
  });

  it("each state and each code is accepted once", () => {
    const state = { nonce: randomUUID(), exp: nowSeconds() + 60 };
    assert.equal(oauth.consumeStateNonce(state), true);
    assert.equal(oauth.consumeStateNonce(state), false);
    const code = { nonce: randomUUID(), exp: Date.now() + 60_000 };
    assert.equal(oauth.consumeCodeNonce(code), true);
    assert.equal(oauth.consumeCodeNonce(code), false);
    assert.equal(oauth.consumeCodeNonce({}), false);
    assert.equal(oauth.consumeStateNonce(null), false);
  });

  it("the provider-verified email is never stored on the social account", () => {
    assert.deepEqual(oauth.socialAccountFields({ providerUserId: "1", email: "e", verifiedEmail: "v" }), {
      providerUserId: "1",
      email: "e",
    });
  });

  it("Google/GitHub-only accounts store a password marker that no password can match", async () => {
    assert.equal(NO_PASSWORD_HASH, "!oauth-only");
    assert.equal(hasUsablePassword(NO_PASSWORD_HASH), false);
    for (const value of ["", null, undefined, "plain", "$2b$"]) assert.equal(hasUsablePassword(value), false);
    assert.equal(hasUsablePassword("$2b$12$abcdefghijklmnopqrstuuJ3Ix0YbOq1nXQmGkXbZfnHkqI8x2C2y"), true);
    assert.equal(await comparePassword("!oauth-only", NO_PASSWORD_HASH), false);
    assert.equal(await comparePassword("any password at all", NO_PASSWORD_HASH), false);
  });
});

// ===========================================================================
// 2. Start
// ===========================================================================
describe("2. Start sign-in: POST /api/auth/oauth/:provider/start", () => {
  it("Google: returns Google's sign-in URL with a signed, 10-minute, single-purpose state", async () => {
    const { challenge } = pkce();
    const { url, state } = await start("google", { challenge });
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(url.searchParams.get("redirect_uri"), REDIRECT_URI.google);
    assert.equal(url.searchParams.get("client_id"), TEST_KEYS.GOOGLE_CLIENT_ID);
    const claims = jwt.verify(state, OAUTH_STATE_SECRET, { algorithms: ["HS256"] });
    assert.equal(claims.purpose, "login");
    assert.equal(claims.provider, "google");
    assert.equal(claims.challenge, challenge);
    assert.match(claims.nonce, UUID_RE);
    assert.equal(claims.exp - claims.iat, 600);
  });

  it("GitHub: returns GitHub's sign-in URL", async () => {
    const { url, state } = await start("github");
    assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(url.searchParams.get("redirect_uri"), REDIRECT_URI.github);
    assert.equal(jwt.verify(state, OAUTH_STATE_SECRET).provider, "github");
  });

  it("the provider name is case-insensitive", async () => {
    const { state } = await start("GOOGLE");
    assert.equal(jwt.verify(state, OAUTH_STATE_SECRET).provider, "google");
  });

  it("every start gets a fresh state", async () => {
    const { challenge } = pkce();
    const a = await start("google", { challenge });
    const b = await start("google", { challenge });
    assert.notEqual(jwt.decode(a.state).nonce, jwt.decode(b.state).nonce);
  });

  it("unknown providers get 404, whatever the name", async () => {
    const { challenge } = pkce();
    for (const name of ["gitlab", "facebook", "%00", "x".repeat(2000), "g%C3%B6ogle", "google%2F..%2Fgithub"]) {
      const res = await api(`/auth/oauth/${name}/start`, { method: "POST", body: { challenge } });
      assert.equal(res.status, 404, name.slice(0, 30));
      assert.equal(res.data.code, "UNKNOWN_PROVIDER");
    }
  });

  it("needs a valid PKCE challenge (43 base64url characters)", async () => {
    const bodies = [
      {},
      { challenge: "short" },
      { challenge: "x".repeat(44) },
      { challenge: "!".repeat(43) },
      { challenge: 12345 },
      { challenge: ["a".repeat(43)] },
      { challenge: null },
      [],
    ];
    for (const body of bodies) {
      const res = await api("/auth/oauth/google/start", { method: "POST", body });
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
      assert.equal(res.data.code, "VALIDATION_ERROR");
    }
    const noBody = await api("/auth/oauth/google/start", { method: "POST" });
    assert.equal(noBody.status, 400);
    const badJson = await api("/auth/oauth/google/start", {
      method: "POST",
      raw: "{not json",
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.data.code, "INVALID_JSON");
  });

  it("a provider without keys answers 503 with a readable message", async () => {
    const { challenge } = pkce();
    try {
      delete process.env.GOOGLE_CLIENT_ID;
      const google = await api("/auth/oauth/google/start", { method: "POST", body: { challenge }, allow5xx: true });
      assert.equal(google.status, 503);
      assert.equal(google.data.code, "OAUTH_NOT_CONFIGURED");
      assert.equal(google.data.message, "Google sign-in isn't set up on this server yet.");
      restoreKeys();
      delete process.env.GITHUB_CLIENT_SECRET;
      const github = await api("/auth/oauth/github/start", { method: "POST", body: { challenge }, allow5xx: true });
      assert.equal(github.status, 503);
      assert.equal(github.data.message, "GitHub sign-in isn't set up on this server yet.");
    } finally {
      restoreKeys();
    }
  });

  it("CORS: the frontend may call it, other websites may not", async () => {
    const preflight = (origin) =>
      api("/auth/oauth/google/start", {
        method: "OPTIONS",
        headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" },
      });
    assert.equal((await preflight(FRONTEND)).headers.get("access-control-allow-origin"), FRONTEND);
    assert.equal((await preflight("https://evil.example")).headers.get("access-control-allow-origin"), null);
  });
});

// ===========================================================================
// 3. Callback
// ===========================================================================
describe("3. Provider callback: GET /api/social/:provider/callback", () => {
  it("Google: redirects to the frontend with an encrypted one-time code and creates nothing yet", async () => {
    const ip = nextIp();
    const keys = pkce();
    const { state } = await start("google", { ip, challenge: keys.challenge });
    const identity = googleIdentity("cb-google");
    const callsBefore = providerCalls.length;
    const cb = await callback(
      "google",
      { code: providerCode("google", identity), state, scope: "email profile openid", authuser: "0", prompt: "consent" },
      { ip },
    );

    assert.equal(cb.to.origin, FRONTEND);
    assert.equal(cb.to.pathname, "/");
    assert.equal(cb.params.get("provider"), "google");
    assert.equal(cb.headers.get("referrer-policy"), "no-referrer");
    assert.equal(cb.headers.get("cache-control"), "no-store");
    assert.ok(!cb.location.includes(identity.userinfo.email), "no email in the URL");
    assert.ok(!cb.location.includes(identity.userinfo.sub), "no Google id in the URL");

    const code = oauth.openCode(cb.params.get("auth_code"));
    assert.equal(code.purpose, "login");
    assert.equal(code.provider, "google");
    assert.equal(code.challenge, keys.challenge);
    assert.equal(code.profile.providerUserId, identity.userinfo.sub);
    assert.equal(code.profile.verifiedEmail, identity.userinfo.email);
    assert.ok(code.exp > Date.now() && code.exp <= Date.now() + oauth.OAUTH_CODE_TTL_MS + 1000);
    assert.equal(await prisma.user.count({ where: { email: identity.userinfo.email } }), 0);

    const calls = providerCalls.slice(callsBefore);
    const token = calls.find((c) => c.endpoint === "google.token");
    assert.equal(token.method, "POST");
    assert.deepEqual(Object.keys(token.params).sort(), ["client_id", "client_secret", "code", "grant_type", "redirect_uri"]);
    assert.equal(token.params.redirect_uri, REDIRECT_URI.google);
    assert.equal(token.headers["Content-Type"], "application/x-www-form-urlencoded");
    const info = calls.find((c) => c.endpoint === "google.userinfo");
    assert.match(String(info.headers.Authorization), /^Bearer at-/);
    assert.ok(calls.length >= 2 && calls.every((c) => c.hasTimeout), "every call to Google has a timeout");
  });

  it("GitHub: exchanges the code, reads the profile and emails, redirects with a code", async () => {
    const ip = nextIp();
    const { state } = await start("github", { ip });
    const identity = githubIdentity("cb-github");
    const callsBefore = providerCalls.length;
    const cb = await callback("github", { code: providerCode("github", identity), state }, { ip });
    assert.equal(cb.params.get("provider"), "github");
    const code = oauth.openCode(cb.params.get("auth_code"));
    assert.equal(code.profile.providerUserId, String(identity.user.id));
    assert.equal(code.profile.verifiedEmail, emailOf(identity));

    const calls = providerCalls.slice(callsBefore);
    const token = calls.find((c) => c.endpoint === "github.token");
    assert.deepEqual(Object.keys(token.params).sort(), ["client_id", "client_secret", "code", "redirect_uri"]);
    assert.equal(token.headers.Accept, "application/json");
    for (const endpoint of ["github.user", "github.emails"]) {
      const call = calls.find((c) => c.endpoint === endpoint);
      assert.ok(call, endpoint);
      assert.equal(call.headers["User-Agent"], "calibr8");
      assert.match(String(call.headers.Authorization), /^Bearer at-/);
    }
    assert.ok(calls.every((c) => c.hasTimeout), "every call to GitHub has a timeout");
  });

  it("the user pressing Cancel on the provider's page -> ?auth_error=CANCELLED", async () => {
    const ip = nextIp();
    for (const provider of ["google", "github"]) {
      const { state } = await start(provider, { ip });
      const cb = await callback(provider, { error: "access_denied", state }, { ip });
      assert.equal(cb.location, `${FRONTEND}/?auth_error=CANCELLED`);
    }
  });

  it("a missing code is CANCELLED; without any state the error goes to linking", async () => {
    const ip = nextIp();
    const { state } = await start("google", { ip });
    assert.equal((await callback("google", { state }, { ip })).params.get("auth_error"), "CANCELLED");
    assert.equal((await callback("google", { code: "x" }, { ip })).params.get("link_error"), "CANCELLED");
  });

  it("forged, foreign-key, unsigned or expired states -> EXPIRED", async () => {
    const claims = () => ({ purpose: "login", provider: "google", challenge: pkce().challenge, nonce: randomUUID() });
    const unsigned = `${Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ ...claims(), iat: nowSeconds(), exp: nowSeconds() + 600 }),
    ).toString("base64url")}.`;
    const states = [
      stateToken(claims(), "some-other-secret-that-is-long-enough-1234"),
      stateToken(claims(), JWT_SECRET),
      unsigned,
      stateToken({ ...claims(), exp: nowSeconds() - 10 }, OAUTH_STATE_SECRET, {}),
    ];
    for (const state of states) {
      const cb = await callback("google", { code: providerCode("google", googleIdentity("forged")), state });
      assert.equal(cb.params.get("auth_error"), "EXPIRED", state.slice(0, 30));
    }
    const garbage = await callback("google", { code: "x", state: "not-a-jwt" });
    assert.equal(garbage.params.get("link_error"), "EXPIRED");
  });

  it("a state works only once", async () => {
    const ip = nextIp();
    const { state } = await start("google", { ip });
    const first = await callback("google", { code: providerCode("google", googleIdentity("once")), state }, { ip });
    assert.ok(first.params.get("auth_code"));
    const again = await callback("google", { code: providerCode("google", googleIdentity("once2")), state }, { ip });
    assert.equal(again.params.get("auth_error"), "EXPIRED");
  });

  it("a state for one provider is refused by the other provider's callback (and not used up)", async () => {
    const ip = nextIp();
    const { state } = await start("google", { ip });
    const wrong = await callback("github", { code: providerCode("github", githubIdentity("swap")), state }, { ip });
    assert.equal(wrong.params.get("auth_error"), "UNKNOWN_PROVIDER");
    const right = await callback("google", { code: providerCode("google", googleIdentity("swap")), state }, { ip });
    assert.ok(right.params.get("auth_code"));
  });

  it("unsupported providers and Google linking are refused with UNKNOWN_PROVIDER", async () => {
    const login = stateToken({ purpose: "login", provider: "gitlab", challenge: pkce().challenge, nonce: randomUUID() });
    assert.equal((await callback("gitlab", { code: "x", state: login })).params.get("auth_error"), "UNKNOWN_PROVIDER");
    const link = stateToken({ purpose: "link", userId: randomUUID(), provider: "google", nonce: randomUUID() });
    assert.equal((await callback("google", { code: "x", state: link })).params.get("link_error"), "UNKNOWN_PROVIDER");
  });

  it("keys removed between start and callback -> CONFIGURATION", async () => {
    const ip = nextIp();
    const { state } = await start("google", { ip });
    try {
      delete process.env.GOOGLE_CLIENT_SECRET;
      const cb = await callback("google", { code: "x", state }, { ip });
      assert.equal(cb.params.get("auth_error"), "CONFIGURATION");
    } finally {
      restoreKeys();
    }
  });

  it("the provider refusing the code, or answering without an account id -> AUTH_FAILED", async () => {
    const cases = [
      ["google", "code-google-does-not-know"],
      ["github", "code-github-does-not-know"],
      ["google", providerCode("google", { userinfo: { email: tagEmail("nosub"), email_verified: true } })],
      ["github", providerCode("github", { user: { login: "no-id" }, emails: [] })],
    ];
    for (const [provider, code] of cases) {
      const ip = nextIp();
      const { state } = await start(provider, { ip });
      const cb = await callback(provider, { code, state }, { ip });
      assert.equal(cb.params.get("auth_error"), "AUTH_FAILED", `${provider} ${code}`);
    }
  });

  it("a provider outage (HTML error page or network failure) -> SERVER_ERROR, never a crash", async () => {
    for (const provider of ["google", "github"]) {
      for (const failure of [{ tokenHtml: true }, { networkError: true }]) {
        const ip = nextIp();
        const { state } = await start(provider, { ip });
        const identity = provider === "google" ? googleIdentity("outage") : githubIdentity("outage");
        const cb = await callback(provider, { code: providerCode(provider, { ...identity, ...failure }), state }, { ip });
        assert.equal(cb.params.get("auth_error"), "SERVER_ERROR", `${provider} ${JSON.stringify(failure)}`);
      }
    }
  });

  it("hostile query strings never break it", async () => {
    const queries = [
      "code=a&code=b&state=x&state=y",
      `code=x&state=${"a".repeat(8000)}`,
      `error=${encodeURIComponent("<script>alert(1)</script>")}&state=x`,
      "code=%00&state=%00",
      "",
    ];
    for (const query of queries) {
      const cb = await callback("google", query);
      assert.equal(cb.to.origin, FRONTEND);
      assert.ok(cb.params.get("auth_error") || cb.params.get("link_error"), query.slice(0, 40));
    }
  });

  it("always redirects to FRONTEND_URL, whatever the request claims", async () => {
    const cb = await callback(
      "google",
      { error: "access_denied", state: "x" },
      { headers: { Origin: "https://evil.example", Referer: "https://evil.example/", "X-Forwarded-Host": "evil.example" } },
    );
    assert.equal(cb.to.origin, FRONTEND);
  });
});

// ===========================================================================
// 4. Complete: protections
// ===========================================================================
describe("4. Finish sign-in: POST /api/auth/oauth/complete (protections)", () => {
  it("malformed requests get 400 (or 413), never 5xx", async () => {
    const bodies = [
      undefined,
      {},
      [],
      { code: 42, verifier: 42 },
      { code: { a: 1 } },
      { code: ["x"] },
      { code: "junk", verifier: "junk" },
      { code: "A".repeat(20_000), verifier: pkce().verifier },
    ];
    for (const body of bodies) {
      const res = await api("/auth/oauth/complete", { method: "POST", body });
      assert.equal(res.status, 400, JSON.stringify(body)?.slice(0, 60));
      assert.equal(res.data.code, "OAUTH_CODE_INVALID");
    }
    const badJson = await api("/auth/oauth/complete", {
      method: "POST",
      raw: "{oops",
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.data.code, "INVALID_JSON");
    const huge = await api("/auth/oauth/complete", {
      method: "POST",
      raw: JSON.stringify({ code: "x".repeat(1_100_000) }),
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(huge.status, 413);
  });

  it("PKCE: only the tab that started can finish, and a wrong guess does not use up the code", async () => {
    const identity = googleIdentity("pkce");
    const flow = await prepareSignIn("google", identity);
    for (const verifier of [pkce().verifier, "short", "x".repeat(129), "!".repeat(43), undefined]) {
      const res = await complete(flow.authCode, verifier, flow.ip);
      assert.equal(res.status, 400, String(verifier));
      assert.equal(res.data.code, "OAUTH_CODE_INVALID");
    }
    assert.equal(await prisma.user.count({ where: { email: emailOf(identity) } }), 0);
    const ok = await complete(flow.authCode, flow.verifier, flow.ip);
    assert.equal(ok.status, 201, ok.text);
  });

  it("each code works once", async () => {
    const flow = await prepareSignIn("google", googleIdentity("replay"));
    assert.equal((await complete(flow.authCode, flow.verifier, flow.ip)).status, 201);
    const replay = await complete(flow.authCode, flow.verifier, flow.ip);
    assert.equal(replay.status, 400);
    assert.equal(replay.data.code, "OAUTH_CODE_INVALID");
    assert.match(replay.data.message, /already used/);
  });

  it("each code works once across servers too (checked in the database)", async () => {
    const owner = await registerPassword("replay-owner");
    const identity = googleIdentity("replay-db");
    const flow = await prepareSignIn("google", identity);
    const { nonce, exp } = oauth.openCode(flow.authCode);
    // Another backend instance already used this code.
    await prisma.revokedToken.create({ data: { jti: `oauth-login:${nonce}`, userId: owner.user.id, expiresAt: new Date(exp) } });
    const res = await complete(flow.authCode, flow.verifier, flow.ip);
    assert.equal(res.status, 400);
    assert.equal(res.data.code, "OAUTH_CODE_INVALID");
    assert.equal(await prisma.user.count({ where: { email: emailOf(identity) } }), 0);
  });

  it("refuses expired codes, link codes, unknown providers and codes without an account id", async () => {
    const keys = pkce();
    const codes = {
      expired: sealLogin({ challenge: keys.challenge, exp: Date.now() - 1000 }),
      link: oauth.sealCode({
        purpose: "link",
        uid: randomUUID(),
        provider: "github",
        challenge: keys.challenge,
        profile: { providerUserId: "1" },
        nonce: randomUUID(),
        exp: Date.now() + 60_000,
      }),
      unknownProvider: sealLogin({ challenge: keys.challenge, provider: "gitlab" }),
      noAccountId: sealLogin({ challenge: keys.challenge, profile: { verifiedEmail: tagEmail("no-id") } }),
    };
    for (const [name, code] of Object.entries(codes)) {
      const res = await complete(code, keys.verifier);
      assert.equal(res.status, 400, name);
      assert.equal(res.data.code, "OAUTH_CODE_INVALID", name);
    }
  });

  it("a state forged without a challenge can never finish", async () => {
    const state = stateToken({ purpose: "login", provider: "google", nonce: randomUUID() });
    const identity = googleIdentity("no-challenge");
    const cb = await callback("google", { code: providerCode("google", identity), state });
    const res = await complete(cb.params.get("auth_code"), pkce().verifier);
    assert.equal(res.status, 400);
    assert.equal(await prisma.user.count({ where: { email: emailOf(identity) } }), 0);
  });
});

// ===========================================================================
// 5. Accounts
// ===========================================================================
describe("5. Accounts: sign up, sign in again, link by email, refuse", () => {
  it("first Google sign-in creates a password-less account (201) and signs in", async () => {
    const identity = googleIdentity("new-google");
    const res = await signInOk("google", identity, 201);
    const { user, token, rewards } = res.data;

    assert.equal(res.data.success, true);
    assert.equal(res.data.isNewUser, true);
    assert.equal(user.email, identity.userinfo.email);
    assert.equal(user.name, "Google new-google");
    assert.equal(user.onboarded, false);
    assert.ok(!("passwordHash" in user) && !("tokenVersion" in user), "no secrets in the response");
    assert.equal(user.socialAccounts.length, 1);
    const social = user.socialAccounts[0];
    assert.equal(social.provider, "google");
    assert.equal(social.providerUserId, identity.userinfo.sub);
    assert.equal(social.email, identity.userinfo.email);
    assert.equal(social.avatarUrl, identity.userinfo.picture);
    assert.ok(!("verifiedEmail" in social));
    assert.equal(typeof token, "string");
    assert.ok(rewards && typeof rewards.coinsEarnedToday === "number");

    const row = await dbUser({ id: user.id });
    assert.equal(row.passwordHash, NO_PASSWORD_HASH);
    assert.equal(row.tokenVersion, 0);
    assert.equal(row.coins, user.coins);
    assert.equal(row.socialAccounts[0].username, null);
    assert.equal(row.socialAccounts[0].profileUrl, null);

    const { nonce } = oauth.openCode(res.authCode);
    const used = await prisma.revokedToken.findUnique({ where: { jti: `oauth-login:${nonce}` } });
    assert.equal(used?.userId, user.id, "the used code is recorded for this user");
    if (rewards.coinsEarnedToday === 1) {
      assert.equal(await prisma.coinTransaction.count({ where: { userId: user.id, type: "DAILY_LOGIN" } }), 1);
    }

    const me = await api("/auth/me", { token });
    assert.equal(me.status, 200);
    assert.equal(me.data.user.id, user.id);
  });

  it("signing in again finds the account by Google id, refreshes the stored profile, no second daily coin", async () => {
    const identity = googleIdentity("returning");
    const first = await signInOk("google", identity, 201);
    const coinsBefore = (await dbUser({ id: first.data.user.id })).coins;

    identity.userinfo.name = "Renamed At Google";
    identity.userinfo.picture = "https://lh3.googleusercontent.com/a/new-photo";
    const again = await signInOk("google", identity, 200);
    assert.equal(again.data.isNewUser, false);
    assert.equal(again.data.user.id, first.data.user.id);

    const row = await dbUser({ id: first.data.user.id });
    assert.equal(row.socialAccounts[0].name, "Renamed At Google");
    assert.equal(row.socialAccounts[0].avatarUrl, "https://lh3.googleusercontent.com/a/new-photo");
    assert.equal(row.name, "Google returning", "the Calibr8 display name is the user's, not Google's");
    assert.equal(row.coins, coinsBefore);
  });

  it("the Google id wins over the email: a changed Google email still reaches the same account", async () => {
    const identity = googleIdentity("old-mail");
    const first = await signInOk("google", identity, 201);
    identity.userinfo.email = tagEmail("new-mail");
    const again = await signInOk("google", identity, 200);
    assert.equal(again.data.user.id, first.data.user.id);
    const row = await dbUser({ id: first.data.user.id });
    assert.equal(row.email, tagEmail("old-mail"));
    assert.equal(row.socialAccounts[0].email, tagEmail("new-mail"));
    assert.equal(await prisma.user.count({ where: { email: tagEmail("new-mail") } }), 0);
  });

  it("first GitHub sign-in stores the GitHub profile and uses the primary verified email", async () => {
    const identity = githubIdentity("new-github", {
      user: { public_repos: 12, followers: 34, following: 5, bio: "I write code" },
      emails: [
        { email: tagEmail("gh-secondary"), primary: false, verified: true },
        { email: tagEmail("new-github"), primary: true, verified: true },
      ],
    });
    const res = await signInOk("github", identity, 201);
    assert.equal(res.data.user.email, tagEmail("new-github"));
    assert.equal(res.data.user.name, "GitHub new-github");
    const row = await dbUser({ id: res.data.user.id });
    const social = row.socialAccounts[0];
    assert.equal(social.provider, "github");
    assert.equal(social.providerUserId, String(identity.user.id));
    assert.equal(social.username, "gh-new-github");
    assert.equal(social.profileUrl, "https://github.com/gh-new-github");
    assert.equal(social.bio, "I write code");
    assert.deepEqual(social.stats, { publicRepos: 12, followers: 34, following: 5 });
  });

  it("refuses provider accounts without a usable verified email (400, nothing created)", async () => {
    const cases = [
      ["google", googleIdentity("unverified-false", { email_verified: false })],
      ["google", googleIdentity("unverified-missing", { email_verified: undefined })],
      ["google", googleIdentity("no-email", { email: undefined })],
      ["google", googleIdentity("bad-email", { email: "not-an-email" })],
      [
        "github",
        githubIdentity("gh-primary-unverified", {
          emails: [
            { email: tagEmail("gh-primary-unverified"), primary: true, verified: false },
            { email: tagEmail("gh-other-verified"), primary: false, verified: true },
          ],
        }),
      ],
      ["github", githubIdentity("gh-no-emails", { emails: [] })],
      ["github", { ...githubIdentity("gh-emails-down"), emailsHtml: true }],
    ];
    for (const [provider, identity] of cases) {
      const res = await signIn(provider, identity);
      assert.equal(res.status, 400, `${provider} ${res.text}`);
      assert.equal(res.data.code, "OAUTH_EMAIL_UNVERIFIED");
      assert.match(res.data.message, provider === "google" ? /Google/ : /GitHub/);
      assert.equal(await prisma.socialAccount.count({ where: { provider, providerUserId: providerIdOf(identity) } }), 0);
    }
  });

  it("accepts Google's email_verified sent as the string 'true'", async () => {
    await signInOk("google", googleIdentity("verified-string", { email_verified: "true" }), 201);
  });

  it("stores the email in lower case", async () => {
    const identity = googleIdentity("upper", { email: tagEmail("upper").toUpperCase() });
    const res = await signInOk("google", identity, 201);
    assert.equal(res.data.user.email, tagEmail("upper"));
  });

  it("cleans display names: control characters, length, missing or odd names", async () => {
    const cases = [
      ["name-control", { name: "  Ada\u0000\u0007   Lovelace \n" }, "Ada Lovelace"],
      ["name-long", { name: "N".repeat(200) }, "N".repeat(60)],
      ["name-missing", { name: undefined, given_name: undefined }, `${EMAIL_PREFIX}name-missing`],
      ["name-blank", { name: "   ", given_name: undefined }, `${EMAIL_PREFIX}name-blank`],
      ["name-number", { name: 12345 }, `${EMAIL_PREFIX}name-number`],
      // An emoji right at the 60-character limit is dropped whole, never cut in half.
      ["name-emoji-cut", { name: `${"a".repeat(59)}\u{1F600}b` }, "a".repeat(59)],
      ["name-emoji-fits", { name: `Ada \u{1F600}` }, "Ada \u{1F600}"],
      ["name-lone-surrogate", { name: "Bad\uD800Name" }, "Bad�Name"],
    ];
    for (const [label, overrides, expected] of cases) {
      const res = await signInOk("google", googleIdentity(label, overrides), 201);
      assert.equal(res.data.user.name, expected.slice(0, 60), label);
    }
  });

  it("stores provider text that Postgres cannot hold as is (NUL, half emoji) without failing", async () => {
    const gh = githubIdentity("storable", {
      user: {
        login: `${"l".repeat(99)}\u{1F600}`,
        name: "Grace\u0000Hopper",
        bio: "line one\u0000\nline two \uDC00",
      },
    });
    const res = await signInOk("github", gh, 201);
    assert.equal(res.data.user.name, "GraceHopper");
    const social = (await dbUser({ id: res.data.user.id })).socialAccounts[0];
    assert.equal(social.username, "l".repeat(99));
    assert.equal(social.name, "GraceHopper");
    assert.equal(social.bio, "line one\nline two �");

    const owner = await registerPassword("storable-link");
    const linked = await linkGithub(owner.token, githubIdentity("storable-link-gh", { user: { name: "\u0000\u0000" } }));
    assert.equal(linked.data.account.name, "");
  });

  it("drops unsafe profile links and clamps provider data", async () => {
    const gh = githubIdentity("unsafe", {
      user: {
        login: "l".repeat(500),
        avatar_url: "javascript:alert(1)",
        html_url: "http://github.com/insecure",
        bio: "b".repeat(10_000),
        public_repos: "lots",
        followers: null,
        following: "7",
      },
    });
    const res = await signInOk("github", gh, 201);
    const social = (await dbUser({ id: res.data.user.id })).socialAccounts[0];
    assert.equal(social.avatarUrl, null);
    assert.equal(social.profileUrl, null);
    assert.equal(social.username.length, 100);
    assert.equal(social.bio.length, 500);
    assert.deepEqual(social.stats, { publicRepos: 0, followers: 0, following: 7 });

    const google = await signInOk("google", googleIdentity("insecure-photo", { picture: "http://insecure.example/p.png" }), 201);
    assert.equal((await dbUser({ id: google.data.user.id })).socialAccounts[0].avatarUrl, null);
  });

  it("the same verified email via the other provider links to the password-less account", async () => {
    const email = tagEmail("cross");
    const google = googleIdentity("cross");
    const github = githubIdentity("cross-gh", { emails: [{ email, primary: true, verified: true }] });
    const first = await signInOk("google", google, 201);
    const linked = await signInOk("github", github, 200);
    assert.equal(linked.data.user.id, first.data.user.id);
    assert.equal(linked.data.isNewUser, false);
    assert.deepEqual(linked.data.user.socialAccounts.map((a) => a.provider).sort(), ["github", "google"]);
    assert.equal((await signInOk("github", github, 200)).data.user.id, first.data.user.id);
    assert.equal((await signInOk("google", google, 200)).data.user.id, first.data.user.id);
  });

  it("a second Google account with the same email is refused (OAUTH_ACCOUNT_MISMATCH)", async () => {
    const first = await signInOk("google", googleIdentity("mismatch"), 201);
    const other = googleIdentity("mismatch"); // same email, different Google id
    const res = await signIn("google", other);
    assert.equal(res.status, 409);
    assert.equal(res.data.code, "OAUTH_ACCOUNT_MISMATCH");
    assert.equal((await dbUser({ id: first.data.user.id })).socialAccounts.length, 1);
  });

  it("an email that belongs to a password account is never taken over (OAUTH_EMAIL_IN_USE)", async () => {
    const owner = await registerPassword("pw-owner");
    const google = await signIn("google", googleIdentity("pw-owner", { email: owner.email.toUpperCase() }));
    assert.equal(google.status, 409);
    assert.equal(google.data.code, "OAUTH_EMAIL_IN_USE");
    assert.equal(google.data.message, "An account with this email already exists. Sign in with your email and password.");
    const github = await signIn("github", githubIdentity("pw-owner-gh", { emails: [{ email: owner.email, primary: true, verified: true }] }));
    assert.equal(github.status, 409);
    assert.equal(github.data.code, "OAUTH_EMAIL_IN_USE");
    assert.match(github.data.message, /connect GitHub from your profile/);

    const row = await dbUser({ id: owner.user.id });
    assert.equal(row.socialAccounts.length, 0);
    assert.ok(hasUsablePassword(row.passwordHash), "the password is untouched");
  });

  it("a password account that connected GitHub can use Continue with GitHub", async () => {
    const owner = await registerPassword("pw-with-github");
    const identity = githubIdentity("pw-with-github-gh"); // a different email than the account's
    await linkGithub(owner.token, identity);
    const res = await signInOk("github", identity, 200);
    assert.equal(res.data.user.id, owner.user.id);
    assert.equal(res.data.isNewUser, false);
  });

  it("two sign-ins racing for the same new account create exactly one", async () => {
    const identity = googleIdentity("race-same");
    const flows = await Promise.all([prepareSignIn("google", identity), prepareSignIn("google", identity)]);
    const results = await Promise.all(flows.map((f) => complete(f.authCode, f.verifier, f.ip)));
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 1, `statuses ${statuses}`);
    assert.ok(statuses.every((s) => [200, 201, 409].includes(s)), `statuses ${statuses}`);
    assert.equal(await prisma.user.count({ where: { email: emailOf(identity) } }), 1);
    assert.equal(await prisma.socialAccount.count({ where: { provider: "google", providerUserId: providerIdOf(identity) } }), 1);
  });

  it("Google and GitHub racing with the same new email create exactly one account", async () => {
    const email = tagEmail("race-mix");
    const google = googleIdentity("race-mix");
    const github = githubIdentity("race-mix-gh", { emails: [{ email, primary: true, verified: true }] });
    const flows = await Promise.all([prepareSignIn("google", google), prepareSignIn("github", github)]);
    const results = await Promise.all(flows.map((f) => complete(f.authCode, f.verifier, f.ip)));
    const statuses = results.map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 201).length, 1, `statuses ${statuses}`);
    assert.equal(await prisma.user.count({ where: { email } }), 1);
    const user = await dbUser({ email });
    const providers = await prisma.socialAccount.findMany({
      where: { OR: [{ provider: "google", providerUserId: providerIdOf(google) }, { provider: "github", providerUserId: providerIdOf(github) }] },
    });
    assert.ok(providers.length >= 1 && providers.every((p) => p.userId === user.id));
  });
});

// ===========================================================================
// 6. Sessions
// ===========================================================================
describe("6. Sessions of Google/GitHub accounts", () => {
  const identity = googleIdentity("session");
  let userId;
  const newSession = async () => {
    const res = await signInOk("google", identity);
    userId = res.data.user.id;
    return res.data.token;
  };

  it("the session token is a 14-day HS256 JWT for this user, without personal data", async () => {
    const token = await newSession();
    const { header, payload } = jwt.decode(token, { complete: true });
    assert.equal(header.alg, "HS256");
    assert.equal(payload.iss, "calibr8");
    assert.equal(payload.aud, "calibr8-api");
    assert.equal(payload.id, userId);
    assert.equal(payload.tv, 0);
    assert.equal(payload.exp - payload.iat, 14 * 86_400);
    assert.ok(Math.abs(payload.auth_time - payload.iat) <= 2);
    assert.match(payload.jti, UUID_RE);
    assert.ok(!JSON.stringify(payload).includes("@"), "no email in the token");
  });

  it("works on protected endpoints", async () => {
    const token = await newSession();
    for (const pathname of ["/auth/me", "/auth/verify"]) {
      const res = await api(pathname, { token });
      assert.equal(res.status, 200, pathname);
      assert.equal(res.data.user.id, userId);
    }
  });

  it("refresh gives a new token for the same session and revokes the old one", async () => {
    const token = await newSession();
    const res = await api("/auth/refresh", { method: "POST", token });
    assert.equal(res.status, 200, res.text);
    assert.notEqual(res.data.token, token);
    assert.equal(jwt.decode(res.data.token).auth_time, jwt.decode(token).auth_time);
    const old = await api("/auth/me", { token });
    assert.equal(old.status, 401);
    assert.equal(old.data.code, "TOKEN_REVOKED");
    assert.equal((await api("/auth/me", { token: res.data.token })).status, 200);
  });

  it(`refresh stops working ${SESSION_MAX_AGE_DAYS} days (SESSION_MAX_AGE_DAYS) after sign-in`, async () => {
    await newSession();
    const maxAge = SESSION_MAX_AGE_DAYS * 86_400;
    const tooOld = signSessionToken({ id: userId, tokenVersion: 0 }, { authTime: nowSeconds() - maxAge - 60 });
    assert.equal((await api("/auth/me", { token: tooOld })).status, 200, "the token itself is still valid");
    const refused = await api("/auth/refresh", { method: "POST", token: tooOld });
    assert.equal(refused.status, 401);
    assert.equal(refused.data.code, "SESSION_EXPIRED");

    const authTime = nowSeconds() - maxAge + 3600;
    const almost = signSessionToken({ id: userId, tokenVersion: 0 }, { authTime });
    const ok = await api("/auth/refresh", { method: "POST", token: almost });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(jwt.decode(ok.data.token).auth_time, authTime);
  });

  it("expired, forged, foreign and garbage tokens are rejected with 401", async () => {
    await newSession();
    const claims = { id: userId, tv: 0, auth_time: nowSeconds() - 100, jti: randomUUID() };
    const opts = { algorithm: "HS256", issuer: "calibr8", audience: "calibr8-api" };
    const cases = [
      [jwt.sign({ ...claims, iat: nowSeconds() - 100, exp: nowSeconds() - 10 }, JWT_SECRET, opts), "TOKEN_EXPIRED"],
      [jwt.sign(claims, "x".repeat(48), { ...opts, expiresIn: "1h" }), "INVALID_TOKEN"],
      [jwt.sign(claims, JWT_SECRET, { ...opts, audience: "another-app", expiresIn: "1h" }), "INVALID_TOKEN"],
      [jwt.sign(claims, OAUTH_STATE_SECRET, { ...opts, expiresIn: "1h" }), "INVALID_TOKEN"],
      ["garbage", "INVALID_TOKEN"],
    ];
    for (const [token, code] of cases) {
      const res = await api("/auth/me", { token });
      assert.equal(res.status, 401, code);
      assert.equal(res.data.code, code);
    }
    const none = await api("/auth/me");
    assert.equal(none.status, 401);
    assert.equal(none.data.code, "UNAUTHORIZED");
  });

  it("each sign-in starts a new, independent session", async () => {
    const a = await newSession();
    const b = await newSession();
    assert.notEqual(jwt.decode(a).jti, jwt.decode(b).jti);
    assert.equal((await api("/auth/me", { token: a })).status, 200);
    assert.equal((await api("/auth/me", { token: b })).status, 200);
  });

  it("logout ends only that session", async () => {
    const a = await newSession();
    const b = await newSession();
    assert.equal((await api("/auth/logout", { method: "POST", token: a })).status, 200);
    const ended = await api("/auth/me", { token: a });
    assert.equal(ended.status, 401);
    assert.equal(ended.data.code, "TOKEN_REVOKED");
    assert.equal((await api("/auth/me", { token: b })).status, 200);
  });

  it("log out everywhere ends every session; the next Google sign-in works", async () => {
    const a = await newSession();
    const b = await newSession();
    assert.equal((await api("/auth/logout-all", { method: "POST", token: a })).status, 200);
    assert.equal((await api("/auth/me", { token: a })).status, 401);
    assert.equal((await api("/auth/me", { token: b })).status, 401);
    const c = await newSession();
    assert.equal(jwt.decode(c).tv, 1);
    assert.equal((await api("/auth/me", { token: c })).status, 200);
  });
});

// ===========================================================================
// 7. Password features
// ===========================================================================
describe("7. Password features on Google/GitHub-only accounts", () => {
  const identity = googleIdentity("no-password");
  let account;
  before(async () => {
    account = (await signInOk("google", identity, 201)).data;
  });

  it("password sign-in always fails, like a wrong password", async () => {
    for (const [email, password] of [
      [account.user.email, "Some-Password-123"],
      [account.user.email, NO_PASSWORD_HASH],
      [account.user.email.toUpperCase(), "Some-Password-123"],
    ]) {
      const res = await api("/auth/login", { method: "POST", body: { email, password } });
      assert.equal(res.status, 401);
      assert.equal(res.data.code, "INVALID_CREDENTIALS");
      assert.equal(res.data.message, "Invalid email or password.");
    }
  });

  it("registering the same email with a password is refused", async () => {
    for (const email of [account.user.email, account.user.email.toUpperCase()]) {
      const res = await api("/auth/register", {
        method: "POST",
        body: { name: "Someone Else", email, password: "Another-Strong-Pass-9" },
      });
      assert.equal(res.status, 409);
      assert.equal(res.data.code, "EMAIL_ALREADY_EXISTS");
    }
    assert.equal((await dbUser({ id: account.user.id })).passwordHash, NO_PASSWORD_HASH);
  });

  it("there is no password to change", async () => {
    const res = await api("/auth/change-password", {
      method: "POST",
      token: account.token,
      body: { currentPassword: NO_PASSWORD_HASH, newPassword: "Brand-New-Pass-123" },
    });
    assert.equal(res.status, 400);
    assert.equal(res.data.code, "NO_PASSWORD_SET");
    assert.equal((await dbUser({ id: account.user.id })).passwordHash, NO_PASSWORD_HASH);
    assert.equal((await api("/auth/me", { token: account.token })).status, 200, "the session is untouched");
  });

  it("a password-login lockout never blocks Continue with Google", async () => {
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) {
      const res = await api("/auth/login", { method: "POST", ip, body: { email: account.user.email, password: `Wrong-${i}-Pass` } });
      assert.equal(res.status, 401);
    }
    const locked = await api("/auth/login", { method: "POST", ip, body: { email: account.user.email, password: "Wrong-Pass-x" } });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.code, "ACCOUNT_LOGIN_LOCKED");
    const res = await signIn("google", identity, { ip });
    assert.equal(res.status, 200, res.text);
  });
});

// ===========================================================================
// 8. Deletion
// ===========================================================================
describe("8. Deleting a Google/GitHub-only account", () => {
  const identity = googleIdentity("delete-me");
  let first;
  before(async () => {
    first = (await signInOk("google", identity, 201)).data;
  });
  const remove = (token, body = { confirm: "DELETE" }) => api("/users/me", { method: "DELETE", token, body });

  it("asks for confirmation", async () => {
    const res = await remove(first.token, {});
    assert.equal(res.status, 400);
    assert.equal(res.data.code, "CONFIRMATION_REQUIRED");
  });

  it("needs a sign-in within the last 15 minutes instead of a password", async () => {
    const stale = signSessionToken({ id: first.user.id, tokenVersion: 0 }, { authTime: nowSeconds() - 16 * 60 });
    const res = await remove(stale);
    assert.equal(res.status, 403);
    assert.equal(res.data.code, "REAUTH_REQUIRED");
    assert.ok(await dbUser({ id: first.user.id }), "the account still exists");
  });

  it("deletes the account and its Google link", async () => {
    const res = await remove(first.token);
    assert.equal(res.status, 200, res.text);
    assert.equal(await dbUser({ id: first.user.id }), null);
    assert.equal(await prisma.socialAccount.count({ where: { provider: "google", providerUserId: providerIdOf(identity) } }), 0);
    assert.equal((await api("/auth/me", { token: first.token })).status, 401);
  });

  it("the same Google account can sign up again afterwards (a brand-new account)", async () => {
    const res = await signInOk("google", identity, 201);
    assert.notEqual(res.data.user.id, first.user.id);
    assert.equal(res.data.isNewUser, true);
  });
});

// ===========================================================================
// 9. Linking
// ===========================================================================
describe("9. Connect GitHub from the profile", () => {
  it("needs a signed-in user", async () => {
    const res = await api("/social/github/link-url");
    assert.equal(res.status, 401);
    assert.equal(res.data.code, "UNAUTHORIZED");
  });

  it("only GitHub can be connected", async () => {
    const owner = await registerPassword("link-only-github");
    for (const provider of ["google", "gitlab"]) {
      const res = await api(`/social/${provider}/link-url`, { token: owner.token });
      assert.equal(res.status, 404, provider);
      assert.equal(res.data.code, "UNKNOWN_PROVIDER");
    }
    try {
      delete process.env.GITHUB_CLIENT_ID;
      const res = await api("/social/github/link-url", { token: owner.token, allow5xx: true });
      assert.equal(res.status, 503);
      assert.equal(res.data.code, "OAUTH_NOT_CONFIGURED");
    } finally {
      restoreKeys();
    }
  });

  it("the link URL carries a 10-minute state bound to this user; the callback returns a link code", async () => {
    const owner = await registerPassword("link-state");
    const identity = githubIdentity("link-state-gh");
    const { url, state, linkCode } = await startLink(owner.token, identity);
    assert.equal(url.origin + url.pathname, "https://github.com/login/oauth/authorize");
    assert.equal(url.searchParams.get("scope"), "read:user user:email");
    const claims = jwt.verify(state, OAUTH_STATE_SECRET);
    assert.equal(claims.purpose, "link");
    assert.equal(claims.userId, owner.user.id);
    assert.equal(claims.provider, "github");
    assert.equal(claims.exp - claims.iat, 600);
    const code = oauth.openCode(linkCode);
    assert.equal(code.purpose, "link");
    assert.equal(code.uid, owner.user.id);
    assert.ok(!("verifiedEmail" in code.profile));

    const res = await api("/social/github/link-url", { token: owner.token });
    const cancelState = new URL(res.data.url).searchParams.get("state");
    const cancelled = await callback("github", { error: "access_denied", state: cancelState });
    assert.equal(cancelled.location, `${FRONTEND}/?link_error=CANCELLED`);
  });

  it("finishing links GitHub to the signed-in account, once", async () => {
    const owner = await registerPassword("link-ok");
    const identity = githubIdentity("link-ok-gh");
    const { linkCode } = await startLink(owner.token, identity);
    const res = await completeLink(owner.token, linkCode);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.data.linked, "github");
    assert.equal(res.data.account.providerUserId, String(identity.user.id));
    assert.equal(res.data.account.username, "gh-link-ok-gh");
    assert.ok(!("verifiedEmail" in res.data.account));
    const row = await dbUser({ id: owner.user.id });
    assert.deepEqual(row.socialAccounts.map((a) => a.provider), ["github"]);

    const replay = await completeLink(owner.token, linkCode);
    assert.equal(replay.status, 400);
    assert.equal(replay.data.code, "LINK_CODE_INVALID");
  });

  it("only the user who started can finish (another account gets 403 and does not use up the code)", async () => {
    const owner = await registerPassword("link-owner");
    const intruder = await registerPassword("link-intruder");
    const { linkCode } = await startLink(owner.token, githubIdentity("link-owner-gh"));
    const stolen = await completeLink(intruder.token, linkCode);
    assert.equal(stolen.status, 403);
    assert.equal(stolen.data.code, "LINK_ACCOUNT_MISMATCH");
    assert.equal((await api("/social/github/complete", { method: "POST", body: { code: linkCode } })).status, 401);
    assert.equal((await completeLink(owner.token, linkCode)).status, 200);
    assert.equal((await dbUser({ id: intruder.user.id })).socialAccounts.length, 0);
  });

  it("a link code works once across servers too (checked in the database)", async () => {
    const owner = await registerPassword("link-replay-db");
    const { linkCode } = await startLink(owner.token, githubIdentity("link-replay-db-gh"));
    const { nonce, exp } = oauth.openCode(linkCode);
    await prisma.revokedToken.create({ data: { jti: `oauth-nonce:${nonce}`, userId: owner.user.id, expiresAt: new Date(exp) } });
    const res = await completeLink(owner.token, linkCode);
    assert.equal(res.status, 400);
    assert.equal(res.data.code, "LINK_CODE_INVALID");
    assert.equal((await dbUser({ id: owner.user.id })).socialAccounts.length, 0);
  });

  it("refuses garbage, sign-in codes, codes for another provider and expired codes", async () => {
    const owner = await registerPassword("link-bad-codes");
    const flow = await prepareSignIn("github", githubIdentity("link-bad-login"));
    const { linkCode } = await startLink(owner.token, githubIdentity("link-bad-codes-gh"));
    const expired = oauth.sealCode({
      purpose: "link",
      uid: owner.user.id,
      provider: "github",
      profile: { providerUserId: "1" },
      nonce: randomUUID(),
      exp: Date.now() - 1000,
    });
    for (const [name, code, provider] of [
      ["garbage", "junk", "github"],
      ["missing", undefined, "github"],
      ["sign-in code", flow.authCode, "github"],
      ["other provider", linkCode, "google"],
      ["expired", expired, "github"],
    ]) {
      const res = await completeLink(owner.token, code, provider);
      assert.equal(res.status, 400, name);
      assert.equal(res.data.code, "LINK_CODE_INVALID", name);
    }
    const asSignIn = await complete(linkCode, pkce().verifier);
    assert.equal(asSignIn.status, 400, "a link code cannot sign anyone in");
  });

  it("a GitHub account can belong to only one Calibr8 account", async () => {
    const first = await registerPassword("link-first");
    const second = await registerPassword("link-second");
    const identity = githubIdentity("link-shared-gh");
    await linkGithub(first.token, identity);
    const { linkCode } = await startLink(second.token, identity);
    const res = await completeLink(second.token, linkCode);
    assert.equal(res.status, 409);
    assert.equal(res.data.code, "ALREADY_LINKED");
    const rows = await prisma.socialAccount.findMany({ where: { provider: "github", providerUserId: String(identity.user.id) } });
    assert.deepEqual(rows.map((r) => r.userId), [first.user.id]);
  });

  it("connecting GitHub again refreshes the stored profile", async () => {
    const owner = await registerPassword("link-again");
    const identity = githubIdentity("link-again-gh");
    await linkGithub(owner.token, identity);
    identity.user.login = "renamed-on-github";
    await linkGithub(owner.token, identity);
    const row = await dbUser({ id: owner.user.id });
    assert.equal(row.socialAccounts.length, 1);
    assert.equal(row.socialAccounts[0].username, "renamed-on-github");
  });
});

// ===========================================================================
// 10. Disconnect
// ===========================================================================
describe("10. Disconnect: DELETE /api/social/:provider", () => {
  const unlink = (token, provider) => api(`/social/${provider}`, { method: "DELETE", token });

  it("needs a signed-in user", async () => {
    assert.equal((await api("/social/github", { method: "DELETE" })).status, 401);
  });

  it("a password account can disconnect GitHub", async () => {
    const owner = await registerPassword("unlink-pw");
    await linkGithub(owner.token, githubIdentity("unlink-pw-gh"));
    const res = await unlink(owner.token, "github");
    assert.equal(res.status, 200);
    assert.equal(res.data.count.count, 1);
    assert.equal((await unlink(owner.token, "github")).data.count.count, 0);
  });

  it("the only sign-in method of a password-less account cannot be removed", async () => {
    const res = await signInOk("google", googleIdentity("unlink-last"), 201);
    const blocked = await unlink(res.data.token, "google");
    assert.equal(blocked.status, 400);
    assert.equal(blocked.data.code, "LAST_SIGN_IN_METHOD");
    assert.equal((await dbUser({ id: res.data.user.id })).socialAccounts.length, 1);
    const other = await unlink(res.data.token, "facebook");
    assert.equal(other.status, 200);
    assert.equal(other.data.count.count, 0);
  });

  it("with Google and GitHub one can go; the other still signs in; the removed one links again by email", async () => {
    const email = tagEmail("unlink-two");
    const google = googleIdentity("unlink-two");
    const github = githubIdentity("unlink-two-gh", { emails: [{ email, primary: true, verified: true }] });
    const created = await signInOk("google", google, 201);
    await signInOk("github", github, 200);
    const token = created.data.token;

    const res = await unlink(token, "GitHub");
    assert.equal(res.status, 200);
    assert.equal(res.data.count.count, 1);
    assert.equal((await unlink(token, "google")).data.code, "LAST_SIGN_IN_METHOD");
    assert.equal((await signInOk("google", google, 200)).data.user.id, created.data.user.id);
    const relinked = await signInOk("github", github, 200);
    assert.equal(relinked.data.user.id, created.data.user.id);
    assert.deepEqual(relinked.data.user.socialAccounts.map((a) => a.provider).sort(), ["github", "google"]);
  });
});

// ===========================================================================
// 11. Rate limits
// ===========================================================================
describe("11. Rate limits", () => {
  it("callback: OAUTH_CALLBACK_RATE_LIMIT_MAX per 15 minutes per client, then 429", async (t) => {
    const max = readLimit("OAUTH_CALLBACK_RATE_LIMIT_MAX");
    if (max > 200) return t.skip(`limit is ${max}; too many requests to test`);
    const ip = nextIp();
    for (let i = 0; i < max; i += 1) await callback("google", "error=access_denied&state=x", { ip });
    const limited = await api("/social/google/callback?error=access_denied&state=x", { ip });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    await callback("google", "error=access_denied&state=x"); // another client is unaffected
  });

  it("finishing sign-in: LOGIN_FAILURE_RATE_LIMIT_MAX failed attempts per 15 minutes per client, then 429", async (t) => {
    const max = readLimit("LOGIN_FAILURE_RATE_LIMIT_MAX");
    if (max > 200) return t.skip(`limit is ${max}; too many requests to test`);
    const ip = nextIp();
    const { verifier } = pkce();
    for (let i = 0; i < max; i += 1) assert.equal((await complete("junk", verifier, ip)).status, 400);
    const limited = await complete("junk", verifier, ip);
    assert.equal(limited.status, 429);
    assert.equal(limited.data.code, "AUTH_RATE_LIMITED");
  });

  it("new accounts: REGISTER_RATE_LIMIT_MAX per client; returning users are not limited", async () => {
    const max = readLimit("REGISTER_RATE_LIMIT_MAX");
    const ip = nextIp();
    const identities = Array.from({ length: max + 1 }, (_, i) => googleIdentity(`limit-${i}`));
    for (const identity of identities.slice(0, max)) {
      assert.equal((await signIn("google", identity, { ip })).status, 201);
    }
    const limited = await signIn("google", identities[max], { ip });
    assert.equal(limited.status, 429);
    assert.equal(limited.data.code, "REGISTER_RATE_LIMITED");
    assert.equal(await prisma.user.count({ where: { email: emailOf(identities[max]) } }), 0);
    assert.equal((await signIn("google", identities[0], { ip })).status, 200, "an existing account still signs in");
  });
});

// ===========================================================================
// 12. Browser end to end
// ===========================================================================
class DevTools {
  constructor() {
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Set();
  }

  async launch({ chromePath, devtoolsPort }) {
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "calibr8-oauth-e2e-"));
    this.proc = spawn(
      chromePath,
      [
        "--headless=new",
        `--remote-debugging-port=${devtoolsPort}`,
        `--user-data-dir=${this.profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-gpu",
        "--window-size=1280,900",
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    const version = await waitUntil(async () => {
      try {
        return await (await realFetch(`http://127.0.0.1:${devtoolsPort}/json/version`)).json();
      } catch {
        return null;
      }
    }, "the browser's DevTools endpoint");
    this.ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error("could not connect to the browser"));
    });
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
      } else {
        for (const handler of this.handlers) handler(message);
      }
    };
  }

  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      this.nextId += 1;
      this.pending.set(this.nextId, { resolve, reject });
      this.ws.send(JSON.stringify({ id: this.nextId, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  async newTab(onProviderPage) {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const tab = new Tab(this, targetId, sessionId);
    this.handlers.add((message) => {
      if (message.sessionId !== sessionId) return;
      const { method, params } = message;
      if (method === "Network.requestWillBeSent") {
        const request = { url: params.request.url, method: params.request.method, status: null };
        tab.requests.push(request);
        tab.byId.set(params.requestId, request);
      } else if (method === "Network.responseReceived") {
        const request = tab.byId.get(params.requestId);
        if (request) request.status = params.response.status;
      } else if (method === "Fetch.requestPaused") {
        Promise.resolve(onProviderPage(tab, params)).catch(() => {});
      }
    });
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    await tab.send("Network.enable");
    // The provider sign-in pages never load for real: the test answers them.
    await tab.send("Fetch.enable", {
      patterns: [
        { urlPattern: "https://accounts.google.com/*", requestStage: "Request" },
        { urlPattern: "https://github.com/login/oauth/*", requestStage: "Request" },
      ],
    });
    return tab;
  }

  async close() {
    try {
      this.ws?.close();
    } catch {
      // already closed
    }
    this.proc?.kill();
    await sleep(500);
    try {
      fs.rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // a locked temp file is not worth failing the run
    }
  }
}

class Tab {
  constructor(devtools, targetId, sessionId) {
    this.devtools = devtools;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.requests = [];
    this.byId = new Map();
  }

  send(method, params = {}) {
    return this.devtools.send(method, params, this.sessionId);
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }

  async waitFor(expression, label, timeout = 20_000) {
    let last;
    return waitUntil(
      async () => {
        try {
          last = await this.evaluate(expression);
          return last;
        } catch (err) {
          last = err.message;
          return null;
        }
      },
      () => `${label} (last value: ${JSON.stringify(last)?.slice(0, 200)})`,
      timeout,
    );
  }

  /** Navigates and waits for the new document to finish loading. */
  async go(url) {
    await this.evaluate("window.__e2eOldPage = true").catch(() => {});
    await this.send("Page.navigate", { url });
    await this.waitFor("!window.__e2eOldPage && document.readyState === 'complete'", `load ${url}`);
  }

  close() {
    return this.devtools.send("Target.closeTarget", { targetId: this.targetId });
  }
}

describe("12. Browser end to end: real frontend + this backend", browserSetup.skip ? { skip: browserSetup.skip } : {}, () => {
  const J = JSON.stringify;
  const page = {
    click: (text, exact = false) => `(() => {
      const buttons = [...document.querySelectorAll('button')].filter(b => b.offsetParent !== null && !b.disabled);
      const b = buttons.find(x => x.innerText.trim() === ${J(text)}) || ${exact ? "null" : `buttons.find(x => x.innerText.includes(${J(text)}))`};
      if (!b) return false; b.click(); return true; })()`,
    hasButton: (text) => `[...document.querySelectorAll('button')].some(b => b.offsetParent !== null && b.innerText.includes(${J(text)}))`,
    has: (text) => `!!document.body && document.body.innerText.includes(${J(text)})`,
    banner: `(document.querySelector('.onboard-error-banner') || {}).innerText || ''`,
    token: `localStorage.getItem('calibr8_token')`,
    fill: (selector, value) => `(() => {
      const el = document.querySelector(${J(selector)}); if (!el) return false;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${J(value)});
      el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`,
    me: `fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('calibr8_token') } })
      .then(r => r.json().then(j => ({ status: r.status, id: j.user && j.user.id, email: j.user && j.user.email })))`,
  };

  let vite;
  let viteLog = "";
  let devtools;
  let tab;
  let providerAnswer = null; // what the "provider page" does next: { code } | { error } | { hold }
  const providerPages = [];

  async function onProviderPage(target, params) {
    const url = new URL(params.request.url);
    const provider = url.host === "accounts.google.com" ? "google" : "github";
    const state = url.searchParams.get("state");
    providerPages.push({ provider, url });
    const answer = providerAnswer;
    providerAnswer = null;
    if (!answer) return target.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" });
    if (answer.hold) {
      Object.assign(answer.hold, { provider, state });
      return target.send("Fetch.fulfillRequest", {
        requestId: params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: "Content-Type", value: "text/html" }],
        body: Buffer.from("<html><body>Provider sign-in page</body></html>").toString("base64"),
      });
    }
    const query = answer.error ? { error: answer.error, state } : { code: answer.code, state };
    return target.send("Fetch.fulfillRequest", {
      requestId: params.requestId,
      responseCode: 302,
      responseHeaders: [{ name: "Location", value: `${ORIGIN}/api/social/${provider}/callback?${new URLSearchParams(query)}` }],
      body: "",
    });
  }

  async function openSignIn(target = tab) {
    await target.go(`${FRONTEND}/`);
    await target.evaluate("localStorage.clear(); sessionStorage.clear(); true");
    await target.go(`${FRONTEND}/`);
    await target.waitFor(page.click("Start", true), "the Start button");
    await target.waitFor("!!document.querySelector('.onboard-oauth-btn')", "the sign-in modal");
  }

  before(
    async () => {
      const env = { ...process.env, VITE_BACKEND_PROXY_TARGET: ORIGIN };
      delete env.NODE_TEST_CONTEXT;
      vite = spawn(
        process.execPath,
        [browserSetup.viteBin, "--host", "127.0.0.1", "--port", String(browserSetup.vitePort), "--strictPort"],
        { cwd: FRONTEND_DIR, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      vite.stdout.on("data", (chunk) => (viteLog += chunk));
      vite.stderr.on("data", (chunk) => (viteLog += chunk));
      await waitUntil(
        async () => {
          try {
            return (await realFetch(`http://127.0.0.1:${browserSetup.vitePort}/`)).ok;
          } catch {
            return false;
          }
        },
        () => `the frontend dev server (log: ${viteLog.slice(-400)})`,
        90_000,
      );

      devtools = new DevTools();
      await devtools.launch(browserSetup);
      tab = await devtools.newTab(onProviderPage);
      // Warm up: Vite may optimize dependencies and reload the page once.
      await tab.go(`${FRONTEND}/`);
      await tab.waitFor(page.hasButton("Start"), "the landing page", 60_000);
      await sleep(3000);
      await tab.go(`${FRONTEND}/`);
      await tab.waitFor(page.hasButton("Start"), "the landing page", 60_000);
    },
    { timeout: 180_000 },
  );

  after(async () => {
    await devtools?.close();
    vite?.kill();
  });

  const webGoogle = googleIdentity("web-google");
  let webGoogleUserId;

  it("Continue with Google creates the account, signs in and opens calibration", { timeout: 60_000 }, async () => {
    await openSignIn();
    const pagesBefore = providerPages.length;
    providerAnswer = { code: providerCode("google", webGoogle) };
    assert.ok(await tab.evaluate(page.click("Continue with Google")));
    await tab.waitFor(page.has("Account created successfully."), "the 'Account created' message");

    const providerPage = providerPages[pagesBefore];
    assert.equal(providerPage.provider, "google");
    assert.equal(providerPage.url.searchParams.get("redirect_uri"), REDIRECT_URI.google);
    assert.equal(await tab.evaluate("location.search"), "", "the one-time code is removed from the address bar");
    assert.equal(await tab.evaluate("sessionStorage.getItem('calibr8:oauth-verifier')"), null);
    assert.ok(await tab.evaluate(page.token), "the session token is stored");
    await tab.waitFor(page.has("Choose your level"), "the calibration step");

    const me = await tab.evaluate(page.me);
    assert.equal(me.status, 200);
    assert.equal(me.email, webGoogle.userinfo.email);
    webGoogleUserId = me.id;
    assert.equal((await dbUser({ id: me.id })).passwordHash, NO_PASSWORD_HASH);
  });

  it("coming back with Google signs in to the same account", { timeout: 60_000 }, async () => {
    await openSignIn();
    providerAnswer = { code: providerCode("google", webGoogle) };
    assert.ok(await tab.evaluate(page.click("Continue with Google")));
    await tab.waitFor(page.has("Signed in successfully."), "the 'Signed in' message");
    assert.equal((await tab.evaluate(page.me)).id, webGoogleUserId);
  });

  it("Continue with GitHub creates an account too", { timeout: 60_000 }, async () => {
    await openSignIn();
    const identity = githubIdentity("web-github");
    providerAnswer = { code: providerCode("github", identity) };
    assert.ok(await tab.evaluate(page.click("Continue with GitHub")));
    await tab.waitFor(page.has("Account created successfully."), "the 'Account created' message");
    assert.equal((await tab.evaluate(page.me)).email, emailOf(identity));
  });

  it("Cancel on the provider's page shows 'Sign-in was cancelled.'", { timeout: 60_000 }, async () => {
    await openSignIn();
    providerAnswer = { error: "access_denied" };
    assert.ok(await tab.evaluate(page.click("Continue with Google")));
    assert.equal(await tab.waitFor(page.banner, "the error message"), "Sign-in was cancelled.");
    assert.equal(await tab.evaluate(page.token), null);
  });

  it("a provider failure shows a clear message", { timeout: 60_000 }, async () => {
    await openSignIn();
    providerAnswer = { code: "a-code-the-provider-does-not-know" };
    assert.ok(await tab.evaluate(page.click("Continue with Google")));
    assert.equal(await tab.waitFor(page.banner, "the error message"), "The provider didn't confirm your account. Please try again.");
  });

  it("a sign-in finished in another tab is refused", { timeout: 60_000 }, async () => {
    await openSignIn();
    const hold = {};
    providerAnswer = { hold };
    assert.ok(await tab.evaluate(page.click("Continue with Google")));
    await waitUntil(() => hold.state, "the provider page");
    const identity = googleIdentity("web-other-tab");
    const other = await devtools.newTab(onProviderPage);
    try {
      await other.send("Page.navigate", {
        url: `${ORIGIN}/api/social/google/callback?${new URLSearchParams({ code: providerCode("google", identity), state: hold.state })}`,
      });
      assert.match(await other.waitFor(page.banner, "the error message"), /started in another tab/);
      assert.equal(await other.evaluate(page.token), null);
      assert.ok(!other.requests.some((r) => r.url.endsWith("/api/auth/oauth/complete")), "nothing was sent to finish");
      assert.equal(await prisma.user.count({ where: { email: emailOf(identity) } }), 0);
    } finally {
      await other.close();
    }
  });

  it("an email that belongs to a password account shows the backend's explanation", { timeout: 60_000 }, async () => {
    const owner = await registerPassword("web-pw-owner");
    await openSignIn();
    providerAnswer = { code: providerCode("google", googleIdentity("web-pw-owner", { email: owner.email })) };
    assert.ok(await tab.evaluate(page.click("Continue with Google")));
    assert.equal(
      await tab.waitFor(page.banner, "the error message"),
      "An account with this email already exists. Sign in with your email and password.",
    );
  });

  it("registering with a password on a Google account's email is refused", { timeout: 60_000 }, async () => {
    await openSignIn();
    await tab.waitFor(
      `(() => { const t = [...document.querySelectorAll('.auth-tab')].find(b => b.innerText.trim() === 'Register'); if (!t) return false; t.click(); return true; })()`,
      "the Register tab",
    );
    await tab.waitFor(page.fill('input[placeholder="Alex Mercer"]', "Someone Else"), "the name field");
    await tab.evaluate(page.fill('input[type="email"]', webGoogle.userinfo.email));
    await tab.evaluate(page.fill('input[type="password"]', "Another-Strong-Pass-9"));
    await tab.evaluate("document.querySelector('form.onboard-form').requestSubmit(); true");
    assert.equal(await tab.waitFor(page.banner, "the error message"), "An account with this email already exists.");
  });

  it("a password sign-in on a Google account fails like a wrong password", { timeout: 60_000 }, async () => {
    await openSignIn();
    await tab.evaluate(page.fill('input[type="email"]', webGoogle.userinfo.email));
    await tab.evaluate(page.fill('input[type="password"]', "Another-Strong-Pass-9"));
    await tab.evaluate("document.querySelector('form.onboard-form').requestSubmit(); true");
    assert.equal(await tab.waitFor(page.banner, "the error message"), "Invalid email or password.");
    assert.equal(await tab.evaluate(page.token), null);
  });

  it("an ended session signs the user out with a message on the next visit", { timeout: 60_000 }, async () => {
    await openSignIn();
    providerAnswer = { code: providerCode("google", webGoogle) };
    assert.ok(await tab.evaluate(page.click("Continue with Google")));
    await tab.waitFor(page.has("Signed in successfully."), "the 'Signed in' message");
    const token = await tab.evaluate(page.token);
    assert.equal((await api("/auth/logout-all", { method: "POST", token })).status, 200);
    await tab.go(`${FRONTEND}/`);
    await tab.waitFor(page.has("Your session has ended. Please sign in again."), "the 'session has ended' message");
    assert.equal(await tab.evaluate(page.token), null);
  });

  it("Connect GitHub on the profile links it, and Disconnect removes it", { timeout: 60_000 }, async () => {
    const owner = await registerPassword("web-link");
    const identity = githubIdentity("web-link-gh");
    await tab.go(`${FRONTEND}/`);
    await tab.evaluate(`localStorage.clear(); sessionStorage.clear(); localStorage.setItem('calibr8_token', ${J(owner.token)}); true`);
    const from = tab.requests.length;
    await tab.go(`${FRONTEND}/profile`);
    // The button shows before the account has loaded; clicking it then asks to sign in.
    await waitUntil(
      () => tab.requests.slice(from).some((r) => new URL(r.url).pathname === "/api/auth/me" && r.status === 200),
      "the signed-in user to load",
    );
    await tab.waitFor(page.hasButton("Connect GitHub"), "the Connect GitHub button");
    const pagesBefore = providerPages.length;
    providerAnswer = { code: providerCode("github", identity) };
    assert.ok(await tab.evaluate(page.click("Connect GitHub")));
    await waitUntil(
      () => providerPages.length > pagesBefore,
      () => `GitHub's sign-in page (requests: ${J(tab.requests.slice(from).map((r) => `${r.status} ${r.url.slice(0, 80)}`))})`,
    );
    assert.equal(providerPages[pagesBefore].provider, "github");
    await tab.waitFor(page.has("GitHub connected successfully."), "the 'GitHub connected' message");
    let row = await dbUser({ id: owner.user.id });
    assert.deepEqual(row.socialAccounts.map((a) => a.providerUserId), [String(identity.user.id)]);

    await tab.waitFor(page.click("Disconnect", true), "the Disconnect button");
    await tab.waitFor(page.has("github disconnected."), "the 'disconnected' message");
    row = await dbUser({ id: owner.user.id });
    assert.equal(row.socialAccounts.length, 0);
  });

  it("a provider without keys shows 'isn't set up on this server yet'", { timeout: 60_000 }, async () => {
    try {
      delete process.env.GITHUB_CLIENT_ID;
      await openSignIn();
      assert.ok(await tab.evaluate(page.click("Continue with GitHub")));
      assert.equal(await tab.waitFor(page.banner, "the error message"), "GitHub sign-in isn't set up on this server yet.");
    } finally {
      restoreKeys();
    }
  });
});

// ===========================================================================
// 13. Live provider check
// ===========================================================================
describe("13. Live check: do the real Google/GitHub accept backend/.env's keys?", liveSetup.skip ? { skip: liveSetup.skip } : {}, () => {
  const backendUrl = liveSetup.backendUrl;

  it("Google accepts the client id and the redirect URI", async () => {
    const redirectUri = `${backendUrl}/api/social/google/callback`;
    const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
      client_id: REAL_ENV.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state: "live-check",
      prompt: "select_account",
      access_type: "online",
    })}`;
    const res = await realFetch(url, { redirect: "manual" });
    const location = res.headers.get("location") || "";
    const authError = location.match(/authError=([^&]+)/);
    let reason = "";
    if (authError) {
      const decoded = Buffer.from(decodeURIComponent(authError[1]), "base64").toString("latin1");
      reason =
        decoded.match(/redirect_uri_mismatch|invalid_client|deleted_client|unauthorized_client|disabled_client|org_internal|access_denied/)?.[0] ||
        "unknown error";
    }
    assert.ok(!authError, `Google refused the sign-in request: ${reason}. Is ${redirectUri} an Authorized redirect URI of this client?`);
    assert.match(location, /accounts\.google\.com\/(v3\/)?signin|oauthchooseaccount/, `unexpected answer from Google (${res.status})`);
  });

  it("Google accepts the client secret", async () => {
    const res = await realFetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        code: "4/a-fake-code-for-a-credential-check",
        client_id: REAL_ENV.GOOGLE_CLIENT_ID,
        client_secret: REAL_ENV.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${backendUrl}/api/social/google/callback`,
        grant_type: "authorization_code",
      }).toString(),
    });
    const body = await res.json().catch(() => ({}));
    assert.notEqual(body.error, "invalid_client", "Google rejected GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET");
    assert.equal(body.error, "invalid_grant", `unexpected answer from Google: ${res.status} ${body.error}`);
  });

  it("GitHub accepts the client id and secret", async (t) => {
    if (!(REAL_ENV.GITHUB_CLIENT_ID && REAL_ENV.GITHUB_CLIENT_SECRET)) {
      return t.skip("GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET are not set in backend/.env");
    }
    const res = await realFetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: REAL_ENV.GITHUB_CLIENT_ID,
        client_secret: REAL_ENV.GITHUB_CLIENT_SECRET,
        code: "a-fake-code-for-a-credential-check",
        redirect_uri: `${backendUrl}/api/social/github/callback`,
      }),
    });
    const body = await res.json().catch(() => ({}));
    assert.notEqual(body.error, "incorrect_client_credentials", "GitHub rejected GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET");
    assert.equal(body.error, "bad_verification_code", `unexpected answer from GitHub: ${res.status} ${body.error}`);
  });
});
