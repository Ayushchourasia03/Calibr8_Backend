// In-memory store: for tests and local development only (data is lost on restart).
// Production uses pgStore.js; both implement the same functions.
import crypto from 'node:crypto';

export function createMemoryStore() {
  const users = new Map();
  const github = new Map(); // userId -> account
  const states = new Map();
  const clone = (x) => (x ? structuredClone(x) : null);

  return {
    async findUserById(id) { return clone(users.get(id)); },
    async findUserByEmail(email) {
      const e = email.toLowerCase();
      return clone([...users.values()].find((u) => u.email?.toLowerCase() === e));
    },
    async createUser(data) {
      const u = { id: crypto.randomUUID(), name: null, avatarUrl: null, bio: null, location: null,
        website: null, company: null, ...data, email: data.email?.toLowerCase() || null };
      users.set(u.id, u);
      return clone(u);
    },
    async updateUser(id, patch) {
      const u = { ...users.get(id), ...patch };
      users.set(id, u);
      return clone(u);
    },

    async findGithubByGithubId(githubId) {
      return clone([...github.values()].find((a) => a.githubId === githubId));
    },
    async findGithubByUserId(userId) { return clone(github.get(userId)); },
    async saveGithub(acc) {
      const clash = [...github.values()].find((a) => a.githubId === acc.githubId && a.userId !== acc.userId);
      if (clash) throw Object.assign(new Error('duplicate github_id'), { code: 'GITHUB_ALREADY_LINKED' });
      github.set(acc.userId, clone(acc));
      const user = users.get(acc.userId);
      if (user) user.authMethods = [...new Set([...(user.authMethods || []), 'github'])];
    },
    async updateGithub(acc) {
      if (github.get(acc.userId)?.githubId === acc.githubId) github.set(acc.userId, clone(acc));
    },
    async deleteGithubByUserId(userId) {
      github.delete(userId);
      const user = users.get(userId);
      if (user) user.authMethods = (user.authMethods || []).filter((method) => method !== 'github');
    },
    async listDueGithub(nowMs, limit) {
      return [...github.values()]
        .filter((a) => (a.nextRefreshAt ?? 0) <= nowMs)
        .sort((a, b) => (a.nextRefreshAt ?? 0) - (b.nextRefreshAt ?? 0))
        .slice(0, limit)
        .map(clone);
    },

    async saveOAuthState(state, payload, expiresAt) { states.set(state, { payload, expiresAt }); },
    async takeOAuthState(state, nowMs) {
      const s = states.get(state);
      states.delete(state);
      return s && s.expiresAt > nowMs ? s.payload : null;
    },

    _debug: { users, github, states },
  };
}
