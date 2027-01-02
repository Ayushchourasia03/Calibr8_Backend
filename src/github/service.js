// All GitHub account logic for Calibr8, independent of the web framework.
//
// Two ways in, one result (a Calibr8 user with a linked GitHub account and its data):
//   1. "Continue with GitHub" (mode=login): signs in, or signs up, or links to the
//      existing Calibr8 account with the same verified email.
//   2. "Link GitHub" from a logged-in email account (mode=link).
import { GithubError } from './errors.js';
import { newState, pkcePair, buildAuthorizeUrl, exchangeCode, identify, revokeGrant } from './oauth.js';
import { encryptToken, decryptToken } from './tokenCrypto.js';
import { fetchGithubProfile } from './fetchProfile.js';
import { errorLabel } from '../utils/errorLabel.js';

// How far a claimed account's next refresh moves before it is fetched; a
// successful refresh then sets the real next time.
const CLAIM_LEASE_MS = 30 * 60_000;

export function createGithubService({ cfg, store, now = () => Date.now(), log = console }) {
  // ---------- step 1: send the browser to GitHub ----------
  async function startAuth({ mode = 'login', userId = null, next = null } = {}) {
    if (!['login', 'link'].includes(mode)) mode = 'login';
    if (mode === 'link' && !userId) throw new GithubError('SESSION_REQUIRED', 'Log in before linking GitHub');
    const state = newState();
    const { verifier, challenge } = pkcePair();
    await store.saveOAuthState(state, { mode, userId, verifier, next }, now() + cfg.stateTtlMs);
    return { url: buildAuthorizeUrl(cfg, { state, challenge }), state };
  }

  // ---------- step 2: GitHub sends the browser back ----------
  // One-time use: the state is taken (and deleted) whatever happens next.
  async function takeAuthState(state) {
    return state ? store.takeOAuthState(state, now()) : null;
  }

  async function handleCallback({ code, state, error, browserState }) {
    const saved = await takeAuthState(state);
    if (!saved || !browserState || browserState !== state) {
      throw new GithubError('INVALID_STATE', 'Sign-in link expired or was opened in another browser');
    }
    if (error) throw new GithubError('ACCESS_DENIED', 'GitHub access was not granted');
    if (!code) throw new GithubError('INVALID_STATE', 'Missing code');
    return finishAuth(saved, code);
  }

  // Step 3. The caller must already have proven that the browser finishing the
  // flow belongs to whoever started it.
  async function finishAuth(saved, code) {
    const { accessToken, scopes } = await exchangeCode(cfg, code, saved.verifier);
    const { user: gh, primaryEmail, verifiedEmails } = await identify(accessToken);
    const existing = await store.findGithubByGithubId(gh.id);

    let userId, outcome;

    if (saved.mode === 'link') {
      const user = await store.findUserById(saved.userId);
      if (!user) throw new GithubError('SESSION_REQUIRED', 'Your session ended; log in again');
      if (existing && existing.userId !== user.id) {
        throw new GithubError('GITHUB_ALREADY_LINKED', 'This GitHub account is linked to another Calibr8 account');
      }
      const mine = await store.findGithubByUserId(user.id);
      if (mine && mine.githubId !== gh.id) {
        throw new GithubError('USER_HAS_OTHER_GITHUB', `Unlink @${mine.login} first`);
      }
      userId = user.id;
      outcome = 'linked';
    } else if (existing) {
      userId = existing.userId; // returning GitHub user
      outcome = 'logged_in';
    } else {
      // New GitHub identity. Is there already a Calibr8 account with one of its verified emails?
      let match = null;
      for (const email of verifiedEmails) {
        match = await store.findUserByEmail(email);
        if (match) break;
      }
      if (match) {
        // Merge only when both sides proved the email; otherwise someone could
        // register a GitHub account with your email and take over your Calibr8 account.
        if (!match.emailVerified) {
          throw new GithubError('EMAIL_IN_USE_LOGIN_FIRST',
            'An account with this email exists. Log in with your email, then link GitHub from your profile.');
        }
        const other = await store.findGithubByUserId(match.id);
        if (other) throw new GithubError('USER_HAS_OTHER_GITHUB', `That account is linked to @${other.login}`);
        userId = match.id;
        outcome = 'auto_linked';
      } else {
        const user = await store.createUser({
          email: primaryEmail,
          emailVerified: Boolean(primaryEmail),
          name: gh.name || gh.login,
          avatarUrl: gh.avatar_url,
          authMethods: ['github'],
          createdAt: new Date(now()).toISOString(),
        });
        userId = user.id;
        outcome = 'signed_up';
      }
    }

    // Save / refresh the link with the newest token.
    const prev = await store.findGithubByUserId(userId);
    await store.saveGithub({
      ...(prev || {}),
      userId,
      githubId: gh.id,
      nodeId: gh.node_id,
      login: gh.login,
      tokenEnc: encryptToken(accessToken, cfg.tokenKey),
      scopes,
      tokenValid: true,
      linkedAt: prev?.linkedAt || new Date(now()).toISOString(),
      nextRefreshAt: now(), // due right away
    });

    await mergeIntoUser(userId, gh, primaryEmail);

    // First fetch happens now so the profile is filled when the user lands.
    // A failure here must not block sign-in: the cron job retries.
    try {
      await refresh(userId);
    } catch (e) {
      log.warn?.(`[github] first fetch failed for user ${userId}: ${e instanceof GithubError ? e.code : errorLabel(e)}`);
    }
    return { userId, outcome, login: gh.login, next: saved.next || null };
  }

  // Fill empty profile fields without replacing user-provided values.
  async function mergeIntoUser(userId, gh, primaryEmail) {
    const u = await store.findUserById(userId);
    const patch = {};
    if (!u.name && (gh.name || gh.login)) patch.name = gh.name || gh.login;
    if (!u.avatarUrl && gh.avatar_url) patch.avatarUrl = gh.avatar_url;
    if (!u.bio && gh.bio) patch.bio = gh.bio;
    if (!u.location && gh.location) patch.location = gh.location;
    if (!u.website && gh.blog) patch.website = gh.blog;
    if (!u.company && gh.company) patch.company = gh.company.replace(/^@/, '');
    if (!u.email && primaryEmail && !(await store.findUserByEmail(primaryEmail))) {
      patch.email = primaryEmail;
      patch.emailVerified = true;
    }
    const methods = new Set(u.authMethods || []);
    methods.add('github');
    patch.authMethods = [...methods];
    if (store.mergeGithubProfile) {
      await store.mergeGithubProfile(userId, patch);
    } else {
      await store.updateUser(userId, patch);
    }
  }

  // The stored token, or null when it cannot be read (TOKEN_ENCRYPTION_KEY was
  // changed, or the row is damaged). The row is left alone: restoring the key repairs it.
  function readToken(acc) {
    if (!acc.tokenValid || !acc.tokenEnc) return null;
    try {
      return decryptToken(acc.tokenEnc, cfg.tokenKey);
    } catch {
      log.warn?.(`[github] stored token of user ${acc.userId} cannot be decrypted`);
      return null;
    }
  }

  // ---------- refresh: pull the latest data ----------
  async function refresh(userId, { manual = false } = {}) {
    const acc = await store.findGithubByUserId(userId);
    if (!acc) throw new GithubError('NOT_LINKED', 'No GitHub account linked');
    // A refresh only updates: it must not re-create a link that was removed
    // while GitHub was being fetched.
    const persist = (next) => (store.updateGithub || store.saveGithub).call(store, next);
    // Linked through the older sign-in flow: no GitHub node id or token yet.
    // Fail clearly instead of saving a broken row that the scheduler retries forever.
    if (!acc.nodeId) {
      throw new GithubError('REAUTH_REQUIRED', 'Authorize GitHub profile import first (Settings > Connected accounts)');
    }

    if (manual && acc.lastManualRefreshAt && now() - acc.lastManualRefreshAt < cfg.manualCooldownMs) {
      const retryAfterMs = cfg.manualCooldownMs - (now() - acc.lastManualRefreshAt);
      throw new GithubError('COOLDOWN', 'Refreshed recently', { retryAfterMs });
    }

    // Prefer the user's own token (their own 5,000/h budget); fall back to the server token.
    // Without either, the failure below still moves the account to a later run.
    const userToken = readToken(acc);
    const attempt = async (token) => fetchGithubProfile(acc.nodeId, token, { now: now() });

    let profile;
    try {
      try {
        if (!userToken && !cfg.serverToken) throw new GithubError('NO_TOKEN', 'No GitHub token available');
        profile = await attempt(userToken || cfg.serverToken);
      } catch (e) {
        if (e.code === 'BAD_TOKEN' && userToken) {
          // User revoked Calibr8 on GitHub. Keep the link, use the server token from now on.
          await persist({ ...acc, tokenValid: false, tokenEnc: null });
          acc.tokenValid = false; acc.tokenEnc = null;
          if (!cfg.serverToken) throw e;
          profile = await attempt(cfg.serverToken);
        } else throw e;
      }
    } catch (e) {
      const wait = e.code === 'RATE_LIMITED' && e.resetAt ? Math.max(e.resetAt - now(), 60_000) : 3_600_000;
      await persist({
        ...acc,
        lastError: { code: e.code || 'UNKNOWN', message: e.message, at: now() },
        nextRefreshAt: now() + wait,
        ...(manual ? { lastManualRefreshAt: now() } : {}),
      });
      throw e;
    }

    const saved = {
      ...acc,
      login: profile.extra.login, // follows renames
      profile,
      lastFetchedAt: now(),
      lastError: null,
      nextRefreshAt: now() + cfg.refreshHours * 3_600_000,
      ...(manual ? { lastManualRefreshAt: now() } : {}),
    };
    await persist(saved);
    return publicView(saved);
  }

  // ---------- cron: refresh every account that is due ----------
  // Accounts are taken in pages until none is due or the time budget is used,
  // so one run keeps up with many accounts. A store with claimDueGithub moves
  // the claimed accounts' next refresh forward first (SKIP LOCKED), so several
  // instances never refresh the same account; a failed refresh keeps that lease
  // as its retry delay.
  async function refreshDue({ limit = 50, budgetMs = 0 } = {}) {
    const started = now();
    const result = { ok: 0, failed: 0 };
    const seen = new Set();
    for (;;) {
      const due = store.claimDueGithub
        ? await store.claimDueGithub(now(), limit, CLAIM_LEASE_MS)
        : await store.listDueGithub(now(), limit);
      const fresh = due.filter((acc) => !seen.has(acc.userId));
      for (const acc of fresh) { // one at a time: gentle on GitHub
        seen.add(acc.userId);
        try { await refresh(acc.userId); result.ok++; }
        catch (e) { result.failed++; log.warn?.(`[github] refresh for user ${acc.userId}: ${e instanceof GithubError ? e.code : errorLabel(e)}`); }
      }
      if (fresh.length < limit || !budgetMs || now() - started >= budgetMs) return result;
    }
  }

  // ---------- unlink ----------
  async function unlink(userId) {
    const acc = await store.findGithubByUserId(userId);
    if (!acc) throw new GithubError('NOT_LINKED', 'No GitHub account linked');
    const user = await store.findUserById(userId);
    const others = (user.authMethods || []).filter((m) => m !== 'github');
    if (!others.length) {
      throw new GithubError('CANNOT_UNLINK_ONLY_LOGIN',
        'GitHub is your only way to sign in. Add an email login first.');
    }
    const token = readToken(acc);
    if (token) await revokeGrant(cfg, token);
    await store.deleteGithubByUserId(userId);
    return { unlinked: true };
  }

  // ---------- account deletion ----------
  // Reads the token while the row still exists and returns the function that
  // revokes Calibr8's access at GitHub, to be called once the account is gone.
  async function prepareRevocation(userId) {
    const acc = await store.findGithubByUserId(userId);
    const token = acc ? readToken(acc) : null;
    return async () => {
      if (token) await revokeGrant(cfg, token);
    };
  }

  async function getForUser(userId) {
    const acc = await store.findGithubByUserId(userId);
    return acc ? publicView(acc) : null;
  }

  return { startAuth, takeAuthState, handleCallback, finishAuth, refresh, refreshDue, unlink, prepareRevocation, getForUser };
}

// What the frontend may see. Never includes the token.
export function publicView(acc) {
  return {
    platform: 'github',
    login: acc.login,
    githubId: acc.githubId,
    verified: true, // linked through OAuth = proven ownership
    linkedAt: acc.linkedAt,
    lastFetchedAt: acc.lastFetchedAt || null,
    lastError: acc.lastError ? { code: acc.lastError.code, at: acc.lastError.at } : null,
    stats: acc.profile?.stats || null,
    heatmap: acc.profile?.heatmap || {},
    extra: acc.profile?.extra || null,
  };
}
