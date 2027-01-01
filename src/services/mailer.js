// Transactional email over an HTTPS API (Resend's request format, which
// EMAIL_API_URL can point elsewhere). Without EMAIL_API_KEY and EMAIL_FROM the
// features that need email answer 503 EMAIL_NOT_CONFIGURED.
import { ApiError } from "../utils/ApiError.js";

const config = () => ({
  key: process.env.EMAIL_API_KEY?.trim(),
  from: process.env.EMAIL_FROM?.trim(),
  url: process.env.EMAIL_API_URL?.trim() || "https://api.resend.com/emails",
});

export function assertEmailConfigured() {
  const { key, from } = config();
  if (!key || !from) throw new ApiError(503, "Email is not available yet.", "EMAIL_NOT_CONFIGURED");
}

/** Throws on failure; the error never contains the address or the message. */
export async function sendEmail({ to, subject, text }) {
  const { key, from, url } = config();
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject, text }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Email provider answered ${response.status}`);
}
