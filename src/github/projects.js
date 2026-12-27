import { GithubError } from './errors.js';

export const PROJECT_LIMITS = {
  perUser: 12,
  title: 80,
  description: 600,
  techItems: 12,
  techItem: 30,
  screenshots: 5,
  url: 500,
};

function httpsUrl(value, field) {
  if (value == null || value === '') return null;
  let url;
  try { url = new URL(String(value)); }
  catch { throw new GithubError('INVALID_PROJECT', `${field} must be a valid URL`); }
  if (url.protocol !== 'https:') throw new GithubError('INVALID_PROJECT', `${field} must start with https://`);
  if (url.href.length > PROJECT_LIMITS.url) throw new GithubError('INVALID_PROJECT', `${field} is too long`);
  return url.href;
}

const text = (value, max, field, required = false) => {
  const result = value == null ? '' : String(value).replaceAll('\0', '').trim();
  if (required && !result) throw new GithubError('INVALID_PROJECT', `${field} is required`);
  if (result.length > max) throw new GithubError('INVALID_PROJECT', `${field} must be at most ${max} characters`);
  return result || null;
};

export function cleanProjectInput(input = {}, { partial = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new GithubError('INVALID_PROJECT', 'Project details must be an object');
  }
  const out = {};
  if (!partial || 'title' in input) out.title = text(input.title, PROJECT_LIMITS.title, 'Title', true);
  if (!partial || 'description' in input) out.description = text(input.description, PROJECT_LIMITS.description, 'Description');
  if (!partial || 'techStack' in input) {
    const list = Array.isArray(input.techStack) ? input.techStack : [];
    const seen = new Set();
    out.techStack = list.map((item) => text(item, PROJECT_LIMITS.techItem, 'Tech stack item')).filter(Boolean)
      .filter((item) => {
        const key = item.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    if (out.techStack.length > PROJECT_LIMITS.techItems) throw new GithubError('INVALID_PROJECT', `At most ${PROJECT_LIMITS.techItems} tech stack items`);
  }
  if (!partial || 'screenshots' in input) {
    const list = Array.isArray(input.screenshots) ? input.screenshots : [];
    if (list.length > PROJECT_LIMITS.screenshots) throw new GithubError('INVALID_PROJECT', `At most ${PROJECT_LIMITS.screenshots} screenshots`);
    out.screenshots = list.map((url) => httpsUrl(url, 'Screenshot')).filter(Boolean);
  }
  if (!partial || 'demoUrl' in input) out.demoUrl = httpsUrl(input.demoUrl, 'Demo link');
  if ('position' in input) out.position = Math.max(0, Math.min(999, Number(input.position) || 0));
  return out;
}

export function createProjectService({ store }) {
  async function withRepoFacts(userId, list) {
    const account = await store.findGithubByUserId(userId);
    const repos = new Map((account?.profile?.extra?.repos || []).map((repo) => [repo.fullName.toLowerCase(), repo]));
    return list.map((project) => {
      const repo = repos.get(project.repoFullName.toLowerCase());
      return {
        ...project,
        repo: repo ? {
          url: repo.url,
          stars: repo.stars,
          forks: repo.forks,
          language: repo.language,
          topics: repo.topics,
          pushedAt: repo.pushedAt,
          homepage: repo.homepage,
        } : null,
      };
    });
  }

  async function list(ownerId, viewerId = null) {
    return withRepoFacts(ownerId, await store.listProjects(ownerId, viewerId));
  }

  async function create(userId, input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new GithubError('INVALID_PROJECT', 'Project details must be an object');
    }
    const account = await store.findGithubByUserId(userId);
    if (!account) throw new GithubError('NOT_LINKED', 'Link GitHub first');
    const fullName = String(input.repoFullName || '').trim();
    const repo = (account.profile?.extra?.repos || []).find((item) => item.fullName.toLowerCase() === fullName.toLowerCase());
    if (!repo || repo.isFork) throw new GithubError('INVALID_PROJECT', 'Pick one of your own public repositories');
    if (await store.countProjects(userId) >= PROJECT_LIMITS.perUser) {
      throw new GithubError('INVALID_PROJECT', `You can show at most ${PROJECT_LIMITS.perUser} projects`);
    }

    const blank = (value) => value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
    const clean = cleanProjectInput({
      title: blank(input.title) ? repo.name.slice(0, PROJECT_LIMITS.title) : input.title,
      description: blank(input.description) ? (repo.description || '').slice(0, PROJECT_LIMITS.description) : input.description,
      demoUrl: blank(input.demoUrl) ? repo.homepage : input.demoUrl,
      techStack: blank(input.techStack) ? [repo.language, ...(repo.topics || [])].filter(Boolean) : input.techStack,
      screenshots: input.screenshots,
      position: input.position,
    });
    try {
      const project = await store.createProject({ userId, repoFullName: repo.fullName, ...clean });
      return (await withRepoFacts(userId, [{ ...project, upvotes: 0, viewerUpvoted: false }]))[0];
    } catch (error) {
      if (error.code === 'PROJECT_EXISTS') throw new GithubError('PROJECT_EXISTS', 'This repository is already a project');
      throw error;
    }
  }

  async function mustOwn(userId, projectId) {
    const project = await store.findProject(projectId);
    if (!project) throw new GithubError('PROJECT_NOT_FOUND', 'Project not found');
    if (project.userId !== userId) throw new GithubError('FORBIDDEN_PROJECT', 'Not your project');
    return project;
  }

  async function update(userId, projectId, input) {
    await mustOwn(userId, projectId);
    const project = await store.updateProject(projectId, cleanProjectInput(input, { partial: true }));
    return (await list(userId, userId)).find((item) => item.id === project.id);
  }

  async function remove(userId, projectId) {
    await mustOwn(userId, projectId);
    await store.deleteProject(projectId);
    return { deleted: true };
  }

  async function upvote(userId, projectId) {
    const project = await store.findProject(projectId);
    if (!project) throw new GithubError('PROJECT_NOT_FOUND', 'Project not found');
    if (project.userId === userId) throw new GithubError('FORBIDDEN_PROJECT', 'You cannot upvote your own project');
    return store.toggleUpvote(projectId, userId);
  }

  return { list, create, update, remove, upvote };
}
