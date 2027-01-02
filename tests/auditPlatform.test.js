import { cleanupTestUsers } from "./helpers/dbCleanup.js"; // keep first: snapshots the DB before this test writes
// Backend audit 2027-01-02, through the real app and database. CodeBox and
// GitHub are stubs; every row carries RUN_TAG and is removed at the end.
import "dotenv/config";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const RUN_TAG = `${process.pid.toString(36)}${Date.now().toString(36)}`;
process.env.JWT_SECRET = "test-jwt-secret-key-that-is-at-least-32-chars-long";
process.env.NODE_ENV = "test";
process.env.USER_DATA_MAX_ITEMS = "10";
process.env.USER_DATA_MAX_BYTES = "4096"; // tiny, so the quota is reached without bulk writes
process.env.EXPORT_MAX_SUBMISSION_BYTES = "1024";
process.env.CODEBOX_URL = "https://codebox.internal";
process.env.CODEBOX_TOKEN = "test-token";

// The judge stub answers only when released.
const realFetch = globalThis.fetch;
let releaseJudge;
const judgeGate = new Promise((resolve) => { releaseJudge = resolve; });
globalThis.fetch = async (input, options) => {
  if (!String(input).startsWith("https://codebox.internal")) return realFetch(input, options);
  await judgeGate;
  return new Response("{}", { status: 503 });
};

const { default: app } = await import("../src/app.js");
const { default: prisma } = await import("../src/config/db.js");
const { drainEvaluations } = await import("../src/controllers/execution.controller.js");
const { resolveProblem } = await import("../src/utils/problemResolver.js");
const { syncProblemSolvedCount } = await import("../src/utils/problemSolvedCount.js");

const server = app.listen(0);
const origin = `http://127.0.0.1:${server.address().port}`;
const call = async (method, path, { body, token, headers } = {}) => {
  const res = await realFetch(origin + path, {
    method,
    headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, data };
};
const emailOf = (who) => `audit-platform-${who}-${RUN_TAG}@example.com`;
const password = "AuditPassword123";
const register = async (who) => {
  const res = await call("POST", "/api/auth/register", { body: { name: "Audit Tester", email: emailOf(who), password } });
  assert.equal(res.status, 201);
  return { token: res.data.token, id: res.data.user.id };
};
const slug = `audit-platform-${RUN_TAG}`;
const problem = await prisma.problem.create({
  data: {
    problemNumber: 1_000_000_000 + Math.floor(Math.random() * 1_000_000_000),
    // No testcases: the daily-problem job must never be able to pick this row.
    slug, title: `Audit ${RUN_TAG}`, difficulty: "Easy", description: "Audit fixture.", isPublished: false,
  },
  select: { id: true, problemNumber: true },
});

after(async () => {
  releaseJudge();
  await drainEvaluations(10_000);
  await cleanupTestUsers({ email: { contains: RUN_TAG } });
  await prisma.problem.deleteMany({ where: { id: problem.id } });
  server.close();
  await prisma.$disconnect();
});

const at = (second) => new Date(Date.now() - 3_600_000 + second * 1000).toISOString();
const save = (token, items) => call("PUT", "/api/users/me/data", { token, body: { items } });

test("BA-01: source code that contains the text \\u0000 is saved exactly as typed", async () => {
  const { token } = await register("nul");
  const code = "char end = '\\u0000'; // and \\\\u0000";
  const res = await save(token, [{ kind: "draft", key: "two-sum.java", value: code, changedAt: at(1) }]);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const real = await save(token, [{ kind: "note", key: "two-sum", value: "a\u0000b \ud83d", changedAt: at(1) }]);
  assert.equal(real.status, 200, "a real NUL or half an emoji is cleaned, not refused");
  const { data } = await call("GET", "/api/users/me/data", { token });
  const values = Object.fromEntries(data.items.map((i) => [i.kind, i.value]));
  assert.equal(values.draft, code);
  assert.equal(values.note, "ab \ufffd");
});

test("BA-02: saved items have a total size limit per account, also for parallel requests", async () => {
  const { token, id } = await register("bytes");
  const big = "x".repeat(1500);
  const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => save(token, [{ kind: "draft", key: `p${n}`, value: big, changedAt: at(n) }])));
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 200, 409, 409, 409]);
  assert.equal(answers.find((r) => r.status === 409).data.code, "DATA_LIMIT_REACHED");
  assert.equal(await prisma.userDocument.count({ where: { userId: id } }), 2, "a refused request leaves nothing behind");
  const kept = (await prisma.userDocument.findFirst({ where: { userId: id } })).key;
  assert.equal((await save(token, [{ kind: "draft", key: kept, value: null, changedAt: at(20) }])).status, 200, "deleting always works");
  assert.equal((await save(token, [{ kind: "draft", key: "p9", value: big, changedAt: at(21) }])).status, 200, "and frees the space");
});

