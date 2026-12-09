// utils/session.ts
// Login tokens, and the "sign out of all devices" switch.

import jwt from 'jsonwebtoken';
import { prisma } from './prisma';
import type { JwtPayload } from '../types';

export function signToken(payload: JwtPayload): string {
  return jwt.sign(payload, process.env.JWT_SECRET as string, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  } as jwt.SignOptions);
}

// When did this user last press "sign out of all devices" (or change their password)?
// Kept in memory for 30 seconds so ordinary requests stay fast.
const cache = new Map<string, { after: number; at: number }>();
const TTL_MS = 30 * 1000;

export async function getTokensValidAfter(userId: string): Promise<number> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.after;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { tokensValidAfter: true } });
  const after = u?.tokensValidAfter ? u.tokensValidAfter.getTime() : 0;
  cache.set(userId, { after, at: Date.now() });
  if (cache.size > 20000) cache.clear();
  return after;
}

/** Every login issued before now stops working. The caller should hand the current device a new token. */
export async function endAllSessions(userId: string): Promise<void> {
  // whole seconds: a token's issue time is in whole seconds, so a token made right after this still works
  const at = new Date(Math.floor(Date.now() / 1000) * 1000);
  await prisma.user.update({ where: { id: userId }, data: { tokensValidAfter: at } });
  cache.set(userId, { after: at.getTime(), at: Date.now() });
}