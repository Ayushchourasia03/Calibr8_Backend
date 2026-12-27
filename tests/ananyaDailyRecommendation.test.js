import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  createAnanyaRecommendationService,
  filterRecommendationCandidates,
  getIstDate,
  validateAnanyaReply,
  DEFAULT_REASON,
} from "../src/services/ananyaRecommendationService.js";
import { AnanyaAiError } from "../src/services/ananyaAiAdapter.js";
import ananyaRouter from "../src/routers/ananya.router.js";

const config = {
  providerName: "test-provider",
  baseUrl: "https://provider.invalid",
  apiKey: "test-key",
  model: "test-model",
  timeoutMs: 100,
  maxCandidates: 10,
  dailyCallLimit: 20,
  timeZone: "Asia/Kolkata",
};

function problem(id, topicSlug, difficulty, extra = {}) {
  return {
    id,
    problemNumber: Number(id.replace(/\D/g, "")) || 1,
    slug: `problem-${id}`,
    title: `Problem ${id}`,
    difficulty,
    summary: "A short practice problem.",
    isPublished: true,
    dsaTopicId: `topic-${topicSlug}`,
    dsaTopic: { id: `topic-${topicSlug}`, slug: topicSlug, name: topicSlug },
    ...extra,
  };
}

function fakeDatabase({
  userTopics = [],
  problems = [],
  recentSubmissions = [],
  attemptedProblemIds = [],
  callLimitCount = 0,
} = {}) {
  const rows = {
    recommendations: [],
    callLogs: Array.from({ length: callLimitCount }, (_, index) => ({
      id: `preexisting-${index}`,
      istDate: "2026-12-22",
    })),
  };
  let logSequence = 0;
  const db = {
    rows,
    aiRecommendation: {
      findUnique: async ({ where }) => {
        const row = rows.recommendations.find(
          (item) => item.userId === where.userId_istDate.userId && item.istDate === where.userId_istDate.istDate,
        );
        if (!row) return null;
        const selectedProblem = problems.find((item) => item.id === row.problemId);
        return { ...row, problem: selectedProblem };
      },
      deleteMany: async ({ where }) => {
        const before = rows.recommendations.length;
        rows.recommendations = rows.recommendations.filter(
          (row) => !(row.userId === where.userId && row.istDate === where.istDate && row.source === where.source),
        );
        return { count: before - rows.recommendations.length };
      },
      createMany: async ({ data }) => {
        let count = 0;
        for (const item of data) {
          if (rows.recommendations.some((row) => row.userId === item.userId && row.istDate === item.istDate)) continue;
          rows.recommendations.push({ ...item });
          count += 1;
        }
        return { count };
      },
    },
    aiCallLog: {
      count: async ({ where }) => rows.callLogs.filter((item) => item.istDate === where.istDate).length,
      create: async ({ data }) => {
        const row = { ...data, id: `log-${++logSequence}` };
        rows.callLogs.push(row);
        return { id: row.id };
      },
      update: async ({ where, data }) => {
        const row = rows.callLogs.find((item) => item.id === where.id);
        Object.assign(row, data);
        return row;
      },
    },
    submission: {
      findMany: async (args) => {
        if (args.distinct) return attemptedProblemIds.map((problemId) => ({ problemId }));
        return recentSubmissions.slice(0, args.take);
      },
    },
    userTopic: { findMany: async () => userTopics },
    problem: {
      findMany: async ({ where }) =>
        problems.filter(
          (item) => where.dsaTopicId.in.includes(item.dsaTopicId) && item.isPublished,
        ),
    },
    $queryRaw: async () => [],
    $transaction: async (callback) => callback(db),
  };
  return db;
}

function serviceFor(db, aiAdapter, overrides = {}) {
  return createAnanyaRecommendationService({
    db,
    config: { ...config, ...overrides },
    aiAdapter,
    random: () => 0,
  });
}

