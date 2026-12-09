// One call wires up the whole GitHub integration.
//
//   import express from 'express';
//   import pg from 'pg';
//   import { setupGithub } from './github/index.js';
//
//   const app = express();
//   const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
//   const github = setupGithub(app, { pool });
//   setInterval(() => github.service.refreshDue().catch(console.error), 10 * 60_000);
import { loadGithubConfig } from './config.js';
import { createGithubService } from './service.js';
import { createSessions } from './sessions.js';
import { createPgStore } from './stores/pgStore.js';
import { mountGithubRoutes } from './routes.js';

export function setupGithub(app, { pool, store, sessions, env = process.env, log = console } = {}) {
  const cfg = loadGithubConfig(env);
  const db = store || createPgStore(pool);
  const sess = sessions || createSessions({ secret: cfg.sessionSecret, secure: cfg.cookieSecure });
  const service = createGithubService({ cfg, store: db, log });
  mountGithubRoutes(app, { service, sessions: sess, cfg, log });
  return { service, cfg, sessions: sess };
}

export { createGithubService, createSessions, createPgStore, mountGithubRoutes, loadGithubConfig };
export { createMemoryStore } from './stores/memoryStore.js';
export { createPrismaGithubStore } from './stores/prismaStore.js';
