// Regression tests for the second round of fixes of the 2027-01-02 audit
// (AUDIT-005, 012/043, 026, 040, 042). No database, no CodeBox.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL ||= "postgresql://offline:offline@127.0.0.1:1/offline";

const { isHarnessSafeUserCode } = await import("../src/utils/multiCaseHarness.js");
const { respawnDelayMs } = await import("../src/services/complexityPool.js");
const { staleSweepNeeded } = await import("../src/controllers/execution.controller.js");
const { createGithubService } = await import("../src/github/service.js");

test("AUDIT-005: code that mentions a function the harness calls is judged without the harness", () => {
  const ordinary = "class Solution {\npublic:\n  int add(int a, int b) { return a + b; }\n};\n";
  assert.equal(isHarnessSafeUserCode(ordinary), true, "ordinary code keeps the fast path");
  // Plain uses of such names: calls, members, variables. Fail closed: batch path.
  for (const code of [
    "#include <cstring>\nvoid f(int* a, int n) { memset(a, 0, n * sizeof(int)); }",
    "int read() { return 0; }",
    "struct S { int write; };",
    "void g() { exit(0); }",
  ]) {
    assert.equal(isHarnessSafeUserCode(code), false, code);
  }
  // Names inside comments or strings do not count.
  assert.equal(isHarnessSafeUserCode('// we never call exit here\nconst char* s = "write";\nint h() { return 1; }'), true);
  // Longer identifiers that contain such a name are fine.
  assert.equal(isHarnessSafeUserCode("int readValue(int x) { int freed = x; return freed; }"), true);
});

test("AUDIT-040: analyzer workers that keep crashing at startup are restarted with a growing delay", () => {
  assert.equal(respawnDelayMs(0), 0);
  assert.equal(respawnDelayMs(1), 0, "a single crash is replaced at once");
  assert.equal(respawnDelayMs(2), 1_000);
  assert.equal(respawnDelayMs(3), 2_000);
  assert.equal(respawnDelayMs(20), 60_000, "capped");
});

test("AUDIT-043: the periodic stale-submission sweep is skipped while nothing is being judged", () => {
  assert.equal(staleSweepNeeded(Date.now(), { singleInstance: true }), false, "idle single instance");
  assert.equal(staleSweepNeeded(Date.now(), { singleInstance: false }), true, "other instances may leave rows");
});

test("AUDIT-042: scheduled GitHub refresh claims accounts page by page and refreshes each once", async () => {
  const accounts = Array.from({ length: 5 }, (_, i) => ({ userId: `u${i}`, login: `l${i}`, nodeId: null }));
  const claims = [];
  const store = {
    async claimDueGithub(nowMs, limit, leaseMs) {
      claims.push({ limit, leaseMs });
      const page = accounts.splice(0, limit);
      return page;
    },
    async findGithubByUserId(userId) {
      return { userId, nodeId: null }; // refresh fails fast: REAUTH_REQUIRED
    },
  };
  const service = createGithubService({ cfg: { refreshHours: 12 }, store, log: {} });
  const result = await service.refreshDue({ limit: 2, budgetMs: 60_000 });
  assert.deepEqual(result, { ok: 0, failed: 5 });
  assert.equal(claims.length, 3, "2 + 2 + 1, then no more due accounts");
  assert.ok(claims.every((c) => c.leaseMs > 0));
  // Without a budget a run stops after one page, as before.
  accounts.push({ userId: "a" }, { userId: "b" }, { userId: "c" });
  claims.length = 0;
  await service.refreshDue({ limit: 2 });
  assert.equal(claims.length, 1);
});

test("AUDIT-027: a repeated request with the same Idempotency-Key gets the first answer", async () => {
  const express = (await import("express")).default;
  const { idempotent, _resetIdempotency } = await import("../src/middlewares/idempotency.middleware.js");
  _resetIdempotency();
  let runs = 0;
  const app = express();
  app.use((req, _res, next) => { req.user = { id: req.get("x-user") }; next(); });
  app.post("/submit", idempotent, async (_req, res) => {
    runs++;
    await new Promise((r) => setTimeout(r, 50));
    res.status(201).json({ submission: runs });
  });
  app.post("/fail", idempotent, (_req, res) => { runs++; res.status(503).json({ code: "BUSY" }); });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, key, user = "u1") =>
    fetch(`${base}${path}`, { method: "POST", headers: { "Idempotency-Key": key, "x-user": user } });
  try {
    const [a, b] = await Promise.all([post("/submit", "key-00000001"), post("/submit", "key-00000001")]);
    assert.deepEqual([await a.json(), await b.json()], [{ submission: 1 }, { submission: 1 }], "concurrent repeat waits for the first");
    const c = await post("/submit", "key-00000001");
    assert.equal(c.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(await c.json(), { submission: 1 });
    assert.equal(runs, 1);
    await (await post("/submit", "key-00000002")).json();
    await (await post("/submit", "key-00000001", "u2")).json();
    assert.equal(runs, 3, "a new key, or another user, runs again");
    runs = 0;
    await post("/fail", "key-00000003");
    await post("/fail", "key-00000003");
    assert.equal(runs, 2, "failures are not replayed");
  } finally {
    server.close();
  }
});

test("AUDIT-029: failures spread over many addresses lock the account for addresses that failed", async () => {
  const { assertLoginAllowed, recordFailedLogin, clearFailedLogins } = await import("../src/middlewares/rateLimit.middleware.js");
  const email = `spread-${Date.now()}@example.com`;
  for (let i = 0; i < 50; i++) recordFailedLogin(email, `ip-${i}`);
  assert.throws(() => assertLoginAllowed(email, "ip-3"), (e) => e.code === "ACCOUNT_LOGIN_LOCKED");
  assert.doesNotThrow(() => assertLoginAllowed(email, "owner-ip"), "an address without failures still gets in");
  clearFailedLogins(email); // password reset / change
  assert.doesNotThrow(() => assertLoginAllowed(email, "ip-3"));
});
