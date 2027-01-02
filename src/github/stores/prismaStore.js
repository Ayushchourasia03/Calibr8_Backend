import { Prisma } from '@prisma/client';
import { hasUsablePassword } from '../../utils/bcrypt.js';
import { GithubError } from '../errors.js';

const asDate = (value) => (value == null ? null : new Date(value));
const asMs = (value) => (value == null ? null : new Date(value).getTime());

const accountFromRow = (row) => row && ({
  userId: row.userId,
  githubId: Number(row.githubId),
  nodeId: row.nodeId,
  login: row.login,
  tokenEnc: row.tokenEnc,
  scopes: row.scopes,
  tokenValid: row.tokenValid,
  linkedAt: row.linkedAt?.toISOString?.() ?? row.linkedAt,
  lastFetchedAt: asMs(row.lastFetchedAt),
  lastManualRefreshAt: asMs(row.lastManualRefreshAt),
  nextRefreshAt: asMs(row.nextRefreshAt),
  lastError: row.lastError,
  profile: row.profile,
});

function userFromRow(row) {
  if (!row) return null;
  const authMethods = new Set(row.authMethods || []);
  if (hasUsablePassword(row.passwordHash)) authMethods.add('email');
  for (const account of row.socialAccounts || []) authMethods.add(account.provider);
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    authMethods: [...authMethods],
  };
}

const USER_INCLUDE = { socialAccounts: { select: { provider: true } } };

function githubColumns(account) {
  return {
    githubId: BigInt(account.githubId),
    nodeId: account.nodeId,
    login: account.login,
    tokenEnc: account.tokenEnc ?? null,
    scopes: account.scopes ?? null,
    tokenValid: account.tokenValid ?? true,
    linkedAt: asDate(account.linkedAt) || new Date(),
    lastFetchedAt: asDate(account.lastFetchedAt),
    lastManualRefreshAt: asDate(account.lastManualRefreshAt),
    nextRefreshAt: asDate(account.nextRefreshAt) || new Date(),
    lastError: account.lastError ?? Prisma.DbNull,
    profile: account.profile ?? Prisma.DbNull,
  };
}

function socialColumns(account) {
  const extra = account.profile?.extra;
  return {
    username: account.login,
    ...(extra?.name ? { name: extra.name } : {}),
    ...(extra?.avatar ? { avatarUrl: extra.avatar } : {}),
    ...(extra?.url ? { profileUrl: extra.url } : {}),
    ...(extra?.bio ? { bio: extra.bio } : {}),
    ...(account.profile?.stats ? { stats: account.profile.stats } : {}),
  };
}

