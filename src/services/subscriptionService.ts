// services/subscriptionService.ts
// Moves paid accounts back to the Free plan once their paid period has ended.

import { prisma } from '../utils/prisma';
import { logger } from '../utils/logger';

// Check each user at most once every 5 minutes (this runs on authenticated requests)
const lastChecked = new Map<string, number>();
const CACHE_MS = 5 * 60 * 1000;

async function freePlanId(): Promise<string | null> {
  const free = await prisma.plan.findFirst({ where: { type: 'FREE' }, select: { id: true } });
  return free?.id ?? null;
}

/** One user: if their paid period is over, switch them to Free. Safe to call often. */
export async function downgradeIfExpired(userId: string): Promise<boolean> {
  const last = lastChecked.get(userId) || 0;
  if (Date.now() - last < CACHE_MS) return false;
  lastChecked.set(userId, Date.now());
  if (lastChecked.size > 20000) lastChecked.clear(); // keep memory bounded

  const sub = await prisma.subscription.findUnique({ where: { userId }, include: { plan: true } });
  if (!sub || sub.plan.type === 'FREE') return false;
  if (!sub.currentPeriodEnd || new Date(sub.currentPeriodEnd) >= new Date()) return false;

  const freeId = await freePlanId();
  if (!freeId) return false;
  await prisma.subscription.update({
    where: { userId },
    data: { planId: freeId, status: 'EXPIRED', papersUsedThisMonth: 0 },
  });
  logger.info(`Subscription expired for user ${userId} (period ended ${new Date(sub.currentPeriodEnd).toISOString()}): moved to FREE`);
  return true;
}

/** Everyone: used by the daily job and once at start-up, so accounts that never log in are corrected too. */
export async function expireDueSubscriptions(): Promise<number> {
  const freeId = await freePlanId();
  if (!freeId) return 0;
  const due = await prisma.subscription.findMany({
    where: { plan: { type: { not: 'FREE' } }, currentPeriodEnd: { lt: new Date() } },
    select: { userId: true, currentPeriodEnd: true },
  });
  for (const s of due) {
    await prisma.subscription.update({
      where: { userId: s.userId },
      data: { planId: freeId, status: 'EXPIRED', papersUsedThisMonth: 0 },
    });
    logger.info(`Subscription expired for user ${s.userId} (period ended ${s.currentPeriodEnd.toISOString()}): moved to FREE`);
  }
  if (due.length) logger.info(`Expired ${due.length} subscription(s)`);
  return due.length;
}