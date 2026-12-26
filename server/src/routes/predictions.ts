import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import { createRequireAuth, type AuthenticatedRequest } from '../auth/middleware.js';
import { getMatchRow } from '../services/matches.js';
import {
  getLeaderboard,
  getMyPredictions,
  placePrediction,
} from '../services/predictions.js';
import { responseCache } from '../services/cache.js';

const predictionBodySchema = z.object({
  innings: z.number().int().min(1, 'innings must be a positive integer'),
  over: z.number().int().min(1, 'over must be a positive integer'),
  bucket: z.enum(['0-5', '6-10', '11+']),
});

export function createPredictionsRouter(pool: DbPool, config: AppConfig): Router {
  const router = Router();
  const requireAuth = createRequireAuth(config.JWT_SECRET);

  router.post(
    '/matches/:id/predictions',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const matchId = String(req.params.id);
        const parsed = predictionBodySchema.safeParse(req.body);
        if (!parsed.success) {
          const msg = parsed.error.issues
            .map((i) => `${i.path.join('.')}: ${i.message}`)
            .join('; ');
          throw new AppError(400, 'validation_error', msg);
        }

        const prediction = await placePrediction(pool, {
          userId: req.auth!.userId,
          matchId,
          innings: parsed.data.innings,
          over: parsed.data.over,
          bucket: parsed.data.bucket,
          oversPerInnings: config.SIM_OVERS_PER_INNINGS,
        });
        responseCache.invalidate(`leaderboard:${matchId}`);

        res.status(200).json({ ok: true, prediction });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/matches/:id/predictions/mine',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const matchId = String(req.params.id);
        await getMatchRow(pool, matchId);
        const predictions = await getMyPredictions(pool, req.auth!.userId, matchId);
        res.json({ predictions });
      } catch (err) {
        next(err);
      }
    }
  );

  router.get(
    '/matches/:id/leaderboard',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const matchId = String(req.params.id);
        await getMatchRow(pool, matchId);
        const leaderboard = await responseCache.getOrLoad(
          `leaderboard:${matchId}`,
          10_000,
          () => getLeaderboard(pool, matchId)
        );
        res.json({ leaderboard });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
