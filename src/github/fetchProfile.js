// Fetches everything GitHub exposes about a user's public developer activity
// and turns it into Calibr8's shared profile shape.
//
// Looked up by GraphQL node id, not login, so a renamed GitHub account keeps working.
import { graphql, rest } from './client.js';
import { GithubError } from './errors.js';

const PROFILE_Q = `query($id:ID!){
  node(id:$id){ ... on User {
    databaseId login name avatarUrl bio company location websiteUrl twitterUsername
    pronouns isHireable createdAt url
    followers{ totalCount } following{ totalCount }
    starredRepositories{ totalCount }
    gists(privacy:PUBLIC){ totalCount }
    socialAccounts(first:10){ nodes{ provider url displayName } }
    pinnedItems(first:6, types:[REPOSITORY]){ nodes{ ... on Repository{
      name nameWithOwner description url stargazerCount forkCount
      primaryLanguage{ name color } } } }
    repositoriesContributedTo(first:20, includeUserRepositories:false,
      contributionTypes:[COMMIT, PULL_REQUEST, PULL_REQUEST_REVIEW],
      orderBy:{field:STARGAZERS, direction:DESC}){
      totalCount nodes{ nameWithOwner url stargazerCount primaryLanguage{ name } } }
    contributionsCollection{ contributionYears }
  } }
}`;

const REPOS_Q = `query($id:ID!, $after:String){
  node(id:$id){ ... on User {
    repositories(first:100, after:$after, ownerAffiliations:OWNER, privacy:PUBLIC,
                 orderBy:{field:PUSHED_AT, direction:DESC}){
      totalCount
      pageInfo{ hasNextPage endCursor }
      nodes{
        name nameWithOwner description url homepageUrl
        stargazerCount forkCount isFork isArchived createdAt pushedAt
        primaryLanguage{ name color }
        languages(first:10, orderBy:{field:SIZE, direction:DESC}){ edges{ size node{ name color } } }
        repositoryTopics(first:10){ nodes{ topic{ name } } }
        licenseInfo{ spdxId }
      }
    }
  } }
}`;

const MAX_REPO_PAGES = 10; // 1,000 repos is plenty for a portfolio

function yearsQuery(years) {
  const parts = years.map((y) => `
    y${y}: contributionsCollection(from:"${y}-01-01T00:00:00Z", to:"${y}-12-31T23:59:59Z"){
      totalCommitContributions totalIssueContributions totalPullRequestContributions
      totalPullRequestReviewContributions totalRepositoryContributions restrictedContributionsCount
      contributionCalendar{ totalContributions weeks{ contributionDays{ date contributionCount } } }
    }`).join('');
  return `query($id:ID!){ node(id:$id){ ... on User { ${parts} } } }`;
}

// The profile README lives in a repo named after the user (github.com/<login>/<login>).
const README_Q = `query($login:String!){
  repository(owner:$login, name:$login){ object(expression:"HEAD:README.md"){ ... on Blob{ text } } }
}`;

// ---------- pure helpers (unit-tested) ----------

export function streaks(heatmap, todayIso) {
  const days = new Set(Object.keys(heatmap).filter((d) => heatmap[d] > 0));
  const step = (iso, n) => new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10);

  let current = 0;
  let cursor = days.has(todayIso) ? todayIso : step(todayIso, -1); // today may not have activity yet
  while (days.has(cursor)) { current++; cursor = step(cursor, -1); }

  let longest = 0, run = 0, prev = null;
  for (const d of [...days].sort()) {
    run = prev && step(prev, 1) === d ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }
  return { current, longest, activeDays: days.size };
}

export function languageShare(repos) {
  const bytes = {};
  for (const r of repos) {
    if (r.isFork) continue;
    for (const e of r.languages?.edges || []) {
      bytes[e.node.name] = bytes[e.node.name] || { bytes: 0, color: e.node.color };
      bytes[e.node.name].bytes += e.size;
    }
  }
  const total = Object.values(bytes).reduce((s, x) => s + x.bytes, 0) || 1;
  return Object.entries(bytes)
    .map(([name, v]) => ({ name, color: v.color, bytes: v.bytes, percent: +(100 * v.bytes / total).toFixed(1) }))
    .sort((a, b) => b.bytes - a.bytes);
}

const slimRepo = (r) => ({
  name: r.name, fullName: r.nameWithOwner, description: r.description, url: r.url,
  homepage: r.homepageUrl || null, stars: r.stargazerCount, forks: r.forkCount,
  isFork: r.isFork, isArchived: r.isArchived, createdAt: r.createdAt, pushedAt: r.pushedAt,
  language: r.primaryLanguage?.name || null,
  topics: (r.repositoryTopics?.nodes || []).map((n) => n.topic.name),
  license: r.licenseInfo?.spdxId || null,
});

