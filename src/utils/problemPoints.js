// Starting score for a NEW problem. After creation, problems.points in the
// database is the only value that counts.
const DEFAULT_POINTS = { easy: 10, medium: 15, hard: 25 };

export function defaultPointsFor(difficulty) {
  return DEFAULT_POINTS[String(difficulty || "").toLowerCase()] ?? 10;
}
