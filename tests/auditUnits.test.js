// Backend audit 2027-01-02, parts that need neither the database nor CodeBox:
// GitHub refresh and unlink with an unreadable token, the Ananya per-user cap,
// and the sign-in limiters.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";

process.env.AUTH_RATE_LIMIT_MAX = "12";
process.env.LOGIN_FAILURE_RATE_LIMIT_MAX = "3";

const { createGithubService } = await import("../src/github/service.js");
const { encryptToken } = await import("../src/github/tokenCrypto.js");
const { createAnanyaRecommendationService } = await import("../src/services/ananyaRecommendationService.js");
const { AnanyaAiError } = await import("../src/services/ananyaAiAdapter.js");
const { authLimiter, loginFailureLimiter, passwordResetLimiter } = await import("../src/middlewares/rateLimit.middleware.js");
const { errorLabel } = await import("../src/utils/errorLabel.js");

const KEY = crypto.randomBytes(32);
const HOUR = 3_600_000;

function githubSetup({ tokenKey = KEY, tokenEnc } = {}) {
  const saved = [];
  const account = { userId: "u1", githubId: 7, nodeId: "node", login: "ada", tokenValid: true, tokenEnc, nextRefreshAt: 0 };
  let deleted = 0;
  const store = {
    findGithubByUserId: async () => ({ ...account }),
    findUserById: async () => ({ id: "u1", authMethods: ["email", "github"] }),
    updateGithub: async (next) => { saved.push(next); },
    deleteGithubByUserId: async () => { deleted += 1; },
    listDueGithub: async () => [{ ...account }],
  };
  const service = createGithubService({
    cfg: { tokenKey, serverToken: null, refreshHours: 24, manualCooldownMs: HOUR, clientId: "id", clientSecret: "secret" },
    store,
    now: () => 1_000_000,
    log: {},
  });
  return { service, saved, deletions: () => deleted };
}

test("BA-06: a token that cannot be decrypted is rescheduled, not retried on every run", async () => {
  const { service, saved } = githubSetup({ tokenEnc: encryptToken("gho_x", crypto.randomBytes(32)) });
  assert.deepEqual(await service.refreshDue(), { ok: 0, failed: 1 });
  assert.equal(saved.length, 1, "the failure is stored");
  assert.ok(saved[0].nextRefreshAt >= 1_000_000 + HOUR, "the account leaves the front of the queue");
  assert.ok(saved[0].tokenEnc, "the encrypted token is kept: restoring the key repairs it");
});

test("BA-06: GitHub can be unlinked even when the stored token is unreadable", async () => {
  const { service, deletions } = githubSetup({ tokenEnc: "v1:broken" });
  assert.deepEqual(await service.unlink("u1"), { unlinked: true });
  assert.equal(deletions(), 1);
});

test("BA-07: the GitHub access of an account can be prepared for revocation before the account is deleted", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url: String(url), method: options.method, body: JSON.parse(options.body) });
    return new Response(null, { status: 204 });
  });
  const { service } = githubSetup({ tokenEnc: encryptToken("gho_secret", KEY) });
  const revoke = await service.prepareRevocation("u1");
  assert.equal(calls.length, 0, "nothing is revoked until the account is really gone");
  await revoke();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/applications\/id\/grant$/);
  assert.equal(calls[0].method, "DELETE");

  const unreadable = githubSetup({ tokenEnc: "v1:broken" });
  await (await unreadable.service.prepareRevocation("u1"))();
  assert.equal(calls.length, 1, "an unreadable token is skipped without an error");
});

