// The web app's session lives in an HttpOnly cookie, so a script injected into
// the page can never read it (SEC-001). Other API clients keep using
// "Authorization: Bearer <token>".
//
// CSRF: the browser attaches the cookie by itself, so every cookie-authenticated
// request that changes something must also carry the X-Calibr8-Client header.
// Another site cannot add that header without a CORS preflight, which the exact
// origin allow-list (src/app.js) refuses. The cookie is only ever set for
// requests with the header, which also rules out login CSRF.
import { decodeToken } from "./jwt.js";

export const SESSION_COOKIE = "calibr8_session";
const CLIENT_HEADER = "x-calibr8-client";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** True when the request comes from our web client (it always sends the header). */
export const isWebClient = (req) => req.headers?.[CLIENT_HEADER] === "web";

// "none" is only for a frontend on a different site than the API; it requires HTTPS.
function cookieAttributes() {
  const wanted = String(process.env.SESSION_COOKIE_SAMESITE || "lax").trim().toLowerCase();
  const sameSite = ["lax", "strict", "none"].includes(wanted) ? wanted : "lax";
  return { httpOnly: true, sameSite, secure: sameSite === "none" || process.env.NODE_ENV === "production", path: "/api" };
}

/**
 * On a page from an unrelated domain the browser would not send a Lax cookie
 * back, and the user could never stay signed in: such a page gets the token.
 */
const cookieWouldBeLost = (req) => req.headers?.["sec-fetch-site"] === "cross-site" && cookieAttributes().sameSite !== "none";

function readCookie(req) {
  const header = req.headers?.cookie;
  if (typeof header !== "string" || header.length > 16_384) return null;
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === SESSION_COOKIE) return part.slice(at + 1).trim() || null;
  }
  return null;
}

/** The session token of a request: the Bearer header, or the cookie when it may be used. */
export function requestToken(req) {
  const header = req.headers?.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7).trim() || null;
  if (!SAFE_METHODS.has(req.method) && !isWebClient(req)) return null;
  return readCookie(req);
}

/**
 * Body of a response that starts or renews a session. The web client gets the
 * token as a cookie and never in the body; everyone else gets it in the body.
 */
export function deliverSession(req, res, body) {
  if (!isWebClient(req) || cookieWouldBeLost(req)) return body;
  const { token, ...rest } = body;
  res.cookie(SESSION_COOKIE, token, { ...cookieAttributes(), expires: new Date(decodeToken(token).exp * 1000) });
  return { ...rest, session: "cookie" };
}

export function clearSession(req, res) {
  if (isWebClient(req)) res.clearCookie(SESSION_COOKIE, cookieAttributes());
}
