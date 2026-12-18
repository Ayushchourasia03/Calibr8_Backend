// A fake GitHub (OAuth + REST + GraphQL) behind globalThis.fetch, for tests.

export function installFakeGithub() {
  const realFetch = globalThis.fetch;
  const gh = {
    users: {},        // login -> { rest, emails, repos, years: {2025: {...}}, readme }
    codes: {},        // oauth code -> login
    tokens: {},       // token -> login
    serverToken: 'server-token',
    revoked: [],
    calls: [],
    lastExchange: null,
    failNext: null,   // { match: string, status, headers }
  };

  gh.addUser = (login, { id, email = null, verified = true, name = null, repos = [], years = {}, readme = null, extraEmails = [] }) => {
    gh.users[login] = {
      rest: { id, node_id: `U_${id}`, login, name, avatar_url: `https://avatars/${id}`, bio: `${login} bio`,
        location: 'Pune', blog: `https://${login}.dev`, company: '@acme' },
      emails: [
        ...(email ? [{ email, primary: true, verified }] : []),
        ...extraEmails,
      ],
      repos, years, readme,
    };
  };
  gh.issueCode = (login) => {
    const code = `code-${login}-${Math.random().toString(36).slice(2)}`;
    gh.codes[code] = login;
    return code;
  };

  const resp = (status, body, headers = {}) =>
    new Response(body == null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

  const loginFor = (opts) => {
    const auth = opts.headers?.Authorization || '';
    const tok = auth.replace('Bearer ', '');
    if (tok === gh.serverToken) return { server: true };
    const login = gh.tokens[tok];
    return login ? { login } : null;
  };

  function graphqlAnswer(query, variables) {
    const byNode = Object.values(gh.users).find((u) => u.rest.node_id === variables.id);
    if (query.includes('contributionYears')) {
      if (!byNode) return { data: { node: null }, errors: [{ type: 'NOT_FOUND', message: 'no node' }] };
      const u = byNode;
      return { data: { node: {
        databaseId: u.rest.id, login: u.rest.login, name: u.rest.name, avatarUrl: u.rest.avatar_url,
        bio: u.rest.bio, company: 'acme', location: 'Pune', websiteUrl: u.rest.blog, twitterUsername: null,
        pronouns: null, isHireable: true, createdAt: '2022-03-01T00:00:00Z', url: `https://github.com/${u.rest.login}`,
        followers: { totalCount: 12 }, following: { totalCount: 3 }, starredRepositories: { totalCount: 40 },
        gists: { totalCount: 2 },
        socialAccounts: { nodes: [{ provider: 'LINKEDIN', url: 'https://linkedin.com/in/x', displayName: 'x' }] },
        pinnedItems: { nodes: [{ name: 'p1', nameWithOwner: `${u.rest.login}/p1`, description: 'd', url: 'u',
          stargazerCount: 5, forkCount: 1, primaryLanguage: { name: 'Go', color: '#0' } }] },
        repositoriesContributedTo: { totalCount: 1, nodes: [{ nameWithOwner: 'big/oss', url: 'u', stargazerCount: 9000, primaryLanguage: { name: 'Rust' } }] },
        contributionsCollection: { contributionYears: Object.keys(u.years).map(Number).sort((a, b) => b - a) },
      } } };
    }
    if (query.includes('repositories(first:100')) {
      const all = byNode.repos, start = variables.after ? Number(variables.after) : 0;
      const page = all.slice(start, start + 100);
      return { data: { node: { repositories: { totalCount: all.length, nodes: page,
        pageInfo: { hasNextPage: start + 100 < all.length, endCursor: String(start + 100) } } } } };
    }
    if (query.includes('contributionsCollection(from')) {
      const node = {};
      for (const m of query.matchAll(/y(\d{4}): contributionsCollection/g)) {
        const y = m[1], data = byNode.years[y];
        node[`y${y}`] = {
          totalCommitContributions: data.commits, totalIssueContributions: 1, totalPullRequestContributions: 2,
          totalPullRequestReviewContributions: 0, totalRepositoryContributions: 1, restrictedContributionsCount: 4,
          contributionCalendar: { totalContributions: Object.values(data.days).reduce((s, n) => s + n, 0),
            weeks: [{ contributionDays: Object.entries(data.days).map(([date, contributionCount]) => ({ date, contributionCount })) }] },
        };
      }
      return { data: { node } };
    }
    if (query.includes('repository(owner')) {
      const u = gh.users[variables.login];
      return u?.readme ? { data: { repository: { object: { text: u.readme } } } }
        : { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'no repo' }] };
    }
    throw new Error('Unexpected GraphQL query');
  }

  globalThis.fetch = async (url, opts = {}) => {
    url = String(url);
    gh.calls.push({ url, method: opts.method || 'GET' });
    if (gh.failNext && url.includes(gh.failNext.match)) {
      const f = gh.failNext; gh.failNext = f.times > 1 ? { ...f, times: f.times - 1 } : null;
      return resp(f.status, { message: 'fail' }, f.headers || {});
    }

    if (url === 'https://github.com/login/oauth/access_token') {
      const body = JSON.parse(opts.body);
      gh.lastExchange = body;
      const login = gh.codes[body.code];
      delete gh.codes[body.code];
      if (!login) return resp(200, { error: 'bad_verification_code', error_description: 'The code is incorrect or expired.' });
      const token = `tok-${login}-${Math.random().toString(36).slice(2)}`;
      gh.tokens[token] = login;
      return resp(200, { access_token: token, scope: 'read:user,user:email', token_type: 'bearer' });
    }
    if (url.startsWith('https://api.github.com/applications/')) {
      const { access_token } = JSON.parse(opts.body);
      gh.revoked.push(access_token);
      delete gh.tokens[access_token];
      return resp(204, null);
    }

    const orgsPath = url.match(/^https:\/\/api\.github\.com\/users\/([^/]+)\/orgs\?per_page=100$/);
    if (orgsPath) {
      return resp(200, [{ login: 'calibr8', avatar_url: 'https://avatars/calibr8' }]);
    }

    const who = loginFor(opts);
    if (!who) return resp(401, { message: 'Bad credentials' });

    if (url === 'https://api.github.com/user') return resp(200, gh.users[who.login].rest);
    if (url === 'https://api.github.com/user/emails') return resp(200, gh.users[who.login].emails);
    if (url === 'https://api.github.com/graphql') {
      const { query, variables } = JSON.parse(opts.body);
      return resp(200, graphqlAnswer(query, variables));
    }
    return resp(404, { message: 'Not Found' });
  };

  gh.restore = () => { globalThis.fetch = realFetch; };
  return gh;
}

// Builds n repos; every 5th is a fork.
export function makeRepos(n, prefix = 'r') {
  return Array.from({ length: n }, (_, i) => ({
    name: `${prefix}${i}`, nameWithOwner: `me/${prefix}${i}`, description: null, url: `https://github.com/me/${prefix}${i}`,
    homepageUrl: i === 0 ? 'https://demo.app' : null, stargazerCount: i, forkCount: 1,
    isFork: i % 5 === 4, isArchived: false, createdAt: '2024-01-01T00:00:00Z', pushedAt: '2026-12-01T00:00:00Z',
    primaryLanguage: { name: i % 2 ? 'Python' : 'TypeScript', color: '#c' },
    languages: { edges: [{ size: 100, node: { name: i % 2 ? 'Python' : 'TypeScript', color: '#c' } }] },
    repositoryTopics: { nodes: [{ topic: { name: 'dsa' } }] }, licenseInfo: { spdxId: 'MIT' },
  }));
}
