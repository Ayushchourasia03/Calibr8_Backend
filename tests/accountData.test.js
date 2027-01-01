import { cleanupTestUsers } from "./helpers/dbCleanup.js"; // keep first: snapshots the DB before this test writes
// Cookie sessions, saved notes/drafts/progress, submission history, hints,
// reports, data export and password reset.
const RUN_TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`;
import "dotenv/config";
import assert from "node:assert/strict";
import { createServer } from "node:http";

process.env.JWT_SECRET = "test-jwt-secret-key-that-is-at-least-32-chars-long";
process.env.NODE_ENV = "test";
process.env.FRONTEND_URL = "https://app.example.test";

// A local stand-in for the email provider.
const emails = [];
const mailServer = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    emails.push({ authorization: req.headers.authorization, ...JSON.parse(body) });
    res.end("{}");
  });
}).listen(0);
delete process.env.EMAIL_API_KEY;
delete process.env.EMAIL_FROM;
process.env.EMAIL_API_URL = `http://127.0.0.1:${mailServer.address().port}/emails`;

const { default: app } = await import("../src/app.js");
const { default: prisma } = await import("../src/config/db.js");
const { hintsFor } = await import("../src/data/patternHints.js");
const { tierFromCounts } = await import("../src/controllers/execution.controller.js");

const server = app.listen(0);
const baseUrl = `http://127.0.0.1:${server.address().port}/api`;
const emailOf = (who) => `account-data-${who}-${RUN_TAG}@example.com`;
const call = async (method, path, { body, token, cookie, web } = {}) => {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(web ? { "X-Calibr8-Client": "web" } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const setCookie = res.headers.get("set-cookie");
  return { status: res.status, headers: res.headers, setCookie, cookie: setCookie?.split(";")[0], data: await res.json().catch(() => null) };
};
const waitFor = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail("timed out");
};
let problemId;

