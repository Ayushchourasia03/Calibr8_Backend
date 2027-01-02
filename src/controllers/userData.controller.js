// What a student writes or ticks off outside the judge: notes, editor drafts,
// finished lessons, study plan progress (ARCH-002, UX-029), and the download of
// everything the account holds (UX-011).
import { Prisma } from "@prisma/client";
import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { queryString } from "../utils/validation.js";

// Largest value per kind, in characters of JSON.
const KINDS = { note: 20_000, draft: 70_000, lesson: 100, prep: 60_000, "strict-consent": 100 };
const MAX_ITEMS_PER_REQUEST = 50;
const MAX_ITEMS_PER_USER = 3_000;
const PAGE_SIZE = 200;

function parseItem(item) {
  const bad = (message) => new ApiError(400, message, "VALIDATION_ERROR");
  const { kind, key, value = null, changedAt } = item ?? {};
  if (!Object.hasOwn(KINDS, kind)) throw bad(`kind must be one of: ${Object.keys(KINDS).join(", ")}.`);
  if (typeof key !== "string" || !/^[\w.+#-]{1,160}$/.test(key)) throw bad("key must be 1 to 160 letters, digits or . _ - + #.");
  const json = JSON.stringify(value).replaceAll("\\u0000", ""); // Postgres JSON cannot hold NUL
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
    const keys = [...byKey.values()].map(({ kind, key }) => ({ kind, key }));
    const others = await prisma.userDocument.count({ where: { userId, NOT: { OR: keys } } });
    if (others + byKey.size > MAX_ITEMS_PER_USER) {
      throw new ApiError(409, "Your account holds too many saved items. Delete some notes first.", "DATA_LIMIT_REACHED");
    }
    const rows = [...byKey.values()].map((i) => Prisma.sql`(${userId}, ${i.kind}, ${i.key}, ${i.json}::jsonb, ${i.changedAt})`);
    // One writer per user at a time: revisions then become visible in order, so
    // a reader's cursor can never pass a change that is still being saved.
    const lock = prisma.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`user-data:${userId}`}, 0))`;
    const save = prisma.$executeRaw`
      INSERT INTO "user_documents" ("user_id", "kind", "key", "value", "changed_at")
      VALUES ${Prisma.join(rows)}
      ON CONFLICT ("user_id", "kind", "key") DO UPDATE
        SET "value" = EXCLUDED."value",
            "changed_at" = EXCLUDED."changed_at",
            "revision" = nextval(pg_get_serial_sequence('user_documents', 'revision'))
        WHERE "user_documents"."changed_at" <= EXCLUDED."changed_at"`;
    await prisma.$transaction([lock, save]);
    res.status(200).json({ success: true, saved: byKey.size });
  } catch (err) {
    next(err);
  }
};

const MAX_EXPORTED_SUBMISSIONS = 5_000;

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
    const [user, submissions, solved, coins, dailyProblems, themes, github, projects, recommendations, documents, reports, reviews] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        omit: { passwordHash: true, tokenVersion: true },
        include: {
          socialAccounts: { omit: { id: true, userId: true } },
          topics: { select: { level: true, rating: true, solves: true, topic: { select: { slug: true, name: true } } } },
        },
      }),
      prisma.submission.findMany({ where, orderBy: { createdAt: "desc" }, take: MAX_EXPORTED_SUBMISSIONS, omit: { userId: true, problemId: true }, include: { problem } }),
      prisma.userProblemProgress.findMany({ where, omit: { userId: true, problemId: true }, include: { problem } }),
      prisma.coinTransaction.findMany({ where, orderBy: { createdAt: "asc" }, omit: { userId: true } }),
      prisma.dailyProblemCompletion.findMany({ where, omit: { userId: true } }),
      prisma.userTheme.findMany({ where, select: { purchasedAt: true, theme: { select: { slug: true, name: true } } } }),
      prisma.githubAccount.findUnique({ where: { userId }, select: { login: true, linkedAt: true, scopes: true, profile: true } }),
      prisma.githubProject.findMany({ where, omit: { userId: true } }),
      prisma.aiRecommendation.findMany({ where }),
      prisma.userDocument.findMany({ where, select: { kind: true, key: true, value: true, changedAt: true } }),
      prisma.problemReport.findMany({ where, omit: { userId: true } }),
      // P2021: this table is newer than the rest and may not exist yet
      prisma.submissionReview.findMany({ where: { submission: where } }).catch((err) => { if (err?.code !== "P2021") throw err; return []; }),
    ]);
    if (!user) throw new ApiError(404, "User not found.", "NOT_FOUND");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Disposition", 'attachment; filename="calibr8-data.json"');
    res.status(200).json({
      exportedAt: new Date().toISOString(),
      user, submissions, submissionsTruncated: submissions.length === MAX_EXPORTED_SUBMISSIONS,
      solved, coins, dailyProblems, themes, github, projects, recommendations, documents, reports, reviews,
    });
  } catch (err) {
    next(err);
  }
};