export function createPrismaGithubStore(prisma) {
  const legacyGithubAccount = async (socialAccount) => {
    if (!socialAccount) return null;
    return {
      userId: socialAccount.userId,
      githubId: Number(socialAccount.providerUserId),
      nodeId: '',
      login: socialAccount.username || '',
      tokenEnc: null,
      scopes: null,
      tokenValid: false,
      linkedAt: socialAccount.connectedAt?.toISOString?.() ?? socialAccount.connectedAt,
      lastFetchedAt: null,
      lastManualRefreshAt: null,
      nextRefreshAt: Date.now(),
      lastError: null,
      profile: null,
    };
  };

  return {
    async findUserById(id) {
      return userFromRow(await prisma.user.findUnique({
        where: { id },
        include: USER_INCLUDE,
      }));
    },

    async findUserByEmail(email) {
      return userFromRow(await prisma.user.findUnique({
        where: { email: email.toLowerCase() },
        include: USER_INCLUDE,
      }));
    },

    async createUser() {
      throw new GithubError('LOGIN_FLOW_DISABLED', 'Use the existing Calibr8 OAuth sign-in flow');
    },

    async updateUser(id, patch) {
      const data = {};
      for (const field of ['email', 'name']) {
        if (patch[field] !== undefined) data[field] = patch[field];
      }
      if (typeof data.email === 'string') data.email = data.email.toLowerCase();
      if (!Object.keys(data).length) return this.findUserById(id);
      return userFromRow(await prisma.user.update({
        where: { id },
        data,
        include: USER_INCLUDE,
      }));
    },

    async mergeGithubProfile(userId, patch) {
      await prisma.$transaction(async (tx) => {
        const social = await tx.socialAccount.findUnique({
          where: { userId_provider: { userId, provider: 'github' } },
        });
        if (social) {
          const socialPatch = {};
          for (const [source, target] of [
            ['name', 'name'],
            ['avatarUrl', 'avatarUrl'],
            ['bio', 'bio'],
          ]) {
            if (!social[target] && patch[source]) socialPatch[target] = patch[source];
          }
          if (Object.keys(socialPatch).length) {
            await tx.socialAccount.update({ where: { id: social.id }, data: socialPatch });
          }
        }

        const account = await tx.githubAccount.findUnique({ where: { userId } });
        if (account) {
          const profile = account.profile && typeof account.profile === 'object' ? account.profile : {};
          const extra = { ...(profile.extra || {}) };
          for (const field of ['name', 'avatarUrl', 'bio', 'location', 'website', 'company']) {
            const target = field === 'avatarUrl' ? 'avatar' : field;
            if (!extra[target] && patch[field]) extra[target] = patch[field];
          }
          await tx.githubAccount.update({
            where: { userId },
            data: { profile: { ...profile, extra } },
          });
        }

        const userPatch = {};
        if (patch.name) {
          const user = await tx.user.findUnique({ where: { id: userId }, select: { name: true } });
          if (user && !user.name) userPatch.name = patch.name;
        }
        if (Object.keys(userPatch).length) {
          await tx.user.update({ where: { id: userId }, data: userPatch });
        }
      });
    },

    async findGithubByGithubId(githubId) {
      const account = await prisma.githubAccount.findUnique({
        where: { githubId: BigInt(githubId) },
      });
      if (account) return accountFromRow(account);
      return legacyGithubAccount(await prisma.socialAccount.findUnique({
        where: {
          provider_providerUserId: { provider: 'github', providerUserId: String(githubId) },
        },
      }));
    },

    async findGithubByUserId(userId) {
      const account = await prisma.githubAccount.findUnique({ where: { userId } });
      if (account) return accountFromRow(account);
      return legacyGithubAccount(await prisma.socialAccount.findUnique({
        where: { userId_provider: { userId, provider: 'github' } },
      }));
    },

    async saveGithub(account) {
      const githubData = githubColumns(account);
      const socialData = socialColumns(account);

      try {
        await prisma.$transaction(async (tx) => {
          await tx.githubAccount.upsert({
            where: { userId: account.userId },
            create: { userId: account.userId, ...githubData },
            update: githubData,
          });
          await tx.socialAccount.upsert({
            where: { userId_provider: { userId: account.userId, provider: 'github' } },
            create: {
              userId: account.userId,
              provider: 'github',
              providerUserId: String(account.githubId),
              ...socialData,
            },
            update: {
              providerUserId: String(account.githubId),
              ...socialData,
            },
          });
        });
      } catch (error) {
        if (error?.code === 'P2002') {
          throw new GithubError('GITHUB_ALREADY_LINKED', 'GitHub account is already linked to another Calibr8 account');
        }
        throw error;
      }
    },

    // Update-only: a row removed by an unlink in the meantime stays removed.
    async updateGithub(account) {
      await prisma.$transaction(async (tx) => {
        const { count } = await tx.githubAccount.updateMany({
          where: { userId: account.userId, githubId: BigInt(account.githubId) },
          data: githubColumns(account),
        });
        if (!count) return;
        await tx.socialAccount.updateMany({
          where: { userId: account.userId, provider: 'github' },
          data: socialColumns(account),
        });
      });
    },

    async deleteGithubByUserId(userId) {
      return prisma.$transaction([
        prisma.githubAccount.deleteMany({ where: { userId } }),
        prisma.socialAccount.deleteMany({ where: { userId, provider: 'github' } }),
      ]);
    },

    async listProjects(userId, viewerId = null) {
      const rows = await prisma.githubProject.findMany({
        where: { userId },
        orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
        include: { upvotes: { select: { userId: true } } },
      });
      return rows.map(({ upvotes, ...project }) => ({
        ...project,
        upvotes: upvotes.length,
        viewerUpvoted: viewerId ? upvotes.some((vote) => vote.userId === viewerId) : false,
      }));
    },

    async findProject(id) {
      return prisma.githubProject.findUnique({ where: { id } });
    },

    async countProjects(userId) {
      return prisma.githubProject.count({ where: { userId } });
    },

    async createProject(data) {
      try {
        return await prisma.githubProject.create({ data });
      } catch (error) {
        if (error?.code === 'P2002') throw Object.assign(new Error('duplicate project'), { code: 'PROJECT_EXISTS' });
        throw error;
      }
    },

    async updateProject(id, patch) {
      return prisma.githubProject.update({ where: { id }, data: patch });
    },

    async deleteProject(id) {
      await prisma.githubProject.delete({ where: { id } });
    },

    async toggleUpvote(projectId, userId) {
      return prisma.$transaction(async (tx) => {
        const inserted = await tx.$queryRaw`
          INSERT INTO "github_project_upvotes" ("project_id", "user_id")
          VALUES (${projectId}, ${userId})
          ON CONFLICT DO NOTHING
          RETURNING "project_id"
        `;
        const upvoted = inserted.length > 0;
        if (!upvoted) {
          await tx.githubProjectUpvote.deleteMany({ where: { projectId, userId } });
        }
        const upvotes = await tx.githubProjectUpvote.count({ where: { projectId } });
        return { upvoted, upvotes };
      });
    },

    /**
     * Takes up to `limit` due accounts for this caller: their next refresh
     * moves `leaseMs` ahead in the same statement, and rows another instance
     * is claiming are skipped, so no account is refreshed twice at once.
     */
    async claimDueGithub(nowMs, limit, leaseMs) {
      const take = Math.max(1, Math.min(Number(limit) || 50, 100));
      const claimed = await prisma.$queryRaw`
        UPDATE "github_accounts" SET "next_refresh_at" = ${new Date(nowMs + leaseMs)}
        WHERE "user_id" IN (
          SELECT "user_id" FROM "github_accounts"
          WHERE "next_refresh_at" <= ${new Date(nowMs)}
          ORDER BY "next_refresh_at" ASC
          LIMIT ${take}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING "user_id"`;
      if (claimed.length === 0) return [];
      const rows = await prisma.githubAccount.findMany({ where: { userId: { in: claimed.map((r) => r.user_id) } } });
      return rows.map(accountFromRow);
    },

    async listDueGithub(nowMs, limit) {
      const rows = await prisma.githubAccount.findMany({
        where: { nextRefreshAt: { lte: new Date(nowMs) } },
        orderBy: { nextRefreshAt: 'asc' },
        take: Math.max(1, Math.min(Number(limit) || 50, 100)),
      });
      return rows.map(accountFromRow);
    },

    async saveOAuthState(state, payload, expiresAt) {
      await prisma.githubOAuthState.deleteMany({
        where: { expiresAt: { lt: new Date() } },
      });
      await prisma.githubOAuthState.create({
        data: { state, payload, expiresAt: new Date(expiresAt) },
      });
    },

    async hasOAuthState(state) {
      return Boolean(await prisma.githubOAuthState.findUnique({
        where: { state },
        select: { state: true },
      }));
    },

    async takeOAuthState(state, nowMs) {
      const rows = await prisma.$queryRaw`
        DELETE FROM "github_oauth_states"
        WHERE "state" = ${state}
        RETURNING "payload", "expires_at"
      `;
      const row = rows[0];
      return row && new Date(row.expires_at).getTime() > nowMs ? row.payload : null;
    },
  };
}
