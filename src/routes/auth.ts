import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { body, validationResult } from 'express-validator';
import { rateLimit } from 'express-rate-limit';
import { createPendingReferral } from '../services/referralService';
import { prisma } from '../utils/prisma';
import { sendEmail, getTransporter } from '../utils/email';
import { logger } from '../utils/logger';
import { asyncHandler } from '../middleware/asyncHandler';
import { authenticate } from '../middleware/authenticate';
import { signToken, endAllSessions } from '../utils/session';
import { canSend, issueCode, sendCodeEmail } from '../services/otpService';
import type { JwtPayload } from '../types';
import crypto from 'crypto';

const router = Router();

// ─────────────────────────────────────────
// EMAIL VERIFICATION RULE
// ─────────────────────────────────────────
// Accounts made before EMAIL_VERIFY_REQUIRED_FROM keep working without verifying (so current teachers are
// not locked out). Set it to "all" to require verification from everyone.
function mustVerifyEmail(createdAt: Date): boolean {
  const setting = (process.env.EMAIL_VERIFY_REQUIRED_FROM || '2026-12-09T00:00:00Z').trim();
  if (setting.toLowerCase() === 'all') return true;
  const from = new Date(setting);
  if (isNaN(from.getTime())) return true;
  return createdAt >= from;
}

// ─────────────────────────────────────────
// RATE LIMITER
// ─────────────────────────────────────────
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' },
});

// ─────────────────────────────────────────
// REGISTER
// ─────────────────────────────────────────
router.post(
  '/register',
  authLimiter,
  [
    body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
    body('password').isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
    body('name').trim().isLength({ min: 2, max: 80 }).withMessage('Name must be 2-80 characters'),
  ],
  asyncHandler(async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { email, password, name, ref } = req.body;

    const existingUser = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existingUser) {
      return res.status(409).json({ success: false, error: 'Email already registered. Please sign in.' });
    }

    const gate = canSend(email);
    if (!gate.ok) {
      return res.status(429).json({ success: false, error: `A code was just sent. Please wait ${gate.waitSec}s and try again.` });
    }

    // Validate referrer exists before attaching; invalid/garbage ref codes are silently ignored
    let referrerId: string | null = null;
    if (ref && typeof ref === 'string') {
      const referrer = await prisma.user.findUnique({ where: { id: ref }, select: { id: true } });
      if (referrer) referrerId = referrer.id;
    }

    // Nothing becomes an account yet: the details wait (password already hashed) until the code is entered.
    const passwordHash = await bcrypt.hash(password, 12);
    const code = await issueCode(email, { name, passwordHash, referredBy: referrerId });
    void sendCodeEmail(email, name, code); // in the background, so this page does not wait for the email

    logger.info(`Sign-up started, waiting for email verification: ${email}`);

    return res.status(200).json({
      success: true,
      data: {
        requiresVerification: true,
        email,
        message: 'We sent a 6-digit code to your email.',
      },
    });
  })
);

// ─────────────────────────────────────────
// LOGIN
// ─────────────────────────────────────────
router.post(
  '/login',
  authLimiter,
  [
    body('email').isEmail().normalizeEmail(),
    body('password').notEmpty(),
  ],
  asyncHandler(async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { email, password } = req.body;

    const user = await prisma.user.findUnique({
      where: { email },
      include: { subscription: { include: { plan: true } } },
    });

    if (!user || !user.passwordHash) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (!user.isActive) {
      return res.status(403).json({ success: false, error: 'Account deactivated. Contact support.' });
    }

    const isPasswordValid = await bcrypt.compare(password, user.passwordHash);
    if (!isPasswordValid) {
      return res.status(401).json({ success: false, error: 'Invalid credentials' });
    }

    if (!user.emailVerified && mustVerifyEmail(user.createdAt)) {
      if (canSend(user.email).ok) {
        const code = await issueCode(user.email);
        void sendCodeEmail(user.email, user.name, code);
      }
      return res.status(403).json({
        success: false,
        code: 'EMAIL_NOT_VERIFIED',
        email: user.email,
        error: 'Please verify your email to continue. We sent you a new code.',
      });
    }

    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });

    const token = signToken({ userId: user.id, email: user.email, role: user.role });
    const { passwordHash: _, ...safeUser } = user;

    logger.info(`User logged in: ${email}`);

    res.json({
      success: true,
      data: {
        user: safeUser,
        token,
        plan: user.subscription?.plan?.type || 'FREE',
      },
    });
  })
);

