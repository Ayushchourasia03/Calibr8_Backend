import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { installFakeGithub, makeRepos } from './githubFake.js';
import { createGithubService } from '../src/github/service.js';
import { createMemoryStore } from '../src/github/stores/memoryStore.js';
import { createSessions, parseCookies } from '../src/github/sessions.js';
import { makeGithubHandlers } from '../src/github/routes.js';
import { encryptToken, decryptToken } from '../src/github/tokenCrypto.js';
import { streaks, languageShare } from '../src/github/fetchProfile.js';
import { clientOptions, rest } from '../src/github/client.js';
import { loadGithubConfig } from '../src/github/config.js';

clientOptions.baseDelayMs = 1;

const NOW = Date.parse('2026-12-09T06:00:00Z');
const env = {
  GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret',
  GITHUB_CALLBACK_URL: 'https://api.calibr8.app/api/auth/github/callback',
  FRONTEND_URL: 'https://calibr8.app/', GITHUB_TOKEN: 'server-token',
  TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), SESSION_SECRET: 'sess-secret',
};

let gh, store, cfg, svc, clock;
const silent = { warn() {}, error() {} };

beforeEach(() => {
  gh = installFakeGithub();
  store = createMemoryStore();
  cfg = loadGithubConfig(env);
  clock = NOW;
  svc = createGithubService({ cfg, store, now: () => clock, log: silent });

  gh.addUser('asha', {
    id: 101, email: 'asha@college.edu', name: 'Asha Rao', repos: makeRepos(130),
    years: {
      2025: { commits: 300, days: { '2025-12-30': 2, '2025-12-31': 1 } },
      2026: { commits: 500, days: { '2026-01-01': 4, '2026-12-07': 1, '2026-12-08': 3 } },
    },
    readme: '# Hi, I am Asha',
  });
});
afterEach(() => gh.restore());

// Runs the whole browser round trip: start -> GitHub -> callback.
async function oauth(login, { mode = 'login', userId = null } = {}) {
  const { url, state } = await svc.startAuth({ mode, userId });
  return svc.handleCallback({ code: gh.issueCode(login), state, browserState: state, url });
}

// ---------- sign-in / sign-up ----------

test('new GitHub user signs up and gets all data fetched', async () => {
  const r = await oauth('asha');
  assert.equal(r.outcome, 'signed_up');
  const user = await store.findUserById(r.userId);
  assert.equal(user.email, 'asha@college.edu');
  assert.equal(user.emailVerified, true);
  assert.equal(user.name, 'Asha Rao');
  assert.equal(user.company, 'acme');
  assert.deepEqual(user.authMethods, ['github']);

  const p = await svc.getForUser(r.userId);
  assert.equal(p.login, 'asha');
  assert.equal(p.stats.repos, 104);          // 130 repos, 26 forks excluded
  assert.equal(p.stats.forkedRepos, 26);
  assert.equal(p.extra.repos.length, 130);   // pagination: 2 pages fetched
  assert.equal(p.stats.commits, 800);        // both years
  assert.equal(p.stats.contributions, 11);
  assert.equal(p.stats.privateContributions, 8);
  assert.equal(p.heatmap['2025-12-31'], 1);
  assert.equal(p.heatmap['2026-01-01'], 4);
  assert.equal(p.stats.streak, 2);           // Dec 7-8, today (Dec 9) not yet active
  assert.equal(p.stats.longestStreak, 3);    // Dec 30 - Jan 1 across the year boundary
  assert.equal(p.extra.profileReadme, '# Hi, I am Asha');
  assert.deepEqual(p.extra.organizations, [{
    login: 'calibr8',
    name: 'calibr8',
    avatarUrl: 'https://avatars/calibr8',
    url: 'https://github.com/calibr8',
  }]);
  assert.equal(p.extra.languages[0].percent + p.extra.languages[1].percent, 100);
  assert.equal(p.extra.topRepos[0].stars, 128); // highest non-fork
  assert.equal(p.extra.contributedTo.repos[0].fullName, 'big/oss');
  assert.ok(!JSON.stringify(p).includes('tok-'), 'token never leaves the server');

  const acc = await store.findGithubByUserId(r.userId);
  assert.ok(acc.tokenEnc.startsWith('v1:'));
  assert.equal(acc.nextRefreshAt, NOW + 12 * 3_600_000);
});

test('PKCE verifier is sent with the code exchange', async () => {
  await oauth('asha');
  assert.ok(gh.lastExchange.code_verifier.length >= 43);
  assert.equal(gh.lastExchange.redirect_uri, env.GITHUB_CALLBACK_URL);
});

test('returning GitHub user logs into the same account', async () => {
  const first = await oauth('asha');
  const again = await oauth('asha');
  assert.equal(again.outcome, 'logged_in');
  assert.equal(again.userId, first.userId);
  assert.equal(store._debug.users.size, 1);
});

