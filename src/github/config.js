// Reads and checks every setting the GitHub integration needs.
// Fails at startup (not at first login) if something is missing.

export function loadGithubConfig(env = process.env) {
  const need = (key) => {
    const v = env[key];
    if (!v) throw new Error(`Missing environment variable ${key}`);
    return v;
  };

  const tokenKey = Buffer.from(need('TOKEN_ENCRYPTION_KEY'), 'base64');
  if (tokenKey.length !== 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)');
  }

  const backendUrl = env.BACKEND_URL || (env.NODE_ENV === 'production' ? '' : 'http://localhost:3000');
  const callbackUrl = env.GITHUB_CALLBACK_URL ||
    `${backendUrl.replace(/\/+$/, '')}/api/social/github/callback`;

  return {
    clientId: need('GITHUB_CLIENT_ID'),
    clientSecret: need('GITHUB_CLIENT_SECRET'),
    callbackUrl,
    frontendUrl: need('FRONTEND_URL').replace(/\/$/, ''), // e.g. https://calibr8.app
    serverToken: env.GITHUB_TOKEN || null, // fallback token for refreshes
    tokenKey,
    sessionSecret: env.SESSION_SECRET || need('OAUTH_STATE_SECRET'),
    // Organization memberships are fetched from GitHub's public-user endpoint.
    // No `repo` or `read:org` scope: private repository code and memberships stay private.
    scopes: 'read:user user:email',
    refreshHours: Number(env.GITHUB_REFRESH_HOURS || 12),
    manualCooldownMs: Number(env.GITHUB_MANUAL_COOLDOWN_MIN || 10) * 60_000,
    stateTtlMs: 10 * 60_000,
    cookieSecure: env.NODE_ENV === 'production',
  };
}
