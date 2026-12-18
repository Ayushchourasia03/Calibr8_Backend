import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProjectService } from '../src/github/projects.js';
import { makeGithubHandlers } from '../src/github/routes.js';

function projectStore({ projectCount = 0 } = {}) {
  const account = {
    profile: {
      extra: {
        repos: [
          {
            name: 'portfolio',
            fullName: 'ada/portfolio',
            description: 'Personal work',
            url: 'https://github.com/ada/portfolio',
            homepage: 'https://ada.example',
            stars: 4,
            forks: 1,
            language: 'JavaScript',
            topics: ['react', 'portfolio'],
            pushedAt: '2026-12-01T00:00:00.000Z',
            isFork: false,
          },
          { name: 'fork', fullName: 'ada/fork', isFork: true },
        ],
      },
    },
  };
  const projects = new Map();
  return {
    projects,
    store: {
      async findGithubByUserId(userId) { return userId === 'owner' ? account : null; },
      async countProjects() { return projectCount + projects.size; },
      async createProject(data) {
        const project = { id: 'project-1', ...data };
        projects.set(project.id, project);
        return project;
      },
      async listProjects(userId) {
        return [...projects.values()].filter((project) => project.userId === userId)
          .map((project) => ({ ...project, upvotes: 0, viewerUpvoted: false }));
      },
      async findProject(id) { return projects.get(id) || null; },
      async updateProject(id, patch) {
        const project = { ...projects.get(id), ...patch };
        projects.set(id, project);
        return project;
      },
      async deleteProject(id) { projects.delete(id); },
      async toggleUpvote() { return { upvoted: true, upvotes: 1 }; },
    },
  };
}

test('creates showcase projects only from owned public repos and supplies safe defaults', async () => {
  const { store } = projectStore();
  const service = createProjectService({ store });
  const project = await service.create('owner', { repoFullName: 'ADA/PORTFOLIO' });

  assert.equal(project.title, 'portfolio');
  assert.equal(project.description, 'Personal work');
  assert.deepEqual(project.techStack, ['JavaScript', 'react', 'portfolio']);
  assert.equal(project.demoUrl, 'https://ada.example/');
  assert.equal(project.repo.stars, 4);
  assert.equal(project.upvotes, 0);

  await assert.rejects(service.create('owner', { repoFullName: 'ada/fork' }), { code: 'INVALID_PROJECT' });
  await assert.rejects(service.create('owner', { repoFullName: 'someone/else' }), { code: 'INVALID_PROJECT' });
});

test('validates screenshot URLs, enforces project cap, and protects project ownership', async () => {
  const { store } = projectStore({ projectCount: 12 });
  const service = createProjectService({ store });
  await assert.rejects(
    service.create('owner', { repoFullName: 'ada/portfolio', screenshots: ['javascript:alert(1)'] }),
    { code: 'INVALID_PROJECT' },
  );
  await assert.rejects(
    service.create('owner', { repoFullName: 'ada/portfolio' }),
    { code: 'INVALID_PROJECT' },
  );

  store.countProjects = async () => 0;
  const project = await service.create('owner', { repoFullName: 'ada/portfolio' });
  await assert.rejects(service.update('other', project.id, { title: 'Edited' }), { code: 'FORBIDDEN_PROJECT' });
  await assert.rejects(service.upvote('owner', project.id), { code: 'FORBIDDEN_PROJECT' });
  assert.deepEqual(await service.upvote('other', project.id), { upvoted: true, upvotes: 1 });
});

test('reports an unapplied project schema as a clear service-unavailable response', async () => {
  const handlers = makeGithubHandlers({
    service: {},
    projects: { list: async () => { throw Object.assign(new Error('missing table'), { code: 'P2021' }); } },
    sessions: { read: () => null },
    cfg: {},
    log: { error() {} },
  });
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { this.body = JSON.parse(body); },
  };

  await handlers.listProjects({ params: { userId: 'owner' } }, response);

  assert.equal(response.statusCode, 503);
  assert.equal(response.body.error, 'GITHUB_PROJECTS_NOT_READY');
});
