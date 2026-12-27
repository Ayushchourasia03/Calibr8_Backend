# GitHub developer profile integration

This module enriches an authenticated Calibr8 account with public GitHub
profile, repository, language, and contribution data. GitHub sign-in remains
on the existing OAuth flow; this module handles authenticated profile linking.

## Configuration and migration

Set `TOKEN_ENCRYPTION_KEY` to a base64-encoded 32-byte key. `GITHUB_TOKEN` is
optional and is used only as a fallback if a linked user's token is revoked.
The OAuth callback is derived from `BACKEND_URL`:

```
${BACKEND_URL}/api/social/github/callback
```

Apply the Prisma migration before using the profile endpoints:

```
npx prisma migrate deploy
npx prisma generate
```

Configure the GitHub OAuth App's Authorization callback URL to the exact URL
above. For the current local `.env`, that is
`http://localhost:3000/api/social/github/callback`.

The profile integration requests `read:user` and `user:email`. Public
organization memberships are fetched from GitHub's public-user endpoint, so
no `read:org` or `repo` scope is requested. Private organization memberships
and private repository code are not accessed.

## API

- `GET /api/auth/github/start?mode=link` (Bearer token) returns `{ "url": "..." }`.
  Navigate the browser to that URL to authorize the GitHub account.
- The callback never links by itself. It redirects to the frontend with a one-time
  `?link_code=`, which the signed-in user who started the flow completes with
  `POST /api/social/github/complete`.
- `GET /api/profiles/github` returns the signed-in user's imported data.
- `POST /api/profiles/github/refresh` manually refreshes it (cooldown applies).
- `DELETE /api/profiles/github` removes the GitHub link and stored profile data.
- `GET /api/profiles/:userId/github` returns public profile data.
- `GET /api/profiles/:userId/github/projects` lists public showcase projects.
- `POST /api/profiles/github/projects` adds one of the linked user's own public repositories.
- `PATCH` and `DELETE /api/profiles/github/projects/:projectId` edit or remove an owned project.
- `POST /api/profiles/github/projects/:projectId/upvote` toggles an upvote (authenticated users only).

Showcase project data is stored separately from imported GitHub data, so refreshing
or unlinking the GitHub profile does not remove project cards. Projects are limited
to 12 per user and may only reference that user's non-fork public repositories.

The existing `/api/auth/oauth/github/start` and `/api/social/github/callback`
sign-in/link-code flow remains available. The shared callback dispatches to the
profile importer only for its database-backed one-time OAuth states.
