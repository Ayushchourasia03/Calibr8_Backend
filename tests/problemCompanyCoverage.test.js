import "dotenv/config";
import assert from "node:assert/strict";
import { test } from "node:test";
import app from "../src/app.js";
import { companySlugFor } from "../src/data/companySlugAliases.js";
import prisma from "../src/config/db.js";

function normalizeLabel(value) {
  return String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokenDice(a, b) {
  const left = new Set(normalizeLabel(a).split(" ").filter(Boolean));
  const right = new Set(normalizeLabel(b).split(" ").filter(Boolean));
  if (!left.size || !right.size) return 0;
  const overlap = [...left].filter((token) => right.has(token)).length;
  return (2 * overlap) / (left.size + right.size);
}

function bigrams(value) {
  const normalized = normalizeLabel(value).replace(/\s/g, "");
  const result = new Set();
  for (let index = 0; index < normalized.length - 1; index++) {
    result.add(normalized.slice(index, index + 2));
  }
  return result;
}

function bigramDice(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.size || !right.size) return 0;
  const overlap = [...left].filter((gram) => right.has(gram)).length;
  return (2 * overlap) / (left.size + right.size);
}

function similarity(a, b) {
  return Math.max(tokenDice(a, b), bigramDice(a, b));
}

function possibleMatches(problem, questions) {
  return questions
    .map((question) => ({
      questionSlug: question.slug,
      questionTitle: question.title,
      score: Math.max(
        similarity(problem.title, question.title),
        similarity(problem.slug, question.slug),
      ),
      companies: [...new Set(question.companies.map((link) => link.company.name))].slice(0, 5),
    }))
    .filter((candidate) => candidate.score >= 0.72)
    .sort((a, b) => b.score - a.score || a.questionSlug.localeCompare(b.questionSlug))
    .slice(0, 3)
    .map((candidate) => ({ ...candidate, score: Number(candidate.score.toFixed(3)) }));
}

function companiesInDisplayOrder(question) {
  return question.companies
    .slice()
    .sort(
      (a, b) =>
        b.company.questionCount - a.company.questionCount ||
        (b.frequency ?? -1) - (a.frequency ?? -1) ||
        a.company.name.localeCompare(b.company.name),
    )
    .map(({ company, frequency }) => ({
      slug: company.slug,
      name: company.name,
      frequency,
    }));
}

test("problem-company API displays the linked company names and flags likely slug variants", async () => {
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });

    const [problems, questions] = await Promise.all([
      prisma.problem.findMany({
        select: { slug: true, title: true },
        orderBy: { problemNumber: "asc" },
      }),
      prisma.interviewQuestion.findMany({
        select: {
          slug: true,
          title: true,
          companies: {
            select: {
              frequency: true,
              company: { select: { slug: true, name: true, questionCount: true } },
            },
          },
        },
      }),
    ]);

    assert.ok(problems.length > 0, "The database should contain hosted problems");
    assert.ok(questions.length > 0, "The company interview-question table should be populated");

    const questionBySlug = new Map(questions.map((question) => [question.slug, question]));
    const questionsWithCompanies = questions.filter((question) => question.companies.length > 0);
    const auditRows = problems.map((problem) => {
      const questionSlug = companySlugFor(problem.slug);
      const question = questionSlug ? questionBySlug.get(questionSlug) : null;
      const companies = question ? companiesInDisplayOrder(question) : [];
      const suggestions =
        companies.length > 0 || questionSlug === null
          ? []
          : possibleMatches(problem, questionsWithCompanies);

      return {
        problemSlug: problem.slug,
        title: problem.title,
        questionSlug,
        status: companies.length
          ? "companies-shown"
          : questionSlug === null
            ? "explicitly-unmapped"
            : "no-company-link",
        companies,
        suggestions,
      };
    });

    const baseUrl = `http://127.0.0.1:${server.address().port}/api/problems`;
    const linkedProblems = auditRows.filter((row) => row.companies.length > 0);
    const concurrency = 8;
    for (let index = 0; index < linkedProblems.length; index += concurrency) {
      await Promise.all(
        linkedProblems.slice(index, index + concurrency).map(async (row) => {
          const response = await fetch(`${baseUrl}/${encodeURIComponent(row.problemSlug)}/companies`);
          assert.equal(response.status, 200, `${row.problemSlug}: company endpoint should return 200`);
          const body = await response.json();
          assert.equal(body.success, true, `${row.problemSlug}: endpoint should report success`);
          assert.equal(body.problemSlug, row.problemSlug);
          assert.deepEqual(
            body.companies,
            row.companies,
            `${row.problemSlug}: displayed company names should match company_questions`,
          );
        }),
      );
    }

    const noCompanySample = auditRows.find((row) => row.companies.length === 0);
    if (noCompanySample) {
      const response = await fetch(
        `${baseUrl}/${encodeURIComponent(noCompanySample.problemSlug)}/companies`,
      );
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.count, 0, `${noCompanySample.problemSlug}: no link should return no companies`);
      assert.deepEqual(body.companies, []);
    }

    const noCompanyData = auditRows.filter((row) => row.status !== "companies-shown");
    const reviewCandidates = noCompanyData
      .filter((row) => row.suggestions.length > 0)
      .map(({ problemSlug, title, suggestions }) => ({ problemSlug, title, suggestions }));

    console.log(
      JSON.stringify(
        {
          totalProblems: problems.length,
          showingCompanyNames: linkedProblems.length,
          noCompanyLinkOrExplicitlyUnmapped: noCompanyData.length,
          likelyNamingVariantsForReview: reviewCandidates.length,
          reviewCandidates,
          allProblemResults:
            process.env.COMPANY_COVERAGE_VERBOSE === "1" || process.argv.includes("--verbose")
              ? auditRows
              : undefined,
        },
        null,
        2,
      ),
    );
    console.log(
      "Fuzzy candidates are suggestions only. Confirm the problem content before adding an alias to companySlugAliases.js.",
    );
    console.log("Use `npm run test:problem-company-coverage -- --verbose` to print every problem and its company names.");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await prisma.$disconnect();
  }
});
