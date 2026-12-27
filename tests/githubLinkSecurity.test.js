import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import 'dotenv/config';

import { installFakeGithub, makeRepos } from './githubFake.js';
import { createGithubService } from '../src/github/service.js';
import { createMemoryStore } from '../src/github/stores/memoryStore.js';
import { loadGithubConfig } from '../src/github/config.js';
import { completeProfileLink, profileLinkCallback } from '../src/github/integration.js';
import { completeLink } from '../src/controllers/social.controller.js';
import { openCode } from '../src/services/oauthProviders.js';

const cfg = loadGithubConfig({
  GITHUB_CLIENT_ID: 'cid', GITHUB_CLIENT_SECRET: 'secret', FRONTEND_URL: 'https://calibr8.app',
  TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), SESSION_SECRET: 'sess-secret',
});
const silent = { warn() {}, error() {} };

let gh, store, svc, attacker;

beforeEach(async () => {
  gh = installFakeGithub();
  store = createMemoryStore();
  svc = createGithubService({ cfg, store, log: silent });
  gh.addUser('victim', { id: 7, email: 'victim@x.test', name: 'V', repos: makeRepos(1), years: {} });
  attacker = await store.createUser({ email: 'attacker@x.test', authMethods: ['email'] });
});
afterEach(() => gh.restore());

function fakeRes() {
  return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, redirect(url) { this.url = url; } };
}

test('profile link callback links nothing and only hands out a sealed code', async () => {
  const { state } = await svc.startAuth({ mode: 'link', userId: attacker.id });
  const res = fakeRes();
  await profileLinkCallback({ query: { state, code: gh.issueCode('victim') } }, res, svc);

  const linkCode = new URL(res.url).searchParams.get('link_code');
  assert.equal(openCode(linkCode).uid, attacker.id);
  assert.equal(await store.findGithubByUserId(attacker.id), null);

  // The victim's browser is signed in as someone else, so completion is refused.
  let failure;
  await completeLink(
    { params: { provider: 'github' }, body: { code: linkCode }, user: { id: 'victim-user' } },
    fakeRes(),
    (error) => { failure = error; },
  );
  assert.equal(failure.code, 'LINK_ACCOUNT_MISMATCH');
  assert.equal(await store.findGithubByGithubId(7), null);
});

test('the user who started the flow can complete it', async () => {
  const { state } = await svc.startAuth({ mode: 'link', userId: attacker.id });
  const res = fakeRes();
  await profileLinkCallback({ query: { state, code: gh.issueCode('victim') } }, res, svc);

  const payload = openCode(new URL(res.url).searchParams.get('link_code'));
  await completeProfileLink(payload, svc);
  const profile = await svc.getForUser(attacker.id);
  assert.equal(profile.githubId, 7);
  assert.equal(profile.stats.repos, 1);
});

test('a profile link state cannot be replayed', async () => {
  const { state } = await svc.startAuth({ mode: 'link', userId: attacker.id });
  await profileLinkCallback({ query: { state, code: 'x' } }, fakeRes(), svc);
  const res = fakeRes();
  await profileLinkCallback({ query: { state, code: 'x' } }, res, svc);
  assert.match(res.url, /link_error=EXPIRED$/);
});

test('a refresh that finishes after an unlink does not restore the link', async () => {
  const { state } = await svc.startAuth({ mode: 'link', userId: attacker.id });
  await svc.handleCallback({ code: gh.issueCode('victim'), state, browserState: state });

  const realFetch = globalThis.fetch;
  let unlinked = false;
  globalThis.fetch = async (...args) => {
    if (!unlinked) {
      unlinked = true;
      await store.deleteGithubByUserId(attacker.id);
    }
    return realFetch(...args);
  };
  try {
    await svc.refresh(attacker.id);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(await store.findGithubByUserId(attacker.id), null);
});
