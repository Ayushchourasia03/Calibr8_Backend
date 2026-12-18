// PostgreSQL store. Pass any object with `query(text, params)` returning { rows },
// e.g. `new pg.Pool({ connectionString: process.env.DATABASE_URL })`.
// Tables: sql/001_github.sql.

const ms = (d) => (d ? new Date(d).getTime() : null);
const ts = (n) => (n == null ? null : new Date(n));

const userFromRow = (r) => r && ({
  id: r.id, email: r.email, emailVerified: r.email_verified, name: r.name, avatarUrl: r.avatar_url,
  bio: r.bio, location: r.location, website: r.website, company: r.company,
  authMethods: r.auth_methods || [], createdAt: r.created_at?.toISOString?.() ?? r.created_at,
});

const accFromRow = (r) => r && ({
  userId: r.user_id, githubId: Number(r.github_id), nodeId: r.node_id, login: r.login,
  tokenEnc: r.token_enc, scopes: r.scopes, tokenValid: r.token_valid,
  linkedAt: r.linked_at?.toISOString?.() ?? r.linked_at,
  lastFetchedAt: ms(r.last_fetched_at), lastManualRefreshAt: ms(r.last_manual_refresh_at),
  nextRefreshAt: ms(r.next_refresh_at), lastError: r.last_error, profile: r.profile,
});

const USER_COLS = {
  email: 'email', emailVerified: 'email_verified', name: 'name', avatarUrl: 'avatar_url', bio: 'bio',
  location: 'location', website: 'website', company: 'company', authMethods: 'auth_methods',
};

export function createPgStore(pool) {
  const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;

  return {
    async findUserById(id) { return userFromRow(await one('SELECT * FROM users WHERE id = $1', [id])); },
    async findUserByEmail(email) {
      return userFromRow(await one('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]));
    },
    async createUser(d) {
      return userFromRow(await one(
        `INSERT INTO users (email, email_verified, name, avatar_url, auth_methods)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [d.email?.toLowerCase() || null, Boolean(d.emailVerified), d.name || null, d.avatarUrl || null, d.authMethods || []],
      ));
    },
    async updateUser(id, patch) {
      const keys = Object.keys(patch).filter((k) => USER_COLS[k]);
      if (!keys.length) return this.findUserById(id);
      const sets = keys.map((k, i) => `${USER_COLS[k]} = $${i + 2}`).join(', ');
      const vals = keys.map((k) => (k === 'email' && patch[k] ? patch[k].toLowerCase() : patch[k]));
      return userFromRow(await one(`UPDATE users SET ${sets} WHERE id = $1 RETURNING *`, [id, ...vals]));
    },

    async findGithubByGithubId(githubId) {
      return accFromRow(await one('SELECT * FROM github_accounts WHERE github_id = $1', [githubId]));
    },
    async findGithubByUserId(userId) {
      return accFromRow(await one('SELECT * FROM github_accounts WHERE user_id = $1', [userId]));
    },
    async saveGithub(a) {
      try {
        await pool.query(
          `INSERT INTO github_accounts (user_id, github_id, node_id, login, token_enc, scopes, token_valid,
             linked_at, last_fetched_at, last_manual_refresh_at, next_refresh_at, last_error, profile)
           VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz, now()),$9,$10,COALESCE($11::timestamptz, now()),$12,$13)
           ON CONFLICT (user_id) DO UPDATE SET
             github_id = EXCLUDED.github_id, node_id = EXCLUDED.node_id, login = EXCLUDED.login,
             token_enc = EXCLUDED.token_enc, scopes = EXCLUDED.scopes, token_valid = EXCLUDED.token_valid,
             last_fetched_at = EXCLUDED.last_fetched_at, last_manual_refresh_at = EXCLUDED.last_manual_refresh_at,
             next_refresh_at = EXCLUDED.next_refresh_at, last_error = EXCLUDED.last_error, profile = EXCLUDED.profile`,
          [a.userId, a.githubId, a.nodeId, a.login, a.tokenEnc ?? null, a.scopes ?? null, a.tokenValid ?? true,
            a.linkedAt ?? null, ts(a.lastFetchedAt), ts(a.lastManualRefreshAt), ts(a.nextRefreshAt),
            a.lastError ? JSON.stringify(a.lastError) : null, a.profile ? JSON.stringify(a.profile) : null],
        );
      } catch (e) {
        if (e.code === '23505') throw Object.assign(new Error('duplicate github_id'), { code: 'GITHUB_ALREADY_LINKED' });
        throw e;
      }
    },
    async deleteGithubByUserId(userId) { await pool.query('DELETE FROM github_accounts WHERE user_id = $1', [userId]); },
    async listDueGithub(nowMs, limit) {
      const { rows } = await pool.query(
        `SELECT * FROM github_accounts WHERE next_refresh_at <= $1 ORDER BY next_refresh_at LIMIT $2`,
        [ts(nowMs), limit],
      );
      return rows.map(accFromRow);
    },

    async saveOAuthState(state, payload, expiresAt) {
      await pool.query('INSERT INTO oauth_states (state, payload, expires_at) VALUES ($1, $2, $3)',
        [state, JSON.stringify(payload), ts(expiresAt)]);
    },
    async takeOAuthState(state, nowMs) {
      // DELETE ... RETURNING makes it single-use even with two requests racing.
      const r = await one('DELETE FROM oauth_states WHERE state = $1 RETURNING payload, expires_at', [state]);
      if (Math.random() < 0.05) pool.query('DELETE FROM oauth_states WHERE expires_at < now()').catch(() => {});
      return r && ms(r.expires_at) > nowMs ? r.payload : null;
    },
  };
}
