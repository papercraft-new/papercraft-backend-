// services/otpService.ts
// Email verification codes. Sign-up details wait here (in the email_otps table) until the code is
// entered; only then is the account created.

import crypto from 'crypto';
import { prisma } from '../utils/prisma';
import { getTransporter } from '../utils/email';
import { logger } from '../utils/logger';

export const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_WRONG = 5;            // wrong guesses allowed per code
const RESEND_GAP_MS = 30 * 1000; // at least this long between codes for one email
const MAX_PER_HOUR = 6;          // codes per email per hour

const sentAt = new Map<string, number[]>();
const wrong = new Map<string, number>();

export function newCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export function hashCode(email: string, code: string): string {
  return crypto.createHash('sha256').update(`${email}:${code}:${process.env.JWT_SECRET || ''}`).digest('hex');
}

/** May we send this email another code right now? */
export function canSend(email: string): { ok: boolean; waitSec?: number } {
  const now = Date.now();
  const list = (sentAt.get(email) || []).filter(t => now - t < 60 * 60 * 1000);
  sentAt.set(email, list);
  if (sentAt.size > 20000) sentAt.clear();
  const last = list[list.length - 1];
  if (last && now - last < RESEND_GAP_MS) return { ok: false, waitSec: Math.ceil((RESEND_GAP_MS - (now - last)) / 1000) };
  if (list.length >= MAX_PER_HOUR) return { ok: false, waitSec: 600 };
  return { ok: true };
}

export type Pending = { name: string; passwordHash: string; referredBy?: string | null };

/** Make a fresh code for this email (replacing any old one). `pending` = sign-up details to hold until verified. */
export async function issueCode(email: string, pending?: Pending): Promise<string> {
  const code = newCode();
  await prisma.emailOtp.deleteMany({ where: { email } });
  await prisma.emailOtp.create({
    data: {
      email,
      otp: hashCode(email, code),
      expiresAt: new Date(Date.now() + OTP_TTL_MS),
      verified: false,
      ...(pending ? { name: pending.name, passwordHash: pending.passwordHash, referredBy: pending.referredBy ?? null } : {}),
    },
  });
  wrong.delete(email);
  const list = sentAt.get(email) || [];
  list.push(Date.now());
  sentAt.set(email, list);
  return code;
}

export type CodeResult = 'ok' | 'invalid' | 'expired' | 'locked';

/** Checks a typed code. On 'ok' the stored record is returned so the caller can finish sign-up. */
export async function checkCode(email: string, code: string) {
  const record = await prisma.emailOtp.findFirst({ where: { email, verified: false }, orderBy: { createdAt: 'desc' } });
  if (!record) return { result: 'invalid' as CodeResult, record: null };
  if (new Date() > record.expiresAt) {
    await prisma.emailOtp.deleteMany({ where: { email } });
    return { result: 'expired' as CodeResult, record: null };
  }
  const tries = wrong.get(email) || 0;
  if (tries >= MAX_WRONG) {
    await prisma.emailOtp.deleteMany({ where: { email } });
    wrong.delete(email);
    return { result: 'locked' as CodeResult, record: null };
  }
  const given = hashCode(email, code);
  const a = Buffer.from(given);
  const b = Buffer.from(record.otp.length === 64 ? record.otp : hashCode(email, record.otp)); // older plain codes still work
  const match = a.length === b.length && crypto.timingSafeEqual(a, b);
  if (!match) {
    wrong.set(email, tries + 1);
    if (tries + 1 >= MAX_WRONG) {
      await prisma.emailOtp.deleteMany({ where: { email } });
      wrong.delete(email);
      return { result: 'locked' as CodeResult, record: null };
    }
    return { result: 'invalid' as CodeResult, record: null };
  }
  wrong.delete(email);
  return { result: 'ok' as CodeResult, record };
}

/** Sends the code. Call without await so the page does not wait for the email service. */
export async function sendCodeEmail(email: string, name: string | null | undefined, code: string): Promise<void> {
  try {
    await getTransporter().sendMail({
      from: `"Paptrix" <${process.env.SMTP_USER}>`,
      to: email,
      subject: `${code} is your Paptrix verification code`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:500px;margin:0 auto;padding:20px">
          <h1 style="color:#2563eb;text-align:center">Paptrix</h1>
          <div style="background:#f8fafc;border-radius:12px;padding:24px;text-align:center">
            <h2>${name ? `Welcome ${String(name).replace(/[<>&]/g, '')}! ` : ''}Verify your email</h2>
            <p style="color:#64748b">Your verification code:</p>
            <div style="background:#2563eb;color:white;font-size:36px;font-weight:bold;letter-spacing:8px;padding:16px 24px;border-radius:8px;margin:20px 0;display:inline-block">${code}</div>
            <p style="color:#64748b;font-size:14px">Expires in <strong>10 minutes</strong>. If you did not ask for this, ignore this email.</p>
          </div>
        </div>`,
    });
    logger.info(`Verification code emailed to ${email}`);
  } catch (err) {
    logger.error(`Failed to email verification code to ${email}:`, err);
  }
}