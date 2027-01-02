import { Router } from "express";
import {
  getLanguages,
  runCode,
  submitSolution,
  getSubmissionStatus,
  listMySubmissions,
  getComplexityAnalysis,
  getSubmissionComplexity,
} from "../controllers/execution.controller.js";
import { getSubmissionReview, reviewSubmission } from "../controllers/codeReview.controller.js";
import { protect } from "../middlewares/auth.middleware.js";
import {
  analyzeLimiter,
  inFlightLimiter,
  pollLimiter,
  reviewLimiter,
  runLimiter,
  submitLimiter,
} from "../middlewares/rateLimit.middleware.js";
import { idempotent } from "../middlewares/idempotency.middleware.js";
const router = Router();

// ==========================================
// TARGET PUBLIC EXECUTION APIS (PRD Sec 7)
// ==========================================

// GET /api/execution/languages - supported language definitions
router.get("/languages", getLanguages);

// POST /api/execution/run - execute sample visible test cases
router.post("/run", protect, runLimiter, inFlightLimiter, runCode);

// POST /api/execution/submit - full multi-tier judging
router.post("/submit", protect, idempotent, submitLimiter, inFlightLimiter, submitSolution);

// GET /api/execution/submissions - the caller's own submissions, newest first
router.get("/submissions", protect, pollLimiter, listMySubmissions);

// GET /api/execution/submissions/:id - poll submission status, verdict & complexity
router.get("/submissions/:id", protect, pollLimiter, getSubmissionStatus);
router.get("/submissions/:id/complexity", protect, pollLimiter, getSubmissionComplexity);

// The AI review of a submission: the student's explanation and, in strict mode, the AI-code check
router.get("/submissions/:id/review", protect, pollLimiter, getSubmissionReview);
router.post("/submissions/:id/review", protect, reviewLimiter, reviewSubmission);

// POST /api/execution/analyze-complexity - standalone static & empirical complexity analysis
// Authenticated: the analyzer is CPU-heavy (it runs in a worker pool with a hard timeout).
router.post("/analyze-complexity", protect, analyzeLimiter, getComplexityAnalysis);

// ==========================================
// BACKWARD-COMPATIBLE ALIASES
// ==========================================
router.post("/runs", protect, runLimiter, inFlightLimiter, runCode);
router.post("/submissions", protect, idempotent, submitLimiter, inFlightLimiter, submitSolution);

export default router;
