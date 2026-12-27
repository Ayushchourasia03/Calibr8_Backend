import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import prisma from '../src/config/db.js';
import { defaultPointsFor } from '../src/utils/problemPoints.js';
import { requireDestructiveConfirmation } from './lib/dbGuard.js';

if (process.argv.includes('--update') || process.argv.includes('--force')) {
  requireDestructiveConfirmation('replace the examples, testcases and templates of every problem in problems/');
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DSA_TOPIC_CATALOG = [
  { slug: 'array', name: 'Array', order: 1 },
  { slug: 'string', name: 'String', order: 2 },
  { slug: 'recursion', name: 'Recursion', order: 3 },
  { slug: 'graph', name: 'Graph', order: 4 },
  { slug: 'sliding-window', name: 'Sliding Window', order: 5 },
  { slug: 'dynamic-programming', name: 'Dynamic Programming', order: 6 },
  { slug: 'linked-list', name: 'Linked List', order: 7 },
  { slug: 'stack', name: 'Stack', order: 8 },
  { slug: 'tree', name: 'Tree', order: 9 },
];

const TOPIC_BY_TAG = [
  ['array', ['array', 'arrays']],
  ['string', ['string', 'strings']],
  ['recursion', ['recursion']],
  ['graph', ['graph', 'graphs', 'bfs', 'dfs']],
  ['sliding-window', ['sliding window', 'sliding-window', 'two pointers']],
  ['dynamic-programming', ['dynamic programming', 'dynamic-programming', 'dp']],
  ['linked-list', ['linked list', 'linked-list']],
  ['stack', ['stack', 'stack and queue', 'stack-queue']],
  ['tree', ['tree', 'trees', 'binary tree']],
];

function resolveDsaTopicSlug(topic, tags, slug) {
  const normalizedSlug = String(slug || '').toLowerCase();
  if (
    normalizedSlug.includes('factorial') ||
    normalizedSlug.includes('fibonacci') ||
    normalizedSlug.includes('climbing-stairs') ||
    normalizedSlug.includes('power-of-two') ||
    normalizedSlug.includes('recursion') ||
    normalizedSlug.includes('permutation')
  ) {
    return 'recursion';
  }

  const values = [topic, ...tags].filter(Boolean).map((value) => String(value).trim().toLowerCase());
  for (const value of values) {
    for (const [slug, aliases] of TOPIC_BY_TAG) {
      if (aliases.some((alias) => value === alias)) return slug;
    }
  }
  for (const value of values) {
    for (const [slug, aliases] of TOPIC_BY_TAG) {
      if (aliases.some((alias) => value.includes(alias))) return slug;
    }
  }
  return null;
}

async function seedProblems() {
  const problemsDir = path.resolve(__dirname, '../problems/problems');
  const forceUpdate = process.argv.includes('--update') || process.argv.includes('--force');

  if (!fs.existsSync(problemsDir)) {
    console.error(`❌ Problems directory not found at: ${problemsDir}`);
    process.exit(1);
  }

  for (const topic of DSA_TOPIC_CATALOG) {
    await prisma.dsaTopic.upsert({
      where: { slug: topic.slug },
      update: { name: topic.name, order: topic.order },
      create: topic,
    });
  }

  const files = fs.readdirSync(problemsDir).filter((f) => f.endsWith('.json')).sort();
  console.log(`📂 Found ${files.length} problem JSON files to seed into database\n`);

  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const file of files) {
    try {
      const fullPath = path.join(problemsDir, file);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const data = JSON.parse(raw);
      const slug = data.slug || path.basename(file, '.json').toLowerCase();

      const timeLimit = data.timeLimit || data.time_limit || 1000;
      const memoryLimit = data.memoryLimit || data.memory_limit || 256;
      const tags =
        Array.isArray(data.tags) && data.tags.length > 0
          ? data.tags.map(String)
          : data.topic
            ? [String(data.topic)]
            : [];

      const examples = (data.examples || []).map((ex, idx) => ({
        order: ex.order ?? idx,
        input: String(ex.input ?? ''),
        output: String(ex.output ?? ''),
        explanation:
          ex.explanation != null && String(ex.explanation).trim() !== ''
            ? String(ex.explanation)
            : null,
      }));

      const testcases = (data.testcases || []).map((tc, idx) => {
        const input = tc.input ?? tc.stdinSmall ?? tc.stdin ?? '';
        const output = tc.output ?? tc.expectedSmall ?? tc.expected ?? '';
        const inputStr = typeof input === 'object' ? JSON.stringify(input) : String(input);
        const outputStr = typeof output === 'object' ? JSON.stringify(output) : String(output);
        return {
          testIndex: tc.testIndex ?? tc.index ?? idx,
          isVisible: tc.isVisible ?? tc.visible ?? true,
          stdinSmall: inputStr,
          expectedSmall: outputStr,
          sizeBytes: Buffer.byteLength(inputStr, 'utf8'),
          r2Key: tc.r2Key || null,
        };
      });

      const templates = Object.entries(data.templates || {}).map(([lang, code]) => ({
        language: lang,
        code: typeof code === 'object' && code !== null ? JSON.stringify(code) : String(code),
      }));

      const dsaTopicSlug = resolveDsaTopicSlug(data.topic, tags, slug);
      const dsaTopic = dsaTopicSlug
        ? await prisma.dsaTopic.findUnique({ where: { slug: dsaTopicSlug }, select: { id: true } })
        : null;

      const existing = await prisma.problem.findUnique({
        where: { slug },
        include: { _count: { select: { examples: true, testcases: true, templates: true } } },
      });

      if (existing) {
        if (forceUpdate) {
          const synced = await prisma.problem.update({
            where: { id: existing.id },
            data: {
              title: data.title || slug,
              description: data.description || data.title || 'No description',
              difficulty: data.difficulty || 'Easy',
              ...(Number.isInteger(data.points) && { points: data.points }),
              timeLimit,
              memoryLimit,
              tags,
              ...(dsaTopic && { dsaTopicId: dsaTopic.id }),
              examples: { deleteMany: {}, create: examples },
              testcases: { deleteMany: {}, create: testcases },
              templates: { deleteMany: {}, create: templates },
            },
            include: { _count: { select: { examples: true, testcases: true, templates: true } } },
          });
          console.log(
            `🔄 Updated #${synced.problemNumber} ${synced.slug} (${synced._count.examples} examples, ${synced._count.testcases} TCs, ${synced._count.templates} templates)`,
          );
          updated++;
        } else if (existing._count.examples === 0 && examples.length > 0) {
          await prisma.example.createMany({
            data: examples.map((ex) => ({
              problemId: existing.id,
              ...ex,
            })),
          });
          if (dsaTopic?.id && !existing.dsaTopicId) {
            await prisma.problem.update({
              where: { id: existing.id },
              data: { dsaTopicId: dsaTopic.id },
            });
          }
          console.log(
            `🔄 Backfilled ${examples.length} examples for #${existing.problemNumber} ${existing.slug}`,
          );
          updated++;
        } else {
          if (dsaTopic?.id && !existing.dsaTopicId) {
            await prisma.problem.update({
              where: { id: existing.id },
              data: { dsaTopicId: dsaTopic.id },
            });
          }
          console.log(`⏭️  SKIP ${slug} - already exists in database`);
          skipped++;
        }
        continue;
      }

      const created = await prisma.problem.create({
        data: {
          slug,
          title: data.title || slug,
          description: data.description || data.title || 'No description',
          difficulty: data.difficulty || 'Easy',
          points: data.points ?? defaultPointsFor(data.difficulty),
          timeLimit,
          memoryLimit,
          tags,
          dsaTopicId: dsaTopic?.id ?? null,
          examples: { create: examples },
          testcases: { create: testcases },
          templates: { create: templates },
        },
        include: {
          _count: { select: { examples: true, testcases: true, templates: true } },
        },
      });

      console.log(
        `✅ Created #${created.problemNumber} ${created.slug} (${created._count.examples} examples, ${created._count.testcases} TCs, ${created._count.templates} templates)`,
      );
      added++;
    } catch (err) {
      console.error(`❌ Failed to process ${file}:`, err.message);
    }
  }

  console.log(
    `\n🎉 Problem Seeding Finished — Added: ${added}, Updated: ${updated}, Skipped: ${skipped}`,
  );
}

seedProblems()
  .catch((e) => {
    console.error('❌ Seeding problems failed:', e.message);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
