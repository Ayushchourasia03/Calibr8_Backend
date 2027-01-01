import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { requireText } from "../utils/validation.js";
import { hintsFor } from "../data/patternHints.js";

async function findProblem(slug, select) {
  const problem = await prisma.problem.findUnique({ where: { slug }, select });
  if (!problem) throw new ApiError(404, "Problem not found.", "NOT_FOUND");
  return problem;
}

/**
 * GET /api/problems/:slug/hints
 * Three steps (nudge, idea, approach) for the pattern behind the problem. They
 * are general to the pattern, cost nothing and never contain a solution.
 */
export const getProblemHints = async (req, res, next) => {
  try {
    const problem = await findProblem(req.params.slug, { tags: true, dsaTopic: { select: { name: true } } });
    res.status(200).json({ success: true, ...hintsFor([...problem.tags, problem.dsaTopic?.name]) });
  } catch (err) {
    next(err);
  }
};

export const REPORT_KINDS = ["statement", "tests", "starter-code", "other"];

/** POST /api/problems/:slug/report { kind, text } */
export const reportProblem = async (req, res, next) => {
  try {
    const { kind, text } = req.body ?? {};
    if (!REPORT_KINDS.includes(kind)) throw new ApiError(400, `kind must be one of: ${REPORT_KINDS.join(", ")}.`, "VALIDATION_ERROR");
    const cleaned = requireText(text, "text", { min: 10, max: 1000 });
    const { id: problemId } = await findProblem(req.params.slug, { id: true });
    await prisma.problemReport.create({ data: { userId: req.user.id, problemId, kind, text: cleaned }, select: { id: true } });
    res.status(201).json({ success: true, message: "Thanks. We will look at this problem." });
  } catch (err) {
    next(err);
  }
};
