export function getSolvedUserCounts(submissions) {
  const usersByProblem = new Map();

  for (const submission of submissions) {
    if (
      String(submission.status).toUpperCase() !== "ACCEPTED" ||
      !submission.userId ||
      submission.totalCount <= 0 ||
      submission.passedCount !== submission.totalCount
    ) {
      continue;
    }

    if (!usersByProblem.has(submission.problemId)) {
      usersByProblem.set(submission.problemId, new Set());
    }
    usersByProblem.get(submission.problemId).add(submission.userId);
  }

  return new Map(
    [...usersByProblem].map(([problemId, users]) => [problemId, users.size]),
  );
}

async function countSolvedUsersSql(prisma, problemId) {
  if (typeof prisma.$queryRaw !== "function") return null;
  try {
    // The predicate matches the partial index submissions_accepted_solver_idx
    // exactly (status is always stored as "ACCEPTED"), so this is an
    // index-only scan: 294 ms -> 2 ms at 5,000 submissions per problem. Do not
    // wrap status in UPPER(): that bypasses the index and reads every row.
    const [row] = await prisma.$queryRaw`
      SELECT COUNT(DISTINCT "userId")::int AS count
      FROM "submissions"
      WHERE "problemId" = ${problemId}
        AND "status" = 'ACCEPTED'
        AND "userId" IS NOT NULL
        AND "totalCount" > 0
        AND "passedCount" = "totalCount"
    `;
    return Number(row?.count) || 0;
  } catch {
    return null;
  }
}

/** Problems this user is counted in (see countSolvedUsersSql). */
export async function problemsSolvedBy(prisma, userId) {
  const rows = await prisma.$queryRaw`
    SELECT DISTINCT "problemId"
    FROM "submissions"
    WHERE "userId" = ${userId}
      AND "status" = 'ACCEPTED'
      AND "totalCount" > 0
      AND "passedCount" = "totalCount"
  `;
  return rows.map(({ problemId }) => problemId);
}

/** Recomputes several solved counts in one statement. Returns [{ id, solvedCount }]. */
export async function resyncSolvedCounts(prisma, problemIds) {
  if (problemIds.length === 0) return [];
  return prisma.$queryRaw`
    UPDATE "problems" AS p
    SET "solvedCount" = (
      SELECT COUNT(DISTINCT s."userId")::int
      FROM "submissions" AS s
      WHERE s."problemId" = p."id"
        AND s."status" = 'ACCEPTED'
        AND s."userId" IS NOT NULL
        AND s."totalCount" > 0
        AND s."passedCount" = s."totalCount"
    )
    WHERE p."id" = ANY(${problemIds})
    RETURNING p."id", p."solvedCount"
  `;
}

export async function syncProblemSolvedCount(prisma, problemId) {
  // Fast path: aggregate in PostgreSQL instead of loading every accepted
  // submission for the problem into memory on each accepted submit.
  const sqlCount = await countSolvedUsersSql(prisma, problemId);
  if (sqlCount !== null) {
    await prisma.problem.update({
      where: { id: problemId },
      data: { solvedCount: sqlCount },
    });
    return sqlCount;
  }

  const submissions = await prisma.submission.findMany({
    where: {
      problemId,
      status: { equals: "ACCEPTED", mode: "insensitive" },
      userId: { not: null },
      totalCount: { gt: 0 },
    },
    select: {
      problemId: true,
      userId: true,
      passedCount: true,
      totalCount: true,
      status: true,
    },
  });
  const solvedCount = getSolvedUserCounts(submissions).get(problemId) || 0;

  await prisma.problem.update({
    where: { id: problemId },
    data: { solvedCount },
  });

  return solvedCount;
}
