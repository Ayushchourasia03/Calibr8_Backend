// Cached user counts. COUNT(*) over users is a full index scan (13 ms at
// 100k users, growing linearly) and the leaderboard and problem list ran it
// on every request. Totals are only used for "N pages" and percentages, so a
// few seconds of staleness is invisible. Single-flight: concurrent misses
// share one query.
import prisma from "../config/db.js";

const TTL_MS = Number(process.env.USER_COUNT_CACHE_TTL_MS ?? 30_000);
const MAX_KEYS = 500;
const cache = new Map(); // key -> { value, expiresAt } | { pending }

/**
 * @param {object} where Prisma user filter ({} for all users; leaderboard
 *   scopes pass one equality field). Must be JSON-serialisable.
 */
export async function countUsersCached(where = {}) {
  const key = JSON.stringify(where);
  const hit = cache.get(key);
  const now = Date.now();
  if (hit?.pending) return hit.pending;
  if (hit && hit.expiresAt > now) return hit.value;

  const pending = prisma.user
    .count({ where })
    .then((value) => {
      if (TTL_MS > 0) {
        if (cache.size >= MAX_KEYS) cache.delete(cache.keys().next().value);
        cache.set(key, { value, expiresAt: Date.now() + TTL_MS });
      } else {
        cache.delete(key);
      }
      return value;
    })
    .catch((err) => {
      cache.delete(key);
      throw err;
    });
  cache.set(key, { pending });
  return pending;
}

export function clearUserCountCache() {
  cache.clear();
}