test("BA-03: deleted items do not count towards the item limit", async () => {
  const { token } = await register("count");
  const batch = (from, value, second) => Array.from({ length: 10 }, (_, i) => ({ kind: "note", key: `n${from + i}`, value, changedAt: at(second) }));
  assert.equal((await save(token, batch(0, "a", 1))).status, 200);
  assert.equal((await save(token, [{ kind: "note", key: "extra", value: "a", changedAt: at(2) }])).status, 409);
  assert.equal((await save(token, batch(0, null, 3))).status, 200);
  assert.equal((await save(token, batch(20, "b", 4))).status, 200, "following the advice in the error message works");
});

test("BA-02: the data export stops at a size limit and says so", async () => {
  const { token, id } = await register("export");
  await prisma.submission.createMany({
    data: [1, 2, 3].map(() => ({ problemId: problem.id, userId: id, language: "cpp", code: "c".repeat(500), status: "WRONG_ANSWER", passedCount: 0, totalCount: 2 })),
  });
  const { status, data } = await call("GET", "/api/users/me/export", { token });
  assert.equal(status, 200);
  assert.equal(data.submissions.length, 2);
  assert.equal(data.submissionsTruncated, true);
});

test("BA-04: numbered links, numbers and ids share one cached problem", async () => {
  const canonical = await resolveProblem(slug);
  assert.equal(canonical.id, problem.id);
  for (const alias of [`${slug}-1`, `${slug}-2`, String(problem.problemNumber), problem.id, slug.toUpperCase()]) {
    assert.equal(await resolveProblem(alias), canonical, `${alias} must not load a second copy`);
  }
  assert.equal(await resolveProblem(`nothing-${RUN_TAG}-7`), null);
});

test("BA-12: impossible identifiers are client errors, not server errors", async () => {
  for (const [path, status] of [["/api/problems/99999999999", 404], ["/api/problems/%00", 404], ["/api/problems/two-sum%00", 404], ["/api/study/topics/%00", 400]]) {
    assert.equal((await call("GET", path)).status, status, path);
  }
  assert.equal((await call("POST", "/api/auth/login", { body: { email: "a\u0000@example.com", password } })).status, 400);
  const { token } = await register("history");
  for (const query of ["limit=1.5", "offset=1.5", "offset=99999999999", "limit=abc&offset=-4"]) {
    assert.equal((await call("GET", `/api/coins/history?${query}`, { token })).status, 200, query);
  }
});

