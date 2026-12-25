import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import { AppError } from '../errors.js';
import { getMatchRow } from '../services/matches.js';
import { SlidingWindowRateLimiter } from '../auth/rateLimit.js';
import type { WicketPushService } from '../services/push.js';

const subscribeSchema = z.object({
  matchId: z.string().trim().min(1).max(64),
  subscription: z.object({
    endpoint: z.string().url().max(2048),
    keys: z.object({
      p256dh: z.string().min(1).max(512),
      auth: z.string().min(1).max(512),
    }),
  }),
});

const unsubscribeSchema = z.object({
  endpoint: z.string().url().max(2048),
});

export function createPushRouter(pool: DbPool, pushService: WicketPushService): Router {
  const router = Router();
  const subLimiter = new SlidingWindowRateLimiter(10, 60_000);

  router.get('/push/public-key', (_req: Request, res: Response) => {
    const publicKey = pushService.getPublicKey();
    res.json({
      enabled: pushService.isEnabled(),
      publicKey,
    });
  });

  router.post('/push/subscribe', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!pushService.isEnabled()) {
        throw new AppError(503, 'push_disabled', 'Wicket push notifications are not configured.');
      }

      const limit = subLimiter.check(`sub:${req.ip ?? 'global'}`);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSeconds));
        res.status(429).json({
          error: 'rate_limited',
          message: 'Too many subscription requests. Please wait a moment.',
          retryAfterSeconds: limit.retryAfterSeconds,
        });
        return;
      }

      const parsed = subscribeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'validation_error', 'Invalid push subscription payload.');
      }

      await getMatchRow(pool, parsed.data.matchId);
      const saved = await pushService.subscribe(pool, parsed.data.matchId, parsed.data.subscription);
      res.status(201).json({ ok: true, id: saved.id, expiresAt: saved.expiresAt });
    } catch (err) {
      if (err instanceof Error && err.message === 'push_capacity_reached') {
        next(new AppError(429, 'push_capacity_reached', 'Maximum wicket alert subscriptions reached.'));
        return;
      }
      next(err);
    }
  });

  router.delete('/push/subscribe', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = unsubscribeSchema.safeParse(req.body);
      if (!parsed.success) {
        throw new AppError(400, 'validation_error', 'A valid endpoint URL is required.');
      }
      const deleted = await pushService.unsubscribe(pool, parsed.data.endpoint);
      res.json({ ok: true, deleted });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
