import crypto from 'crypto';
import prisma from '../config/db.js';
import { decodeToken } from './jwt.js';
import { errorLabel } from './errorLabel.js';

// Local cache of revoked token ids -> expiry (ms). Entries are pruned once the
// underlying JWT has expired, since an expired token is rejected anyway.
const revokedCache = new Map();
const P2021_RETRY_COOLDOWN_MS = 60 * 1000;
let persistenceRetryAt = 0;

const canPersist = () => Date.now() >= persistenceRetryAt && Boolean(prisma?.revokedToken);

setInterval(() => {
  const now = Date.now();
  for (const [id, exp] of revokedCache) if (exp <= now) revokedCache.delete(id);
}, 60 * 1000).unref?.();

/** Stable identifier for a token: its jti, or a hash of the token for legacy tokens. */
function tokenId(token, payload) {
  if (payload?.jti) return String(payload.jti);
  return `sha256:${crypto.createHash('sha256').update(token).digest('hex')}`;
}

function expiryMs(payload) {
  return payload?.exp ? payload.exp * 1000 : Date.now() + 24 * 60 * 60 * 1000;
}

function handlePersistenceError(err) {
  // P2021: table does not exist (migration not applied yet). Back off for a
  // bounded window so migrations applied later recover automatically.
  if (err?.code === 'P2021') {
    persistenceRetryAt = Date.now() + P2021_RETRY_COOLDOWN_MS;
    console.warn('[TokenBlacklist] revoked_tokens table missing; using in-memory revocation only until retry.');
    return;
  }
  console.warn('[TokenBlacklist] Database warning:', errorLabel(err));
}

/**
 * Revoke a token: persists its id + expiry in PostgreSQL and the local cache.
 * The raw token is never stored.
 * @param {string} token
 * @param {object} [decodedPayload]
 * @param {{ required?: boolean }} [options] required: throw when the revocation
 *   could not be stored (after one retry). The local cache only protects this
 *   process until it restarts, so callers that promise "logged out" must know.
 */
export const blacklistToken = async (token, decodedPayload = null, { required = false } = {}) => {
  if (!token) return;

  const payload = decodedPayload || decodeToken(token) || {};
  const jti = tokenId(token, payload);
  const expiresAtMs = expiryMs(payload);

  revokedCache.set(jti, expiresAtMs);

  if (!canPersist()) return;

  const save = () =>
    prisma.revokedToken.upsert({
      where: { jti },
      create: {
        jti,
        userId: payload.id || null,
        expiresAt: new Date(expiresAtMs),
      },
      update: { expiresAt: new Date(expiresAtMs) },
    });
  try {
    await save().catch((err) => {
      if (err?.code === 'P2021') throw err;
      return save(); // one retry: most failures are a dropped connection
    });
  } catch (err) {
    handlePersistenceError(err);
    if (required && err?.code !== 'P2021') throw err;
  }
};

/**
 * Check if a token has been revoked.
 * @param {string} token
 * @param {object} [decodedPayload]
 * @returns {Promise<boolean>}
 */
export const isTokenBlacklisted = async (token, decodedPayload = null) => {
  if (!token) return false;

  const payload = decodedPayload || decodeToken(token);
  const jti = tokenId(token, payload);
  const now = Date.now();

  if (revokedCache.has(jti)) return true;

  if (!canPersist()) return false;

  let revoked;
  try {
    revoked = await prisma.revokedToken.findUnique({
      where: { jti },
      select: { expiresAt: true },
    });
  } catch (err) {
    handlePersistenceError(err);
    // Fail closed: a revocation that cannot be checked is not assumed absent
    // (P2021 = table missing degrades to memory only for the retry window).
    if (err?.code !== 'P2021') throw err;
    return false;
  }

  if (revoked && revoked.expiresAt.getTime() > now) {
    revokedCache.set(jti, revoked.expiresAt.getTime());
    return true;
  }

  return false;
};

/**
 * Deletes expired one-time rows (password reset links, GitHub link states).
 * They are never accepted after expiry; without this they stayed until the
 * next person asked for one. Safe to call periodically.
 */
export const purgeExpiredOneTimeRows = async (now = new Date()) => {
  const expired = { where: { expiresAt: { lt: now } } };
  await Promise.all([
    prisma.passwordResetToken.deleteMany(expired),
    prisma.githubOAuthState.deleteMany(expired),
  ]);
};

/** Deletes expired revocation rows. Safe to call periodically. */
export const purgeExpiredRevokedTokens = async () => {
  if (!canPersist()) return 0;
  try {
    const { count } = await prisma.revokedToken.deleteMany({
      where: { expiresAt: { lte: new Date() } },
    });
    return count;
  } catch (err) {
    handlePersistenceError(err);
    return 0;
  }
};
