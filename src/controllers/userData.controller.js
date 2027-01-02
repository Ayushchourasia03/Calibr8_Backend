// What a student writes or ticks off outside the judge: notes, editor drafts,
// finished lessons, study plan progress (ARCH-002, UX-029), and the download of
// everything the account holds (UX-011).
import { Prisma } from "@prisma/client";
import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { queryString } from "../utils/validation.js";
import { readLimit } from "../config/limits.js";

// Largest value per kind, in characters of JSON.
const KINDS = { note: 20_000, draft: 70_000, lesson: 100, prep: 60_000, "strict-consent": 100 };
const MAX_ITEMS_PER_REQUEST = 50;
// A deleted item stays as a small marker, so other devices learn about it.
// Markers do not count as items, but all rows together stay bounded.
const MAX_ROWS_PER_ITEM_LIMIT = 4;
const PAGE_SIZE = 200;

// Postgres JSON cannot hold NUL or half of an emoji. Cleaned in the values:
// editing the serialized text would also cut a "\u0000" typed in source code.
const storable = (text) => text.replaceAll("\u0000", "").toWellFormed();
function toStorableJson(value) {
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === "string") return storable(v);
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [storable(k), item]));
    }
    return v;
  });
}

function parseItem(item) {
  const bad = (message) => new ApiError(400, message, "VALIDATION_ERROR");
  const { kind, key, value = null, changedAt } = item ?? {};
  if (!Object.hasOwn(KINDS, kind)) throw bad(`kind must be one of: ${Object.keys(KINDS).join(", ")}.`);
  if (typeof key !== "string" || !/^[\w.+#-]{1,160}$/.test(key)) throw bad("key must be 1 to 160 letters, digits or . _ - + #.");
  const json = toStorableJson(value);
  if (json.length > KINDS[kind]) throw new ApiError(413, `This ${kind} is too long to save.`, "PAYLOAD_TOO_LARGE", { kind, key });
  const at = new Date(changedAt);
  if (typeof changedAt !== "string" || Number.isNaN(at.getTime())) throw bad("changedAt must be an ISO date.");
  // A clock running ahead must not win against every later change.
  return { kind, key, json, changedAt: new Date(Math.min(at.getTime(), Date.now())) };
}

/**
 * GET /api/users/me/data?since=<cursor>
 * Items saved after the cursor, oldest first. value null means "deleted".
 * Call again with nextCursor while hasMore is true.
 */
export const getUserData = async (req, res, next) => {
  try {
    const raw = queryString(req.query.since, { max: 24 }) ?? "0";
    if (!/^\d{1,18}$/.test(raw)) throw new ApiError(400, "since must be a cursor from an earlier answer.", "VALIDATION_ERROR");
    const rows = await prisma.userDocument.findMany({
      where: { userId: req.user.id, revision: { gt: BigInt(raw) } },
      orderBy: { revision: "asc" },
      take: PAGE_SIZE + 1,
      select: { kind: true, key: true, value: true, changedAt: true, revision: true },
    });
    const page = rows.slice(0, PAGE_SIZE);
    res.status(200).json({
      success: true,
      items: page.map(({ revision: _revision, ...item }) => item),
      nextCursor: String(page.at(-1)?.revision ?? raw),
      hasMore: rows.length > PAGE_SIZE,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * PUT /api/users/me/data { items: [{ kind, key, value, changedAt }] }
 * Saves up to 50 items. The newest change of an item wins, whatever order the
 * devices send them in.
 */
export const putUserData = async (req, res, next) => {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS_PER_REQUEST) {
      throw new ApiError(400, `items must hold 1 to ${MAX_ITEMS_PER_REQUEST} entries.`, "VALIDATION_ERROR");
    }
    // One row per key: a statement may not touch the same row twice.
    const byKey = new Map();
    for (const item of items.map(parseItem)) {
      const id = `${item.kind}|${item.key}`;
      if (!byKey.has(id) || byKey.get(id).changedAt <= item.changedAt) byKey.set(id, item);
    }
    const userId = req.user.id;
    const maxItems = readLimit("USER_DATA_MAX_ITEMS");
    const maxBytes = readLimit("USER_DATA_MAX_BYTES");
    const addsContent = [...byKey.values()].some(({ json }) => json !== "null");
    const rows = [...byKey.values()].map((i) => Prisma.sql`(${userId}, ${i.kind}, ${i.key}, ${i.json}::jsonb, ${i.changedAt})`);
    await prisma.$transaction(async (tx) => {
      // One writer per user at a time: revisions then become visible in order, so
      // a reader's cursor can never pass a change that is still being saved, and
      // parallel requests cannot pass the limits below together.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`user-data:${userId}`}, 0))`;
      await tx.$executeRaw`
      INSERT INTO "user_documents" ("user_id", "kind", "key", "value", "changed_at")
      VALUES ${Prisma.join(rows)}
      ON CONFLICT ("user_id", "kind", "key") DO UPDATE
        SET "value" = EXCLUDED."value",
            "changed_at" = EXCLUDED."changed_at",
            "revision" = nextval(pg_get_serial_sequence('user_documents', 'revision'))
        WHERE "user_documents"."changed_at" <= EXCLUDED."changed_at"`;
      const [usage] = await tx.$queryRaw`
        SELECT COUNT(*)::int AS "rows",
               (COUNT(*) FILTER (WHERE "value" <> 'null'::jsonb))::int AS "items",
               COALESCE(SUM(octet_length("value"::text)), 0)::float8 AS "bytes"
        FROM "user_documents"
        WHERE "user_id" = ${userId}`;
      // Throwing undoes the save. Deleting is always possible, so an account at its limit can free space.
      if (usage.rows > maxItems * MAX_ROWS_PER_ITEM_LIMIT || (addsContent && (usage.items > maxItems || usage.bytes > maxBytes))) {
        throw new ApiError(409, "Your account holds too many saved items. Delete some notes first.", "DATA_LIMIT_REACHED");
      }
    }, { maxWait: 10_000, timeout: 15_000 });
    res.status(200).json({ success: true, saved: byKey.size });
  } catch (err) {
    next(err);
  }
};

const MAX_EXPORTED_SUBMISSIONS = 5_000;

/** The newest submissions with their code, up to a number and a total size, so one export cannot fill the memory. */
async function exportedSubmissions(where, include) {
  const maxBytes = readLimit("EXPORT_MAX_SUBMISSION_BYTES");
  const submissions = [];
  let bytes = 0;
  let cursor;
  for (;;) {
    const page = await prisma.submission.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: PAGE_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      omit: { userId: true, problemId: true },
      include,
    });
    for (const row of page) {
      bytes += Buffer.byteLength(row.code ?? "");
      if (submissions.length === MAX_EXPORTED_SUBMISSIONS || bytes > maxBytes) return { submissions, truncated: true };
      submissions.push(row);
    }
    if (page.length < PAGE_SIZE) return { submissions, truncated: false };
    cursor = page.at(-1).id;
  }
}

/**
 * GET /api/users/me/export
 * Everything stored about the account, as one JSON file. Secrets (password
 * hash, provider tokens) are left out.
 */
export const exportMyData = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const where = { userId };
    const problem = { select: { slug: true, title: true } };
    const [user, { submissions, truncated }, solved, coins, dailyProblems, themes, github, projects, recommendations, documents, reports, githubUpvotes, complexityProfiles, aiCalls, reviews] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        omit: { passwordHash: true, tokenVersion: true },
        include: {
          socialAccounts: { omit: { id: true, userId: true } },
          topics: { select: { level: true, rating: true, solves: true, topic: { select: { slug: true, name: true } } } },
        },
      }),
      exportedSubmissions(where, { problem }),
      prisma.userProblemProgress.findMany({ where, omit: { userId: true, problemId: true }, include: { problem } }),
      prisma.coinTransaction.findMany({ where, orderBy: { createdAt: "asc" }, omit: { userId: true } }),
      prisma.dailyProblemCompletion.findMany({ where, omit: { userId: true } }),
      prisma.userTheme.findMany({ where, select: { purchasedAt: true, theme: { select: { slug: true, name: true } } } }),
      prisma.githubAccount.findUnique({ where: { userId }, select: { login: true, linkedAt: true, scopes: true, profile: true } }),
      prisma.githubProject.findMany({ where, omit: { userId: true } }),
      prisma.aiRecommendation.findMany({ where }),
      prisma.userDocument.findMany({ where, select: { kind: true, key: true, value: true, changedAt: true } }),
      prisma.problemReport.findMany({ where, omit: { userId: true } }),
      // AUDIT-036: also part of the account.
      prisma.githubProjectUpvote.findMany({ where, select: { projectId: true, createdAt: true } }),
      prisma.complexityProfile.findMany({
        where: { submission: { userId } },
        orderBy: { createdAt: "desc" },
        take: MAX_EXPORTED_SUBMISSIONS,
        select: { submissionId: true, status: true, language: true, problemSlug: true, timeComplexity: true, spaceComplexity: true, confidence: true, createdAt: true, completedAt: true },
      }),
      // Date, model and token counts of AI calls made for this account (no prompt text is stored).
      prisma.aiCallLog.findMany({ where, orderBy: { createdAt: "asc" }, omit: { userId: true, error: true } }),
      // P2021: this table is newer than the rest and may not exist yet
      prisma.submissionReview.findMany({ where: { submission: where } }).catch((err) => { if (err?.code !== "P2021") throw err; return []; }),
    ]);
    if (!user) throw new ApiError(404, "User not found.", "NOT_FOUND");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Disposition", 'attachment; filename="calibr8-data.json"');
    res.status(200).json({
      exportedAt: new Date().toISOString(),
      user, submissions, submissionsTruncated: truncated,
      solved, coins, dailyProblems, themes, github, projects, recommendations, documents, reports,
      githubUpvotes, complexityProfiles, aiCalls, reviews,
    });
  } catch (err) {
    next(err);
  }
};
