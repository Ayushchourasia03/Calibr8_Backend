import prisma from "../config/db.js";
import { ananyaAiConfig } from "../config/ananyaAi.js";
import { canonicalTopic } from "../config/topicAliases.js";
import { AnanyaAiError, requestAnanyaCompletion } from "./ananyaAiAdapter.js";

export const DEFAULT_REASON = "A good next step for your practice.";
export const NO_CANDIDATES_MESSAGE = "No published problems match your selected topics and current level yet.";
export const DIFFICULTY_RATINGS = Object.freeze({ Easy: 800, Medium: 1200, Hard: 1600 });

const SYSTEM_MESSAGE =
  'You are Ananya, a coding practice coach. Choose exactly one problem from CANDIDATES that suits this learner. Only use an id from the list. Reply with JSON only: {"problem_id": <integer>, "reason": "<one short sentence>"}.';

const PROBLEM_RESPONSE_SELECT = {
  id: true,
  slug: true,
  title: true,
  difficulty: true,
  dsaTopic: { select: { name: true, slug: true } },
};

export class AnanyaUnavailableError extends Error {
  constructor(code = "AI_UNAVAILABLE") {
    super("The AI could not recommend a problem.");
    this.name = "AnanyaUnavailableError";
    this.code = code;
    this.status = 503;
  }
}

export function getIstDate(now = new Date(), timeZone = ananyaAiConfig.timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type) => parts.find((item) => item.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export function normalizeDifficulty(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (["easy", "beginner"].includes(normalized)) return "Easy";
  if (["medium", "mid", "intermediate"].includes(normalized)) return "Medium";
  if (["hard", "advanced"].includes(normalized)) return "Hard";
  return null;
}

function shuffle(items, random) {
  const shuffled = [...items];
  for (let index = shuffled.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

export function filterRecommendationCandidates({
  problems,
  userTopics,
  attemptedProblemIds,
  maxCandidates = ananyaAiConfig.maxCandidates,
  random = Math.random,
}) {
  const attempted = new Set(attemptedProblemIds);
  const topicRatings = new Map(
    userTopics.map((row) => [canonicalTopic(row.topic?.slug ?? row.slug), Number(row.rating) || 0]),
  );
  const topicNames = new Map(
    userTopics.map((row) => [canonicalTopic(row.topic?.slug ?? row.slug), row.topic?.name ?? row.name ?? ""]),
  );
  const eligible = [];

  for (const problem of problems) {
    const slug = canonicalTopic(problem.dsaTopic?.slug ?? problem.topicSlug);
    if (!problem.isPublished || attempted.has(problem.id) || !topicRatings.has(slug)) continue;

    const difficulty = normalizeDifficulty(problem.difficulty);
    if (!difficulty) continue;
    eligible.push({
      problem,
      slug,
      topic: topicNames.get(slug) || problem.dsaTopic?.name || slug,
      difficulty,
      rating: topicRatings.get(slug),
    });
  }

  const byTopic = new Map();
  for (const item of eligible) {
    if (!byTopic.has(item.slug)) byTopic.set(item.slug, []);
    byTopic.get(item.slug).push(item);
  }

  const filtered = [];
  for (const [slug, topicProblems] of byTopic) {
    const rating = topicRatings.get(slug);
    const inWindow = topicProblems.filter(
      ({ difficulty }) => Math.abs(DIFFICULTY_RATINGS[difficulty] - rating) <= 200,
    );
    const pool =
      inWindow.length > 0
        ? inWindow
        : topicProblems.filter((item) => {
            const distance = Math.abs(DIFFICULTY_RATINGS[item.difficulty] - rating);
            return distance === Math.min(...topicProblems.map((candidate) =>
              Math.abs(DIFFICULTY_RATINGS[candidate.difficulty] - rating),
            ));
          });
    filtered.push(...pool);
  }

  return shuffle(filtered, random)
    .slice(0, maxCandidates)
    .map(({ problem, topic, difficulty }) => ({
      id: problem.problemNumber,
      problemId: problem.id,
      slug: problem.slug,
      title: problem.title,
      topic,
      difficulty,
      summary: problem.summary ?? null,
    }));
}

export class InvalidAnanyaOutputError extends Error {
  constructor() {
    super("The AI returned an invalid recommendation.");
    this.name = "InvalidAnanyaOutputError";
    this.code = "AI_INVALID_OUTPUT";
    this.retryable = true;
  }
}

export function validateAnanyaReply(content, candidates) {
  let text = String(content ?? "").trim();
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) text = fenced[1].trim();
  // Some models add a sentence around the JSON; keep only the object.
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) text = text.slice(start, end + 1);

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new InvalidAnanyaOutputError();
  }
  if (!parsed || !Number.isInteger(parsed.problem_id)) {
    throw new InvalidAnanyaOutputError();
  }
  const candidate = candidates.find(({ id }) => id === parsed.problem_id);
  if (!candidate) throw new InvalidAnanyaOutputError();
  if (parsed.reason !== undefined && typeof parsed.reason !== "string") {
    throw new InvalidAnanyaOutputError();
  }

  const reason = String(parsed.reason ?? "").trim().slice(0, 200) || DEFAULT_REASON;
  return { candidate, reason };
}

