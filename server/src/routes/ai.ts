import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import { createRequireAuth, createRequireRole, type AuthenticatedRequest } from '../auth/middleware.js';
import { getMatchRow } from '../services/matches.js';
import { InMemoryRateLimiterStore, type RateLimiterStore } from '../services/rateLimitStore.js';
import { askCache, responseCache } from '../services/cache.js';
import type { AiBudgetRegistry } from '../ai/budget.js';
import type { AskMatchService } from '../ai/askService.js';
import { generateInningsSummary, getInningsSummary } from '../ai/summary.js';

const askBodySchema = z.object({
  question: z
    .string({ required_error: 'question is required' })
    .transform((s) => s.trim())
    .refine((s) => s.length >= 1, 'Question cannot be empty.')
    .refine((s) => s.length <= 300, 'Question must be 300 characters or fewer.'),
});

export interface AiRouterOptions {
  askService: AskMatchService;
  budget: AiBudgetRegistry;
  askRateLimiter?: RateLimiterStore;
  ladder: {
    commentary: string[];
    planner: string[];
    moderation: string[];
  };
}

export function createAiRouter(
  pool: DbPool,
  config: AppConfig,
  options: AiRouterOptions
): Router {
  const router = Router();
  const requireAuth = createRequireAuth(config.JWT_SECRET);
  const requireAdmin = createRequireRole(pool, 'admin');
  const askLimiter = options.askRateLimiter ?? new InMemoryRateLimiterStore(10, 60_000);

  router.post(
    '/matches/:id/ask',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const matchId = String(req.params.id);
        await getMatchRow(pool, matchId);

        const parsed = askBodySchema.safeParse(req.body);
        if (!parsed.success) {
          const msg = parsed.error.issues.map((i) => i.message).join('; ');
          throw new AppError(400, 'validation_error', msg);
        }

        const limit = await askLimiter.check(`ask:${req.auth!.userId}`);
        if (!limit.allowed) {
          res.setHeader('Retry-After', String(limit.retryAfterSeconds));
          res.status(429).json({
            error: 'rate_limited',
            message: `Too many questions. Please wait ${limit.retryAfterSeconds} seconds.`,
            retryAfterSeconds: limit.retryAfterSeconds,
          });
          return;
        }

        const normQ = parsed.data.question.toLowerCase().replace(/\s+/g, ' ').trim();
        const result = (await askCache.getOrLoad(`ask:${matchId}:${normQ}`, 30_000, () =>
          options.askService.ask(pool, matchId, parsed.data.question)
        )) as { answer: string; scope: string; ballCount: number; source: string };
        res.status(200).json({
          answer: result.answer,
          scope: result.scope,
          ballCount: result.ballCount,
          source: result.source,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/matches/:id/summary',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const matchId = String(req.params.id);
        await getMatchRow(pool, matchId);

        const rawInnings = req.query.innings;
        let innings: number | undefined;
        if (rawInnings !== undefined && rawInnings !== '') {
          const n = Number(rawInnings);
          if (!Number.isInteger(n) || n < 1) {
            throw new AppError(400, 'validation_error', 'innings must be a positive integer');
          }
          innings = n;
        }

        const cacheKey = `summary:${matchId}:${innings ?? 'latest'}`;
        const summary = await responseCache.getOrLoad(cacheKey, 30_000, async () => {
          let s = await getInningsSummary(pool, matchId, innings);
          if (!s && innings !== undefined) {
            s = await generateInningsSummary(pool, matchId, innings);
          }
          return s;
        });
        res.json({ summary });
      } catch (err) {
        next(err);
      }
    }
  );

  // Admin-only AI status: budgets, last error, ladder (zero secrets)
  router.get(
    '/ai/status',
    requireAuth,
    requireAdmin,
    (_req: Request, res: Response) => {
      res.json({
        ladder: options.ladder,
        providers: options.budget.getSnapshots(),
      });
    }
  );

  return router;
}
