import { getISTDateString } from "../services/streakService.js";

export function getSuccessfulSubmissionActivity(submissions) {
  const activity = {};

  for (const submission of submissions) {
    if (
      String(submission.status).toUpperCase() !== "ACCEPTED" ||
      submission.totalCount <= 0 ||
      submission.passedCount !== submission.totalCount
    ) {
      continue;
    }

    const date = new Date(submission.createdAt);
    if (Number.isNaN(date.getTime())) continue;

    const day = getISTDateString(date);
    activity[day] = (activity[day] || 0) + 1;
  }

  return activity;
}
