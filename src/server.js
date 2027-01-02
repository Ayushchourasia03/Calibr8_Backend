import "dotenv/config";
import app from "./app.js";
import prisma from "./config/db.js";
import { TOPIC_CATALOG } from "./data/topicCatalog.js";
import {
  startDailyProblemScheduler,
  stopDailyProblemScheduler,
} from "./services/dailyProblemService.js";
import { purgeExpiredOneTimeRows, purgeExpiredRevokedTokens } from "./utils/tokenBlacklist.js";
import { getCodeboxUrl } from "./utils/codeboxClient.js";
import { startProfilingWorker, stopProfilingWorker } from "./profiling/profilingQueue.js";
import { closeComplexityPool } from "./services/complexityPool.js";
import { closePasswordPool } from "./services/passwordPool.js";
import { enforceEnvironment } from "./config/validateEnv.js";
import { readLimit } from "./config/limits.js";
import { errorLabel } from "./utils/errorLabel.js";
import {
  drainEvaluations,
  recoverStaleSubmissions,
  recoverSubmissionsFromEarlierProcess,
  staleSweepNeeded,
} from "./controllers/execution.controller.js";
import { githubIntegration } from "./github/integration.js";
import { reconcileMissedRewards } from "./utils/rewardReconciliation.js";
import { getCompanyTags } from "./services/companyTags.js";

const PROCESS_STARTED_AT = Date.now();
// Longer than a graceful shutdown waits for running evaluations (25 s), so the
// previous process has exited before its rows are recovered.
const STARTUP_RECOVERY_DELAY_MS = 60_000;
// One scheduled GitHub run refreshes due profiles page by page for at most this long.
const GITHUB_REFRESH_BUDGET_MS = 10 * 60_000;

// PORT is what hosting platforms inject (and what .env / README use);
// APP_PORT is accepted as an alternative.
const PORT = Number(process.env.PORT || process.env.APP_PORT) || 3000;

let server;
let purgeTimer;
let staleTimer;
let startupRecoveryTimer;
let githubRefreshTimer;
let githubRefreshRunning = false;
let shuttingDown = false;

process.on("unhandledRejection", (reason) => {
  console.error("[Process] Unhandled promise rejection:", errorLabel(reason, { stack: true }));
});
process.on("uncaughtException", (error) => {
  console.error("[Process] Uncaught exception, shutting down:", errorLabel(error, { stack: true }));
  // Non-zero even if the loop drains on its own or a shutdown is already running.
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 5000).unref();
  shutdown("UNCAUGHT_EXCEPTION", 1).catch(() => process.exit(1));
});

function warnAboutConfiguration() {
  if (!process.env.NODE_ENV) {
    console.warn("⚠ NODE_ENV is not set. Set NODE_ENV=production in production (CORS, proxy trust, secrets, HSTS depend on it).");
  }
  const codeboxUrl = process.env.CODEBOX_URL || "";
  if (codeboxUrl.startsWith("http://") && process.env.CODEBOX_ALLOW_INSECURE_HTTP === "true") {
    const log = process.env.NODE_ENV === "production" ? console.error : console.warn;
    log(
      "⚠ [Security] CODEBOX_ALLOW_INSECURE_HTTP=true is enabled: plain HTTP is restricted to non-production or loopback only. " +
        "Serve CodeBox over HTTPS in production.",
    );
  }
}

