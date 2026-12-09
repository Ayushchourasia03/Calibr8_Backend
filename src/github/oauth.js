// GitHub OAuth App helpers: authorize URL (with PKCE), code exchange, revoke.
import crypto from 'node:crypto';
import { GithubError } from './errors.js';
import { rest } from './client.js';

const b64url = (buf) => buf.toString('base64url');

export function newState() {
  return b64url(crypto.randomBytes(24));
}

export function pkcePair() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function buildAuthorizeUrl(cfg, { state, challenge }) {
  const q = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.callbackUrl,
    scope: cfg.scopes,
    state,
    allow_signup: 'true',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `https://github.com/login/oauth/authorize?${q}`;
}

export async function exchangeCode(cfg, code, verifier) {
  let res;
  try {
    res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'calibr8' },
      body: JSON.stringify({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        redirect_uri: cfg.callbackUrl,
        code_verifier: verifier,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new GithubError('OAUTH_EXCHANGE_FAILED', `Network error: ${e.message}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error || !json.access_token) {
    throw new GithubError('OAUTH_EXCHANGE_FAILED', json.error_description || json.error || `HTTP ${res.status}`);
  }
  return { accessToken: json.access_token, scopes: json.scope || '' };
}

// Who is this token for? Returns the GitHub user plus their verified primary email.
export async function identify(accessToken) {
  const user = await rest('/user', accessToken);
  let emails = [];
  try {
    emails = await rest('/user/emails', accessToken);
  } catch (e) {
    // Token without user:email scope: carry on without emails.
    if (!['FORBIDDEN', 'NOT_FOUND'].includes(e.code)) throw e;
  }
  const primary = emails.find((e) => e.primary && e.verified)?.email || null;
  const verified = emails.filter((e) => e.verified).map((e) => e.email.toLowerCase());
  return { user, primaryEmail: primary?.toLowerCase() || null, verifiedEmails: verified };
}

// Removes Calibr8's authorization from the user's GitHub account (best effort).
export async function revokeGrant(cfg, accessToken) {
  const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64');
  try {
    await fetch(`https://api.github.com/applications/${cfg.clientId}/grant`, {
      method: 'DELETE',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Basic ${basic}`,
        'User-Agent': 'calibr8',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch { /* the link is removed on our side either way */ }
}
