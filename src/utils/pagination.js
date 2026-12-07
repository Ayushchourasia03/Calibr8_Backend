function boundedInt(value, fallback, max) {
  const n = Number.parseInt(Array.isArray(value) ? value[0] : value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(1, n)) : fallback;
}

/**
 * Opt-in `?page=&limit=` paging for lists that are already in memory.
 * Without either parameter the whole list comes back, so existing callers
 * that need the full catalog keep working.
 */
export function paginate(list, query = {}, { defaultLimit = 50, maxLimit = 100 } = {}) {
  const total = list.length;
  if (query.page === undefined && query.limit === undefined) return { items: list, meta: { total } };
  const page = boundedInt(query.page, 1, 10_000);
  const limit = boundedInt(query.limit, defaultLimit, maxLimit);
  return {
    items: list.slice((page - 1) * limit, page * limit),
    meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}