test('GitHub email matches a verified Calibr8 email account: linked, not duplicated', async () => {
  const u = await store.createUser({ email: 'Asha@College.edu', emailVerified: true, name: 'Asha R.', authMethods: ['email'] });
  const r = await oauth('asha');
  assert.equal(r.outcome, 'auto_linked');
  assert.equal(r.userId, u.id);
  const after = await store.findUserById(u.id);
  assert.equal(after.name, 'Asha R.', 'user-typed name kept');
  assert.equal(after.bio, 'asha bio', 'empty field filled from GitHub');
  assert.deepEqual(after.authMethods.sort(), ['email', 'github']);
  assert.equal(store._debug.users.size, 1);
});

test('matching but unverified Calibr8 email is not merged', async () => {
  await store.createUser({ email: 'asha@college.edu', emailVerified: false, authMethods: ['email'] });
  await assert.rejects(oauth('asha'), { code: 'EMAIL_IN_USE_LOGIN_FIRST' });
  assert.equal(store._debug.github.size, 0);
});

test('unverified GitHub email is never used to match accounts', async () => {
  gh.addUser('mallory', { id: 666, email: 'asha@college.edu', verified: false, years: {} });
  const victim = await store.createUser({ email: 'asha@college.edu', emailVerified: true, authMethods: ['email'] });
  const r = await oauth('mallory');
  assert.equal(r.outcome, 'signed_up');
  assert.notEqual(r.userId, victim.id);
  assert.equal((await store.findUserById(r.userId)).email, null);
});

test('user with no public years or repos still works', async () => {
  gh.addUser('newbie', { id: 7, email: 'n@x.io', years: {} });
  const r = await oauth('newbie');
  const p = await svc.getForUser(r.userId);
  assert.equal(p.stats.repos, 0);
  assert.equal(p.stats.contributions, 0);
  assert.equal(p.extra.profileReadme, null);
});

// ---------- linking from an email account ----------

test('email user links GitHub from their profile', async () => {
  const u = await store.createUser({ email: 'me@mail.com', emailVerified: true, authMethods: ['email'] });
  const r = await oauth('asha', { mode: 'link', userId: u.id });
  assert.equal(r.outcome, 'linked');
  assert.equal(r.userId, u.id);
  assert.equal((await store.findUserById(u.id)).email, 'me@mail.com', 'email kept');
  assert.equal((await svc.getForUser(u.id)).stats.repos, 104);
});

test('linking a GitHub account already used by another user is refused', async () => {
  await oauth('asha'); // creates user A with asha
  const b = await store.createUser({ email: 'b@mail.com', emailVerified: true, authMethods: ['email'] });
  await assert.rejects(oauth('asha', { mode: 'link', userId: b.id }), { code: 'GITHUB_ALREADY_LINKED' });
});

test('a user cannot link a second, different GitHub account', async () => {
  gh.addUser('alt', { id: 202, email: 'alt@x.io', years: {} });
  const u = await store.createUser({ email: 'me@mail.com', emailVerified: true, authMethods: ['email'] });
  await oauth('asha', { mode: 'link', userId: u.id });
  await assert.rejects(oauth('alt', { mode: 'link', userId: u.id }), { code: 'USER_HAS_OTHER_GITHUB' });
});

test('link mode needs a logged-in user', async () => {
  await assert.rejects(svc.startAuth({ mode: 'link' }), { code: 'SESSION_REQUIRED' });
});

// ---------- state / CSRF ----------

test('state from another browser is rejected', async () => {
  const { state } = await svc.startAuth();
  await assert.rejects(svc.handleCallback({ code: gh.issueCode('asha'), state, browserState: 'other' }), { code: 'INVALID_STATE' });
});

test('state cannot be replayed', async () => {
  const { state } = await svc.startAuth();
  await svc.handleCallback({ code: gh.issueCode('asha'), state, browserState: state });
  await assert.rejects(svc.handleCallback({ code: gh.issueCode('asha'), state, browserState: state }), { code: 'INVALID_STATE' });
});

test('expired state is rejected', async () => {
  const { state } = await svc.startAuth();
  clock += 11 * 60_000;
  await assert.rejects(svc.handleCallback({ code: gh.issueCode('asha'), state, browserState: state }), { code: 'INVALID_STATE' });
});

test('user pressing Cancel on GitHub gives ACCESS_DENIED', async () => {
  const { state } = await svc.startAuth();
  await assert.rejects(svc.handleCallback({ error: 'access_denied', state, browserState: state }), { code: 'ACCESS_DENIED' });
});

test('bad code gives OAUTH_EXCHANGE_FAILED', async () => {
  const { state } = await svc.startAuth();
  await assert.rejects(svc.handleCallback({ code: 'nope', state, browserState: state }), { code: 'OAUTH_EXCHANGE_FAILED' });
});