test("candidate filter excludes attempts, unpublished and off-topic problems and applies rating windows", () => {
  const candidates = filterRecommendationCandidates({
    userTopics: [
      { rating: 1200, topic: { slug: "array", name: "Array" } },
      { rating: 1900, topic: { slug: "linked-list", name: "Linked List" } },
    ],
    attemptedProblemIds: ["attempted"],
    maxCandidates: 10,
    random: () => 0,
    problems: [
      problem("medium", "array", "Medium"),
      problem("easy", "array", "Easy"),
      problem("hard", "array", "Hard"),
      problem("attempted", "array", "Medium"),
      problem("unpublished", "array", "Medium", { isPublished: false }),
      problem("off-topic", "graphs", "Medium"),
      problem("nearest-hard", "linked-list", "Hard"),
      problem("nearest-medium", "linked-list", "Medium"),
    ],
  });

  assert.deepEqual(candidates.map(({ problemId }) => problemId).sort(), ["medium", "nearest-hard"]);
});

test("validator accepts JSON, handles code fences, and rejects ids outside candidates", () => {
  const candidates = [{ id: 12, problemId: "db-id" }];
  assert.equal(validateAnanyaReply('{"problem_id":12,"reason":"  Practice this next. "}', candidates).reason, "Practice this next.");
  assert.equal(validateAnanyaReply('```json\n{"problem_id":12,"reason":""}\n```', candidates).reason, DEFAULT_REASON);
  assert.equal(validateAnanyaReply(JSON.stringify({ problem_id: 12, reason: "x".repeat(220) }), candidates).reason.length, 200);
  assert.throws(() => validateAnanyaReply('{"problem_id":13,"reason":"No"}', candidates));
  assert.throws(() => validateAnanyaReply("not JSON", candidates));
});

test("existing recommendation skips AI; no candidates are neither called nor saved", async () => {
  const userTopics = [{ rating: 800, level: "Easy", topic: { id: "topic-array", slug: "array", name: "Array" } }];
  const problems = [problem("problem1", "array", "Easy")];
  const existingDb = fakeDatabase({ userTopics, problems });
  existingDb.rows.recommendations.push({
    userId: "user-existing",
    istDate: "2026-12-22",
    problemId: "problem1",
    reason: "Already selected.",
    source: "ai",
  });
  let existingCalls = 0;
  const existing = await serviceFor(existingDb, async () => {
    existingCalls += 1;
    return { content: "" };
  }).recommendDailyProblem({ userId: "user-existing", now: new Date("2026-12-22T06:00:00Z") });
  assert.equal(existing.reason, "Already selected.");
  assert.equal(existingCalls, 0);

  const emptyDb = fakeDatabase({ userTopics, problems: [] });
  let emptyCalls = 0;
  const empty = await serviceFor(emptyDb, async () => {
    emptyCalls += 1;
    return { content: "" };
  }).recommendDailyProblem({ userId: "user-empty", now: new Date("2026-12-22T06:00:00Z") });
  assert.equal(empty.status, "no_candidates");
  assert.equal(emptyDb.rows.recommendations.length, 0);
  assert.equal(emptyCalls, 0);
});

