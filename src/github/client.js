// Thin GitHub HTTP client: REST + GraphQL, timeouts, retries, rate limits.
import { GithubError } from './errors.js';

export const clientOptions = {
  baseDelayMs: 500, // first retry waits this long, then x4
  timeoutMs: 15_000,
  maxSecondaryWaitMs: 60_000, // wait out short "secondary" limits, give up on longer ones
};

const API = 'https://api.github.com';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function headers(token, extra = {}) {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'calibr8',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

async function request(url, { token, method = 'GET', body, retries = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: headers(token, body ? { 'Content-Type': 'application/json' } : {}),
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(clientOptions.timeoutMs),
      });
    } catch (e) {
      if (attempt < retries) { await sleep(clientOptions.baseDelayMs * 4 ** attempt); continue; }
      throw new GithubError('GITHUB_UNAVAILABLE', `Network error: ${e.message}`);
    }

    if (res.ok) return res.status === 204 ? null : res.json();

    if (res.status === 401) throw new GithubError('BAD_TOKEN', 'GitHub rejected the token');
    if (res.status === 404) throw new GithubError('NOT_FOUND', 'Not found on GitHub');

    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      if (remaining === '0') {
        throw new GithubError('RATE_LIMITED', 'GitHub rate limit reached', { resetAt: reset || Date.now() + 3_600_000 });
      }
      const retryAfter = Number(res.headers.get('retry-after')) * 1000;
      if (retryAfter && retryAfter <= clientOptions.maxSecondaryWaitMs && attempt < retries) {
        await sleep(retryAfter);
        continue;
      }
      if (retryAfter) throw new GithubError('RATE_LIMITED', 'GitHub secondary rate limit', { resetAt: Date.now() + retryAfter });
      if (res.status === 403) throw new GithubError('FORBIDDEN', 'GitHub refused the request (missing scope?)');
    }

    if (res.status >= 500 && attempt < retries) {
      await sleep(clientOptions.baseDelayMs * 4 ** attempt);
      continue;
    }
    throw new GithubError('GITHUB_UNAVAILABLE', `GitHub answered ${res.status}`);
  }
}

export const rest = (path, token, opts = {}) => request(`${API}${path}`, { token, ...opts });

export async function graphql(query, variables, token) {
  if (!token) throw new GithubError('NO_TOKEN', 'GitHub GraphQL needs a token');
  const json = await request(`${API}/graphql`, { token, method: 'POST', body: { query, variables } });
  if (json.errors?.length) {
    const first = json.errors[0];
    if (first.type === 'NOT_FOUND') throw new GithubError('NOT_FOUND', first.message);
    if (first.type === 'RATE_LIMITED') throw new GithubError('RATE_LIMITED', first.message, { resetAt: Date.now() + 3_600_000 });
    // Partial data is still useful (e.g. one alias failed); fail only if nothing came back.
    if (!json.data) throw new GithubError('GRAPHQL_ERROR', first.message);
  }
  return json.data;
}