try {
  const password = "FirstPassword123";
  const email = emailOf("a");

  // ---- Session cookie (web client) ----
  const reg = await call("POST", "/auth/register", { web: true, body: { name: "Data Tester", email, password } });
  assert.equal(reg.status, 201);
  assert.equal(reg.data.token, undefined, "the web client never sees the token");
  assert.equal(reg.data.session, "cookie");
  for (const part of [/^calibr8_session=/, /HttpOnly/i, /SameSite=Lax/i, /Path=\/api/i, /Expires=/i]) assert.match(reg.setCookie, part);
  const { cookie } = reg;
  assert.equal((await call("GET", "/auth/me", { cookie })).status, 200);

  // CSRF: the cookie alone may read but never write.
  assert.equal((await call("POST", "/auth/logout-all", { cookie, body: {} })).status, 401);
  assert.equal((await call("PUT", "/users/me/data", { cookie, body: { items: [] } })).status, 401);
  const preflight = await fetch(`${baseUrl}/auth/logout-all`, {
    method: "OPTIONS",
    headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-calibr8-client" },
  });
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);

  // Renewing replaces the cookie; logging out clears it and revokes the token.
  const renewed = await call("POST", "/auth/refresh", { cookie, web: true, body: {} });
  assert.equal(renewed.status, 200);
  assert.equal(renewed.data.token, undefined);
  assert.equal((await call("GET", "/auth/me", { cookie })).data.code, "TOKEN_REVOKED");
  const out = await call("POST", "/auth/logout", { cookie: renewed.cookie, web: true, body: {} });
  assert.match(out.setCookie, /calibr8_session=;.*1970/);
  assert.equal((await call("GET", "/auth/me", { cookie: renewed.cookie })).status, 401);

  // Other clients still get a token in the body, and no cookie.
  const login = await call("POST", "/auth/login", { body: { email, password } });
  assert.ok(login.data.token);
  assert.equal(login.setCookie, null);
  const { token } = login.data;
  // A page on an unrelated domain could not send the cookie back: it gets the token too.
  const { deliverSession } = await import("../src/utils/sessionCookie.js");
  const noCookie = { cookie: () => assert.fail("no cookie for an unrelated domain") };
  assert.equal(deliverSession({ headers: { "x-calibr8-client": "web", "sec-fetch-site": "cross-site" } }, noCookie, { token }).token, token);

  // ---- Notes, drafts and progress ----
  const at = (s) => new Date(Date.now() - 100_000 + s * 1000).toISOString();
  const put = (items, t = token) => call("PUT", "/users/me/data", { token: t, body: { items } });
  const get = async (since = "0", t = token) => (await call("GET", `/users/me/data?since=${since}`, { token: t })).data;
  assert.equal((await call("GET", "/users/me/data")).status, 401);
  assert.equal((await put([
    { kind: "note", key: "two-sum", value: "first\u0000", changedAt: at(1) },
    { kind: "note", key: "two-sum", value: "second", changedAt: at(2) },
    { kind: "draft", key: "two-sum.c++", value: "int main(){}", changedAt: at(1) },
  ])).data.saved, 2);
  const first = await get();
  assert.deepEqual(Object.fromEntries(first.items.map((i) => [i.key, i.value])), { "two-sum": "second", "two-sum.c++": "int main(){}" });
  assert.equal(first.hasMore, false);
  // An older change from another device does not win; a newer one does, and a deletion is passed on.
  await put([{ kind: "note", key: "two-sum", value: "stale", changedAt: at(0) }]);
  assert.equal((await get(first.nextCursor)).items.length, 0);
  await put([{ kind: "note", key: "two-sum", value: null, changedAt: at(3) }]);
  assert.deepEqual((await get(first.nextCursor)).items.map((i) => i.value), [null]);
  // A clock that runs ahead cannot block later changes.
  await put([{ kind: "prep", key: "done", value: ["x"], changedAt: "2999-01-01T00:00:00Z" }]);
  await new Promise((r) => setTimeout(r, 5));
  await put([{ kind: "prep", key: "done", value: ["x", "y"], changedAt: new Date().toISOString() }]);
  assert.deepEqual((await get()).items.find((i) => i.kind === "prep").value, ["x", "y"]);
  // Concurrent writers: everything arrives, and the cursor misses nothing.
  await Promise.all(Array.from({ length: 12 }, (_, n) => put([{ kind: "lesson", key: `l${n}`, value: true, changedAt: at(4) }])));
  assert.equal((await get()).items.filter((i) => i.kind === "lesson").length, 12);
  for (const bad of [
    { kind: "nope", key: "a", value: 1, changedAt: at(1) },
    { kind: "note", key: "a b", value: 1, changedAt: at(1) },
    { kind: "note", key: "a", value: 1 },
    null,
  ]) assert.equal((await put([bad])).status, 400);
  assert.equal((await put([])).status, 400);
  assert.equal((await put([{ kind: "note", key: "a", value: "x".repeat(20_001), changedAt: at(1) }])).status, 413);
  assert.equal((await call("GET", "/users/me/data?since=abc", { token })).status, 400);

  // ---- Another account sees nothing of it ----
  const other = (await call("POST", "/auth/register", { body: { name: "Other", email: emailOf("b"), password } })).data;
  assert.deepEqual((await get("0", other.token)).items, []);

  // ---- Submission history, hints and reports ----
  const problem = await prisma.problem.create({
    data: { slug: `account-data-${RUN_TAG}`, title: "Test problem", description: "d", difficulty: "Easy", tags: ["Array", "Sliding Window"] },
    select: { id: true, slug: true },
  });
  problemId = problem.id;
  const row = { userId: login.data.user.id, problemId, language: "python", code: "print(1)", totalCount: 10 };
  await prisma.submission.createMany({
    data: [
      { ...row, status: "ACCEPTED", passedCount: 10, mode: "strict", createdAt: new Date("2026-12-30T20:00:00Z") },
      { ...row, status: "WRONG_ANSWER", passedCount: 4, createdAt: new Date("2026-12-30T10:00:00Z") },
      { ...row, status: "PROCESSING", passedCount: 0 },
    ],
  });
  const history = (await call("GET", `/execution/submissions?problem=${problem.slug}`, { token })).data.submissions;
  assert.deepEqual(history.map((s) => [s.status, s.tier, s.mode, s.code]), [["ACCEPTED", 3, "strict", "print(1)"], ["WRONG_ANSWER", 1, "relaxed", "print(1)"]]);
  assert.equal("code" in (await call("GET", "/execution/submissions", { token })).data.submissions[0], false);
  assert.deepEqual((await call("GET", `/execution/submissions?problem=${problem.slug}`, { token: other.token })).data.submissions, []);
  assert.deepEqual([tierFromCounts(0, 10), tierFromCounts(3, 10), tierFromCounts(7, 10), tierFromCounts(10, 10), tierFromCounts(0, 0)], [0, 1, 2, 3, 0]);

  // BUG-017: 20:00 UTC on the 30th is already the 31st in India.
  const activity = (await call("GET", "/users/me/activity", { token })).data;
  assert.match(JSON.stringify(activity), /"2026-12-31":1/);

  const hints = (await call("GET", `/problems/${problem.slug}/hints`)).data;
  assert.equal(hints.pattern, "sliding window", "the specific tag wins over Array");
  assert.deepEqual(hints.hints.map((h) => h.level), [1, 2, 3]);
  assert.equal(hintsFor([]).hints.length, 3);
  assert.equal((await call("GET", "/problems/no-such-problem-x/hints")).status, 404);

  const report = (body, t) => call("POST", `/problems/${problem.slug}/report`, { token: t, body });
  assert.equal((await report({ kind: "tests", text: "Sample two looks wrong." })).status, 401);
  assert.equal((await report({ kind: "nope", text: "Sample two looks wrong." }, token)).status, 400);
  assert.equal((await report({ kind: "tests", text: "short" }, token)).status, 400);
  assert.equal((await report({ kind: "tests", text: "Sample two looks wrong." }, token)).status, 201);

  // ---- Export ----
  const exported = await call("GET", "/users/me/export", { token });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get("content-disposition"), /attachment/);
  assert.equal(exported.headers.get("cache-control"), "no-store");
  assert.equal(exported.data.user.email, email);
  assert.equal(exported.data.submissions.length, 3);
  assert.equal(exported.data.reports.length, 1);
  assert.doesNotMatch(JSON.stringify(exported.data), /passwordHash|tokenVersion|accessToken|\$2[aby]\$/);

  // ---- Password reset ----
  const forgot = (address) => call("POST", "/auth/forgot-password", { body: { email: address } });
  const reset = (t, newPassword) => call("POST", "/auth/reset-password", { body: { token: t, newPassword } });
  assert.equal((await forgot(email)).data.code, "EMAIL_NOT_CONFIGURED");
  process.env.EMAIL_API_KEY = "test-key";
  process.env.EMAIL_FROM = "Calibr8 <no-reply@example.test>";
  const unknown = await forgot(emailOf("nobody"));
  const known = await forgot(email);
  assert.equal(unknown.status, 202);
  assert.deepEqual(unknown.data, known.data, "the answer never says whether an account exists");
  await waitFor(() => emails.length === 1);
  assert.deepEqual(emails[0].to, [email]);
  const resetToken = emails[0].text.match(/https:\/\/app\.example\.test\/reset-password#token=([\w-]{43})/)[1];
  assert.equal(await prisma.passwordResetToken.count({ where: { tokenHash: resetToken } }), 0, "only a hash is stored");
  assert.equal((await reset("x".repeat(43), "SecondPassword456")).data.code, "RESET_LINK_INVALID");
  assert.equal((await reset(resetToken, "short")).data.code, "WEAK_PASSWORD");
  const both = await Promise.all([reset(resetToken, "SecondPassword456"), reset(resetToken, "ThirdPassword789")]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400], "a link works once");
  assert.equal((await call("GET", "/auth/me", { token })).data.code, "TOKEN_REVOKED");
  assert.equal((await call("POST", "/auth/login", { body: { email, password } })).status, 401);
  const chosen = both[0].status === 200 ? "SecondPassword456" : "ThirdPassword789";
  assert.equal((await call("POST", "/auth/login", { body: { email, password: chosen } })).status, 200);
  // Expired links stop working, and one account gets at most 3 emails per half hour.
  for (let i = 0; i < 4; i++) { await forgot(email); await new Promise((r) => setTimeout(r, 150)); }
  await waitFor(() => emails.length === 4);
  const late = emails.at(-1).text.match(/token=([\w-]{43})/)[1];
  await prisma.passwordResetToken.updateMany({ where: { user: { email } }, data: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await reset(late, "FourthPassword000")).data.code, "RESET_LINK_INVALID");

  console.log("Account data tests passed.");
} finally {
  await cleanupTestUsers({ email: { in: ["a", "b", "nobody"].map(emailOf) } });
  if (problemId) await prisma.problem.delete({ where: { id: problemId } }).catch(() => {});
  await prisma.$disconnect();
  server.close();
  mailServer.close();
}
