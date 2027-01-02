// Grants rewards that a stored ACCEPTED verdict should have earned but did
// not, because the process stopped (crash, deploy, database error) between
// writing the verdict and writing the rewards (AUDIT-013).
//
// Safe to run at any time and on every instance: both reward paths are
// idempotent. A first solve is gated by the user_problem_progress primary key,
// a daily-problem completion by the daily_problem_completions primary key, so
// a reward that was granted, or is being granted right now, is never granted
// twice. Only submissions older than MIN_AGE_MS are looked at, so live
// evaluations finish their own rewards first.
import prisma from "../config/db.js";
import { applyAcceptedSubmissionReward } from "./acceptedSubmissionReward.js";
import { recordDailyProblemCompletion } from "../services/dailyProblemService.js";
import { resyncSolvedCounts } from "./problemSolvedCount.js";
import { updateCachedProblemSolvedCount } from "./problemResolver.js";
import { errorLabel } from "./errorLabel.js";

const MIN_AGE_MS = 2 * 60 * 1000;
// A daily-problem completion only counts for its own day plus the streak
// rules, so looking further back would only grant stale coins.
const MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
const BATCH = 100;

/**
 * @returns {Promise<{ solves: number, daily: number }>} rewards granted now
 */
export async function reconcileMissedRewards({ now = Date.now(), db = prisma } = {}) {
  const newest = new Date(now - MIN_AGE_MS);
  const oldest = new Date(now - MAX_AGE_MS);
  const result = { solves: 0, daily: 0 };

  // 1. First solves without a progress row.
  const solves = await db.$queryRaw`
    SELECT DISTINCT ON (s."userId", s."problemId")
           s."userId", s."problemId", s."createdAt", p."points"
    FROM "submissions" s
    JOIN "problems" p ON p."id" = s."problemId"
    WHERE s."status" = 'ACCEPTED' AND s."userId" IS NOT NULL
      AND s."totalCount" > 0 AND s."passedCount" = s."totalCount"
      AND s."createdAt" >= ${oldest} AND s."createdAt" < ${newest}
      AND NOT EXISTS (
        SELECT 1 FROM "user_problem_progress" u
        WHERE u."userId" = s."userId" AND u."problemId" = s."problemId"
      )
    ORDER BY s."userId", s."problemId", s."createdAt" ASC
    LIMIT ${BATCH}`;
  const solvedProblems = new Set();
  for (const row of solves) {
    try {
      const reward = await db.$transaction((tx) =>
        applyAcceptedSubmissionReward(tx, {
          userId: row.userId,
          problem: { id: row.problemId, points: row.points },
          now: new Date(row.createdAt),
        }),
      );
      if (reward?.awarded) {
        result.solves++;
        solvedProblems.add(row.problemId);
      }
    } catch (err) {
      console.error("[Reward reconciliation] First-solve reward failed:", errorLabel(err));
    }
  }

  // 2. Daily-problem completions: an accepted solve of the problem that was
  //    the daily problem on the IST day it was submitted (UTC + 5:30).
  const daily = await db.$queryRaw`
    SELECT DISTINCT ON (s."userId", d."id")
           s."id" AS "submissionId", s."userId", s."problemId", s."createdAt"
    FROM "submissions" s
    JOIN "daily_problems" d
      ON d."problemId" = s."problemId"
     AND d."istDate" = to_char(s."createdAt" + interval '330 minutes', 'YYYY-MM-DD')
    WHERE s."status" = 'ACCEPTED' AND s."userId" IS NOT NULL
      AND s."totalCount" > 0 AND s."passedCount" = s."totalCount"
      AND s."createdAt" >= ${oldest} AND s."createdAt" < ${newest}
      AND NOT EXISTS (
        SELECT 1 FROM "daily_problem_completions" c
        WHERE c."userId" = s."userId" AND c."dailyProblemId" = d."id"
      )
    ORDER BY s."userId", d."id", s."createdAt" ASC
    LIMIT ${BATCH}`;
  for (const row of daily) {
    // Never throws.
    const granted = await recordDailyProblemCompletion({
      userId: row.userId,
      problemId: row.problemId,
      submissionId: row.submissionId,
      submittedAt: new Date(row.createdAt),
    });
    if (granted.granted) result.daily++;
  }

  if (solvedProblems.size) {
    await resyncSolvedCounts(db, [...solvedProblems])
      .then((rows) => rows.forEach((r) => updateCachedProblemSolvedCount(r.id, r.solvedCount)))
      .catch((err) => console.error("[Reward reconciliation] Solved counts not updated:", errorLabel(err)));
  }
  if (result.solves || result.daily) {
    console.warn(`[Reward reconciliation] Granted ${result.solves} missed first-solve and ${result.daily} missed daily-problem reward(s).`);
  }
  return result;
}