function buildUserMessage({ recentSubmissions, userTopics, candidates }) {
  const results = recentSubmissions.map((submission) => {
    const topic = submission.problem?.dsaTopic?.name || "Unknown topic";
    const difficulty = normalizeDifficulty(submission.problem?.difficulty) || "Unknown";
    const result = String(submission.status).toUpperCase() === "ACCEPTED" ? "passed" : "not passed";
    return `${topic} | ${difficulty} | ${result}`;
  });
  const ratings = userTopics.map((row) => {
    const topic = row.topic?.name || row.topic?.slug || "Unknown topic";
    const level = normalizeDifficulty(row.level) || "Easy";
    return `${topic} | ${level} | rating ${Number(row.rating) || 0}`;
  });
  const publicCandidates = candidates.map(({ id, title, topic, difficulty, summary }) => ({
    id,
    title,
    topic,
    difficulty,
    summary,
  }));

  return [
    "RECENT RESULTS:",
    results.length ? results.join("\n") : "No recent results.",
    "",
    "TOPIC RATINGS:",
    ratings.length ? ratings.join("\n") : "No topic ratings.",
    "",
    "CANDIDATES:",
    JSON.stringify(publicCandidates),
  ].join("\n");
}

async function findExisting(db, userId, istDate) {
  return db.aiRecommendation.findUnique({
    where: { userId_istDate: { userId, istDate } },
    select: {
      istDate: true,
      problemId: true,
      reason: true,
      source: true,
      problem: { select: PROBLEM_RESPONSE_SELECT },
    },
  });
}

function responseFromRow(row) {
  return {
    status: "ok",
    date: row.istDate,
    problemId: row.problemId,
    slug: row.problem.slug,
    title: row.problem.title,
    topic: row.problem.dsaTopic?.name || "Other",
    difficulty: normalizeDifficulty(row.problem.difficulty) || row.problem.difficulty,
    reason: row.reason || DEFAULT_REASON,
    source: row.source,
  };
}

