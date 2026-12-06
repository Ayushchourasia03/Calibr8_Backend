import { Router } from "express";
import {
  getAllProblems,
  getProblemBySlug,
  getProblemStarterTemplate,
} from "../controllers/problem.controller.js";
import { getProblemCompanies } from "../controllers/company.controller.js";
import {
  runCode,
  submitSolution,
} from "../controllers/execution.controller.js";
import { optionalAuth, protect } from "../middlewares/auth.middleware.js";
import {
  inFlightLimiter,
  runLimiter,
  submitLimiter,
} from "../middlewares/rateLimit.middleware.js";

const router = Router();

// Catalog reads are public.
router.get("/", optionalAuth, getAllProblems);

// GET /api/problems/:slug - problem detail with visible testcases & starter templates
router.get("/:slug", getProblemBySlug);

// GET /api/problems/:slug/companies - companies whose interviews reported this problem
router.get("/:slug/companies", getProblemCompanies);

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
  submitLimiter,
  inFlightLimiter,
  submitSolution,
);

export default router;
