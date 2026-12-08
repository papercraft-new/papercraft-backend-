import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { logger } from '../utils/logger';
import { downgradeIfExpired } from '../services/subscriptionService';
import type { JwtPayload } from '../types';

// Runs before the API routes. Each route does its own login check (authenticate), which has not run
// yet at this point, so req.user is empty here. Read the user from the token directly, otherwise
// nobody is ever recognised and expired plans never go back to Free.
export async function checkSubscription(req: Request, _res: Response, next: NextFunction) {
  try {
    let userId: string | undefined = (req as any).user?.userId;
    if (!userId) {
      const header = req.headers.authorization;
      if (header && header.startsWith('Bearer ')) {
        try {
          userId = (jwt.verify(header.slice(7), process.env.JWT_SECRET!) as JwtPayload).userId;
        } catch {
          // bad or expired token: the route's own login check will answer that
        }
      }
    }
    if (userId) await downgradeIfExpired(userId);
  } catch (err) {
    // Non-critical: never block the request
    logger.warn('checkSubscription error:', err);
  }
  next();
}