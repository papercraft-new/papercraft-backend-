// routes/otp.ts
// Email verification. Sign-up details are held (see services/otpService.ts) until the code is
// entered; verifying creates the account and signs the teacher in.

import { Router, Request, Response } from 'express';
import { body, validationResult } from 'express-validator';
import { rateLimit } from 'express-rate-limit';
import { prisma } from '../utils/prisma';
import { asyncHandler } from '../middleware/asyncHandler';
import { logger } from '../utils/logger';
import { signToken } from '../utils/session';
import { createPendingReferral } from '../services/referralService';
import { canSend, checkCode, issueCode, sendCodeEmail } from '../services/otpService';

const router = Router();

const ipLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40, // generous: a whole school can share one IP address
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many attempts. Please try again in a few minutes.' },
});

const emailRule = body('email').isEmail().withMessage('Valid email is required').normalizeEmail();

const SAFE_USER = { id: true, email: true, name: true, role: true, avatarUrl: true, emailVerified: true } as const;

// SEND / RESEND a code. The answer is the same whether or not the email is known, so this cannot be
// used to find out who has an account, and no email is sent to an address that is not waiting.
async function sendAgain(req: Request, res: Response) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ success: false, error: errors.array()[0].msg });
  const email = req.body.email as string;

  const gate = canSend(email);
  if (!gate.ok) {
    return res.status(429).json({ success: false, error: `Please wait ${gate.waitSec}s before asking for another code.` });
  }

  const pending = await prisma.emailOtp.findFirst({
    where: { email, verified: false, passwordHash: { not: null } },
    orderBy: { createdAt: 'desc' },
  });
  if (pending && pending.name && pending.passwordHash) {
    const code = await issueCode(email, { name: pending.name, passwordHash: pending.passwordHash, referredBy: pending.referredBy });
    void sendCodeEmail(email, pending.name, code);
  } else {
    const user = await prisma.user.findUnique({ where: { email }, select: { name: true, emailVerified: true } });
    if (user && !user.emailVerified) {
      const code = await issueCode(email);
      void sendCodeEmail(email, user.name, code);
    }
  }
  return res.json({ success: true, data: { message: 'If this email is waiting for verification, a new code is on its way.', expiresIn: 600 } });
}

router.post('/send', ipLimiter, [emailRule], asyncHandler(sendAgain));
router.post('/resend', ipLimiter, [emailRule], asyncHandler(sendAgain));

// VERIFY: right code -> account created (new sign-up) or marked verified (older account) -> signed in
router.post(
  '/verify',
  ipLimiter,
  [emailRule, body('otp').isString().isLength({ min: 6, max: 6 }).withMessage('Enter the 6-digit code')],
  asyncHandler(async (req: Request, res: Response) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ success: false, error: errors.array()[0].msg });
    const email = req.body.email as string;
    const code = req.body.otp as string;

    const { result, record } = await checkCode(email, code);
    if (result === 'expired') return res.status(400).json({ success: false, error: 'This code has expired. Please ask for a new one.' });
    if (result === 'locked') return res.status(400).json({ success: false, error: 'Too many wrong tries. Please ask for a new code.' });
    if (result !== 'ok' || !record) return res.status(400).json({ success: false, error: 'That code is not right. Please check and try again.' });

    let user = await prisma.user.findUnique({ where: { email }, select: { ...SAFE_USER, isActive: true } });

    if (!user) {
      // New sign-up: the account is created now, not before
      if (!record.name || !record.passwordHash) {
        return res.status(400).json({ success: false, error: 'Please register again.' });
      }
      const freePlan = await prisma.plan.findFirst({ where: { type: 'FREE' } });
      if (!freePlan) throw new Error('Free plan not found. Run the seed script.');
      try {
        user = await prisma.user.create({
          data: {
            email,
            name: record.name,
            passwordHash: record.passwordHash,
            emailVerified: true,
            ...(record.referredBy ? { referredBy: record.referredBy } : {}),
            subscription: {
              create: {
                planId: freePlan.id,
                status: 'ACTIVE',
                currentPeriodStart: new Date(),
                currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
              },
            },
          },
          select: { ...SAFE_USER, isActive: true },
        });
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err; // two taps at once: the other one created it
        user = await prisma.user.findUnique({ where: { email }, select: { ...SAFE_USER, isActive: true } });
      }
      if (user && record.referredBy) {
        try {
          await createPendingReferral(record.referredBy, user.id, user.email);
        } catch (err) {
          logger.warn('createPendingReferral failed during verification:', err);
        }
      }
      logger.info(`New user registered: ${email}`);
    } else {
      await prisma.user.update({ where: { id: user.id }, data: { emailVerified: true } });
      user = { ...user, emailVerified: true };
    }

    if (!user) return res.status(500).json({ success: false, error: 'Could not finish sign-up. Please try again.' });
    if (!user.isActive) return res.status(403).json({ success: false, error: 'Account deactivated. Contact support.' });

    await prisma.emailOtp.deleteMany({ where: { email } });
    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });

    const { isActive: _a, ...safe } = user;
    const token = signToken({ userId: user.id, email: user.email, role: user.role });
    return res.json({ success: true, data: { user: safe, token, message: 'Email verified successfully' } });
  })
);

export default router;