// ---------- refresh ----------

test('manual refresh has a cooldown', async () => {
  const { userId } = await oauth('asha');
  await svc.refresh(userId, { manual: true });
  await assert.rejects(svc.refresh(userId, { manual: true }), (e) => e.code === 'COOLDOWN' && e.retryAfterMs === 600_000);
  clock += 10 * 60_000;
  await svc.refresh(userId, { manual: true });
});

test('account linked by the older flow (no node id) asks to re-authorize and saves nothing', async () => {
  const { userId } = await oauth('asha');
  const acc = await store.findGithubByUserId(userId);
  await store.saveGithub({ ...acc, nodeId: '', tokenEnc: null, tokenValid: false, lastError: null });
  const before = JSON.stringify(await store.findGithubByUserId(userId));
  await assert.rejects(svc.refresh(userId, { manual: true }), (e) => e.code === 'REAUTH_REQUIRED');
  assert.equal(JSON.stringify(await store.findGithubByUserId(userId)), before);
});

test('revoked user token falls back to the server token', async () => {
  const { userId } = await oauth('asha');
  gh.tokens = {}; // user revoked Calibr8 on GitHub
  const p = await svc.refresh(userId);
  assert.equal(p.stats.repos, 104);
  const acc = await store.findGithubByUserId(userId);
  assert.equal(acc.tokenValid, false);
  assert.equal(acc.tokenEnc, null);
});

test('failed refresh keeps old data and schedules a retry', async () => {
  const { userId } = await oauth('asha');
  gh.failNext = { match: '/graphql', status: 500, times: 3 };
  await assert.rejects(svc.refresh(userId), { code: 'GITHUB_UNAVAILABLE' });
  const acc = await store.findGithubByUserId(userId);
  assert.equal(acc.profile.stats.repos, 104, 'old data kept');
  assert.equal(acc.lastError.code, 'GITHUB_UNAVAILABLE');
  assert.equal(acc.nextRefreshAt, NOW + 3_600_000);
});

test('rate limit schedules the retry after GitHub resets', async () => {
  const { userId } = await oauth('asha');
  const reset = Math.floor((NOW + 30 * 60_000) / 1000);
  gh.failNext = { match: '/graphql', status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } };
  await assert.rejects(svc.refresh(userId), { code: 'RATE_LIMITED' });
  assert.equal((await store.findGithubByUserId(userId)).nextRefreshAt, reset * 1000);
});

test('refreshDue refreshes only accounts that are due', async () => {
  const a = await oauth('asha');
  gh.addUser('bo', { id: 303, email: 'bo@x.io', years: {} });
  await oauth('bo');
  assert.deepEqual(await svc.refreshDue(), { ok: 0, failed: 0 });
  clock += 12 * 3_600_000;
  assert.deepEqual(await svc.refreshDue(), { ok: 2, failed: 0 });
  assert.ok((await store.findGithubByUserId(a.userId)).lastFetchedAt === clock);
});

test('sign-in still succeeds when the first fetch fails', async () => {
  gh.failNext = { match: '/graphql', status: 500, times: 3 };
  const r = await oauth('asha');
  assert.equal(r.outcome, 'signed_up');
  const acc = await store.findGithubByUserId(r.userId);
  assert.equal(acc.lastError.code, 'GITHUB_UNAVAILABLE');
});

// ---------- unlink ----------

test('GitHub-only user cannot unlink their only login', async () => {
  const { userId } = await oauth('asha');
  await assert.rejects(svc.unlink(userId), { code: 'CANNOT_UNLINK_ONLY_LOGIN' });
});

test('email user unlinks GitHub: data deleted and grant revoked', async () => {
  const u = await store.createUser({ email: 'me@mail.com', emailVerified: true, authMethods: ['email'] });
  await oauth('asha', { mode: 'link', userId: u.id });
  await svc.unlink(u.id);
  assert.equal(await svc.getForUser(u.id), null);
  assert.equal(gh.revoked.length, 1);
  assert.deepEqual((await store.findUserById(u.id)).authMethods, ['email']);
});

// ---------- HTTP routes ----------

function fakeRes() {
  const h = {};
  return { statusCode: 200, headers: h, body: '',
    setHeader(k, v) { h[k.toLowerCase()] = v; }, getHeader(k) { return h[k.toLowerCase()]; },
    end(b) { this.body = b || ''; } };
}