// ─────────────────────────────────────────
// GOOGLE OAUTH CALLBACK
// ─────────────────────────────────────────
router.post(
  '/google',
  asyncHandler(async (req: Request, res: Response) => {
    const { googleToken, ref } = req.body;
    const googleClientId = process.env.GOOGLE_CLIENT_ID;
    if (!googleClientId) {
      return res.status(503).json({ success: false, error: 'Google sign-in is not set up yet.' });
    }
    if (!googleToken) {
      return res.status(400).json({ success: false, error: 'Google token required' });
    }

    // Ask Google to check the login, but never wait forever. The time is logged so slowness can be traced.
    const checkStarted = Date.now();
    const abort = new AbortController();
    const abortTimer = setTimeout(() => abort.abort(), 8000);
    let googleRes: Awaited<ReturnType<typeof fetch>>;
    try {
      googleRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(String(googleToken))}`, { signal: abort.signal });
    } catch {
      return res.status(504).json({ success: false, error: 'Could not reach Google. Please try again.' });
    } finally {
      clearTimeout(abortTimer);
    }
    logger.info(`Google token check took ${Date.now() - checkStarted}ms`);
    if (!googleRes.ok) {
      return res.status(401).json({ success: false, error: 'Invalid Google token' });
    }

    const googleData = await googleRes.json() as {
      sub: string;
      email: string;
      name: string;
      picture: string;
      aud?: string;
      email_verified?: string | boolean;
    };

    // The login must have been made for THIS app, and Google must have verified the email
    if (googleData.aud !== googleClientId || String(googleData.email_verified) !== 'true') {
      return res.status(401).json({ success: false, error: 'Invalid Google token' });
    }

    const { sub: googleId, email: rawEmail, name, picture: avatarUrl } = googleData;
    const email = String(rawEmail).toLowerCase();

    let user = await prisma.user.findUnique({ where: { googleId } });

    if (!user) {
      user = await prisma.user.findUnique({ where: { email } });
      if (user) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: {
            googleId,
            avatarUrl: avatarUrl || user.avatarUrl,
            emailVerified: true,
            // an account that was never verified may have been started by someone else: drop its password
            ...(user.emailVerified ? {} : { passwordHash: null }),
          },
        });
      } else {
        let referrerId: string | null = null;
        if (ref && typeof ref === 'string') {
          const referrer = await prisma.user.findUnique({ where: { id: ref }, select: { id: true } });
          if (referrer) referrerId = referrer.id;
        }
        user = await prisma.user.create({
          data: {
            email,
            name,
            googleId,
            avatarUrl,
            emailVerified: true,
            ...(referrerId ? { referredBy: referrerId } : {}),
            subscription: {
              create: {
                planId: await getFreePlanId(),
                status: 'ACTIVE',
                currentPeriodStart: new Date(),
                currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
              },
            },
          },
        });
        if (referrerId) {
          try {
            await createPendingReferral(referrerId, user.id, user.email);
          } catch (err) {
            logger.warn('createPendingReferral failed during Google sign-up:', err);
          }
        }
      }
    }

    if (!user.isActive) {
      return res.status(403).json({ success: false, error: 'Account deactivated.' });
    }

    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });

    const token = signToken({ userId: user.id, email: user.email, role: user.role });

    res.json({ success: true, data: { user, token } });
  })
);

// ─────────────────────────────────────────
// GET CURRENT USER
// ─────────────────────────────────────────
router.get(
  '/me',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const found = await prisma.user.findUnique({
      where: { id: (req as any).user.userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        avatarUrl: true,
        emailVerified: true,
        passwordHash: true,
        createdAt: true,
        subscription: { include: { plan: true } },
        institution: true,
        _count: { select: { papers: true, exports: true } },
      },
    });

    if (!found) {
      return res.status(404).json({ success: false, error: 'User not found' });
    }

    const { passwordHash, ...user } = found;
    res.json({ success: true, data: { ...user, hasPassword: !!passwordHash } });
  })
);

// ─────────────────────────────────────────
// LOGOUT
// ─────────────────────────────────────────
router.post(
  '/logout',
  authenticate,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ success: true, message: 'Logged out successfully' });
  })
);

// ─────────────────────────────────────────
// SIGN OUT OF ALL OTHER DEVICES
// ─────────────────────────────────────────
router.post(
  '/logout-all',
  authenticate,
  asyncHandler(async (req: Request, res: Response) => {
    const { userId, email, role } = (req as any).user as JwtPayload;
    await endAllSessions(userId);
    // this device stays signed in with a fresh token
    const token = signToken({ userId, email, role });
    res.json({ success: true, data: { token }, message: 'Signed out of all other devices' });
  })
);

// ─────────────────────────────────────────
// FORGOT PASSWORD
// ─────────────────────────────────────────
router.post(
  '/forgot-password',
  authLimiter,
  [body('email').isEmail().normalizeEmail().withMessage('Valid email required')],
  asyncHandler(async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({ success: false, errors: errors.array() });
    }

    const { email } = req.body;
    const user = await prisma.user.findUnique({ where: { email } });

    // Always return success even if user not found (security)
    if (!user) {
      return res.json({
        success: true,
        data: { message: 'If this email exists, a reset link has been sent.' },
      });
    }

    const resetToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await prisma.passwordReset.deleteMany({ where: { userId: user.id, usedAt: null } });
    await prisma.passwordReset.create({
      data: {
        id: crypto.randomUUID(),
        userId: user.id,
        token: resetToken,
        expiresAt,
      },
    });

    const resetUrl = `${process.env.FRONTEND_URL}/auth/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}`;

    try {
      await sendEmail({
        to: email,
        subject: 'Reset Your Paptrix Password',
        template: 'password-reset',
        data: {
          name: user.name || 'there',
          resetUrl,
        },
      });
      console.log("hi");
      logger.info(`Password reset email sent to ${email}`);
    } catch (emailErr) {
      logger.error('Failed to send reset email:', emailErr);
      return res.status(500).json({
        success: false,
        error: 'Failed to send reset email. Check SMTP config.',
      });
    }

    res.json({
      success: true,
      data: { message: 'If this email exists, a reset link has been sent.' },
    });
  })
);

// ─────────────────────────────────────────
// RESET PASSWORD
// ─────────────────────────────────────────
router.post(
  '/reset-password',
  asyncHandler(async (req: Request, res: Response) => {
    const { token, email, newPassword } = req.body;

    if (!token || !email || !newPassword) {
      return res.status(400).json({
        success: false,
        error: 'Token, email and new password are required',
      });
    }

    const resetRecord = await prisma.passwordReset.findFirst({
      where: { token: token.trim(), usedAt: null },
      include: { user: true },
    });

    if (!resetRecord) {
      return res.status(400).json({
        success: false,
        error: 'Invalid or expired reset link. Please request a new one.',
      });
    }

    if (new Date() > resetRecord.expiresAt) {
      await prisma.passwordReset.delete({ where: { id: resetRecord.id } });
      return res.status(400).json({
        success: false,
        error: 'Reset link has expired. Please request a new one.',
      });
    }

    if (resetRecord.user.email.toLowerCase().trim() !== email.toLowerCase().trim()) {
      return res.status(400).json({ success: false, error: 'Invalid reset link.' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await prisma.user.update({
      where: { id: resetRecord.userId },
      data: { passwordHash },
    });
    await endAllSessions(resetRecord.userId);

    await prisma.passwordReset.update({
      where: { id: resetRecord.id },
      data: { usedAt: new Date() },
    });

    logger.info(`Password reset successful for ${email}`);

    res.json({ success: true, data: { message: 'Password reset successfully. You can now login.' } });
  })
);

// ─────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────

async function getFreePlanId(): Promise<string> {
  const freePlan = await prisma.plan.findFirst({ where: { type: 'FREE' } });
  if (!freePlan) {
    const created = await prisma.plan.create({
      data: {
        name: 'Free',
        type: 'FREE',
        priceMonthly: 0,
        priceYearly: 0,
        papersPerMonth: 5,
        exportsPerMonth: 10,
        templatesCount: 3,
        hasDocxExport: false,
        hasCustomBranding: false,
        features: ['5 papers/month', '3 templates', 'PDF export', 'Basic OCR'],
      },
    });
    return created.id;
  }
  return freePlan.id;
}

export default router;