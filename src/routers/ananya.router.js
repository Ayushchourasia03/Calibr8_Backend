import { Router } from "express";
import { protect } from "../middlewares/auth.middleware.js";
import { createRateLimiter } from "../middlewares/rateLimit.middleware.js";
import { clientIpKey } from "../utils/clientIp.js";
import { ananyaRecommendationService } from "../services/ananyaRecommendationService.js";

const router = Router();

const recommendationLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 5,
  keyGenerator: (req) => `ananya:${req.user?.id || clientIpKey(req)}`,
  message: "You can request at most 5 daily recommendations per minute.",
  code: "ANANYA_RATE_LIMITED",
  name: "ananya_recommendation",
});

router.post("/daily-recommendation", protect, recommendationLimiter, async (req, res, next) => {
  try {
    res.status(200).json(
      await ananyaRecommendationService.recommendDailyProblem({ userId: req.user.id }),
    );
  } catch (error) {
    next(error);
  }
});

router.use((error, req, res, next) => {
  if (req.path !== "/daily-recommendation") return next(error);
  const status = Number(error?.status) || 500;
  const code = typeof error?.code === "string" ? error.code : "INTERNAL_ERROR";
  // Standard error shape; `error` kept for clients written against the older one.
  res.status(status).json({
    success: false,
    code,
    error: code,
    message: status >= 500 ? "The daily recommendation is temporarily unavailable." : error.message,
  });
});

export default router;
