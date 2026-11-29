import { Request, Response, NextFunction } from 'express';

const ADMIN_EMAILS = ['admin@papercraft.ai', 'papercraft271@gmail.com'];

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const user = (req as any).user;

  if (!user) {
    return res.status(401).json({ success: false, error: 'Not authenticated' });
  }

  if (!ADMIN_EMAILS.includes(String(user.email).toLowerCase())) {
    return res.status(403).json({
      success: false,
      error: 'Access denied. Admin only.',
    });
  }

  next();
}