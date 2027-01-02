// No database and no real AI: a fake Prisma, and a local server that speaks the
// OpenAI-compatible protocol so the real adapter is used.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createCodeReviewService, readReply } from "../src/services/codeReviewService.js";

const EXPLANATION = "I keep a window of the last k readings and move it one step at a time.\n\nEach reading enters and leaves once, so it is O(n) time and O(1) space.";
const requests = [];
let answer;
const provider = createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d)).on("end", () => {
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    const { status = 200, content } = answer(requests.length);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
}).listen(0);
after(() => provider.close());

const config = { providerName: "fake", baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: "k", model: "m", timeoutMs: 1000, dailyCallLimit: 100, timeZone: "Asia/Kolkata" };
const reply = ({ parts = [20, 20, 15, 20], ai = 10, matches = true } = {}) => JSON.stringify({
  approach: { idea: parts[0], steps: parts[1], edge_cases: parts[2], complexity: parts[3], matches_code: matches, feedback: "Good.", missing: ["Empty list"] },
  ai: { score: ai, reasons: ["Plain names"] },
});

function setup({ submission = {}, table = true, calls = [] } = {}) {
  requests.length = 0;
  const reviews = new Map();
  const logs = [...calls];
  const missing = () => { throw Object.assign(new Error("no table"), { code: "P2021" }); };
  const db = {
    submission: { findUnique: async ({ where }) => (where.id === "s1" ? { id: "s1", userId: "u1", language: "python", code: "print(1)", status: "ACCEPTED", mode: "strict", problem: { title: "Calm Window", description: "Find it." }, ...submission } : null) },
    submissionReview: {
      findUnique: async ({ where }) => (table ? reviews.get(where.submissionId) ?? null : missing()),
      upsert: async ({ where, update }) => (table ? (reviews.set(where.submissionId, update), where) : missing()),
    },
    aiCallLog: {
      count: async ({ where }) => logs.filter((l) => (!where.userId || l.userId === where.userId) && (!where.provider || l.provider?.endsWith(where.provider.endsWith))).length,
      create: async ({ data }) => (logs.push({ ...data, id: `l${logs.length}` }), { id: logs.at(-1).id }),
      update: async ({ where, data }) => Object.assign(logs.find((l) => l.id === where.id), data),
    },
    $queryRaw: async () => [],
    $transaction: async (fn) => fn(db),
  };
  return { logs, service: createCodeReviewService({ db, config }) };
}
const ask = (service, over = {}) => service.review({ userId: "u1", submissionId: "s1", explanation: EXPLANATION, ...over });
const code = (c) => (err) => err.code === c;

test("a strict review scores the approach and the code, and is kept", async () => {
  answer = () => ({ content: `Here you go:\n\`\`\`json\n${reply()}\n\`\`\`` });
  const { service, logs } = setup();
  assert.equal(await service.get({ userId: "u1", submissionId: "s1" }), null);
  const review = await ask(service);
  assert.equal(review.approach.score, 75);
  assert.deepEqual(review.ai, { score: 10, level: "own", reasons: ["Plain names"] });
  assert.equal(review.verified, true);
  assert.equal(review.explanation, EXPLANATION, "paragraphs are kept");
  assert.deepEqual(await service.get({ userId: "u1", submissionId: "s1" }), review);
  await ask(service);
  assert.equal(requests.length, 1, "a strict submission is reviewed once");
  assert.equal(requests[0].url, "/v1/chat/completions");
  assert.equal(requests[0].auth, "Bearer k");
  assert.equal(logs[0].ok, true);
  assert.doesNotMatch(JSON.stringify(requests[0].body), /u1/, "no account data is sent");
});

test("likely AI code holds the verified mark until it is explained well; the first AI score stays", async () => {
  const { service } = setup();
  answer = (n) => ({ content: n === 1 ? reply({ ai: 88, parts: [5, 5, 0, 5] }) : reply({ ai: 2 }) });
  const first = await ask(service);
  assert.deepEqual([first.held, first.verified, first.triesLeft, first.ai.level], [true, false, 2, "likely"]);
  const second = await ask(service);
  assert.deepEqual([second.held, second.verified, second.ai.score], [false, true, 88]);
});

