import { ApiError } from '../utils/ApiError.js';
import { OAUTH_STATE_SECRET } from '../config/jwt.js';
import prisma from '../config/db.js';
import { makeGithubHandlers } from './routes.js';
import { createGithubService } from './service.js';
import { createProjectService } from './projects.js';
import { loadGithubConfig } from './config.js';
import { createPrismaGithubStore } from './stores/prismaStore.js';

const isProduction = process.env.NODE_ENV === 'production';
const backendUrl = process.env.BACKEND_URL || (isProduction ? '' : 'http://localhost:3000');
const missing = [
  !process.env.GITHUB_CLIENT_ID && 'GITHUB_CLIENT_ID',
  !process.env.GITHUB_CLIENT_SECRET && 'GITHUB_CLIENT_SECRET',
  !process.env.TOKEN_ENCRYPTION_KEY && 'TOKEN_ENCRYPTION_KEY',
  !process.env.FRONTEND_URL && 'FRONTEND_URL',
  !backendUrl && 'BACKEND_URL',
].filter(Boolean);

let integration = null;
if (missing.length === 0) {
  const callbackUrl = `${backendUrl.replace(/\/+$/, '')}/api/social/github/callback`;
  const cfg = loadGithubConfig({
    ...process.env,
    GITHUB_CALLBACK_URL: callbackUrl,
    SESSION_SECRET: process.env.SESSION_SECRET || OAUTH_STATE_SECRET,
  });
  const store = createPrismaGithubStore(prisma);
  const service = createGithubService({ cfg, store });
  const projects = createProjectService({ store });
  const sessions = {
    read: (req) => req.user?.id || null,
    create: () => {},
    setState: () => {},
    readState: (req) => req.query?.state || null,
    clearState: () => {},
  };
  const handlers = makeGithubHandlers({ service, projects, sessions, cfg });
  integration = { cfg, store, service, projects, handlers };
} else {
  console.warn(`[github] Profile integration disabled; missing configuration: ${missing.join(', ')}`);
}

export const githubIntegration = integration;

const disabled = (_req, _res, next) => {
  next(new ApiError(503, 'GitHub profile integration is not configured.', 'GITHUB_PROFILE_NOT_CONFIGURED'));
};
const projectSchemaUnavailable = (_req, _res, next) => {
  next(new ApiError(503, 'Apply the GitHub project migration and regenerate Prisma Client to enable project showcases.', 'GITHUB_PROJECTS_NOT_READY'));
};

async function startLink(req, res, next) {
  if (!integration) return disabled(req, res, next);
  if (req.query?.mode !== 'link') {
    return next(new ApiError(400, 'Only authenticated GitHub linking is available on this endpoint.', 'INVALID_MODE'));
  }
  try {
    const requestedNext = typeof req.query?.next === 'string' ? req.query.next : '';
    const next = requestedNext.startsWith('/') && !requestedNext.startsWith('//') && !requestedNext.includes('\\')
      ? requestedNext.slice(0, 300)
      : null;
    const { url } = await integration.service.startAuth({ mode: 'link', userId: req.user.id, next });
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ url });
  } catch (error) {
    next(error);
  }
}

export const githubProfileHandlers = integration
  ? {
      startLink,
      callback: integration.handlers.callback,
      me: integration.handlers.me,
      publicProfile: integration.handlers.publicProfile,
      refresh: integration.handlers.refresh,
      unlink: integration.handlers.unlink,
      listProjects: prisma.githubProject && prisma.githubProjectUpvote ? integration.handlers.listProjects : projectSchemaUnavailable,
      createProject: prisma.githubProject && prisma.githubProjectUpvote ? integration.handlers.createProject : projectSchemaUnavailable,
      updateProject: prisma.githubProject && prisma.githubProjectUpvote ? integration.handlers.updateProject : projectSchemaUnavailable,
      deleteProject: prisma.githubProject && prisma.githubProjectUpvote ? integration.handlers.deleteProject : projectSchemaUnavailable,
      upvoteProject: prisma.githubProject && prisma.githubProjectUpvote ? integration.handlers.upvoteProject : projectSchemaUnavailable,
    }
  : {
      startLink: disabled,
      callback: (_req, _res, next) => next(),
      me: disabled,
      publicProfile: disabled,
      refresh: disabled,
      unlink: disabled,
      listProjects: disabled,
      createProject: disabled,
      updateProject: disabled,
      deleteProject: disabled,
      upvoteProject: disabled,
    };

export async function dispatchGithubCallback(req, res, next, rateLimit) {
  if (!integration || typeof req.query?.state !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(req.query.state)) {
    return next();
  }
  try {
    if (!(await integration.store.hasOAuthState(req.query.state))) return next();
    const callback = (error) => {
      if (error) return next(error);
      return integration.handlers.callback(req, res, next);
    };
    return rateLimit ? rateLimit(req, res, callback) : callback();
  } catch (error) {
    next(error);
  }
}
