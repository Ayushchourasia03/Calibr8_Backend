import { Router } from "express";
import {
  getAllProblems,
  getProblemBySlug,
  getProblemStarterTemplate,
} from "../controllers/problem.controller.js";
import { getProblemHints, reportProblem } from "../controllers/problemHelp.controller.js";
import { getProblemCompanies } from "../controllers/company.controller.js";
import {
  runCode,
  submitSolution,
} from "../controllers/execution.controller.js";
import { optionalAuth, protect } from "../middlewares/auth.middleware.js";
import {
  inFlightLimiter,
  reportLimiter,
  runLimiter,
  submitLimiter,
} from "../middlewares/rateLimit.middleware.js";
import { idempotent } from "../middlewares/idempotency.middleware.js";

const router = Router();

// Catalog reads are public.
router.get("/", optionalAuth, getAllProblems);

// GET /api/problems/:slug - problem detail with visible testcases & starter templates
router.get("/:slug", getProblemBySlug);

// GET /api/problems/:slug/companies - companies whose interviews reported this problem
router.get("/:slug/companies", getProblemCompanies);

// GET /api/problems/:slug/hints - nudge, idea and approach for the problem's pattern
router.get("/:slug/hints", getProblemHints);

// POST /api/problems/:slug/report - tell us about a mistake in a problem
router.post("/:slug/report", protect, reportLimiter, reportProblem);

// GET /api/problems/:slug/starter or /template - fetch function template for selected language
router.get("/:slug/starter", getProblemStarterTemplate);
router.get("/:slug/template", getProblemStarterTemplate);

// Execution endpoints at problem scope:
// POST /api/problems/:slug/run - run visible test cases
// Execution always requires an account: the judge is shared and metered.
router.post("/:slug/run", protect, runLimiter, inFlightLimiter, runCode);

// POST /api/problems/:slug/submit - submit solution for full tier judging
router.post(
  "/:slug/submit",
  protect,
  idempotent,
  submitLimiter,
  inFlightLimiter,
  submitSolution,
);

export default router;
