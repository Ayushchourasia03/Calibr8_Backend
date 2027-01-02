// Idempotency-Key support for requests that must not run twice (AUDIT-027).
//
// The web app sends `Idempotency-Key` on every write. A request repeated with
// the same key by the same user (a network retry, a double click that reuses
// the request) gets the first answer again instead of a second submission:
//   - while the first is still running, the repeat waits for it;
//   - a successful (2xx) answer is kept for KEY_TTL_MS and replayed with the
//     header `Idempotent-Replayed: true`;
//   - a failed answer is not kept, so the repeat runs normally.
// Keys are per process and in memory, like the rate limits (see AGENTS.md):
// enough for one backend instance; several instances need a shared store.

const KEY_TTL_MS = 10 * 60 * 1000;
const MAX_KEYS = 20_000;
const KEY_RE = /^[\w.:-]{8,128}$/;

const entries = new Map(); // key -> { done, status, body, expiresAt, waiters }

function prune(now) {
  for (const [key, entry] of entries) {
    if (entry.done && entry.expiresAt <= now) entries.delete(key);
  }
  while (entries.size >= MAX_KEYS) entries.delete(entries.keys().next().value);
}

/** After `protect`: needs req.user. Requests without a valid key pass through unchanged. */
export function idempotent(req, res, next) {
  const raw = req.get?.("Idempotency-Key");
  if (!raw || !req.user?.id || !KEY_RE.test(raw)) return next();
  const key = `${req.user.id}\u0000${req.method}\u0000${req.originalUrl.split("?")[0]}\u0000${raw}`;
  const now = Date.now();
  let entry = entries.get(key);
  if (entry?.done && entry.expiresAt <= now) {
    entries.delete(key);
    entry = null;
  }

  const replay = (e) => {
    res.setHeader("Idempotent-Replayed", "true");
    res.status(e.status).json(e.body);
  };

  if (entry?.done) return replay(entry);
  if (entry) {
    // Same request still running: answer with its result, or run again if it failed.
    entry.waiters.push(() => {
      const current = entries.get(key);
      if (current?.done) replay(current);
      else next();
    });
    return;
  }

  prune(now);
  entry = { done: false, waiters: [] };
  entries.set(key, entry);
  const settle = (status, body) => {
    const waiters = entry.waiters;
    entry.waiters = [];
    if (status >= 200 && status < 300 && body !== undefined) {
      Object.assign(entry, { done: true, status, body, expiresAt: Date.now() + KEY_TTL_MS });
    } else {
      entries.delete(key);
    }
    for (const wake of waiters) wake();
  };

  let captured;
  const json = res.json.bind(res);
  res.json = (body) => {
    captured = body;
    return json(body);
  };
  res.once("finish", () => settle(res.statusCode, captured));
  res.once("close", () => {
    if (!res.writableFinished) settle(0, undefined); // client gone before the answer: nothing to replay
  });
  next();
}

/** Tests only. */
export function _resetIdempotency() {
  entries.clear();
}
