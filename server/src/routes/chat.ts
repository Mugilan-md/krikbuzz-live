import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import { queryWithRetry } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import { createRequireAuth, type AuthenticatedRequest } from '../auth/middleware.js';
import { sanitizeChatText } from '../moderation/local.js';
import type { ModerationService } from '../moderation/llm.js';
import { getMatchRow } from '../services/matches.js';
import { getRecentChatMessages, insertChatMessage } from '../services/chat.js';
import { InMemoryRateLimiterStore, type RateLimiterStore } from '../services/rateLimitStore.js';

const chatBodySchema = z.object({
  text: z.string({ required_error: 'text is required' }),
});

export interface ChatRouterOptions {
  moderation: ModerationService;
  rateLimiter?: RateLimiterStore;
  broadcastChat?: (matchId: string, payload: Record<string, unknown>) => void;
}

export function createChatRouter(
  pool: DbPool,
  config: AppConfig,
  options: ChatRouterOptions
): Router {
  const router = Router();
  const requireAuth = createRequireAuth(config.JWT_SECRET);
  const rateLimiter = options.rateLimiter ?? new InMemoryRateLimiterStore(5, 10_000);

  // Public: last 50 chat messages
  router.get('/matches/:id/chat', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const matchId = String(req.params.id);
      await getMatchRow(pool, matchId);
      const messages = await getRecentChatMessages(pool, matchId, 50);
      res.json({ messages });
    } catch (err) {
      next(err);
    }
  });

  // Strict order: auth -> validate -> RATE LIMIT -> MODERATION -> store -> broadcast
  router.post(
    '/matches/:id/chat',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const matchId = String(req.params.id);
        await getMatchRow(pool, matchId);

        // 1. Validate & sanitize
        const parsed = chatBodySchema.safeParse(req.body);
        if (!parsed.success) {
          throw new AppError(400, 'validation_error', 'text is required and must be a string');
        }
        const cleanedText = sanitizeChatText(parsed.data.text);
        if (cleanedText.length < 1 || cleanedText.length > 280) {
          throw new AppError(
            400,
            'validation_error',
            'Message must be between 1 and 280 characters.'
          );
        }

        // 2. Rate limit BEFORE moderation (5 msgs / 10 s per user; blocked msgs count too)
        const limit = await rateLimiter.check(req.auth!.userId);
        if (!limit.allowed) {
          res.setHeader('Retry-After', String(limit.retryAfterSeconds));
          res.status(429).json({
            error: 'rate_limited',
            message: `Too many messages. Please wait ${limit.retryAfterSeconds} seconds.`,
            retryAfterSeconds: limit.retryAfterSeconds,
          });
          return;
        }

        // 3. Two-layer moderation (local rules -> LLM classifier with safe fallback)
        const mod = await options.moderation.moderate(cleanedText);
        if (mod.abusive) {
          res.status(422).json({
            error: 'message_blocked',
            message: 'Your message was blocked by moderation.',
          });
          return;
        }

        // 4. Look up user name and persist message
        const userRes = await queryWithRetry<{ name: string }>(
          pool,
          'SELECT name FROM users WHERE id = $1',
          [req.auth!.userId]
        );
        const userName = userRes.rows[0]?.name ?? 'Fan';

        const saved = await insertChatMessage(
          pool,
          matchId,
          req.auth!.userId,
          userName,
          cleanedText
        );

        // 5. Broadcast once over the match WebSocket (never blocks ball broadcast)
        options.broadcastChat?.(matchId, {
          type: 'chat',
          id: saved.id,
          user: saved.user,
          text: saved.text,
          ts: saved.ts,
        });

        res.status(200).json({ message: saved });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
