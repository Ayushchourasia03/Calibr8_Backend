import { Router } from "express";
import path from "path";
import { fileURLToPath } from "url";
import authRouter from "./auth.router.js";
import userRouter from "./user.router.js";
import topicRouter from "./topic.router.js";
import onboardingRouter from "./onboarding.router.js";
import socialRouter from "./social.router.js";
import problemRouter from "./problem.router.js";
import studyRouter from "./study.router.js";
import executionRouter from "./execution.router.js";
import themeRouter from "./theme.router.js";
import rankingRouter from "./ranking.router.js";
import coinRouter from "./coin.router.js";
import dailyProblemRouter from "./dailyProblem.router.js";
import companyRouter from "./company.router.js";
import ananyaRouter from "./ananya.router.js";
import prisma from "../config/db.js";
import { getCodeboxUrl, fetchCodeboxJson } from "../utils/codeboxClient.js";
import { createReadinessProbe } from "../utils/readiness.js";
import { authLimiter, healthLimiter, oauthCallbackLimiter, sessionLimiter } from "../middlewares/rateLimit.middleware.js";
import { optionalAuth, protect } from "../middlewares/auth.middleware.js";
import { dispatchGithubCallback, githubProfileHandlers } from "../github/integration.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const router = Router();

// Health & utility routes
router.get("/ping", (req, res) => res.status(200).send("pong"));
router.get("/api/ping", (req, res) => res.status(200).send("pong"));
const handleHealth = (req, res) =>
  res.status(200).json({
    status: "ok",
    service: "Calibr8 Backend",
    timestamp: new Date().toISOString(),
  });
router.get("/health", handleHealth);
router.get("/api/health", handleHealth);

// Readiness: database reachable (and CodeBox, cached for 30 s). Liveness
// probes should keep using /health; this one fails while dependencies are down.
let codeboxCheck = { at: 0, ok: null };
async function checkCodebox() {
  if (Date.now() - codeboxCheck.at < 30_000) return codeboxCheck.ok;
  const url = getCodeboxUrl(false);
  let ok = null;
  if (url) {
    ok = await fetchCodeboxJson(new URL("/health", url), { timeoutMs: 3000 }).then(() => true, () => false);
  }
  codeboxCheck = { at: Date.now(), ok };
  return ok;
}
// Single-flight, cached for READINESS_CACHE_MS, rate-limited per IP: a probe
// flood makes at most one database query per interval (SA-M6 round 2).
const readinessProbe = createReadinessProbe({
  checkDatabase: () => prisma.$queryRaw`SELECT 1`,
  checkCodebox,
});
const handleReady = async (req, res) => {
  const { ready, checks, checkedAt } = await readinessProbe();
  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "degraded",
    checks,
    checkedAt: new Date(checkedAt).toISOString(),
    timestamp: new Date().toISOString(),
  });
};
router.get("/health/ready", healthLimiter, handleReady);
router.get("/api/health/ready", healthLimiter, handleReady);

// Consistent /api/* routing namespace
router.use("/api/auth", authRouter);
router.use("/api/users", userRouter);
router.use("/api/topics", topicRouter);
router.use("/api/onboarding", onboardingRouter);
router.use("/api/problems", problemRouter);
router.get("/api/social/github/callback", (req, res, next) =>
  dispatchGithubCallback(req, res, next, oauthCallbackLimiter),
);
router.use("/api/social", socialRouter);
router.use("/api/study", studyRouter);

router.use("/api/themes", themeRouter);
router.use("/api/rankings", rankingRouter);
router.use('/api/execution', executionRouter);
router.use('/api/execute', executionRouter);
router.use('/api/coins', coinRouter);
router.use('/api/daily-problem', dailyProblemRouter);
router.use('/api/companies', companyRouter);
router.use("/api/ananya", ananyaRouter);

