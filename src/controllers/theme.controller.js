import prisma from "../config/db.js";
import { ApiError } from "../utils/ApiError.js";
import { getUserHeaderStats } from "../utils/userHeaderStats.js";
import { ensureStoreThemes, getStoreTheme } from "../data/storeThemes.js";
import { debitThemePurchase } from "../services/coinService.js";

let themeCatalogSetup;

async function ensureThemeCatalog() {
  if (!themeCatalogSetup) {
    themeCatalogSetup = ensureStoreThemes(prisma).catch((error) => {
      themeCatalogSetup = null;
      throw error;
    });
  }
  await themeCatalogSetup;
}

export const getAllThemes = async (req, res, next) => {
  try {
    await ensureThemeCatalog();

    const [themes, owned, user] = await Promise.all([
      prisma.theme.findMany({ orderBy: [{ price: "asc" }] }),
      prisma.userTheme.findMany({
        where: { userId: req.user.id },
        select: { themeId: true },
      }),
      prisma.user.findUnique({
        where: { id: req.user.id },
        select: { coins: true, activeThemeId: true },
      }),
    ]);

    const ownedSet = new Set(owned.map((o) => o.themeId));
    const activeId = user?.activeThemeId || null;

    res.json({
      success: true,
      coins: user?.coins ?? 0,
      themes: themes.map((t) => ({
        id: t.id,
        slug: t.slug,
        name: t.name,
        price: t.price,
        previewColor: t.previewColor,
        isDefault: t.isDefault,
        owned: t.isDefault || ownedSet.has(t.id),
        applied: activeId ? activeId === t.id : Boolean(t.isDefault),
        canAfford: (user?.coins ?? 0) >= t.price,
      })),
    });
  } catch (e) {
    next(e);
  }
};

export const buyTheme = async (req, res, next) => {
  try {
    const { slug } = req.params;
    const userId = req.user.id;

    if (!getStoreTheme(slug)) {
      throw new ApiError(404, "Theme not found", "NOT_FOUND");
    }

    await ensureThemeCatalog();

    const theme = await prisma.theme.findUnique({ where: { slug } });
    if (!theme) {
      throw new ApiError(404, "Theme not found", "NOT_FOUND");
    }

    if (theme.isDefault || Number(theme.price) <= 0) {
      throw new ApiError(400, "Default or free themes cannot be purchased.", "ALREADY_OWNED");
    }

    const purchase = await prisma.$transaction(async (tx) => {
      const alreadyOwned = await tx.userTheme.findFirst({
        where: { userId, themeId: theme.id },
      });
      if (alreadyOwned) {
        throw new ApiError(400, "Already owned", "ALREADY_OWNED", {
          owned: true,
        });
      }

      const debit = await debitThemePurchase(tx, {
        userId,
        themeId: theme.id,
        price: theme.price,
      });
      if (!debit.user) {
        throw new ApiError(404, "User not found", "USER_NOT_FOUND");
      }
      if (!debit.success) {
        throw new ApiError(
          400,
          "Not enough coins",
          "INSUFFICIENT_COINS",
          { required: theme.price, have: debit.user.coins }
        );
      }

      await tx.userTheme.create({ data: { userId, themeId: theme.id } });
      return debit.user;
    });

    res.json({
      success: true,
      message: `Bought ${theme.name}`,
      theme: { slug: theme.slug, applied: true, owned: true },
      coins: purchase.coins,
      stats: getUserHeaderStats(purchase),
    });
  } catch (e) {
    if (e.code === "P2002") {
      return next(
        new ApiError(400, "Already owned", "ALREADY_OWNED", { owned: true })
      );
    }
    next(e);
  }
};

export const applyTheme = async (req, res, next) => {
  try {
    const { slug } = req.body ?? {};
    if (!slug) {
      throw new ApiError(400, "slug required", "BAD_REQUEST");
    }

    if (!getStoreTheme(slug)) {
      throw new ApiError(404, "Theme not found", "NOT_FOUND");
    }

    await ensureThemeCatalog();

    // one question to the database: the theme, and whether this user owns it
    const theme = await prisma.theme.findUnique({
      where: { slug },
      include: { purchases: { where: { userId: req.user.id }, select: { id: true }, take: 1 } },
    });
    if (!theme) {
      throw new ApiError(404, "Theme not found", "NOT_FOUND");
    }

    if (!theme.purchases.length && !theme.isDefault) {
      throw new ApiError(403, "You don't own this theme, buy first", "FORBIDDEN");
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: { activeThemeId: theme.id },
      select: { id: true },
    });

    res.json({
      success: true,
      activeTheme: theme.slug,
      message: `${theme.name} applied`,
    });
  } catch (e) {
    next(e);
  }
};

export const getMyThemeStatus = async (req, res, next) => {
  try {
    await ensureThemeCatalog();
    
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: { activeTheme: true, ownedThemes: { include: { theme: true } } },
    });

    if (!user) {
      throw new ApiError(404, "User not found", "NOT_FOUND");
    }

    res.json({
      success: true,
      coins: user.coins,
      activeTheme: user.activeTheme?.slug || "default",
      ownedThemes: (user.ownedThemes || []).map((o) => o.theme.slug),
    });
  } catch (e) {
    next(e);
  }
};
