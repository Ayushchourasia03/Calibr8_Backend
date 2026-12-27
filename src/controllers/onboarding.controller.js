import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { tierForRating } from "../utils/userHeaderStats.js";
import { canonicalTopic } from "../config/topicAliases.js";

/**
 * POST /api/onboarding or PUT /api/onboarding/levels
 * Completes the authenticated user's onboarding calibration and sets topic difficulty levels.
 */
export const onboard = async (req, res, next) => {
  try {
    const userId = req.user.id;
    let { difficulty, topicIds, topicSelections, topicLevels, beginner } =
      req.body ?? {};

    // Difficulty normalization and score lookup maps
    const difficultyNormalize = {
      easy: "easy",
      beginner: "easy",
      medium: "medium",
      mid: "medium",
      intermediate: "medium",
      hard: "hard",
      advanced: "hard",
    };
    const normalizeLevel = (value) => {
      const key = String(value).toLowerCase();
      return Object.hasOwn(difficultyNormalize, key) ? difficultyNormalize[key] : undefined;
    };
    const ratingMap = {
      easy: 800,
      medium: 1200,
      hard: 1600,
    };

    // 1-Click beginner preset
    if (beginner === true) {
      difficulty = "easy";
      topicIds = "all";
    }

    // Support topicLevels alias from dashboard [{ topicId, level }]
    if (Array.isArray(topicLevels) && topicLevels.length > 0) {
      topicSelections = topicLevels.map((item) => ({
        topicId: item?.topicId,
        difficulty: item?.level || item?.difficulty || "easy",
      }));
    }

    // SA-L5: there are only a few dozen DSA topics; a longer list is never
    // legitimate and would turn into an oversized IN (...) query.
    const MAX_TOPIC_ENTRIES = 100;
    for (const list of [topicSelections, topicLevels, topicIds]) {
      if (Array.isArray(list) && list.length > MAX_TOPIC_ENTRIES) {
        throw new ApiError(400, `At most ${MAX_TOPIC_ENTRIES} topics can be submitted.`, "TOO_MANY_TOPICS");
      }
    }

    let resolvedTopicIdentifiers = [];
    const levelByTopicIdentifier = new Map();

    if (Array.isArray(topicSelections) && topicSelections.length > 0) {
      resolvedTopicIdentifiers = topicSelections.map((item) => {
        const id = typeof item === "string" ? item : item?.topicId;
        if (typeof id !== "string" || !id || id.length > 100) {
          throw new ApiError(400, "One or more topic IDs are invalid.");
        }
        const rawLevel =
          item && typeof item === "object"
            ? item.difficulty || item.level || "easy"
            : "easy";
        // Only the three known levels are ever stored.
        const level = normalizeLevel(rawLevel);
        if (!level) {
          throw new ApiError(400, "Topic level must be one of: easy, medium, hard.");
        }
        levelByTopicIdentifier.set(id, level);
        return id;
      });
    } else if (Array.isArray(topicIds)) {
      if (topicIds.some((id) => typeof id !== "string" || !id || id.length > 100)) {
        throw new ApiError(400, "One or more topic IDs are invalid.");
      }
      resolvedTopicIdentifiers = [...topicIds];
    }

    // The learner catalog remains the onboarding UI source; persisted UserTopic
    // rows use only canonical DsaTopic ids.
    if (
      topicIds === "all" ||
      (difficulty && resolvedTopicIdentifiers.length === 0)
    ) {
      const learnerTopics = await prisma.topic.findMany({
        where: { category: { equals: "DSA", mode: "insensitive" } },
        orderBy: { name: "asc" },
      });
      resolvedTopicIdentifiers = learnerTopics.map((topic) => topic.slug);
    }

    // Validate that at least 1 topic is selected
    if (
      !Array.isArray(resolvedTopicIdentifiers) ||
      resolvedTopicIdentifiers.length < 1
    ) {
      throw new ApiError(400, "Please select at least 1 topic.");
    }

    const uniqueTopicIdentifiers = [...new Set(resolvedTopicIdentifiers)];
    const learnerTopics = await prisma.topic.findMany({
      where: {
        category: { equals: "DSA", mode: "insensitive" },
        OR: [
          { id: { in: uniqueTopicIdentifiers } },
          { slug: { in: uniqueTopicIdentifiers } },
        ],
      },
    });
    const learnerTopicByIdentifier = new Map();
    learnerTopics.forEach((topic) => {
      learnerTopicByIdentifier.set(topic.id, topic);
      learnerTopicByIdentifier.set(topic.slug, topic);
    });

    const canonicalSlugByIdentifier = new Map(
      uniqueTopicIdentifiers.map((identifier) => [
        identifier,
        canonicalTopic(learnerTopicByIdentifier.get(identifier)?.slug ?? identifier),
      ]),
    );
    const canonicalSlugs = [...new Set(canonicalSlugByIdentifier.values())];
    const canonicalTopics = await prisma.dsaTopic.findMany({
      where: {
        slug: { in: canonicalSlugs },
        problems: { some: { isPublished: true } },
      },
      select: { id: true, slug: true },
    });
    const canonicalTopicBySlug = new Map(canonicalTopics.map((topic) => [topic.slug, topic]));
    if (canonicalSlugs.some((slug) => !canonicalTopicBySlug.has(slug))) {
      throw new ApiError(400, "One or more selected topics have no published problems.", "TOPIC_MAPPING_MISSING");
    }

    const resolvedTopicIds = canonicalSlugs.map((slug) => canonicalTopicBySlug.get(slug).id);
    const levelByTopicId = new Map();
    for (const identifier of uniqueTopicIdentifiers) {
      const level = levelByTopicIdentifier.get(identifier);
      if (level) {
        const topicId = canonicalTopicBySlug.get(canonicalSlugByIdentifier.get(identifier)).id;
        levelByTopicId.set(topicId, level);
      }
    }

    // Topics without an explicit level inherit the request-level difficulty.
    // (Previously they were counted as "easy", so { difficulty: "hard",
    // topicIds: [...] } silently produced an 800 rating.)
    const baseDifficulty = normalizeLevel(difficulty || "easy");
    if (!baseDifficulty) {
      throw new ApiError(
        400,
        "difficulty must be one of: easy (beginner), medium (mid), hard (advanced).",
      );
    }
    for (const topicId of resolvedTopicIds) {
      if (!levelByTopicId.get(topicId)) {
        levelByTopicId.set(topicId, baseDifficulty);
      }
    }

    // Calculate rating (average of per-topic levels) and overall difficulty
    let totalScore = 0;
    for (const level of levelByTopicId.values()) {
      const norm = difficultyNormalize[String(level).toLowerCase()] || "easy";
      totalScore += ratingMap[norm] || 800;
    }
    const rating = Math.round(totalScore / levelByTopicId.size);
    let normalizedDifficulty;
    if (rating >= 1400) normalizedDifficulty = "hard";
    else if (rating >= 1000) normalizedDifficulty = "medium";
    else normalizedDifficulty = "easy";

    // Persist changes in a single database transaction
    const updatedUser = await prisma.$transaction(async (tx) => {
      // 1. Update user fields. Calibration only seeds the starting rating:
      //    once the user has solved a problem, the rating is earned and can
      //    no longer be overwritten by self-assessment (topic levels and the
      //    difficulty preference can still be changed).
      const solvedCount = await tx.userProblemProgress.count({ where: { userId } });
      const data = { difficulty: normalizedDifficulty, onboarded: true };
      if (solvedCount === 0) {
        data.rating = rating;
        data.tier = tierForRating(rating);
      }
      await tx.user.update({
        where: { id: userId },
        data,
      });

      // 2. Remove existing topic associations
      const priorTopics = await tx.userTopic.findMany({
        where: { userId },
        select: { topicId: true, rating: true, solves: true },
      });
      const priorByTopicId = new Map(priorTopics.map((topic) => [topic.topicId, topic]));
      await tx.userTopic.deleteMany({ where: { userId } });

      // 3. Insert newly calibrated topic selections
      await tx.userTopic.createMany({
        data: resolvedTopicIds.map((topicId) => {
          const level = levelByTopicId.get(topicId) || normalizedDifficulty || "easy";
          const prior = priorByTopicId.get(topicId);
          return {
            userId,
            topicId,
            level: { easy: "Easy", medium: "Medium", hard: "Hard" }[level],
            // A rating earned from rated solves is kept; a self-assessed one
            // follows the newly chosen level.
            rating: prior?.solves > 0 ? prior.rating : ratingMap[level],
            solves: prior?.solves ?? 0,
          };
        }),
      });

      // 4. Return updated user profile
      return tx.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          name: true,
          difficulty: true,
          rating: true,
          onboarded: true,
          preferredLanguage: true,
          createdAt: true,
          updatedAt: true,
          topics: {
            include: {
              topic: true,
            },
          },
        },
      });
    });

    res.status(200).json({ success: true, user: updatedUser });
  } catch (err) {
    next(err);
  }
};

/**
 * GET /api/onboarding/status
 * Returns onboarding calibration status and selected topics for the authenticated user.
 */
export const getStatus = async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        id: true,
        email: true,
        name: true,
        difficulty: true,
        rating: true,
        onboarded: true,
        preferredLanguage: true,
        topics: {
          include: {
            topic: true,
          },
        },
      },
    });

    if (!user) {
      throw new ApiError(404, "User not found.");
    }

    res.status(200).json({ success: true, user });
  } catch (err) {
    next(err);
  }
};

/**
 * PATCH /api/onboarding/language
 * Updates preferred programming language during or after onboarding.
 */
export const updateLanguage = async (req, res, next) => {
  try {
    const { language } = req.body ?? {};
    const allowed = ["cpp", "c", "java", "python", "javascript"];
    const normalized = String(language || "")
      .trim()
      .toLowerCase();

    if (!allowed.includes(normalized)) {
      throw new ApiError(
        400,
        `Invalid language. Allowed options: ${allowed.join(", ")}`,
      );
    }

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: { preferredLanguage: normalized },
      select: {
        id: true,
        preferredLanguage: true,
      },
    });

    res.status(200).json({
      success: true,
      language: updated.preferredLanguage,
    });
  } catch (err) {
    next(err);
  }
};
