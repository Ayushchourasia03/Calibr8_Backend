import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import prisma from '../src/config/db.js';
import { defaultPointsFor } from '../src/utils/problemPoints.js';
import { requireDestructiveConfirmation } from './lib/dbGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const problemsDir = path.resolve(__dirname, '../problems/problems');
const CHUNK_SIZE = 1000;
const LANGUAGES = ['cpp', 'c', 'java', 'python', 'javascript'];
const DIFFICULTIES = new Set(['Easy', 'Medium', 'Hard']);
const dryRun = process.argv.includes('--dry-run');

function stringifyValue(value) {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value);
}

function mapProblem(data, file) {
  const slug = data.slug || path.basename(file, '.json');
  const timeLimit = data.timeLimit ?? data.time_limit ?? 1000;
  const memoryLimit = data.memoryLimit ?? data.memory_limit ?? 256;
  const tags =
    Array.isArray(data.tags) && data.tags.length > 0
      ? data.tags.map(String)
      : data.topic
        ? [String(data.topic)]
        : [];
  const examples = (data.examples || []).map((example, index) => ({
    order: example.order ?? index,
    input: String(example.input ?? ''),
    output: String(example.output ?? ''),
    explanation:
      example.explanation != null && String(example.explanation).trim() !== ''
        ? String(example.explanation)
        : null,
  }));
  const testcases = (data.testcases || []).map((testcase, index) => {
    const input =
      testcase.input ??
      testcase.stdinSmall ??
      testcase.stdin ??
      testcase.stdin_small ??
      '';
    const output =
      testcase.output ??
      testcase.expectedSmall ??
      testcase.expected ??
      testcase.expected_small ??
      '';
    const stdinSmall = stringifyValue(input);
    return {
      testIndex: testcase.testIndex ?? testcase.index ?? index,
      isVisible: testcase.isVisible ?? testcase.visible ?? true,
      stdinSmall,
      expectedSmall: stringifyValue(output),
      sizeBytes: Buffer.byteLength(stdinSmall, 'utf8'),
      r2Key: testcase.r2Key || null,
    };
  });
  const templates = Object.entries(data.templates || {}).map(([language, code]) => ({
    language,
    code: stringifyValue(code),
  }));

  return {
    slug,
    title: data.title || slug,
    description: data.description || data.title || 'No description',
    difficulty: data.difficulty || 'Easy',
    points: data.points ?? defaultPointsFor(data.difficulty),
    timeLimit,
    memoryLimit,
    tags,
    examples,
    testcases,
    templates,
  };
}

function validateProblem(problem, file) {
  const errors = [];
  const baseSlug = path.basename(file, '.json');

  if (!problem.slug || problem.slug !== baseSlug) errors.push('filename and slug must match');
  if (!problem.title || !problem.description) errors.push('title and description are required');
  if (!DIFFICULTIES.has(problem.difficulty)) errors.push('difficulty must be Easy, Medium, or Hard');
  if (!Number.isInteger(problem.points)) errors.push('points must be an integer');
  if (!Number.isInteger(problem.timeLimit) || problem.timeLimit < 100) {
    errors.push('timeLimit must be an integer of at least 100 milliseconds');
  }
  if (!Number.isInteger(problem.memoryLimit) || problem.memoryLimit < 1) {
    errors.push('memoryLimit must be a positive integer');
  }
  if (problem.tags.length === 0) errors.push('at least one tag is required');
  if (problem.examples.length !== 3) errors.push('exactly 3 examples are required');
  if (problem.testcases.length !== 30) errors.push('exactly 30 test cases are required');
  if (LANGUAGES.some((language) => !problem.templates.some((template) => template.language === language))) {
    errors.push('templates for cpp, c, java, python, and javascript are required');
  }

  const exampleOrders = problem.examples.map((example) => example.order);
  if (exampleOrders.some((order) => !Number.isInteger(order)) || new Set(exampleOrders).size !== exampleOrders.length) {
    errors.push('example orders must be unique integers');
  }
  const testIndexes = problem.testcases.map((testcase) => testcase.testIndex);
  if (
    testIndexes.some((index) => !Number.isInteger(index)) ||
    new Set(testIndexes).size !== testIndexes.length
  ) {
    errors.push('test indexes must be unique integers');
  }
  if (problem.testcases.some((testcase) => typeof testcase.isVisible !== 'boolean')) {
    errors.push('test case visibility values must be booleans');
  }

  if (errors.length > 0) {
    throw new Error(`${file}: ${errors.join('; ')}`);
  }
}

function readProblems() {
  const files = fs.readdirSync(problemsDir).filter((file) => file.endsWith('.json')).sort();
  if (files.length === 0) {
    throw new Error(`No problem JSON files found in ${problemsDir}`);
  }

  const seenSlugs = new Set();
  return files.map((file) => {
    const fullPath = path.join(problemsDir, file);
    const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`${file}: expected a JSON object`);
    }

    const problem = mapProblem(data, file);
    validateProblem(problem, file);
    if (seenSlugs.has(problem.slug)) {
      throw new Error(`${file}: duplicate problem slug "${problem.slug}"`);
    }
    seenSlugs.add(problem.slug);
    return problem;
  });
}

