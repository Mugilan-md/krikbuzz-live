import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import { computeScoreboard, toScoreSnapshot } from '../domain/scoreboard.js';
import { computeNextTarget } from '../domain/predictions.js';
import {
  getBallsSince,
  getMatchRow,
  listMatches,
  toBallEventPayload,
} from '../services/matches.js';
import type { MatchSimulator } from '../services/simulator.js';
import { createRequireAuth, createRequireRole, type AuthenticatedRequest } from '../auth/middleware.js';
import { SlidingWindowRateLimiter } from '../auth/rateLimit.js';

const simulateSchema = z
  .object({
    action: z.enum(['step', 'start', 'pause']).default('step'),
  })
  .default({ action: 'step' });

const sinceQuerySchema = z.coerce.number().int().min(0).default(0);

export function createMatchesRouter(
  pool: DbPool,
  config: AppConfig,
  simulators: Map<string, MatchSimulator>
): Router {
  const router = Router();
  const requireAuth = createRequireAuth(config.JWT_SECRET);
  const requireAdmin = createRequireRole(pool, 'admin');
  const simulateLimiter = new SlidingWindowRateLimiter(1, 1000);

  router.get('/matches', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const matches = await listMatches(pool);
      res.json({ matches });
    } catch (err) {
      next(err);
    }
  });

  router.get('/matches/:id/balls', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const matchId = String(req.params.id);
      await getMatchRow(pool, matchId);

      const parsedSince = sinceQuerySchema.safeParse(req.query.since);
      if (!parsedSince.success) {
        throw new AppError(400, 'validation_error', 'since must be a non-negative integer');
      }

      const allBalls = await getBallsSince(pool, matchId, 0);
      const oldestSeq = allBalls.length > 0 ? allBalls[0]!.seq : null;
      const truncated = oldestSeq !== null && parsedSince.data < oldestSeq - 1;
      const ballsSince = allBalls.filter((b) => b.seq > parsedSince.data);

      // Compute running score snapshots per ball for consistent client consumption
      const runningByInnings = new Map<number, typeof allBalls>();
      const scoreBySeq = new Map<number, ReturnType<typeof toScoreSnapshot>>();
      for (const b of allBalls) {
        const list = runningByInnings.get(b.innings) ?? [];
        list.push(b);
        runningByInnings.set(b.innings, list);
        if (b.seq > parsedSince.data) {
          scoreBySeq.set(b.seq, toScoreSnapshot(computeScoreboard(list, b.innings)));
        }
      }

      const balls = ballsSince.map((b) => toBallEventPayload(b, scoreBySeq.get(b.seq)!));
      res.json({
        balls,
        ...(truncated ? { truncated: true, oldestSeq } : oldestSeq !== null ? { oldestSeq } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/matches/:id/state', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const matchId = String(req.params.id);
      const match = await getMatchRow(pool, matchId);
      const balls = await getBallsSince(pool, matchId, 0);
      const scoreboard = computeScoreboard(balls);
      const { nextInnings, nextOver } = computeNextTarget(
        scoreboard,
        config.SIM_OVERS_PER_INNINGS
      );
      const sim = simulators.get(matchId);

      res.json({
        match: {
          id: match.id,
          title: match.title,
          teamA: match.team_a,
          teamB: match.team_b,
          status: match.status,
          lastSeq: match.last_seq,
        },
        score: toScoreSnapshot(scoreboard),
        currentInnings: scoreboard.innings,
        currentOver: scoreboard.currentOver,
        nextInnings,
        nextOver,
        oversPerInnings: config.SIM_OVERS_PER_INNINGS,
        currentOverDeliveries: scoreboard.currentOverDeliveries,
        currentOverLegalBalls: scoreboard.currentOverLegalBalls,
        striker: scoreboard.striker,
        nonStriker: scoreboard.nonStriker,
        bowler: scoreboard.bowler,
        lastSeq: match.last_seq,
        simulatorRunning: sim ? sim.isRunning() : false,
      });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/matches/:id/simulate',
    requireAuth,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const matchId = String(req.params.id);
        await getMatchRow(pool, matchId);

        const limit = simulateLimiter.check(`sim:${req.auth!.userId}`);
        if (!limit.allowed) {
          res.setHeader('Retry-After', String(limit.retryAfterSeconds));
          res.status(429).json({
            error: 'rate_limited',
            message: 'Simulate is limited to 1 request per second per admin.',
            retryAfterSeconds: limit.retryAfterSeconds,
          });
          return;
        }

        const parsed = simulateSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          throw new AppError(400, 'validation_error', 'action must be one of: step, start, pause');
        }

        const sim = simulators.get(matchId);
        if (!sim) {
          throw new AppError(404, 'simulator_not_found', `No simulator registered for '${matchId}'`);
        }

        const { action } = parsed.data;
        if (action === 'step') {
          const ball = await sim.step();
          res.json({ ok: true, action, running: sim.isRunning(), ball });
          return;
        }

        if (action === 'start') {
          sim.start();
          res.json({ ok: true, action, running: sim.isRunning() });
          return;
        }

        // Public admin safeguard: pause automatically resumes after 60 seconds
        sim.pause({ autoResumeMs: 60_000 });
        res.json({ ok: true, action, running: sim.isRunning(), autoResumeSeconds: 60 });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