async function reserveCall(db, { userId, istDate, attempt, config }) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext('ananya_ai_daily_call_limit'), hashtext(${istDate})) IS NULL AS locked`;
    const count = await tx.aiCallLog.count({ where: { istDate } });
    if (count >= config.dailyCallLimit) return null;
    // Failed calls count too: while the provider is down, one learner who keeps
    // asking must not use up everyone's calls for the day.
    if (config.userDailyCallLimit !== undefined) {
      const own = await tx.aiCallLog.count({ where: { userId, istDate } });
      if (own >= config.userDailyCallLimit) return null;
    }
    const row = await tx.aiCallLog.create({
      data: {
        userId,
        istDate,
        provider: config.providerName,
        model: config.model,
        ok: false,
        attempt,
      },
      select: { id: true },
    });
    return row.id;
  });
}

function attemptErrorCode(error) {
  if (error instanceof InvalidAnanyaOutputError) return error.code;
  if (error instanceof AnanyaAiError) return error.code;
  return "AI_REQUEST_FAILED";
}

export function createAnanyaRecommendationService({
  db = prisma,
  config = ananyaAiConfig,
  aiAdapter = requestAnanyaCompletion,
  random = Math.random,
} = {}) {
  return {
    async recommendDailyProblem({ userId, now = new Date() }) {
      const istDate = getIstDate(now, config.timeZone);
      const existing = await findExisting(db, userId, istDate);
      // Only AI picks are served. Rows saved by the old random fallback are replaced.
      if (existing?.source === "ai") return responseFromRow(existing);

      const [recentSubmissions, userTopics, attemptedRows] = await Promise.all([
        db.submission.findMany({
          where: { userId },
          orderBy: { createdAt: "desc" },
          take: 15,
          select: {
            problemId: true,
            status: true,
            createdAt: true,
            mode: true,
            problem: {
              select: {
                difficulty: true,
                dsaTopic: { select: { name: true, slug: true } },
              },
            },
          },
        }),
        db.userTopic.findMany({
          where: { userId },
          select: {
            level: true,
            rating: true,
            topic: { select: { id: true, name: true, slug: true } },
          },
        }),
        db.submission.findMany({
          where: { userId },
          distinct: ["problemId"],
          select: { problemId: true },
        }),
      ]);

      const topicIds = [...new Set(userTopics.map(({ topic }) => topic.id))];
      const problems =
        topicIds.length > 0
          ? await db.problem.findMany({
              where: { isPublished: true, dsaTopicId: { in: topicIds } },
              select: {
                id: true,
                problemNumber: true,
                slug: true,
                title: true,
                difficulty: true,
                summary: true,
                isPublished: true,
                dsaTopic: { select: { name: true, slug: true } },
              },
            })
          : [];
      const candidates = filterRecommendationCandidates({
        problems,
        userTopics,
        attemptedProblemIds: attemptedRows.map(({ problemId }) => problemId),
        maxCandidates: config.maxCandidates,
        random,
      });

      if (candidates.length === 0) {
        return { status: "no_candidates", message: NO_CANDIDATES_MESSAGE };
      }

      if (!config.baseUrl || !config.apiKey || !config.model) {
        throw new AnanyaUnavailableError("AI_NOT_CONFIGURED");
      }

      let recommendation = null;
      let failureCode = "AI_UNAVAILABLE";
      const callCount = await db.aiCallLog.count({ where: { istDate } });

      if (callCount >= config.dailyCallLimit) {
        failureCode = "AI_DAILY_LIMIT";
      } else {
        const messages = [
          { role: "system", content: SYSTEM_MESSAGE },
          {
            role: "user",
            content: buildUserMessage({ recentSubmissions, userTopics, candidates }),
          },
        ];

        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const logId = await reserveCall(db, { userId, istDate, attempt, config });
          if (!logId) {
            if (attempt === 1) failureCode = "AI_DAILY_LIMIT";
            break;
          }
          const startedAt = Date.now();
          let tokenUsage = { inputTokens: null, outputTokens: null };
          try {
            const completion = await aiAdapter({
              config,
              messages,
            });
            tokenUsage = {
              inputTokens: completion.inputTokens ?? null,
              outputTokens: completion.outputTokens ?? null,
            };
            const validated = validateAnanyaReply(completion.content, candidates);
            await db.aiCallLog.update({
              where: { id: logId },
              data: {
                ok: true,
                attempt,
                latencyMs: Date.now() - startedAt,
                ...tokenUsage,
                error: null,
              },
            });
            recommendation = { ...validated, source: "ai" };
            break;
          } catch (error) {
            const retryable = error?.retryable === true;
            await db.aiCallLog.update({
              where: { id: logId },
              data: {
                ok: false,
                attempt,
                latencyMs: Date.now() - startedAt,
                ...tokenUsage,
                error: attemptErrorCode(error),
              },
            });
            if (!retryable || attempt === 2) break;
          }
        }
      }

      if (!recommendation) throw new AnanyaUnavailableError(failureCode);

      if (existing) {
        await db.aiRecommendation.deleteMany({ where: { userId, istDate, source: "fallback" } });
      }
      await db.aiRecommendation.createMany({
        data: [{
          userId,
          istDate,
          problemId: recommendation.candidate.problemId,
          reason: recommendation.reason,
          source: recommendation.source,
          modelUsed: config.model,
        }],
        skipDuplicates: true,
      });
      const saved = await findExisting(db, userId, istDate);
      if (!saved) throw new Error("Recommendation was not available after insert.");
      return responseFromRow(saved);
    },
  };
}

export const ananyaRecommendationService = createAnanyaRecommendationService();