test("three weak answers use up the tries", async () => {
  const { service } = setup();
  answer = () => ({ content: reply({ ai: 95, parts: [5, 5, 5, 5] }) });
  for (const left of [2, 1, 0]) assert.equal((await ask(service)).triesLeft, left);
  await ask(service);
  assert.equal(requests.length, 3);
});

test("relaxed: no AI-code score, and it can be reviewed again", async () => {
  const { service } = setup({ submission: { mode: "relaxed" } });
  answer = () => ({ content: reply({ ai: 99 }) });
  const review = await ask(service);
  assert.deepEqual([review.ai, review.held, review.verified], [null, false, false]);
  await ask(service);
  assert.equal(requests.length, 2);
});

test("works without the table, and two requests at once make one call", async () => {
  const { service } = setup({ table: false });
  answer = () => ({ content: reply() });
  const [a, b] = await Promise.all([ask(service), new Promise((r) => setTimeout(r, 5)).then(() => ask(service))]);
  assert.deepEqual(a, b);
  assert.equal(requests.length, 1);
  assert.equal((await service.get({ userId: "u1", submissionId: "s1" })).status, "done");
});

test("bad answers are retried once, then reported", async () => {
  let { service, logs } = setup();
  answer = (n) => ({ content: n === 1 ? "I cannot do that" : reply() });
  assert.equal((await ask(service)).status, "done");
  assert.deepEqual(logs.map((l) => [l.ok, l.error]), [[false, "AI_INVALID_OUTPUT"], [true, null]]);
  ({ service } = setup());
  answer = () => ({ status: 500, content: "" });
  await assert.rejects(ask(service), code("AI_UNAVAILABLE"));
  assert.equal(requests.length, 2);
  ({ service } = setup());
  answer = () => ({ status: 401, content: "" });
  await assert.rejects(ask(service), code("AI_UNAVAILABLE"));
  assert.equal(requests.length, 1, "a rejected key is not tried again");
});

test("refuses what it should", async () => {
  answer = () => ({ content: reply() });
  await assert.rejects(ask(setup().service, { userId: "someone-else" }), code("SUBMISSION_NOT_FOUND"));
  await assert.rejects(setup().service.get({ userId: "someone-else", submissionId: "s1" }), code("SUBMISSION_NOT_FOUND"));
  await assert.rejects(ask(setup().service, { explanation: "Too short" }), code("APPROACH_TOO_SHORT"));
  await assert.rejects(ask(setup().service, { explanation: undefined }), code("VALIDATION_ERROR"));
  await assert.rejects(ask(setup().service, { explanation: "a ".repeat(3000) }), code("VALIDATION_ERROR"));
  await assert.rejects(ask(setup({ submission: { status: "PROCESSING" } }).service), code("SUBMISSION_NOT_JUDGED"));
  await assert.rejects(ask(setup({ calls: Array(20).fill({ userId: "u1", provider: "fake (review)" }) }).service), code("REVIEW_DAILY_LIMIT"));
  assert.equal((await ask(setup({ calls: Array(20).fill({ userId: "u1", provider: "fake" }) }).service)).status, "done", "daily picks do not use up reviews");
  requests.length = 0;
  await assert.rejects(ask(setup({ calls: Array(80).fill({ userId: "x" }) }).service), code("AI_DAILY_LIMIT"));
  const off = createCodeReviewService({ db: { submission: { findUnique: async () => ({ id: "s1", userId: "u1", status: "ACCEPTED", mode: "strict", problem: {} }) }, submissionReview: { findUnique: async () => null } }, config: { ...config, apiKey: "" } });
  await assert.rejects(ask(off), code("AI_NOT_CONFIGURED"));
  assert.equal(requests.length, 0);
});

test("numbers are bounded and a mismatch caps the score", () => {
  const r = readReply(reply({ parts: [999, -5, 12.4, 25], ai: 400 }), { strict: true });
  assert.deepEqual([r.approach.parts.idea, r.approach.parts.steps, r.approach.parts.edgeCases, r.ai.score], [25, 0, 12, 100]);
  assert.equal(readReply(reply({ matches: false }), { strict: false }).approach.score, 40);
  for (const broken of ["", "{}", '{"approach":{"idea":"25"}}', "null"]) assert.throws(() => readReply(broken, { strict: false }), code("AI_INVALID_OUTPUT"));
});