test("BA-10: one learner cannot use up the AI calls of everyone while the provider is failing", async () => {
  const logs = [];
  const topic = { id: "t1", slug: "arrays", name: "Arrays" };
  const db = {
    aiRecommendation: { findUnique: async () => null },
    aiCallLog: {
      count: async ({ where }) => logs.filter((l) => l.istDate === where.istDate && (!where.userId || l.userId === where.userId)).length,
      create: async ({ data }) => { logs.push({ ...data }); return { id: String(logs.length) }; },
      update: async () => ({}),
    },
    submission: { findMany: async () => [] },
    userTopic: { findMany: async () => [{ level: "EASY", rating: 800, topic }] },
    problem: { findMany: async () => [{ id: "p1", problemNumber: 1, slug: "p", title: "P", difficulty: "Easy", isPublished: true, dsaTopic: topic }] },
    $queryRaw: async () => [],
    $transaction: async (fn) => fn(db),
  };
  const service = createAnanyaRecommendationService({
    db,
    config: { providerName: "x", baseUrl: "https://x.invalid", apiKey: "k", model: "m", timeoutMs: 50, maxCandidates: 5, dailyCallLimit: 500, userDailyCallLimit: 6, timeZone: "Asia/Kolkata" },
    aiAdapter: async () => { throw new AnanyaAiError("AI_TIMEOUT", "down", { retryable: true }); },
  });
  for (let i = 0; i < 10; i++) await assert.rejects(service.recommendDailyProblem({ userId: "greedy" }));
  assert.equal(logs.length, 6, "the learner stops at their own limit");
  await assert.rejects(service.recommendDailyProblem({ userId: "greedy" }), (e) => e.code === "AI_DAILY_LIMIT" && e.status === 503);
  await assert.rejects(service.recommendDailyProblem({ userId: "other" }), (e) => e.code === "AI_UNAVAILABLE");
  assert.equal(logs.length, 8, "someone else still gets their attempts");
});

// ---- Limiters ----
function hit(limiter, { ip, status }) {
  const handlers = {};
  const req = { ip, headers: {}, get: () => undefined };
  const res = { statusCode: 200, setHeader() {}, once: (event, fn) => { handlers[event] = fn; } };
  let error = null;
  limiter(req, res, (err) => { error = err ?? null; });
  if (!error) {
    res.statusCode = status;
    handlers.finish?.();
  }
  return error?.status ?? status;
}

test("BA-09: successful sign-ins behind one address do not lock the address out; failures do", () => {
  const ip = "198.51.100.10";
  for (let i = 0; i < 10; i++) assert.equal(hit(loginFailureLimiter, { ip, status: 200 }), 200);
  for (let i = 0; i < 5; i++) assert.equal(hit(loginFailureLimiter, { ip, status: 503 }), 503, "our own faults are not the visitor's");
  for (let i = 0; i < 3; i++) assert.equal(hit(loginFailureLimiter, { ip, status: 401 }), 401);
  assert.equal(hit(loginFailureLimiter, { ip, status: 200 }), 429);
  assert.equal(hit(loginFailureLimiter, { ip: "198.51.100.11", status: 200 }), 200, "another address is unaffected");
});

test("BA-09: every attempt still counts against a ceiling, and password resets have their own", () => {
  const ip = "198.51.100.20";
  for (let i = 0; i < 12; i++) assert.equal(hit(authLimiter, { ip, status: 200 }), 200);
  assert.equal(hit(authLimiter, { ip, status: 200 }), 429);
  assert.equal(hit(passwordResetLimiter, { ip, status: 202 }), 202, "sign-in traffic does not block a reset");
});

test("BA-11: no log line prints an unknown error's raw message or the whole error", () => {
  // These only ever see errors this code builds itself (configuration, network, worker threads), never a query.
  const safe = [/checkCodeboxEngine|Exec engine unreachable/, /Profile integration disabled/, /Server error:/, /worker threads unavailable/, /Multi-case path unavailable/];
  const files = fs.readdirSync(new URL("../src", import.meta.url), { recursive: true }).filter((f) => f.endsWith(".js") && !f.endsWith("mockDb.js"));
  const bad = [];
  for (const file of files) {
    const text = fs.readFileSync(new URL(`../src/${file.replaceAll("\\", "/")}`, import.meta.url), "utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!/\b(console|log)\.(warn|error|log)\b/.test(line) || safe.some((s) => s.test(line))) continue;
      if (/\b(e|err|error|reason|\w+Err|\w+Error)\??\.(message|stack)|,\s*(e|err|error|reason)\)/.test(line)) bad.push(`${file}: ${line.trim()}`);
    }
  }
  assert.deepEqual(bad, []);
});

test("BA-11: database errors are logged by class and code, never with the query arguments", () => {
  const err = Object.assign(new Error("Invalid invocation: where: { email: 'ada@example.com' }"), { name: "PrismaClientKnownRequestError", code: "P2002" });
  assert.equal(errorLabel(err), "PrismaClientKnownRequestError P2002");
  assert.equal(errorLabel(new Error("socket hang up")), "socket hang up");
  assert.equal(errorLabel(undefined), "Error");
});
