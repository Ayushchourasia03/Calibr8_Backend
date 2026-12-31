// Applies prisma/sql/2026-12-31_performance_indexes.sql one statement at a
// time (CREATE/DROP INDEX CONCURRENTLY cannot run inside a transaction, which
// `prisma db execute` would use). Every statement is idempotent, and
// CONCURRENTLY never blocks reads or writes.
//
//   node scripts/apply-performance-indexes.js                 (local database)
//   node scripts/apply-performance-indexes.js --confirm=<host> (remote database)
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { requireDestructiveConfirmation } from "./lib/dbGuard.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const sqlFile = path.join(here, "..", "prisma", "sql", "2026-12-31_performance_indexes.sql");

requireDestructiveConfirmation("create and replace performance indexes");

const statements = fs
  .readFileSync(sqlFile, "utf8")
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n")
  .split(";")
  .map((s) => s.trim())
  .filter(Boolean);

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  for (const statement of statements) {
    const started = Date.now();
    await client.query(statement);
    console.log(`ok (${Date.now() - started} ms) ${statement.replace(/\s+/g, " ").slice(0, 90)}`);
  }
  // A failed CONCURRENTLY build leaves an INVALID index behind: report it.
  const { rows } = await client.query(
    `SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE NOT i.indisvalid`,
  );
  if (rows.length) {
    console.error(`INVALID indexes (drop and re-run): ${rows.map((r) => r.relname).join(", ")}`);
    process.exitCode = 1;
  } else {
    console.log("All indexes valid.");
  }
} finally {
  await client.end();
}
