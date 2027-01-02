// Company marks and the company filter of the problem list, and the theme that
// is put on with one read and one write. No database: its answers are replaced.
import test from "node:test";
import assert from "node:assert/strict";
import prisma from "../src/config/db.js";
import { getAllProblems } from "../src/controllers/problem.controller.js";
import { getProblemCompanies } from "../src/controllers/company.controller.js";
import { applyTheme } from "../src/controllers/theme.controller.js";

const stub = (model, name, fn) => Object.defineProperty(prisma[model], name, { value: fn, configurable: true });
const problem = (n, slug, topic = "Array", difficulty = "Easy") => ({
  id: `p${n}`, problemNumber: n, slug, title: slug, difficulty, points: 10, tags: [topic], dsaTopic: { name: topic, slug: topic.toLowerCase() },
});
const COMPANY = {
  google: { slug: "google", name: "Google", questionCount: 2000 },
  tcs: { slug: "tcs", name: "TCS", questionCount: 280 },
  tiny: { slug: "tiny", name: "Tiny", questionCount: 2 },
};
const link = (questionSlug, company, frequency) => ({ questionSlug, frequency, company: COMPANY[company] });
const LINKS = [
  link("two-sum", "google", 60), link("two-sum", "tcs", 90), link("two-sum", "tiny", 100),
  link("3sum", "google", 80),
  link("search-insert-position", "google", 70),
];
stub("problem", "findMany", async () => [
  problem(1, "two-sum"), problem(2, "3sum", "Array", "Medium"),
  problem(3, "ceiling-element-in-sorted-array"), // a variant of search-insert-position
  problem(4, "row-sums-of-a-2d-matrix"), // nobody reported it
]);
stub("submission", "groupBy", async () => []);
stub("companyQuestion", "findMany", async ({ where }) =>
  LINKS.filter((l) => (where.questionSlug.in ? where.questionSlug.in.includes(l.questionSlug) : where.questionSlug === l.questionSlug)));

async function call(handler, req) {
  let out;
  const res = { status: () => res, json: (body) => { out = body; } };
  await handler({ query: {}, params: {}, body: {}, ...req }, res, (err) => { throw err; });
  return out;
}
const slugs = (r) => r.data.map((p) => p.slug);

test("every row says where it is asked most, and a tiny sample does not win", async () => {
  const { data } = await call(getAllProblems);
  assert.deepEqual(data[0].companies.map((c) => c.slug), ["tcs", "google", "tiny"]);
  assert.deepEqual([data[0].companyCount, data[0].companyMatch], [3, "same"]);
  assert.equal(data[2].companyMatch, "variant");
  assert.deepEqual([data[3].companies, data[3].companyCount, data[3].companyMatch], [[], 0, null]);
});

test("a company lists only its own questions, most asked first, with pages and other filters", async () => {
  const all = await call(getAllProblems, { query: { company: "Google" } });
  assert.deepEqual(slugs(all), ["3sum", "ceiling-element-in-sorted-array", "two-sum"]);
  assert.deepEqual(all.data.map((p) => p.companyFrequency), [80, 70, 60]);
  assert.deepEqual(all.company, { slug: "google", name: "Google", problemCount: 3, topics: { Array: 3 } });
  const page = await call(getAllProblems, { query: { company: "google", page: "2", limit: "2" } });
  assert.deepEqual([slugs(page), page.total, page.totalPages], [["two-sum"], 3, 2]);
  assert.deepEqual(slugs(await call(getAllProblems, { query: { company: "google", difficulty: "medium" } })), ["3sum"]);
  assert.deepEqual(slugs(await call(getAllProblems, { query: { company: "unknown" } })), []);
  assert.equal((await call(getAllProblems, { query: { company: "unknown" } })).company, null);
  await assert.rejects(call(getAllProblems, { query: { company: "a b'" } }), { code: "INVALID_PARAMETER" });
});

test("a problem nobody reported names similar questions, never a company that asked it", async () => {
  const asked = await call(getProblemCompanies, { params: { slug: "two-sum" } });
  assert.deepEqual([asked.match, asked.top[0].slug, asked.related], ["same", "tcs", null]);
  const none = await call(getProblemCompanies, { params: { slug: "row-sums-of-a-2d-matrix" } });
  assert.deepEqual([none.count, none.match, none.top], [0, null, []]);
  assert.deepEqual([none.related.topic, none.related.difficulty, none.related.companies[0].slug], ["Array", "Easy", "tcs"]);
});

test("putting a theme on takes one read and one write, and still needs the theme to be owned", async () => {
  const calls = [];
  const theme = { id: "t1", slug: "orbit", name: "Orbit", isDefault: false, purchases: [{ id: "x" }] };
  stub("theme", "findUnique", async (q) => { calls.push("theme"); assert.equal(q.include.purchases.where.userId, "u1"); return theme; });
  stub("theme", "upsert", async () => theme);
  stub("theme", "createMany", async () => ({ count: 0 }));
  stub("theme", "findMany", async () => []);
  stub("user", "update", async (q) => { calls.push(q.data.activeThemeId); return { id: "u1" }; });
  const ok = await call(applyTheme, { user: { id: "u1" }, body: { slug: "orbit" } });
  assert.deepEqual([ok.activeTheme, calls], ["orbit", ["theme", "t1"]]);
  theme.purchases = [];
  await assert.rejects(call(applyTheme, { user: { id: "u1" }, body: { slug: "orbit" } }), { code: "FORBIDDEN" });
});
