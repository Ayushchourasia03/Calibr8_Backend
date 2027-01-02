import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { queryString, FIELD_LIMITS } from "../utils/validation.js";
import { countUsersCached } from "../utils/userCount.js";

const SCOPES = ["global", "college", "batch", "state", "country"];

/**
 * GET /api/rankings
 * Leaderboard ordered by score. ?page=1  ?limit=50 (max 100)
 *
 * Privacy: anonymous callers get a minimal public view (display name and
 * scores) and only the global scope. Signed-in users also see the regional
 * fields (college/batch/state/country) and can filter by them. Internal
 * user ids and account creation dates are never exposed; the caller's own
 * row is flagged with isCurrentUser.
 */
const REGIONAL_FIELDS = ["college", "branch", "batch", "state", "country"];

/**
 * Regional fields shown to signed-in users for OTHER users' rows (SA-L10,
 * round 2): LEADERBOARD_REGIONAL_FIELDS = "all" (default, unchanged
 * behaviour), "none", or a comma-separated subset. A product decision; the
 * caller's own row always shows its own fields.
 */
export function visibleRegionalFields(raw = process.env.LEADERBOARD_REGIONAL_FIELDS) {
  const value = String(raw ?? "all").trim().toLowerCase();
  if (value === "" || value === "all") return REGIONAL_FIELDS;
  if (value === "none") return [];
  const wanted = new Set(value.split(",").map((f) => f.trim()));
  return REGIONAL_FIELDS.filter((f) => wanted.has(f));
}

// id breaks ties, so a user cannot repeat or go missing between pages. The
// users_*score_createdAt_id_idx indexes match this order exactly.
const LEADERBOARD_ORDER = [{ score: "desc" }, { createdAt: "asc" }, { id: "asc" }];
const LEADERBOARD_SELECT = {
  id: true,
  name: true,
  score: true,
  rating: true,
  streak: true,
  strictPercent: true,
  tier: true,
  college: true,
  branch: true,
  batch: true,
  state: true,
  country: true,
};
// Beyond this offset, OFFSET over full rows reads every skipped row from the
// table (67 ms at offset 50k). Picking the page's ids first is an index-only
// scan (12 ms), then only the page's rows are read.
const DEFERRED_JOIN_MIN_SKIP = 500;

async function loadLeaderboardPage(where, skip, take) {
  if (skip < DEFERRED_JOIN_MIN_SKIP) {
    return prisma.user.findMany({ where, orderBy: LEADERBOARD_ORDER, skip, take, select: LEADERBOARD_SELECT });
  }
  const ids = await prisma.user.findMany({ where, orderBy: LEADERBOARD_ORDER, skip, take, select: { id: true } });
  if (ids.length === 0) return [];
  const rows = await prisma.user.findMany({
    where: { id: { in: ids.map((row) => row.id) } },
    select: LEADERBOARD_SELECT,
  });
  // Keep the leaderboard order of the id query (a user's score may have
  // changed between the two queries; the page still shows each id once).
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((row) => byId.get(row.id)).filter(Boolean);
}

export const getRankings = async (req, res, next) => {
  try {
    const signedIn = Boolean(req.user?.id);
    const scope = (queryString(req.query.scope, { max: 20 }) || "global").toLowerCase();
    if (!SCOPES.includes(scope)) {
      throw new ApiError(400, `scope must be one of: ${SCOPES.join(", ")}.`, "INVALID_SCOPE");
    }
    if (scope !== "global" && !signedIn) {
      throw new ApiError(401, "Log in to view regional rankings.", "UNAUTHORIZED");
    }

    const where = {};
    if (scope !== "global") {
      const value = queryString(req.query[scope], { max: FIELD_LIMITS[scope] })?.trim();
      // Without a value this used to return the global board under a regional label.
      if (!value) throw new ApiError(400, `scope=${scope} needs a ${scope} value, e.g. ?scope=${scope}&${scope}=...`, "VALIDATION_ERROR");
      where[scope] = value;
    }

    const rawLimit = parseInt(queryString(req.query.limit, { max: 6 }) ?? "50", 10);
    const parsedLimit = Number.isNaN(rawLimit)
      ? 50
      : Math.min(Math.max(rawLimit, 1), 100);

    const rawPage = parseInt(queryString(req.query.page, { max: 6 }) ?? "1", 10);
    const page = Number.isNaN(rawPage) ? 1 : Math.min(Math.max(rawPage, 1), 10_000);
    const skip = (page - 1) * parsedLimit;

    const [total, users] = await Promise.all([
      countUsersCached(where),
      loadLeaderboardPage(where, skip, parsedLimit),
    ]);

    const shownFields = visibleRegionalFields();
    const data = users.map(({ id, college, branch, batch, state, country, ...row }, index) => {
      const isCurrentUser = signedIn && id === req.user.id;
      const regional = { college, branch, batch, state, country };
      const fields = isCurrentUser ? REGIONAL_FIELDS : signedIn ? shownFields : [];
      return {
        rank: skip + index + 1,
        ...row,
        ...Object.fromEntries(fields.map((f) => [f, regional[f]])),
        isCurrentUser,
      };
    });

    res.status(200).json({
      success: true,
      count: data.length,
      total,
      page,
      limit: parsedLimit,
      totalPages: Math.ceil(total / parsedLimit),
      data,
    });
  } catch (err) {
    next(err);
  }
};