test("nothing is recommended or saved unless the AI picks; old fallback rows are replaced", async () => {
  const userTopics = [{ rating: 800, level: "Easy", topic: { id: "topic-array", slug: "array", name: "Array" } }];
  const problems = [problem("problem1", "array", "Easy")];
  const timeoutDb = fakeDatabase({ userTopics, problems });
  let timeoutCalls = 0;
  const timeoutService = serviceFor(timeoutDb, async () => {
    timeoutCalls += 1;
    throw new AnanyaAiError("AI_TIMEOUT", "The AI request timed out.", { retryable: true });
  });
  await assert.rejects(
    timeoutService.recommendDailyProblem({ userId: "user-1", now: new Date("2026-12-22T06:00:00Z") }),
    { code: "AI_UNAVAILABLE", status: 503 },
  );
  assert.equal(timeoutDb.rows.recommendations.length, 0);
  assert.equal(timeoutCalls, 2);
  assert.equal(timeoutDb.rows.callLogs.filter((row) => row.error === "AI_TIMEOUT").length, 2);

  const invalidDb = fakeDatabase({ userTopics, problems });
  const invalidService = serviceFor(invalidDb, async () => ({ content: "not JSON" }));
  await assert.rejects(
    invalidService.recommendDailyProblem({ userId: "user-2", now: new Date("2026-12-22T06:00:00Z") }),
    { code: "AI_UNAVAILABLE" },
  );
  assert.equal(invalidDb.rows.recommendations.length, 0);
  assert.equal(invalidDb.rows.callLogs.length, 2);

  const limitedDb = fakeDatabase({ userTopics, problems, callLimitCount: config.dailyCallLimit });
  let limitedCalls = 0;
  const limitedService = serviceFor(limitedDb, async () => {
    limitedCalls += 1;
    return { content: "" };
  });
  await assert.rejects(
    limitedService.recommendDailyProblem({ userId: "user-3", now: new Date("2026-12-22T06:00:00Z") }),
    { code: "AI_DAILY_LIMIT" },
  );
  assert.equal(limitedCalls, 0);

  const unconfigured = fakeDatabase({ userTopics, problems });
  await assert.rejects(
    serviceFor(unconfigured, async () => assert.fail("must not call"), { apiKey: "" })
      .recommendDailyProblem({ userId: "user-5", now: new Date("2026-12-22T06:00:00Z") }),
    { code: "AI_NOT_CONFIGURED" },
  );
  assert.equal(unconfigured.rows.callLogs.length, 0);

  const oldDb = fakeDatabase({ userTopics, problems });
  oldDb.rows.recommendations.push({
    userId: "user-6", istDate: "2026-12-22", problemId: "problem1", reason: "Random.", source: "fallback",
  });
  const replaced = await serviceFor(oldDb, async () => ({ content: '{"problem_id":1,"reason":"AI pick."}' }))
    .recommendDailyProblem({ userId: "user-6", now: new Date("2026-12-22T06:00:00Z") });
  assert.equal(replaced.source, "ai");
  assert.equal(replaced.reason, "AI pick.");
  assert.equal(oldDb.rows.recommendations.length, 1);
});

test("concurrent requests insert one daily recommendation and return its row", async () => {
  const userTopics = [{ rating: 800, level: "Easy", topic: { id: "topic-array", slug: "array", name: "Array" } }];
  const problems = [problem("problem1", "array", "Easy"), problem("problem2", "array", "Easy")];
  const db = fakeDatabase({ userTopics, problems });
  let calls = 0;
  const service = serviceFor(db, async () => {
    calls += 1;
    return { content: JSON.stringify({ problem_id: calls === 1 ? 1 : 2, reason: `Pick ${calls}.` }) };
  });
  const [first, second] = await Promise.all([
    service.recommendDailyProblem({ userId: "user-4", now: new Date("2026-12-22T06:00:00Z") }),
    service.recommendDailyProblem({ userId: "user-4", now: new Date("2026-12-22T06:00:00Z") }),
  ]);
  assert.equal(db.rows.recommendations.length, 1);
  assert.deepEqual(first, second);
});

test("IST day changes at local midnight", () => {
  assert.equal(getIstDate(new Date("2026-12-22T18:29:00Z"), "Asia/Kolkata"), "2026-12-22");
  assert.equal(getIstDate(new Date("2026-12-22T18:31:00Z"), "Asia/Kolkata"), "2026-12-23");
});

test("recommendation endpoint returns 401 without a session", async () => {
  const app = express();
  app.use("/api/ananya", ananyaRouter);
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/ananya/daily-recommendation`, {
      method: "POST",
    });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error, "UNAUTHORIZED");
    assert.equal(typeof body.message, "string");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