// ---------- main ----------

export async function fetchGithubProfile(nodeId, token, { now = Date.now() } = {}) {
  const p = (await graphql(PROFILE_Q, { id: nodeId }, token))?.node;
  if (!p?.login) throw new GithubError('NOT_FOUND', 'GitHub account no longer exists');
  const publicOrganizations = await rest(`/users/${encodeURIComponent(p.login)}/orgs?per_page=100`, token);

  // All public repos, paginated.
  const repos = [];
  let after = null;
  for (let page = 0; page < MAX_REPO_PAGES; page++) {
    const r = (await graphql(REPOS_Q, { id: nodeId, after }, token)).node.repositories;
    repos.push(...r.nodes);
    if (!r.pageInfo.hasNextPage) break;
    after = r.pageInfo.endCursor;
  }

  // Contribution history for every year since the account was created.
  const years = (p.contributionsCollection?.contributionYears || []).slice().sort();
  const heatmap = {};
  const perYear = [];
  for (let i = 0; i < years.length; i += 5) { // 5 years per query keeps cost low
    const chunk = years.slice(i, i + 5);
    const data = await graphql(yearsQuery(chunk), { id: nodeId }, token);
    for (const y of chunk) {
      const c = data.node?.[`y${y}`];
      if (!c) continue;
      c.contributionCalendar.weeks.forEach((w) => w.contributionDays.forEach((d) => {
        if (d.contributionCount) heatmap[d.date] = d.contributionCount;
      }));
      perYear.push({
        year: y,
        total: c.contributionCalendar.totalContributions,
        commits: c.totalCommitContributions,
        pullRequests: c.totalPullRequestContributions,
        issues: c.totalIssueContributions,
        reviews: c.totalPullRequestReviewContributions,
        reposCreated: c.totalRepositoryContributions,
        privateContributions: c.restrictedContributionsCount,
      });
    }
  }

  let readme = null;
  try {
    readme = (await graphql(README_Q, { login: p.login }, token))?.repository?.object?.text ?? null;
  } catch (e) {
    if (e.code !== 'NOT_FOUND') throw e; // no profile README is normal
  }

  const own = repos.filter((r) => !r.isFork);
  const sum = (k) => perYear.reduce((s, y) => s + y[k], 0);
  const today = new Date(now).toISOString().slice(0, 10);
  const st = streaks(heatmap, today);

  return {
    stats: {
      contributions: sum('total'),
      commits: sum('commits'),
      pullRequests: sum('pullRequests'),
      issues: sum('issues'),
      reviews: sum('reviews'),
      privateContributions: sum('privateContributions'),
      repos: own.length,
      forkedRepos: repos.length - own.length,
      stars: own.reduce((s, r) => s + r.stargazerCount, 0),
      forksReceived: own.reduce((s, r) => s + r.forkCount, 0),
      followers: p.followers.totalCount,
      following: p.following.totalCount,
      starredRepos: p.starredRepositories.totalCount,
      gists: p.gists.totalCount,
      streak: st.current,
      longestStreak: st.longest,
      activeDays: st.activeDays,
    },
    heatmap,
    extra: {
      githubId: p.databaseId,
      login: p.login,
      url: p.url,
      name: p.name,
      avatar: p.avatarUrl,
      bio: p.bio,
      company: p.company,
      location: p.location,
      website: p.websiteUrl || null,
      twitter: p.twitterUsername,
      pronouns: p.pronouns || null,
      hireable: p.isHireable,
      joinedAt: p.createdAt,
      organizations: (publicOrganizations || []).map((org) => ({
        login: org.login,
        name: org.login,
        avatarUrl: org.avatar_url || null,
        url: `https://github.com/${encodeURIComponent(org.login)}`,
      })),
      socialAccounts: p.socialAccounts.nodes,
      pinned: p.pinnedItems.nodes.map((r) => ({
        name: r.name, fullName: r.nameWithOwner, description: r.description, url: r.url,
        stars: r.stargazerCount, forks: r.forkCount, language: r.primaryLanguage?.name || null,
      })),
      topRepos: [...own].sort((a, b) => b.stargazerCount - a.stargazerCount).slice(0, 10).map(slimRepo),
      repos: repos.map(slimRepo),
      languages: languageShare(repos),
      contributedTo: {
        total: p.repositoriesContributedTo.totalCount,
        repos: p.repositoriesContributedTo.nodes.map((r) => ({
          fullName: r.nameWithOwner, url: r.url, stars: r.stargazerCount, language: r.primaryLanguage?.name || null,
        })),
      },
      perYear,
      profileReadme: readme ? readme.slice(0, 20_000) : null,
    },
  };
}