function sortedBy(items, key) {
  return [...items].sort((a, b) => String(a[key]).localeCompare(String(b[key])));
}

function verifyProblem(actual, expected) {
  const scalarFields = [
    'slug',
    'title',
    'description',
    'difficulty',
    'points',
    'timeLimit',
    'memoryLimit',
    'tags',
  ];
  for (const field of scalarFields) {
    if (JSON.stringify(actual[field]) !== JSON.stringify(expected[field])) {
      throw new Error(`${expected.slug}: persisted ${field} does not match the source file`);
    }
  }

  const actualExamples = sortedBy(
    actual.examples.map(({ order, input, output, explanation }) => ({
      order,
      input,
      output,
      explanation,
    })),
    'order',
  );
  const expectedExamples = sortedBy(expected.examples, 'order');
  if (JSON.stringify(actualExamples) !== JSON.stringify(expectedExamples)) {
    throw new Error(`${expected.slug}: persisted examples do not match the source file`);
  }

  const actualTestcases = sortedBy(
    actual.testcases.map(
      ({ testIndex, isVisible, stdinSmall, expectedSmall, sizeBytes, r2Key }) => ({
        testIndex,
        isVisible,
        stdinSmall,
        expectedSmall,
        sizeBytes,
        r2Key,
      }),
    ),
    'testIndex',
  );
  const expectedTestcases = sortedBy(expected.testcases, 'testIndex');
  if (JSON.stringify(actualTestcases) !== JSON.stringify(expectedTestcases)) {
    throw new Error(`${expected.slug}: persisted test cases do not match the source file`);
  }

  const actualTemplates = sortedBy(
    actual.templates.map(({ language, code }) => ({ language, code })),
    'language',
  );
  const expectedTemplates = sortedBy(expected.templates, 'language');
  if (JSON.stringify(actualTemplates) !== JSON.stringify(expectedTemplates)) {
    throw new Error(`${expected.slug}: persisted templates do not match the source file`);
  }
}

async function insertChunks(tx, model, records) {
  for (let index = 0; index < records.length; index += CHUNK_SIZE) {
    await tx[model].createMany({ data: records.slice(index, index + CHUNK_SIZE) });
  }
}

async function replaceAllProblems(problems) {
  const expectedCounts = {
    problems: problems.length,
    examples: problems.reduce((sum, problem) => sum + problem.examples.length, 0),
    testcases: problems.reduce((sum, problem) => sum + problem.testcases.length, 0),
    templates: problems.reduce((sum, problem) => sum + problem.templates.length, 0),
  };

  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(
        'TRUNCATE TABLE "problems", "examples", "testcases", "code_templates", "submissions" RESTART IDENTITY CASCADE',
      );

      for (const problem of problems) {
        const { examples, testcases, templates, ...fields } = problem;
        const created = await tx.problem.create({
          data: {
            ...fields,
            examples: { create: examples },
            testcases: { create: testcases },
            templates: { create: templates },
          },
          include: { examples: true, testcases: true, templates: true },
        });
        verifyProblem(created, problem);
      }

      const actualCounts = {
        problems: await tx.problem.count(),
        examples: await tx.example.count(),
        testcases: await tx.testcase.count(),
        templates: await tx.codeTemplate.count(),
      };
      if (JSON.stringify(actualCounts) !== JSON.stringify(expectedCounts)) {
        throw new Error(
          `Inserted row counts differ from source: expected ${JSON.stringify(expectedCounts)}, got ${JSON.stringify(actualCounts)}`,
        );
      }
    },
    { timeout: 600_000, maxWait: 30_000 },
  );

  return expectedCounts;
}

async function main() {
  const problems = readProblems();
  const expectedCounts = {
    problems: problems.length,
    examples: problems.reduce((sum, problem) => sum + problem.examples.length, 0),
    testcases: problems.reduce((sum, problem) => sum + problem.testcases.length, 0),
    templates: problems.reduce((sum, problem) => sum + problem.templates.length, 0),
  };
  console.log(`Source: ${problemsDir}`);
  console.log(`Validated ${expectedCounts.problems} problems, ${expectedCounts.examples} examples, ${expectedCounts.testcases} test cases, and ${expectedCounts.templates} templates.`);

  if (dryRun) {
    console.log('Dry run complete; the database was not changed.');
    return;
  }

  requireDestructiveConfirmation(
    'replace every problem from problems/problems/*.json; this also deletes submissions, solve progress, daily problems and completions through CASCADE',
  );
  const inserted = await replaceAllProblems(problems);
  console.log(
    `Database now matches the source: ${inserted.problems} problems, ${inserted.examples} examples, ${inserted.testcases} test cases, and ${inserted.templates} templates.`,
  );
}

main()
  .catch((error) => {
    console.error('Problem reset/import failed; the transaction was rolled back if it had started.');
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
