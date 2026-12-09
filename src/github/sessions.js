// Minimal signed-cookie sessions so the module works on its own.
// If Calibr8 already has sessions/JWT, pass your own { read, create } to the
// routes instead; the GitHub code only needs "who is logged in" and "log this user in".
import crypto from 'node:crypto';

const NAME = 'c8_session';
const STATE_COOKIE = 'c8_gh_state';
const MAX_AGE_S = 30 * 24 * 3600;

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function appendCookie(res, cookie) {
  const prev = res.getHeader('Set-Cookie');
  const list = prev ? (Array.isArray(prev) ? prev : [prev]) : [];
  res.setHeader('Set-Cookie', [...list, cookie]);
}

function cookieAttrs(secure, maxAge) {
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

export function createSessions({ secret, secure }) {
  const sign = (s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');

  return {
    create(res, userId) {
      const exp = Math.floor(Date.now() / 1000) + MAX_AGE_S;
      const body = `${userId}.${exp}`;
      appendCookie(res, `${NAME}=${encodeURIComponent(`${body}.${sign(body)}`)}; ${cookieAttrs(secure, MAX_AGE_S)}`);
    },
    read(req) {
      const raw = parseCookies(req.headers.cookie)[NAME];
      if (!raw) return null;
      const i = raw.lastIndexOf('.');
      const body = raw.slice(0, i), sig = raw.slice(i + 1);
      const good = sign(body);
      if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
      const j = body.lastIndexOf('.');
      const userId = body.slice(0, j), exp = Number(body.slice(j + 1));
      return exp > Date.now() / 1000 ? userId : null;
    },
    // Binds the OAuth `state` to this browser, so a callback link sent by
    // someone else can't log the victim into the attacker's account.
    setState(res, state, ttlMs) {
      appendCookie(res, `${STATE_COOKIE}=${state}; ${cookieAttrs(secure, Math.floor(ttlMs / 1000))}`);
    },
    readState(req) {
      return parseCookies(req.headers.cookie)[STATE_COOKIE] || null;
    },
    clearState(res) {
      appendCookie(res, `${STATE_COOKIE}=; ${cookieAttrs(secure, 0)}`);
    },
  };
}