// Codebox engine check
async function checkCodeboxEngine() {
  if (!process.env.CODEBOX_URL) {
    console.log("ℹ CODEBOX_URL not configured — Codebox engine health check skipped.");
    return;
  }
  const url = getCodeboxUrl(false);
  if (!url) {
    console.warn("⚠ CODEBOX_URL rejected by transport security policy — Codebox engine health check skipped.");
    return;
  }
  try {
    const res = await fetch(new URL("/health", url), { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const data = await res.json();
      console.log(`✅ Connected to Codebox exec engine (${data.status})`);
    } else {
      console.log(`❌ Codebox OFF - Engine returned ${res.status}`);
    }
  } catch (err) {
    console.log(`❌ Codebox OFF - Exec engine unreachable (${err.message})`);
  }
}

async function startServer() {
  // Unsafe production settings stop the process here (SA-M3); everything
  // else is logged. Never prints secret values.
  enforceEnvironment();
  warnAboutConfiguration();
  if (process.env.DATABASE_URL) {
    try {
      await prisma.$connect();
      await Promise.all(
        TOPIC_CATALOG.map((topic) =>
          prisma.topic.upsert({
            where: { slug: topic.slug },
            update: { name: topic.name, category: topic.category },
            create: topic,
          }),
        ),
      );
      console.log("✅ Connected to database");
    } catch (error) {
      if (process.env.NODE_ENV === "production") {
        console.error("❌ Fatal database connection error in production:", errorLabel(error));
        process.exit(1);
      }
      console.warn("⚠ Database connection warning:", errorLabel(error));
    }
  } else {
    console.warn(
      "ℹ DATABASE_URL is not set. Set DATABASE_URL in .env to connect to your PostgreSQL database.",
    );
  }

  server = app.listen(PORT, "0.0.0.0", async () => {
    console.log(`🚀 Server running at http://0.0.0.0:${PORT}`);
    startDailyProblemScheduler();
    // the problem list and its company marks are ready before the first visitor asks
    getCompanyTags().catch(() => {});
    purgeTimer = setInterval(() => {
      purgeExpiredRevokedTokens().catch(() => {});
      purgeExpiredOneTimeRows().catch((err) => console.warn("[Cleanup] Expired rows were not deleted:", errorLabel(err)));
    }, 60 * 60 * 1000);
    purgeTimer.unref?.();
    // Submissions left PROCESSING by a crashed/restarted process, and rewards
    // such a process did not get to write (AUDIT-012, AUDIT-013).
    const reconcile = () => reconcileMissedRewards().catch((err) => console.error("[Reward reconciliation] failed:", errorLabel(err)));
    recoverStaleSubmissions().catch(() => {});
    if (process.env.JUDGE_SINGLE_INSTANCE !== "false") {
      startupRecoveryTimer = setTimeout(() => {
        recoverSubmissionsFromEarlierProcess(PROCESS_STARTED_AT).then(reconcile);
      }, STARTUP_RECOVERY_DELAY_MS);
      startupRecoveryTimer.unref?.();
    } else {
      reconcile();
    }
    // Only while judging is going on (or other instances may leave rows):
    // an idle backend then does not keep Neon's compute awake (AUDIT-043).
    staleTimer = setInterval(() => {
      if (!staleSweepNeeded()) return;
      recoverStaleSubmissions().catch(() => {});
      reconcile();
    }, 5 * 60 * 1000);
    staleTimer.unref?.();
    if (githubIntegration && process.env.ENABLE_CRON_JOBS !== "false") {
      githubRefreshTimer = setInterval(() => {
        // A run can take longer than the interval: never two runs at once.
        if (githubRefreshRunning) return;
        githubRefreshRunning = true;
        githubIntegration.service
          .refreshDue({ budgetMs: GITHUB_REFRESH_BUDGET_MS })
          .catch((err) => console.error("[github] Scheduled profile refresh failed:", errorLabel(err)))
          .finally(() => {
            githubRefreshRunning = false;
          });
      }, readLimit("GITHUB_REFRESH_INTERVAL_MS"));
      githubRefreshTimer.unref?.();
    }
    // Background complexity profiling (no-op unless COMPLEXITY_PROFILING_ENABLED).
    startProfilingWorker().catch((err) => console.error("Profiling worker failed to start:", errorLabel(err)));
    await checkCodeboxEngine();
  });
  // Keep idle connections open longer than typical load-balancer idle
  // timeouts (60 s) to avoid sporadic 502s on reused connections.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  // Time allowed to receive a whole request (slow-body clients). Response
  // time of long synchronous submissions is not affected.
  server.requestTimeout = readLimit("REQUEST_TIMEOUT_MS");

  server.on("error", (error) => {
    console.error("❌ Server error:", error.message);
    process.exitCode = 1;
  });

  server.on("close", () => {
    console.log("🛑 HTTP server closed");
  });
}

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  console.log(`\n⚠ ${signal} received. Shutting down gracefully...`);

  stopDailyProblemScheduler();
  stopProfilingWorker();
  if (purgeTimer) clearInterval(purgeTimer);
  if (staleTimer) clearInterval(staleTimer);
  if (startupRecoveryTimer) clearTimeout(startupRecoveryTimer);
  if (githubRefreshTimer) clearInterval(githubRefreshTimer);

  // Stop accepting connections and let in-flight requests finish (bounded)
  // before tearing down the DB pool underneath them.
  if (server?.listening) {
    await Promise.race([
      new Promise((resolve) => server.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 10_000).unref()),
    ]);
  }

  // Background (202) judging jobs: give them time to store their verdicts.
  // Anything still unfinished is marked ERROR by the next instance's sweep.
  const pending = await drainEvaluations(25_000);
  if (pending) console.log(`⏳ Waited for ${pending} background evaluation(s).`);

  await closeComplexityPool().catch(() => {});
  await closePasswordPool().catch(() => {});

  try {
    await prisma.$disconnect();
    console.log("🔌 Database disconnected");
  } catch (error) {
    console.error("⚠ Database disconnect error:", errorLabel(error));
  }

  console.log("✅ Shutdown complete");
  process.exit(exitCode);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

startServer().catch((error) => {
  console.error("❌ Startup failed:", errorLabel(error));
  process.exit(1);
});
