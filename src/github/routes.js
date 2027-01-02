// HTTP routes. Handlers only use Node's req/res, so they work in Express
// (mountGithubRoutes) or any framework that exposes them.
import { GithubError, statusFor } from './errors.js';
import { errorLabel } from '../utils/errorLabel.js';

const query = (req) => req.query || Object.fromEntries(new URL(req.url, 'http://x').searchParams);

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function redirect(res, url) {
  res.statusCode = 302;
  res.setHeader('Location', url);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

// Same shape as every other API error ({ success, code, message }); `error`
// repeats the code for clients written against the older shape.
const errorBody = (e) => {
  const code = e instanceof GithubError ? e.code : 'INTERNAL_ERROR';
  return {
    success: false,
    code,
    error: code,
    message: e instanceof GithubError ? e.message : 'Something went wrong',
    ...(e.retryAfterMs ? { retryAfterMs: e.retryAfterMs } : {}),
  };
};

// A user id taken from the URL; NUL bytes cannot exist in the database.
const paramId = (value) => {
  if (String(value).includes('\0')) throw new GithubError('NOT_FOUND', 'No such user');
  return value;
};

export function makeGithubHandlers({ service, projects, sessions, cfg, log = console }) {
  const requireUser = (req) => {
    const id = sessions.read(req);
    if (!id) throw new GithubError('SESSION_REQUIRED', 'Log in first');
    return id;
  };
  const wrap = (fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (e) {
      if (e?.code === 'P2021' || e?.code === 'P2022') {
        json(res, 503, {
          success: false,
          code: 'GITHUB_PROJECTS_NOT_READY',
          error: 'GITHUB_PROJECTS_NOT_READY',
          message: 'Apply the GitHub project migration and regenerate Prisma Client to enable project showcases.',
        });
        return;
      }
      if (!(e instanceof GithubError)) log.error?.('[github]', errorLabel(e, { stack: true }));
      json(res, statusFor(e), errorBody(e));
    }
  };

  return {
    // GET /api/auth/github/start?mode=login|link
    start: async (req, res) => {
      const mode = query(req).mode === 'link' ? 'link' : 'login';
      try {
        const userId = mode === 'link' ? requireUser(req) : null;
        const { url, state } = await service.startAuth({ mode, userId });
        sessions.setState(res, state, cfg.stateTtlMs);
        redirect(res, url);
      } catch (e) {
        if (!(e instanceof GithubError)) log.error?.('[github]', errorLabel(e, { stack: true }));
        redirect(res, `${cfg.frontendUrl}/login?github_error=${encodeURIComponent(e.code || 'INTERNAL_ERROR')}`);
      }
    },

    // GET /api/auth/github/callback?code=..&state=..
    callback: async (req, res) => {
      const q = query(req);
      const browserState = sessions.readState(req);
      sessions.clearState(res);
      try {
        const { userId, outcome, next } = await service.handleCallback({
          code: q.code, state: q.state, error: q.error, browserState,
        });
        sessions.create(res, userId);
        const returnTo = next ? `&next=${encodeURIComponent(next)}` : '';
        redirect(res, `${cfg.frontendUrl}/profile?github=${outcome}${returnTo}`);
      } catch (e) {
        if (!(e instanceof GithubError)) log.error?.('[github]', errorLabel(e, { stack: true }));
        redirect(res, `${cfg.frontendUrl}/login?github_error=${encodeURIComponent(e.code || 'INTERNAL_ERROR')}`);
      }
    },

    // GET /api/profiles/github  (logged-in user's own data)
    me: wrap(async (req, res) => {
      const data = await service.getForUser(requireUser(req));
      if (!data) throw new GithubError('NOT_LINKED', 'No GitHub account linked');
      json(res, 200, data);
    }),

    // GET /api/profiles/:userId/github  (public profile page)
    publicProfile: wrap(async (req, res) => {
      const data = await service.getForUser(paramId(req.params.userId));
      if (!data) throw new GithubError('NOT_LINKED', 'No GitHub account linked');
      json(res, 200, data);
    }),

    // POST /api/profiles/github/refresh
    refresh: wrap(async (req, res) => {
      json(res, 200, await service.refresh(requireUser(req), { manual: true }));
    }),

    // DELETE /api/profiles/github
    unlink: wrap(async (req, res) => {
      json(res, 200, await service.unlink(requireUser(req)));
    }),

    // GET /api/profiles/:userId/github/projects
    listProjects: wrap(async (req, res) => {
      json(res, 200, await projects.list(paramId(req.params.userId), sessions.read(req) || null));
    }),

    // POST /api/profiles/github/projects
    createProject: wrap(async (req, res) => {
      json(res, 201, await projects.create(requireUser(req), req.body));
    }),

    // PATCH /api/profiles/github/projects/:projectId
    updateProject: wrap(async (req, res) => {
      json(res, 200, await projects.update(requireUser(req), paramId(req.params.projectId), req.body));
    }),

    // DELETE /api/profiles/github/projects/:projectId
    deleteProject: wrap(async (req, res) => {
      json(res, 200, await projects.remove(requireUser(req), paramId(req.params.projectId)));
    }),

    // POST /api/profiles/github/projects/:projectId/upvote
    upvoteProject: wrap(async (req, res) => {
      json(res, 200, await projects.upvote(requireUser(req), paramId(req.params.projectId)));
    }),
  };
}

export function mountGithubRoutes(app, deps) {
  const h = makeGithubHandlers(deps);
  app.get('/api/auth/github/start', h.start);
  app.get('/api/auth/github/callback', h.callback);
  app.get('/api/profiles/github', h.me);
  app.post('/api/profiles/github/refresh', h.refresh);
  app.delete('/api/profiles/github', h.unlink);
  app.get('/api/profiles/:userId/github/projects', h.listProjects);
  app.post('/api/profiles/github/projects', h.createProject);
  app.patch('/api/profiles/github/projects/:projectId', h.updateProject);
  app.delete('/api/profiles/github/projects/:projectId', h.deleteProject);
  app.post('/api/profiles/github/projects/:projectId/upvote', h.upvoteProject);
  app.get('/api/profiles/:userId/github', h.publicProfile);
  return h;
}