test('routes: full browser round trip sets a session and redirects to the profile', async () => {
  const sessions = createSessions({ secret: 's', secure: true });
  const h = makeGithubHandlers({ service: svc, sessions, cfg, log: silent });

  const r1 = fakeRes();
  await h.start({ query: {}, headers: {} }, r1);
  assert.equal(r1.statusCode, 302);
  const go = new URL(r1.headers.location);
  assert.equal(go.origin + go.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(go.searchParams.get('scope'), 'read:user user:email');
  assert.equal(go.searchParams.get('code_challenge_method'), 'S256');
  const stateCookie = r1.headers['set-cookie'][0].split(';')[0];
  assert.ok(r1.headers['set-cookie'][0].includes('HttpOnly') && r1.headers['set-cookie'][0].includes('Secure'));

  const r2 = fakeRes();
  await h.callback({ query: { code: gh.issueCode('asha'), state: go.searchParams.get('state') }, headers: { cookie: stateCookie } }, r2);
  assert.equal(r2.headers.location, 'https://calibr8.app/profile?github=signed_up');
  const session = r2.headers['set-cookie'].find((c) => c.startsWith('c8_session='));
  assert.ok(session);

  const r3 = fakeRes();
  await h.me({ headers: { cookie: session.split(';')[0] } }, r3);
  assert.equal(r3.statusCode, 200);
  assert.equal(JSON.parse(r3.body).stats.repos, 104);
});

test('routes: callback without the state cookie goes to login with an error', async () => {
  const sessions = createSessions({ secret: 's', secure: false });
  const h = makeGithubHandlers({ service: svc, sessions, cfg, log: silent });
  const { state } = await svc.startAuth();
  const r = fakeRes();
  await h.callback({ query: { code: gh.issueCode('asha'), state }, headers: {} }, r);
  assert.equal(r.headers.location, 'https://calibr8.app/login?github_error=INVALID_STATE');
});

test('routes: link without a session redirects with SESSION_REQUIRED; API calls get 401', async () => {
  const sessions = createSessions({ secret: 's', secure: false });
  const h = makeGithubHandlers({ service: svc, sessions, cfg, log: silent });
  const r1 = fakeRes();
  await h.start({ query: { mode: 'link' }, headers: {} }, r1);
  assert.equal(r1.headers.location, 'https://calibr8.app/login?github_error=SESSION_REQUIRED');
  const r2 = fakeRes();
  await h.refresh({ headers: {} }, r2);
  assert.equal(r2.statusCode, 401);
  assert.equal(JSON.parse(r2.body).error, 'SESSION_REQUIRED');
});

// ---------- small units ----------

test('sessions: tampered cookie is rejected', () => {
  const s = createSessions({ secret: 'k', secure: false });
  const res = fakeRes();
  s.create(res, 'user-1');
  const cookie = res.headers['set-cookie'][0].split(';')[0];
  assert.equal(s.read({ headers: { cookie } }), 'user-1');
  const raw = parseCookies(cookie).c8_session.replace('user-1', 'user-2');
  assert.equal(s.read({ headers: { cookie: `c8_session=${encodeURIComponent(raw)}` } }), null);
});

test('token encryption round trip and tamper detection', () => {
  const key = crypto.randomBytes(32);
  const enc = encryptToken('gho_secret', key);
  assert.equal(decryptToken(enc, key), 'gho_secret');
  const bad = enc.slice(0, -2) + (enc.endsWith('A') ? 'B' : 'A') + '=';
  assert.throws(() => decryptToken(bad, key));
});

test('streaks: today counts if active, gaps break the run', () => {
  const s = streaks({ '2026-12-09': 1, '2026-12-08': 2, '2026-12-06': 1 }, '2026-12-09');
  assert.deepEqual(s, { current: 2, longest: 2, activeDays: 3 });
  assert.equal(streaks({ '2026-12-01': 1 }, '2026-12-09').current, 0);
});

test('languageShare ignores forks', () => {
  const l = languageShare([
    { isFork: false, languages: { edges: [{ size: 300, node: { name: 'Go', color: 'c' } }] } },
    { isFork: true, languages: { edges: [{ size: 900, node: { name: 'C', color: 'c' } }] } },
  ]);
  assert.deepEqual(l.map((x) => x.name), ['Go']);
});

test('client: retries 5xx then succeeds', async () => {
  gh.failNext = { match: '/user', status: 502, times: 1 };
  const t = Object.keys(gh.tokens)[0] || (await oauth('asha'), Object.keys(gh.tokens)[0]);
  const u = await rest('/user', t);
  assert.equal(u.login, 'asha');
});

test('config: rejects a short encryption key', () => {
  assert.throws(() => loadGithubConfig({ ...env, TOKEN_ENCRYPTION_KEY: 'c2hvcnQ=' }), /32 bytes/);
});

test('config: defaults the callback to the existing GitHub OAuth route', () => {
  const { GITHUB_CALLBACK_URL, ...localEnv } = env;
  const cfg = loadGithubConfig({ ...localEnv, BACKEND_URL: 'http://localhost:3000' });
  assert.equal(cfg.callbackUrl, 'http://localhost:3000/api/social/github/callback');
});
