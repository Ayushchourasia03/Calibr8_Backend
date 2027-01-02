// src/services/coinService.js
// Coin balance, login reward, theme debits and the coin audit log.
// The daily-problem reward lives in dailyProblemService.js.

import prisma from "../config/db.js";
import { errorLabel } from "../utils/errorLabel.js";
import { getISTDateString, toISTDateString } from "./streakService.js";

// Every new account starts with this many coins (users.coins default in
// prisma/schema.prisma). Keep the two equal.
export const STARTING_COINS = 100;

/** Ledger row for a new account's starting balance, for a nested create. */
export function signupBonusTransaction(now = new Date()) {
  return { amount: STARTING_COINS, type: "SIGNUP_BONUS", istDate: getISTDateString(now), balanceAfter: STARTING_COINS };
}

function safeNumber(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Grants daily login reward (+1 coin) for first login of an IST calendar day (FR-05).
 * Idempotent per user per IST day.
 * Does NOT alter streak (streak is strictly earned via Daily Problem).
 */
export async function grantDailyLoginReward(userId) {
  if (!userId) {
    return {
      coinsEarnedToday: 0,
      loginCoins: 0,
      streak: 0,
      longestStreak: 0,
      isNewDay: false,
      granted: false,
      coins: null,
    };
  }

  const todayIST = getISTDateString(new Date());

  try {
    return await prisma.$transaction(async (tx) => {
      // Acquire atomic row-level claim so concurrent logins serialize on PostgreSQL
      // and at most one transaction transitions lastLoginISTDate to todayIST.
      const claim = await tx.user.updateMany({
        where: {
          id: userId,
          OR: [
            { lastLoginISTDate: null },
            { lastLoginISTDate: { not: todayIST } },
          ],
        },
        data: { lastLoginISTDate: todayIST },
      });

      const user = await tx.user.findUnique({ where: { id: userId } });
      if (!user) {
        console.error(`[CoinService] User not found: ${userId}`);
        return {
          coinsEarnedToday: 0,
          loginCoins: 0,
          streak: 0,
          longestStreak: 0,
          isNewDay: false,
          granted: false,
          coins: null,
        };
      }

      if (claim.count === 0) {
        return {
          coinsEarnedToday: 0,
          loginCoins: 0,
          streak: safeNumber(user.streak, 0),
          longestStreak: safeNumber(user.longestStreak, 0),
          isNewDay: false,
          granted: false,
          balanceAfter: safeNumber(user.coins, 100),
          user,
        };
      }

      const existingTx = await tx.coinTransaction.findFirst({
        where: { userId, type: "DAILY_LOGIN", istDate: todayIST },
      });

      if (existingTx) {
        return {
          coinsEarnedToday: 0,
          loginCoins: 0,
          streak: safeNumber(user.streak, 0),
          longestStreak: safeNumber(user.longestStreak, 0),
          isNewDay: false,
          granted: false,
          balanceAfter: safeNumber(user.coins, 100),
          user,
        };
      }

      // Atomic increment: never overwrite a concurrent coin change with a stale read.
      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: { coins: { increment: 1 } },
      });
      const newBalance = updatedUser.coins;

      await tx.coinTransaction.create({
        data: {
          userId,
          amount: 1,
          type: "DAILY_LOGIN",
          referenceId: todayIST,
          istDate: todayIST,
          balanceAfter: newBalance,
        },
      });

      return {
        coinsEarnedToday: 1,
        loginCoins: 1,
        streak: safeNumber(user.streak, 0),
        longestStreak: safeNumber(user.longestStreak, 0),
        isNewDay: true,
        granted: true,
        balanceAfter: newBalance,
        user: updatedUser,
      };
    });
  } catch (err) {
    console.error(
      `[CoinService] Daily login reward error for user ${userId}:`,
      errorLabel(err),
    );
    return {
      coinsEarnedToday: 0,
      loginCoins: 0,
      streak: 0,
      longestStreak: 0,
      isNewDay: false,
      granted: false,
      coins: null,
    };
  }
}

/**
 * Returns coin balance and streak details for user.
 */
export async function getBalance(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      coins: true,
      streak: true,
      longestStreak: true,
      lastLoginISTDate: true,
      lastStreakDate: true,
    },
  });

  if (!user) {
    return { coins: 100, streak: 0, longestStreak: 0, lastLoginISTDate: null };
  }

  return {
    coins: safeNumber(user.coins, 100),
    streak: safeNumber(user.streak, 0),
    longestStreak: safeNumber(user.longestStreak, 0),
    lastLoginISTDate:
      user.lastLoginISTDate ||
      (user.lastStreakDate ? toISTDateString(user.lastStreakDate) : null),
  };
}

/**
 * Returns audit log of coin transactions for user.
 */
export async function getCoinHistory(userId, { limit = 20, offset = 0 } = {}) {
  const take = Math.min(Math.max(Math.trunc(Number(limit)) || 20, 1), 50);
  const skip = Math.min(Math.max(Math.trunc(Number(offset)) || 0, 0), 1_000_000);

  // One extra row tells us whether another page exists, without a count query.
  const rows = await prisma.coinTransaction.findMany({
    where: { userId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
    skip,
    select: {
      id: true,
      amount: true,
      type: true,
      referenceId: true,
      istDate: true,
      balanceAfter: true,
      createdAt: true,
    },
  });

  return { transactions: rows.slice(0, take), hasMore: rows.length > take };
}

/**
 * Returns total coins earned by user today in IST.
 */
export async function getCoinsEarnedToday(
  userId,
  istDate = getISTDateString(),
) {
  try {
    // Only positive amounts count as "earned" (theme purchases are debits);
    // the starting balance of a new account is not earned.
    const result = await prisma.coinTransaction.aggregate({
      where: { userId, istDate, amount: { gt: 0 }, type: { not: "SIGNUP_BONUS" } },
      _sum: { amount: true },
    });
    return result?._sum?.amount || 0;
  } catch {
    return 0;
  }
}

/**
 * Records an audit transaction for theme purchase.
 */
export async function debitThemePurchase(tx, { userId, themeId, price }) {
  const debit = await tx.user.updateMany({
    where: { id: userId, coins: { gte: price } },
    data: { coins: { decrement: price }, activeThemeId: themeId },
  });
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      rating: true,
      score: true,
      coins: true,
      streak: true,
      longestStreak: true,
    },
  });
  if (!user) return { success: false, user: null };
  if (debit.count === 0) return { success: false, user };

  await tx.coinTransaction.create({
    data: {
      userId,
      amount: -Math.abs(Number(price) || 0),
      type: "THEME_PURCHASE",
      referenceId: themeId,
      istDate: getISTDateString(new Date()),
      balanceAfter: user.coins,
    },
  });
  return { success: true, user };
}
