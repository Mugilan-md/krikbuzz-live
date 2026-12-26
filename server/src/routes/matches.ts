import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import {
  applyBallToScoreboard,
  formatOvers,
  formatRunRate,
  toScoreSnapshot,
} from '../domain/scoreboard.js';
import type { ScoreboardState } from '../domain/types.js';
import { computeNextTarget } from '../domain/predictions.js';
import {
  DEFAULT_BALLS_PAGE_LIMIT,
  getBallsSincePaginated,
  getMatchRow,
  getOldestSeq,
  listMatches,
  toBallEventPayload,
} from '../services/matches.js';
import { invalidateMatchCaches, recentBallBuffer, responseCache } from '../services/cache.js';
import type { MatchSimulator } from '../services/simulator.js';
import { createRequireAuth, createRequireRole, type AuthenticatedRequest } from '../auth/middleware.js';
import { SlidingWindowRateLimiter } from '../auth/rateLimit.js';

const simulateSchema = z
  .object({
    action: z.enum(['step', 'start', 'pause']).default('step'),
  })
  .default({ action: 'step' });

const sinceQuerySchema = z.coerce.number().int().min(0).default(0);

async function computeAggregateScoreMap(
  pool: DbPool,
  matchId: string,
  upToSeq: number,
  inningsList: number[]
): Promise<Map<number, ScoreboardState>> {
  const map = new Map<number, ScoreboardState>();
  if (upToSeq <= 0 || inningsList.length === 0) return map;

  const { rows } = await pool.query<{
    innings: number;
    runs: string;
    wickets: string;
    legal_balls: string;
    max_over: number;
    max_seq: number;
  }>(
    `SELECT
       innings,
       COALESCE(SUM(runs_bat + extras), 0)::text AS runs,
       COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0)::text AS wickets,
       COALESCE(SUM(CASE WHEN legal THEN 1 ELSE 0 END), 0)::text AS legal_balls,
       MAX(over) AS max_over,
       MAX(seq) AS max_seq
     FROM balls
     WHERE match_id = $1 AND seq <= $2 AND innings = ANY($3::int[])
     GROUP BY innings`,
    [matchId, upToSeq, inningsList]
  );

  for (const r of rows) {
    const legalBalls = Number(r.legal_balls);
    const runs = Number(r.runs);
    const wickets = Number(r.wickets);
    const overLegal = legalBalls % 6 === 0 && legalBalls > 0 ? 6 : legalBalls % 6;
    const currentOver = overLegal >= 6 ? r.max_over + 1 : r.max_over;
    map.set(r.innings, {
      runs,
      wickets,
      overs: formatOvers(legalBalls),
      legalBalls,
      runRate: formatRunRate(runs, legalBalls),
      innings: r.innings,
      currentOver,
      nextOver: r.max_over + 1,
      currentOverDeliveries: overLegal,
      currentOverLegalBalls: overLegal,
      striker: null,
      nonStriker: null,
      bowler: null,
      lastSeq: r.max_seq,
    });
  }
  return map;
}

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
      const matches = await responseCache.getOrLoad('matches:list', 5_000, () =>
        listMatches(pool)
      );
      res.json({ matches });
    } catch (err) {
      next(err);
    }
  });

  router.get('/matches/:id/balls', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const matchId = String(req.params.id);
      const match = await getMatchRow(pool, matchId);

      const parsedSince = sinceQuerySchema.safeParse(req.query.since);
      if (!parsedSince.success) {
        throw new AppError(400, 'validation_error', 'since must be a non-negative integer');
      }

      const since = parsedSince.data;
      const envLimit = Number(process.env.BALLS_MAX_PAGE_SIZE ?? DEFAULT_BALLS_PAGE_LIMIT);
      const pageLimit =
        Number.isFinite(envLimit) && envLimit >= 1
          ? Math.floor(envLimit)
          : DEFAULT_BALLS_PAGE_LIMIT;
      const cacheKey = `balls:${matchId}:${since}:${pageLimit}`;
      const payload = await responseCache.getOrLoad(cacheKey, 5_000, async () => {
        const buffered = recentBallBuffer.getSince(matchId, since, match.last_seq);
        if (buffered !== null && buffered.length <= pageLimit) {
          const oldestSeq = await getOldestSeq(pool, matchId);
          const truncated = oldestSeq !== null && since < oldestSeq - 1;
          return {
            balls: buffered,
            ...(truncated ? { truncated: true, oldestSeq } : oldestSeq !== null ? { oldestSeq } : {}),
          };
        }

        const [oldestSeq, page] = await Promise.all([
          getOldestSeq(pool, matchId),
          getBallsSincePaginated(pool, matchId, since, pageLimit),
        ]);
        const ballsSince = page.balls;

        const inningsList = Array.from(new Set(ballsSince.map((b) => b.innings)));
        const seedMap = await computeAggregateScoreMap(pool, matchId, since, inningsList);

        const truncatedByRetention = oldestSeq !== null && since < oldestSeq - 1;
        const truncated = truncatedByRetention || page.hasMore;
        const balls = ballsSince.map((b) => {
          const prev = seedMap.get(b.innings) ?? null;
          const nextState = applyBallToScoreboard(prev, b);
          seedMap.set(b.innings, nextState);
          return toBallEventPayload(b, toScoreSnapshot(nextState));
        });

        // Warm the bounded recent-ball ring buffer only when we reached the match tip
        if (!page.hasMore && balls.length > 0 && balls[balls.length - 1]!.seq === match.last_seq) {
          const tailStart = Math.max(0, balls.length - 300);
          for (let i = tailStart; i < balls.length; i += 1) {
            recentBallBuffer.push(
              matchId,
              balls[i]! as unknown as { seq: number } & Record<string, unknown>
            );
          }
        }

        return {
          balls,
          ...(truncated ? { truncated: true } : {}),
          ...(oldestSeq !== null ? { oldestSeq } : {}),
          ...(page.hasMore && page.nextSince !== null
            ? { hasMore: true, nextSince: page.nextSince }
            : {}),
        };
      });

      res.json(payload);
    } catch (err) {
      next(err);
    }
  });

  router.get('/matches/:id/state', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const matchId = String(req.params.id);
      const cacheKey = `state:${matchId}`;
      const payload = await responseCache.getOrLoad(cacheKey, 5_000, async () => {
        const match = await getMatchRow(pool, matchId);

        // Single-row latest ball + lightweight SQL aggregate (no full table load!)
        const [latestRes, aggRes] = await Promise.all([
          pool.query<{
            innings: number;
            over: number;
            ball_in_over: number;
            delivery_in_over: number;
            legal: boolean;
            batter: string;
            non_striker: string | null;
            bowler: string;
          }>(
            `SELECT innings, over, ball_in_over, delivery_in_over, legal, batter, non_striker, bowler
             FROM balls
             WHERE match_id = $1
             ORDER BY seq DESC
             LIMIT 1`,
            [matchId]
          ),
          pool.query<{
            innings: number;
            runs: string;
            wickets: string;
            legal_balls: string;
            max_over: number;
          }>(
            `SELECT
               innings,
               COALESCE(SUM(runs_bat + extras), 0)::text AS runs,
               COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0)::text AS wickets,
               COALESCE(SUM(CASE WHEN legal THEN 1 ELSE 0 END), 0)::text AS legal_balls,
               MAX(over) AS max_over
             FROM balls
             WHERE match_id = $1
             GROUP BY innings
             ORDER BY innings DESC
             LIMIT 1`,
            [matchId]
          ),
        ]);

        const latest = latestRes.rows[0];
        const agg = aggRes.rows[0];
        const innings = agg ? agg.innings : 1;
        const runs = agg ? Number(agg.runs) : 0;
        const wickets = agg ? Number(agg.wickets) : 0;
        const legalBalls = agg ? Number(agg.legal_balls) : 0;
        const maxOver = agg ? agg.max_over : 0;
        const overLegal = latest
          ? latest.legal
            ? latest.ball_in_over
            : Math.max(0, latest.ball_in_over - 1)
          : 0;
        const overDeliveries = latest ? latest.delivery_in_over : 0;
        const overComplete = latest ? latest.legal && latest.ball_in_over >= 6 : false;
        const currentOver = latest ? (overComplete ? maxOver + 1 : latest.over) : 1;

        const scoreboard: ScoreboardState = {
          runs,
          wickets,
          overs: formatOvers(legalBalls),
          legalBalls,
          runRate: formatRunRate(runs, legalBalls),
          innings,
          currentOver,
          nextOver: maxOver + 1,
          currentOverDeliveries: overComplete ? 0 : overDeliveries,
          currentOverLegalBalls: overComplete ? 0 : overLegal,
          striker: latest?.batter ?? null,
          nonStriker: latest?.non_striker ?? null,
          bowler: latest?.bowler ?? null,
          lastSeq: match.last_seq,
        };

        const { nextInnings, nextOver } = computeNextTarget(
          scoreboard,
          config.SIM_OVERS_PER_INNINGS
        );
        const sim = simulators.get(matchId);

        return {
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
        };
      });

      res.json(payload);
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
          invalidateMatchCaches(matchId);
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
