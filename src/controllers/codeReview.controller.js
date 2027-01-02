import { codeReviewService } from "../services/codeReviewService.js";

/** GET /api/execution/submissions/:id/review — null until the submission has been reviewed. */
export const getSubmissionReview = async (req, res, next) => {
  try {
    res.status(200).json({ success: true, review: await codeReviewService.get({ userId: req.user.id, submissionId: req.params.id }) });
  } catch (err) {
    next(err);
  }
};

/** POST /api/execution/submissions/:id/review { approach } */
export const reviewSubmission = async (req, res, next) => {
  try {
    const review = await codeReviewService.review({ userId: req.user.id, submissionId: req.params.id, explanation: req.body?.approach });
    res.status(200).json({ success: true, review });
  } catch (err) {
    next(err);
  }
};
