// middleware/authenticate.ts
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import type { JwtPayload } from '../types';
import { getTokensValidAfter } from '../utils/session';
import { logger } from '../utils/logger';

let warned = false;

export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Authentication required' });
  }

  const token = authHeader.slice(7);

  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET!) as JwtPayload;
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      return res.status(401).json({ success: false, error: 'Token expired. Please log in again.' });
    }
    return res.status(401).json({ success: false, error: 'Invalid token' });
  }

  // Was this login ended by "sign out of all devices" or a password change?
  try {
    const after = await getTokensValidAfter(decoded.userId);
    if (decoded.iat && decoded.iat * 1000 < after) {
      return res.status(401).json({ success: false, error: 'You were signed out. Please sign in again.' });
    }
  } catch (err) {
    // A database hiccup must not lock everyone out
    if (!warned) {
      warned = true;
      logger.warn('Session check skipped (is the tokensValidAfter column added with prisma db push?):', err);
    }
  }

  (req as any).user = decoded;
  next();
}