test("BA-13 / BA-14 / BA-15: unknown routes answer in JSON, preflights are cacheable, answers are never stored by shared caches", async () => {
  const unknown = await call("GET", "/api/no-such-route");
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.data, { success: false, code: "NOT_FOUND", message: "Cannot GET this address." });
  const preflight = await call("OPTIONS", "/api/problems", { headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-calibr8-client" } });
  assert.equal(preflight.headers.get("access-control-max-age"), "600");
  const topics = await call("GET", "/api/topics");
  assert.equal(topics.headers.get("cache-control"), "private, no-cache");
  // Not fetch(): Node's adds "Cache-Control: no-cache" here, which browsers do not.
  const again = await new Promise((resolve, reject) => {
    http.get(`${origin}/api/topics`, { headers: { "If-None-Match": topics.headers.get("etag") } }, (res) => resolve(res.resume().statusCode)).on("error", reject);
  });
  assert.equal(again, 304, "revalidation still saves the download");
});

test("BA-05: a graceful shutdown waits for a submission the browser is waiting for", async () => {
  const { token, id } = await register("drain");
  const judged = await prisma.problem.findFirst({ where: { testcases: { some: {} } }, orderBy: { problemNumber: "asc" }, select: { slug: true } });
  const answer = call("POST", `/api/problems/${judged.slug}/submit`, { token, body: { language: "python", code: "def solve(x):\n    return x", wait: true } });
  for (let i = 0; i < 200 && !(await prisma.submission.count({ where: { userId: id, status: "PROCESSING" } })); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(await drainEvaluations(20), 1);
  releaseJudge();
  assert.equal((await answer).status, 503);
  assert.equal(await drainEvaluations(5_000), 0);
  assert.equal((await prisma.submission.findFirst({ where: { userId: id } })).status, "ERROR", "and it is never left PROCESSING");
});

test("BA-16: the status page and the history agree on the tier of a small problem", async () => {
  const { token, id } = await register("tier");
  const row = await prisma.submission.create({
    data: { problemId: problem.id, userId: id, language: "cpp", code: "x", status: "WRONG_ANSWER", passedCount: 0, totalCount: 2 },
    select: { id: true },
  });
  const { data } = await call("GET", `/api/execution/submissions/${row.id}`, { token });
  const history = await call("GET", `/api/execution/submissions?problem=${slug}`, { token });
  assert.equal(history.data.submissions[0].tier, 0);
  assert.equal(data.submission.tierReached, "Tier 0 (Failed)");
});

test("BA-08: changing the password cancels reset links sent before", async () => {
  const { token, id } = await register("reset");
  await prisma.passwordResetToken.create({ data: { tokenHash: `audit-${RUN_TAG}`, userId: id, expiresAt: new Date(Date.now() + 600_000) } });
  const res = await call("POST", "/api/auth/change-password", { token, body: { currentPassword: password, newPassword: "AnotherPassword456" } });
  assert.equal(res.status, 200);
  assert.equal(await prisma.passwordResetToken.count({ where: { userId: id } }), 0);
});

test("BA-07: deleting an account takes its solves out of the problem's solved count", async () => {
  const { token, id } = await register("delete");
  await prisma.submission.create({ data: { problemId: problem.id, userId: id, language: "cpp", code: "x", status: "ACCEPTED", passedCount: 2, totalCount: 2 } });
  assert.equal(await syncProblemSolvedCount(prisma, problem.id), 1);
  const res = await call("DELETE", "/api/users/me", { token, body: { password, confirm: "DELETE" } });
  assert.equal(res.status, 200);
  assert.equal(await prisma.user.count({ where: { id } }), 0);
  assert.equal((await prisma.problem.findUnique({ where: { id: problem.id } })).solvedCount, 0);
});

test("BA-21: quiz answers and code submissions have separate budgets", async () => {
  const { token } = await register("quiz");
  for (let i = 0; i < 6; i++) assert.equal((await call("POST", `/api/study/topics/none-${RUN_TAG}/submit`, { token, body: { answers: {} } })).status, 404);
  assert.equal((await call("POST", `/api/study/topics/none-${RUN_TAG}/submit`, { token, body: { answers: {} } })).status, 429);
  assert.equal((await call("POST", `/api/problems/none-${RUN_TAG}/submit`, { token, body: { language: "cpp", code: "int f();" } })).status, 404);
});