router.get("/api/auth/github/start", protect, authLimiter, sessionLimiter, githubProfileHandlers.startLink);
router.get("/api/profiles/github", protect, githubProfileHandlers.me);
router.post("/api/profiles/github/refresh", protect, sessionLimiter, githubProfileHandlers.refresh);
router.delete("/api/profiles/github", protect, sessionLimiter, githubProfileHandlers.unlink);
router.get("/api/profiles/:userId/github/projects", optionalAuth, githubProfileHandlers.listProjects);
router.post("/api/profiles/github/projects", protect, sessionLimiter, githubProfileHandlers.createProject);
router.patch("/api/profiles/github/projects/:projectId", protect, sessionLimiter, githubProfileHandlers.updateProject);
router.delete("/api/profiles/github/projects/:projectId", protect, sessionLimiter, githubProfileHandlers.deleteProject);
router.post("/api/profiles/github/projects/:projectId/upvote", protect, sessionLimiter, githubProfileHandlers.upvoteProject);
router.get("/api/profiles/:userId/github", githubProfileHandlers.publicProfile);

const isDevOrTest = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
const serveConsole =
  (isDevOrTest && process.env.SERVE_API_CONSOLE !== "false") ||
  process.env.SERVE_API_CONSOLE === "true";
router.get("/", (req, res) => {
  if (serveConsole && req.accepts(["html", "json"]) === "html") {
    res.sendFile(path.join(__dirname, "../../public/index.html"));
  } else {
    res.status(200).json({
      service: "Calibr8 Backend API",
      status: "online",
      version: "1.2.0",
      architecture: {
        pattern: "Router-Controller-Model",
        namingConvention: "*.router.js, *.controller.js",
      },
      features: [
        "User Registration, Login, Logout & Token Revocation",
        "DSA Topic Level Calibration (Easy, Mid, Hard)",
        "Beginner 1-Click Preset (Auto-sets all DSA topics to Easy, rating 800)",
        "Composite Rating Calculation & Difficulty Mapping",
        "Profile Management & Language Preferences",
        "Problem Catalogue (coding problems with testcases & multi-language starter templates)",
        "Code Execution Sandbox Runner & Submissions with Tier Evaluation",
        "Ananya AI daily problem recommendations",
        "GitHub OAuth Account Linking",
        "GitHub Developer Profile Import",
        "Continue with Google / GitHub (OAuth sign-in and sign-up)",
      ],
      apiGroups: {
        auth: "/api/auth",
        users: "/api/users",
        topics: "/api/topics",
        onboarding: "/api/onboarding",
        problems: "/api/problems",
        execution: "/api/execution",
        social: "/api/social",
        study: "/api/study",
        themes: "/api/themes",
        rankings: "/api/rankings",
        coins: "/api/coins",
        dailyProblem: "/api/daily-problem",
        companies: "/api/companies",
        ananya: "/api/ananya",
      },
      endpoints: [
        { method: "GET", path: "/health", description: "Health check" },
        { method: "GET", path: "/health/ready", description: "Readiness check (database, CodeBox)" },
        { method: "GET", path: "/ping", description: "Ping check" },
        { method: "GET", path: "/api/health", description: "API namespace health check" },
        { method: "GET", path: "/api/ping", description: "API namespace ping check" },
        { method: "POST", path: "/api/auth/register", description: "Register new user account (Password >= 8 chars, <= 72 bytes, != email)" },
        { method: "POST", path: "/api/auth/login", description: "Authenticate and get a session (lifetime JWT_EXPIRES_IN)" },
        { method: "POST", path: "/api/auth/oauth/:provider/start", description: "Start Continue with Google / GitHub: returns the provider sign-in URL (body: challenge)" },
        { method: "POST", path: "/api/auth/oauth/complete", description: "Finish Continue with Google / GitHub: signs in or creates the account (body: code, verifier)" },
        { method: "POST", path: "/api/auth/logout", description: "Revoke token persistently (Protected)" },
        { method: "POST", path: "/api/auth/logout-all", description: "End every session of the account (Protected)" },
        { method: "POST", path: "/api/auth/refresh", description: "Refresh active token, at most SESSION_MAX_AGE_DAYS after login (Protected)" },
        { method: "GET", path: "/api/auth/me", description: "Verify token & retrieve current user (Protected)" },
        { method: "GET", path: "/api/auth/verify", description: "Verify token alias (Protected)" },
        { method: "POST", path: "/api/auth/change-password", description: "Change password; signs out other sessions and returns a new token (Protected)" },
        { method: "DELETE", path: "/api/users/me", description: "Delete the account (password + confirm: DELETE) (Protected)" },
        { method: "GET", path: "/api/users/me", description: "Get authenticated profile (Protected)" },
        { method: "PUT", path: "/api/users/me", description: "Update profile name (Protected)" },
        { method: "GET", path: "/api/users/me/overview", description: "Get profile details and successful submission activity (Protected)" },
        { method: "PATCH", path: "/api/users/me", description: "Update profile name and academic fields (Protected)" },
        { method: "PATCH", path: "/api/users/me/language", description: "Update preferred programming language (Protected)" },
        { method: "PATCH", path: "/api/users/me/academic", description: "Update academic profile (college, branch, batch, state, country) (Protected)" },
        { method: "GET", path: "/api/users/me/activity", description: "Get daily fully accepted submission counts (Protected)" },
        { method: "GET", path: "/api/users/all", description: "List problems formatted with user solve status (Protected)" },
        { method: "GET", path: "/api/topics", description: "List all calibration topics with optional category filter (Public)" },
        { method: "GET", path: "/api/topics/dsa", description: "List DSA calibration topics specifically (Public)" },
        { method: "GET", path: "/api/topics/dsa/categories", description: "List structured DSA categories with problem counts (Protected)" },
        { method: "GET", path: "/api/topics/categories", description: "List structured DSA categories alias (Public)" },
        { method: "GET", path: "/api/topics/dsa/:slug/problems", description: "List problems grouped by DSA topic category (Public)" },
        { method: "GET", path: "/api/topics/:identifier", description: "Get specific topic details by ID or slug (Protected)" },
        { method: "POST", path: "/api/onboarding", description: "Complete skill calibration & set topic levels (Protected)" },
        { method: "PUT", path: "/api/onboarding/levels", description: "Update calibration levels alias (Protected)" },
        { method: "GET", path: "/api/onboarding/status", description: "Get onboarding calibration status (Protected)" },
        { method: "PATCH", path: "/api/onboarding/language", description: "Update language preference (Protected)" },
        { method: "POST", path: "/api/ananya/daily-recommendation", description: "Find the signed-in user's daily problem recommendation (Protected; 5/min)" },
        { method: "GET", path: "/api/problems", description: "List problems with difficulty, topic, search & solve-status filters (Optional auth)" },
        { method: "GET", path: "/api/problems/:slug", description: "Get problem details with visible testcases & starter templates (Public)" },
        { method: "GET", path: "/api/execution/languages", description: "Get supported languages (Protected)" },
        { method: "POST", path: "/api/execution/runs", description: "Run visible sample testcases with student stdout capture (Protected)" },
        { method: "POST", path: "/api/execution/submissions", description: "Asynchronous tiered submission evaluation - 202 Accepted (Protected)" },
        { method: "GET", path: "/api/execution/submissions/:id", description: "Get submission status and tier progress - Owner only (Protected)" },
        { method: "GET", path: "/api/social/:provider/link-url", description: "Get GitHub OAuth link URL (Protected)" },
        { method: "GET", path: "/api/social/:provider/callback", description: "OAuth callback: redirects to the frontend with a one-time link_code" },
        { method: "POST", path: "/api/social/:provider/complete", description: "Complete linking with the link_code (Protected)" },
        { method: "DELETE", path: "/api/social/:provider", description: "Unlink social provider (Protected)" },
        { method: "GET", path: "/api/auth/github/start?mode=link", description: "Start GitHub developer profile linking; returns an authorization URL (Protected)" },
        { method: "GET", path: "/api/profiles/github", description: "Get the signed-in user's imported GitHub developer profile (Protected)" },
        { method: "POST", path: "/api/profiles/github/refresh", description: "Refresh imported GitHub developer profile (Protected)" },
        { method: "DELETE", path: "/api/profiles/github", description: "Unlink GitHub and delete imported profile data (Protected)" },
        { method: "GET", path: "/api/profiles/:userId/github", description: "Get public imported GitHub profile data" },
        { method: "GET", path: "/api/profiles/:userId/github/projects", description: "List public GitHub showcase projects; optional auth includes viewer upvote state" },
        { method: "POST", path: "/api/profiles/github/projects", description: "Add a project from a linked user's own public repository (Protected)" },
        { method: "PATCH", path: "/api/profiles/github/projects/:projectId", description: "Update a showcase project (Owner only)" },
        { method: "DELETE", path: "/api/profiles/github/projects/:projectId", description: "Remove a showcase project (Owner only)" },
        { method: "POST", path: "/api/profiles/github/projects/:projectId/upvote", description: "Toggle an upvote on a project (Protected)" },
        { method: "POST", path: "/api/auth/forgot-password", description: "Email a one-time password reset link (Public)" },
        { method: "POST", path: "/api/auth/reset-password", description: "Set a new password with a reset link; ends every session (Public)" },
        { method: "GET", path: "/api/users/me/data", description: "Saved notes, drafts and progress changed since a cursor (Protected)" },
        { method: "PUT", path: "/api/users/me/data", description: "Save up to 50 notes, drafts or progress items (Protected)" },
        { method: "GET", path: "/api/users/me/export", description: "Download everything stored about the account (Protected)" },
        { method: "GET", path: "/api/execution/submissions", description: "The caller's finished submissions; with ?problem= includes their code (Protected)" },
        { method: "GET", path: "/api/problems/:slug/hints", description: "Three general hints for the pattern behind a problem (Public)" },
        { method: "POST", path: "/api/problems/:slug/report", description: "Report a mistake in a problem (Protected)" },
        { method: "GET", path: "/api/study/subjects", description: "List curriculum subjects with chapter counts (Public)" },
        { method: "GET", path: "/api/study/subjects/:subjectSlug", description: "Get subject chapters and curriculum structure (Public)" },
        { method: "GET", path: "/api/study/subjects/:subjectSlug/chapters", description: "Subject chapters alias (Public)" },
        { method: "GET", path: "/api/study/chapters/:chapterId/topics", description: "Get topics for a chapter (Public)" },
        { method: "GET", path: "/api/study/topics/:topicSlug", description: "Get study topic reading & MCQs (Public)" },
        { method: "POST", path: "/api/study/topics/:topicSlug/submit", description: "Submit MCQ quiz answers & save progress (Protected)" },
        { method: "GET", path: "/api/themes", description: "List all themes with user ownership & pricing (Protected)" },
        { method: "GET", path: "/api/themes/me", description: "Get user active theme and coins balance (Protected)" },
        { method: "POST", path: "/api/themes/:slug/buy", description: "Purchase a theme with coins (Protected)" },
        { method: "PUT", path: "/api/themes/apply", description: "Apply an owned theme as active (Protected)" },
        { method: "GET", path: "/api/rankings", description: "Leaderboard; regional fields and scopes require login (Optional auth)" },
        { method: "GET", path: "/api/daily-problem", description: "Today's daily problem with caller completion & streak (Optional auth)" },
        { method: "GET", path: "/api/companies", description: "Companies with interview-reported problem counts (Public)" },
        { method: "GET", path: "/api/companies/:slug/problems", description: "A company's interview-reported problems with topic, difficulty and recency filters (Public)" },
        { method: "GET", path: "/api/problems/:slug/companies", description: "Companies whose interviews reported this problem (Public)" },
        { method: "GET", path: "/api/daily-problem/history", description: "Past daily problems up to today, newest first (Optional auth)" },
      ],
    });
  }
});

export default router;
