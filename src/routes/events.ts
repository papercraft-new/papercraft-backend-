// routes/events.ts
// Funnel tracking: the app tells us when a signed-in teacher reaches a step, so the admin
// dashboard can show where people stop. Uses the existing usage_logs table (no schema change).
// Only a fixed list of events is accepted, and nothing here can affect the teacher's work.

import { Router, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { prisma } from '../utils/prisma';
import { authenticate } from '../middleware/authenticate';
import { asyncHandler } from '../middleware/asyncHandler';

const router = Router();
router.use(authenticate);

// per teacher, not per IP: a whole school can share one IP address
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: Request) => String((req as any).user?.userId || 'anonymous'),
  validate: false,
});

const EVENTS = new Set([
  'upload_started',
  'upload_done',
  'builder_opened',
  'template_continued',
  'details_saved',
  'export_pdf',
]);

// POST /api/events  { event, paperId?, meta? }
router.post(
  '/',
  limiter,
  asyncHandler(async (req: Request, res: Response) => {
    const userId = (req as any).user.userId as string;
    const b = req.body || {};
    const event = typeof b.event === 'string' ? b.event : '';
    if (!EVENTS.has(event)) return res.status(400).json({ success: false, error: 'Unknown event' });

    const meta: Record<string, string | number | boolean> = {};
    if (b.meta && typeof b.meta === 'object') {
      for (const [k, v] of Object.entries(b.meta as Record<string, unknown>).slice(0, 8)) {
        if (/^[a-zA-Z_]{1,30}$/.test(k) && (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 60))) {
          meta[k] = v;
        }
      }
    }
    if (typeof b.paperId === 'string' && b.paperId.length <= 40) meta.paperId = b.paperId;

    // A browser-made PDF counts as an export, the same as the server-made Word file does
    const action = event === 'export_pdf' ? 'paper_exported' : `funnel_${event}`;
    if (event === 'export_pdf') meta.format = 'PDF';

    await prisma.usageLog.create({ data: { userId, action, metadata: meta } });
    res.json({ success: true });
  })
);

export default router;