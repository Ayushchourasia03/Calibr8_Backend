import crypto from "crypto";
import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { errorLabel } from "../utils/errorLabel.js";
import { requireEmail } from "../utils/validation.js";
import { hashPassword } from "../utils/bcrypt.js";
import { securityEvent } from "../utils/securityLog.js";
import { clearFailedLogins } from "../middlewares/rateLimit.middleware.js";
import { assertEmailConfigured, sendEmail } from "../services/mailer.js";
import { accountRef, validatePassword } from "./auth.controller.js";

const TOKEN_MINUTES = 30;
const MAX_LIVE_TOKENS = 3; // emails per account within TOKEN_MINUTES

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

/** First configured frontend origin. Read from the configuration, never from the request. */
function frontendOrigin() {
  const first = (process.env.FRONTEND_URL || "").split(",")[0].trim();
  if (first) return new URL(first).origin;
  // Startup refuses production without FRONTEND_URL; never email a localhost link there.
  if (process.env.NODE_ENV === "production") throw new Error("FRONTEND_URL is not set");
  return "http://localhost:5173";
}

async function sendResetLink(email) {
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true } });
  if (!user) return;
  const now = new Date();
  await prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lt: now } } });
  if ((await prisma.passwordResetToken.count({ where: { userId: user.id } })) >= MAX_LIVE_TOKENS) return;
  const token = crypto.randomBytes(32).toString("base64url");
  await prisma.passwordResetToken.create({
    data: { tokenHash: hashToken(token), userId: user.id, expiresAt: new Date(now.getTime() + TOKEN_MINUTES * 60_000) },
  });
  // In the fragment, so the token never reaches a server log or a Referer header.
  const link = `${frontendOrigin()}/reset-password#token=${token}`;
  await sendEmail({
    to: user.email,
    subject: "Reset your Calibr8 password",
    text: `Someone asked to reset the password of your Calibr8 account.\n\nChoose a new password here (the link works once, for ${TOKEN_MINUTES} minutes):\n${link}\n\nIf this was not you, ignore this email. Your password has not changed.`,
  });
}

/**
 * POST /api/auth/forgot-password { email }
 * Always the same answer, sent before the account is looked up, so neither the
 * body nor the timing says whether the email has an account.
 */
export const forgotPassword = async (req, res, next) => {
  try {
    assertEmailConfigured();
    const email = requireEmail(req.body?.email);
    await prisma.passwordResetToken.findFirst({ select: { tokenHash: true } }); // fails for everyone alike when the table is missing
    res.status(202).json({ success: true, message: "If that email has an account, a reset link is on its way." });
    securityEvent("password_reset_requested", { req, account: accountRef(email) });
    sendResetLink(email).catch((err) => console.error("[Password reset] Could not send a link:", errorLabel(err)));
  } catch (err) {
    next(err);
  }
};

/**
 * POST /api/auth/reset-password { token, newPassword }
 * Uses the link once, sets the password and ends every session. Also gives a
 * Google / GitHub account its first password: the link proves the email is theirs.
 */
export const resetPassword = async (req, res, next) => {
  try {
    const { token, newPassword } = req.body ?? {};
    const invalid = () => new ApiError(400, "This reset link has expired or was already used. Ask for a new one.", "RESET_LINK_INVALID");
    if (typeof token !== "string" || !/^[\w-]{43}$/.test(token)) throw invalid();
    const row = await prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashToken(token) },
      select: { expiresAt: true, user: { select: { id: true, email: true, name: true } } },
    });
    if (!row || row.expiresAt <= new Date()) throw invalid();
    validatePassword(newPassword, row.user.email, row.user.name); // a weak choice does not use up the link
    const passwordHash = await hashPassword(newPassword);
    const unlinked = await prisma.$transaction(async (tx) => {
      // Deleting claims the link: of two simultaneous requests only one continues.
      const claimed = await tx.passwordResetToken.deleteMany({ where: { tokenHash: hashToken(token) } });
      if (claimed.count === 0) throw invalid();
      await tx.passwordResetToken.deleteMany({ where: { userId: row.user.id } });
      await tx.user.update({
        where: { id: row.user.id },
        data: { passwordHash, tokenVersion: { increment: 1 } },
        select: { id: true },
      });
      // Registration does not prove the email, so someone may have created this
      // account with another person's address and connected their own Google or
      // GitHub. The reset proves the address: whoever holds it decides again
      // which sign-ins to connect, and an earlier one stops working.
      const { count } = await tx.socialAccount.deleteMany({ where: { userId: row.user.id } });
      return count;
    });
    clearFailedLogins(row.user.email);
    securityEvent("sessions_revoked", { req, reason: "password_reset" });
    res.status(200).json({
      success: true,
      message: unlinked
        ? "Your password was changed. Log in with the new one, then connect Google or GitHub again from your profile if you use them."
        : "Your password was changed. Log in with the new one.",
      disconnectedSignIns: unlinked,
    });
  } catch (err) {
    next(err);
  }
};
