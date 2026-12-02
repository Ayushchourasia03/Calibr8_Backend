import { cleanupTestUsers } from "./helpers/dbCleanup.js"; // keep first: snapshots the DB before this test writes
// Unique per run: tests share the real database, so a run only creates and
// deletes rows carrying its own tag (concurrent runs cannot delete each other's).
const RUN_TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`;
import "dotenv/config";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";

process.env.JWT_SECRET = "test-jwt-secret-key-that-is-at-least-32-chars-long";
process.env.OAUTH_STATE_SECRET = "test-oauth-state-secret-key-at-least-32-chars-long";
process.env.FRONTEND_URL = "http://localhost:5173";
process.env.BACKEND_URL = "http://localhost:3000";
process.env.GITHUB_CLIENT_ID = "test-github-client-id";
process.env.GITHUB_CLIENT_SECRET = "test-github-client-secret";
process.env.GOOGLE_CLIENT_ID = "test-google-client-id";
process.env.GOOGLE_CLIENT_SECRET = "test-google-client-secret";

const emailFor = (label) => `oauth-test-${RUN_TAG}-${label}@example.com`;

// Mock the providers (token exchange and profile endpoints); every other request is real.
const mock = {
  githubUser: null,
  githubEmails: [],
  googleInfo: null,
};
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = String(typeof input === "string" ? input : input.url ?? input);
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  if (url.startsWith("https://github.com/login/oauth/access_token")) return json({ access_token: "gh-test-token" });
  if (url.startsWith("https://api.github.com/user/emails")) return json(mock.githubEmails);
  if (url.startsWith("https://api.github.com/user")) return json(mock.githubUser);
  if (url.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "google-test-token" });
  if (url.startsWith("https://openidconnect.googleapis.com/v1/userinfo")) return json(mock.googleInfo);
  return realFetch(input, options);
};

const { default: app } = await import("../src/app.js");
const { default: prisma } = await import("../src/config/db.js");
const { signSessionToken } = await import("../src/utils/jwt.js");

const server = app.listen(0);
const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

const post = (path, body, token) =>
  fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

const newVerifier = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

/** Runs start + provider callback; returns the redirect and the verifier that can complete it. */
async function runProviderStep(provider) {
  const { verifier, challenge } = newVerifier();
  const startRes = await post(`/auth/oauth/${provider}/start`, { challenge });
  assert.equal(startRes.status, 200);
  const { url } = await startRes.json();
  const state = new URL(url).searchParams.get("state");
  const cb = await fetch(`${baseUrl}/social/${provider}/callback?code=provider-code&state=${encodeURIComponent(state)}`, {
    redirect: "manual",
  });
  assert.equal(cb.status, 302);
  const location = new URL(cb.headers.get("location"));
  return { verifier, location, code: location.searchParams.get("auth_code"), url };
}

const complete = (code, verifier) => post("/auth/oauth/complete", { code, verifier });

try {
  console.log("=== Running Continue with Google / GitHub Test Suite ===");

  // 1. Start: validation and provider URLs.
  {
    const { challenge } = newVerifier();
    const unknown = await post("/auth/oauth/gitlab/start", { challenge });
    assert.equal(unknown.status, 404);
    assert.equal((await unknown.json()).code, "UNKNOWN_PROVIDER");

    const badChallenge = await post("/auth/oauth/google/start", { challenge: "short" });
    assert.equal(badChallenge.status, 400);

    const google = await (await post("/auth/oauth/google/start", { challenge })).json();
    const googleUrl = new URL(google.url);
    assert.equal(googleUrl.origin + googleUrl.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(googleUrl.searchParams.get("redirect_uri"), "http://localhost:3000/api/social/google/callback");
    assert.equal(googleUrl.searchParams.get("scope"), "openid email profile");
    const googleState = jwt.verify(googleUrl.searchParams.get("state"), process.env.OAUTH_STATE_SECRET);
    assert.equal(googleState.purpose, "login");
    assert.equal(googleState.provider, "google");
    assert.equal(googleState.challenge, challenge);

    const github = await (await post("/auth/oauth/github/start", { challenge })).json();
    assert.ok(github.url.startsWith("https://github.com/login/oauth/authorize?"));
    assert.equal(new URL(github.url).searchParams.get("redirect_uri"), "http://localhost:3000/api/social/github/callback");

    // Not configured -> 503 with a readable message.
    const savedId = process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_ID;
    const notConfigured = await post("/auth/oauth/google/start", { challenge });
    process.env.GOOGLE_CLIENT_ID = savedId;
    assert.equal(notConfigured.status, 503);
    assert.equal((await notConfigured.json()).code, "OAUTH_NOT_CONFIGURED");
  }

  // 2. Callback errors for a sign-in state come back as ?auth_error (not link_error).
  {
    const { challenge } = newVerifier();
    const { url } = await (await post("/auth/oauth/google/start", { challenge })).json();
    const state = new URL(url).searchParams.get("state");
    const cancelled = await fetch(`${baseUrl}/social/google/callback?error=access_denied&state=${encodeURIComponent(state)}`, {
      redirect: "manual",
    });
    assert.equal(cancelled.status, 302);
    assert.equal(cancelled.headers.get("location"), "http://localhost:5173/?auth_error=CANCELLED");
  }

  // 3. New GitHub user: account created on completion, not by the callback.
  const ghEmail = emailFor("gh");
  mock.githubUser = { id: Math.floor(Math.random() * 1e9), login: "oauth-gh", name: "Oauth GitHub", email: null, avatar_url: "https://a.example/gh.png", html_url: "https://github.com/oauth-gh" };
  mock.githubEmails = [
    { email: emailFor("gh-unverified"), primary: false, verified: false },
    { email: ghEmail, primary: true, verified: true },
  ];
  let ghUser;
  let ghToken;
  {
    const { code, location, verifier } = await runProviderStep("github");
    assert.equal(location.origin, "http://localhost:5173");
    assert.equal(location.searchParams.get("provider"), "github");
    assert.ok(code, "callback returns an auth_code");
    assert.ok(!location.search.includes("oauth-test"), "profile data is encrypted in the code");
    assert.equal(await prisma.user.count({ where: { email: ghEmail } }), 0, "no account before completion");

    // Login CSRF: the code is useless without the verifier of the tab that started it.
    const wrongVerifier = await complete(code, newVerifier().verifier);
    assert.equal(wrongVerifier.status, 400);
    assert.equal((await wrongVerifier.json()).code, "OAUTH_CODE_INVALID");

    // A sign-in code cannot be used to link an account.
    const reg = await (await post("/auth/register", { name: "Linker", email: emailFor("linker"), password: "LinkerPassword123" })).json();
    const asLink = await post("/social/github/complete", { code }, reg.token);
    assert.equal(asLink.status, 400);

    const res = await complete(code, verifier);
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.equal(data.isNewUser, true);
    assert.equal(data.user.email, ghEmail);
    assert.equal(data.user.name, "Oauth GitHub");
    assert.equal(data.user.passwordHash, undefined);
    assert.equal(data.user.socialAccounts.length, 1);
    assert.equal(data.user.socialAccounts[0].provider, "github");
    assert.equal(data.user.socialAccounts[0].verifiedEmail, undefined);
    assert.ok(data.token);
    ghUser = data.user;
    ghToken = data.token;

    const me = await fetch(`${baseUrl}/auth/me`, { headers: { Authorization: `Bearer ${ghToken}` } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).user.id, ghUser.id);

    // Single use.
    const replay = await complete(code, verifier);
    assert.equal(replay.status, 400);
  }

  // 4. Returning GitHub user signs in to the same account.
  {
    const { code, verifier } = await runProviderStep("github");
    const res = await complete(code, verifier);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.isNewUser, false);
    assert.equal(data.user.id, ghUser.id);
  }

  // 5. Accounts created this way have no password.
  {
    const pwLogin = await post("/auth/login", { email: ghEmail, password: "AnyPassword123" });
    assert.equal(pwLogin.status, 401);
    const change = await post("/auth/change-password", { currentPassword: "x", newPassword: "NewPassword123" }, ghToken);
    assert.equal(change.status, 400);
    assert.equal((await change.json()).code, "NO_PASSWORD_SET");
  }

  // 6. Google with the same verified email links to that password-less account.
  mock.googleInfo = { sub: `g-${randomUUID()}`, email: ghEmail, email_verified: true, name: "Oauth Google", picture: "https://a.example/g.png" };
  {
    const { code, verifier } = await runProviderStep("google");
    const res = await complete(code, verifier);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.user.id, ghUser.id);
    assert.deepEqual(data.user.socialAccounts.map((a) => a.provider).sort(), ["github", "google"]);
  }

  // 7. Unlinking keeps at least one way to sign in.
  {
    const unlinkGithub = await fetch(`${baseUrl}/social/github`, { method: "DELETE", headers: { Authorization: `Bearer ${ghToken}` } });
    assert.equal(unlinkGithub.status, 200);
    const unlinkGoogle = await fetch(`${baseUrl}/social/google`, { method: "DELETE", headers: { Authorization: `Bearer ${ghToken}` } });
    assert.equal(unlinkGoogle.status, 400);
    assert.equal((await unlinkGoogle.json()).code, "LAST_SIGN_IN_METHOD");
  }

  // 8. A verified email that belongs to a password account is refused (pre-hijacking).
  {
    const pwEmail = emailFor("pw");
    const reg = await post("/auth/register", { name: "Password Person", email: pwEmail, password: "PasswordPerson123" });
    assert.equal(reg.status, 201);
    mock.googleInfo = { sub: `g-${randomUUID()}`, email: pwEmail.toUpperCase(), email_verified: true, name: "Someone" };
    const { code, verifier } = await runProviderStep("google");
    const res = await complete(code, verifier);
    assert.equal(res.status, 409);
    assert.equal((await res.json()).code, "OAUTH_EMAIL_IN_USE");
    assert.equal(await prisma.socialAccount.count({ where: { user: { email: pwEmail } } }), 0);
  }

  // 9. No verified email -> refused.
  {
    mock.googleInfo = { sub: `g-${randomUUID()}`, email: emailFor("unverified"), email_verified: false, name: "Unverified" };
    const { code, verifier } = await runProviderStep("google");
    const res = await complete(code, verifier);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "OAUTH_EMAIL_UNVERIFIED");
    assert.equal(await prisma.user.count({ where: { email: emailFor("unverified") } }), 0);
  }

  // 10. Password-less accounts delete themselves only soon after signing in.
  {
    const staleToken = signSessionToken({ id: ghUser.id, tokenVersion: 0 }, { authTime: Math.floor(Date.now() / 1000) - 3600 });
    const stale = await fetch(`${baseUrl}/users/me`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${staleToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    assert.equal(stale.status, 403);
    assert.equal((await stale.json()).code, "REAUTH_REQUIRED");

    const fresh = await fetch(`${baseUrl}/users/me`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ghToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    assert.equal(fresh.status, 200);
    assert.equal(await prisma.user.count({ where: { id: ghUser.id } }), 0);
  }

  console.log("✔ Continue with Google / GitHub tests passed successfully!");
} finally {
  await cleanupTestUsers({ email: { startsWith: `oauth-test-${RUN_TAG}-` } });
  await prisma.$disconnect().catch(() => {});
  await new Promise((resolve) => server.close(resolve));
}
