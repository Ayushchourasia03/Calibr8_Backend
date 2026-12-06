// Load company interview tags from clean/company_questions_full.csv into
// companies, interview_questions and company_questions.
//
//   node scripts/import-company-questions.js --dry-run
//   node scripts/import-company-questions.js --confirm=<database host>
//
// Only the columns the app needs are stored:
//   companies           slug, name, questionCount
//   interview_questions slug, title, difficulty, topics (mapped, see src/data/interviewTopicMap.js)
//   company_questions   companySlug, questionSlug, frequency
// Not stored: sources, leetcode_number, last_asked (no time-related data is kept).
//
// The three tables are replaced in one transaction, so readers see either the
// old data or the new data. Nothing else in the database is touched.
import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import prisma from "../src/config/db.js";
import { requireDestructiveConfirmation } from "./lib/dbGuard.js";
import { mapInterviewTopics } from "../src/data/interviewTopicMap.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const file = path.resolve(
  args.find((a) => a.startsWith("--file="))?.slice(7) ??
    path.join(__dirname, "../../clean/company_questions_full.csv"),
);

const DIFFICULTY = new Set(["Easy", "Medium", "Hard"]);
const CHUNK = 1000;

function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  const all = rows.filter((r) => !(r.length === 1 && r[0] === ""));
  const header = all[0];
  return all.slice(1).map((r, i) => {
    if (r.length !== header.length) throw new Error(`Line ${i + 2}: ${r.length} cells, header has ${header.length}`);
    return Object.fromEntries(header.map((h, j) => [h, r[j]]));
  });
}

function build(rows) {
  const companies = new Map();
  const questions = new Map();
  const links = [];
  const seen = new Set();
  const unknownTopics = new Set();
  const errors = [];

  rows.forEach((r, i) => {
    const line = i + 2;
    for (const col of ["company_id", "company_name", "question_id", "title", "difficulty"]) {
      if (!r[col]) errors.push(`line ${line}: empty ${col}`);
    }
    if (!DIFFICULTY.has(r.difficulty)) errors.push(`line ${line}: unknown difficulty "${r.difficulty}"`);
    const frequency = r.frequency === "" ? null : Number(r.frequency);
    if (frequency !== null && !Number.isFinite(frequency)) errors.push(`line ${line}: bad frequency "${r.frequency}"`);

    const key = `${r.company_id}|${r.question_id}`;
    if (seen.has(key)) errors.push(`line ${line}: duplicate ${key}`);
    seen.add(key);

    const c = companies.get(r.company_id);
    if (c && c.name !== r.company_name) errors.push(`line ${line}: ${r.company_id} has two names`);
    if (!c) companies.set(r.company_id, { slug: r.company_id, name: r.company_name, questionCount: 0 });
    companies.get(r.company_id).questionCount++;

    const q = { slug: r.question_id, title: r.title, difficulty: r.difficulty, topics: mapInterviewTopics(r.topics, unknownTopics) };
    const prev = questions.get(q.slug);
    if (prev && JSON.stringify(prev) !== JSON.stringify(q)) errors.push(`line ${line}: ${q.slug} details differ between rows`);
    questions.set(q.slug, q);

    links.push({ companySlug: r.company_id, questionSlug: r.question_id, frequency });
  });
  return { companies: [...companies.values()], questions: [...questions.values()], links, unknownTopics, errors };
}

async function insertChunks(tx, model, data) {
  for (let i = 0; i < data.length; i += CHUNK) {
    await tx[model].createMany({ data: data.slice(i, i + CHUNK) });
  }
}

async function main() {
  console.log(`Reading ${file}`);
  const rows = parseCSV(fs.readFileSync(file, "utf8"));
  const data = build(rows);
  console.log(`CSV rows: ${rows.length}`);
  console.log(`To load: ${data.companies.length} companies, ${data.questions.length} questions, ${data.links.length} company-question links`);
  if (data.unknownTopics.size) console.log(`Topics kept unmapped: ${[...data.unknownTopics].join(", ")}`);
  if (data.errors.length) {
    console.error(`\n${data.errors.length} problem(s) in the CSV, nothing loaded:`);
    data.errors.slice(0, 30).forEach((e) => console.error(`  ${e}`));
    process.exit(1);
  }
  if (data.links.length !== rows.length) throw new Error("link count does not match CSV rows");
  if (dryRun) {
    console.log("\nDry run: CSV is valid, database not touched.");
    return;
  }

  requireDestructiveConfirmation("REPLACE the companies, interview_questions and company_questions tables");
  const started = Date.now();
  await prisma.$transaction(
    async (tx) => {
      await tx.companyQuestion.deleteMany();
      await tx.interviewQuestion.deleteMany();
      await tx.company.deleteMany();
      await insertChunks(tx, "company", data.companies);
      await insertChunks(tx, "interviewQuestion", data.questions);
      await insertChunks(tx, "companyQuestion", data.links);
    },
    { timeout: 300_000, maxWait: 30_000 },
  );

  // Read back and compare with the CSV.
  const [companies, questions, links] = await Promise.all([
    prisma.company.count(), prisma.interviewQuestion.count(), prisma.companyQuestion.count(),
  ]);
  const ok = companies === data.companies.length && questions === data.questions.length && links === data.links.length;
  console.log(`\nIn database: ${companies} companies, ${questions} questions, ${links} links (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  console.log(ok ? "OK: database matches the CSV." : "MISMATCH: database counts differ from the CSV.");
  if (!ok) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
