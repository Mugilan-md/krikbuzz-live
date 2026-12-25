import { Router, type Request, type Response, type NextFunction } from 'express';
import type { DbPool } from '../db/pool.js';
import type { AppConfig } from '../config.js';
import { createRequireAuth, createRequireRole } from '../auth/middleware.js';
import type { AiBudgetRegistry } from '../ai/budget.js';

export interface AdminRouterOptions {
  budget: AiBudgetRegistry;
  getWsClientCount: () => number;
  ladder: {
    commentary: string[];
    planner: string[];
    moderation: string[];
  };
}

const toMB = (bytes: number): number => Number((bytes / (1024 * 1024)).toFixed(2));

/**
 * Admin-only operational status endpoint.
 * Returns ONLY safe numbers and provider budget metadata — NEVER secrets, keys, URLs, or IPs.
 */
export function createAdminRouter(
  pool: DbPool,
  config: AppConfig,
  options: AdminRouterOptions
): Router {
  const router = Router();
  const requireAuth = createRequireAuth(config.JWT_SECRET);
  const requireAdmin = createRequireRole(pool, 'admin');

  router.get(
    '/admin/status',
    requireAuth,
    requireAdmin,
    async (_req: Request, res: Response, next: NextFunction) => {
      try {
        const mem = process.memoryUsage();
        const [ballsRes, chatRes, matchRes] = await Promise.all([
          pool.query<{ cnt: string; oldest_seq: number | null }>(
            `SELECT COUNT(*)::text AS cnt, MIN(seq) AS oldest_seq FROM balls WHERE match_id = 'demo'`
          ),
          pool.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM chat_messages WHERE match_id = 'demo'`
          ),
          pool.query<{ last_seq: number }>(
            `SELECT last_seq FROM matches WHERE id = 'demo'`
          ),
        ]);

        res.json({
          uptimeSeconds: Math.floor(process.uptime()),
          memory: {
            heapUsedMB: toMB(mem.heapUsed),
            heapTotalMB: toMB(mem.heapTotal),
            rssMB: toMB(mem.rss),
          },
          wsClients: options.getWsClientCount(),
          demo: {
            ballsRetained: Number(ballsRes.rows[0]?.cnt ?? '0'),
            oldestSeq: ballsRes.rows[0]?.oldest_seq ?? null,
            lastSeq: matchRes.rows[0]?.last_seq ?? 0,
            chatRows: Number(chatRes.rows[0]?.cnt ?? '0'),
          },
          retention: {
            ballRetention: config.DEMO_BALL_RETENTION,
            chatRetention: config.CHAT_RETENTION,
            summaryRetention: config.SUMMARY_RETENTION,
          },
          ai: {
            ladder: options.ladder,
            providers: options.budget.getSnapshots(),
          },
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
