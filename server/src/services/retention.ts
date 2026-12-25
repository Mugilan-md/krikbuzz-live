import type { DbPool } from '../db/pool.js';
import { getErrorCode, sanitizeDbErrorMessage } from '../db/pool.js';
import { logger } from '../logger.js';

export interface RetentionOptions {
  ballRetention: number;
  chatRetention: number;
  summaryRetention: number;
  batchSize?: number; // max 500
  unscoredGraceMinutes?: number; // default 60
  matchIds?: string[]; // optional filter for isolated tests
}

export interface RetentionResult {
  ballsDeleted: number;
  chatDeleted: number;
  summariesDeleted: number;
  durationMs: number;
}

export interface AdaptiveHealthInput {
  lastTickDurations: number[];
  lastTickFailed: boolean;
}

/**
 * Adaptive guard: skips a retention cycle if any of the last 3 simulator ticks
 * took longer than 1200ms or if the last tick failed.
 */
export function shouldSkipRetention(health: AdaptiveHealthInput): boolean {
  if (health.lastTickFailed) return true;
  const recent = health.lastTickDurations.slice(-3);
  return recent.some((ms) => ms > 1200);
}

export interface RetentionCandidates {
  matchId: string;
  totalBalls: number;
  ballsToDelete: number;
  totalChat: number;
  chatToDelete: number;
  totalSummaries: number;
  summariesToDelete: number;
}

/**
 * Deletes at most ONE small batch of old balls per match, keeping at least the
 * newest `ballRetention` balls and NEVER deleting balls whose (innings, over)
 * still has unscored predictions unless the ball is older than 1 hour.
 * Never touches `matches.last_seq` or reuses `seq`.
 */
export async function runRetentionBatch(
  pool: DbPool,
  opts: RetentionOptions
): Promise<RetentionResult> {
  const startedAt = performance.now();
  const batchSize = Math.min(500, Math.max(1, opts.batchSize ?? 200));
  const graceMinutes = opts.unscoredGraceMinutes ?? 60;
  let ballsDeleted = 0;
  let chatDeleted = 0;
  let summariesDeleted = 0;

  const { rows: matches } = opts.matchIds
    ? await pool.query<{ id: string }>(
        'SELECT id FROM matches WHERE id = ANY($1::text[]) ORDER BY id ASC',
        [opts.matchIds]
      )
    : await pool.query<{ id: string }>('SELECT id FROM matches ORDER BY id ASC');

  for (const m of matches) {
    // 1. Balls: find cutoff seq (the seq of the Nth newest ball)
    const { rows: cutoffRows } = await pool.query<{ cutoff_seq: number | null }>(
      `SELECT seq AS cutoff_seq
       FROM balls
       WHERE match_id = $1
       ORDER BY seq DESC
       OFFSET $2
       LIMIT 1`,
      [m.id, opts.ballRetention - 1]
    );
    const cutoffSeq = cutoffRows[0]?.cutoff_seq;
    if (cutoffSeq !== undefined && cutoffSeq !== null) {
      const delBalls = await pool.query(
        `WITH doomed AS (
           SELECT b.id
           FROM balls b
           WHERE b.match_id = $1
             AND b.seq < $2
             AND (
               b.created_at < NOW() - ($4::int * INTERVAL '1 minute')
               OR NOT EXISTS (
                 SELECT 1 FROM predictions p
                 WHERE p.match_id = b.match_id
                   AND p.innings = b.innings
                   AND p.over = b.over
                   AND p.scored = FALSE
               )
             )
           ORDER BY b.seq ASC
           LIMIT $3
         )
         DELETE FROM balls
         WHERE id IN (SELECT id FROM doomed)`,
        [m.id, cutoffSeq, batchSize, graceMinutes]
      );
      ballsDeleted += delBalls.rowCount ?? 0;
    }

    // 2. Chat messages: keep latest chatRetention
    const { rows: chatCutoffRows } = await pool.query<{ created_at: Date | string; id: string }>(
      `SELECT created_at, id
       FROM chat_messages
       WHERE match_id = $1
       ORDER BY created_at DESC, id DESC
       OFFSET $2
       LIMIT 1`,
      [m.id, opts.chatRetention - 1]
    );
    const chatCutoff = chatCutoffRows[0];
    if (chatCutoff) {
      const delChat = await pool.query(
        `WITH doomed AS (
           SELECT id
           FROM chat_messages
           WHERE match_id = $1
             AND (created_at < $2 OR (created_at = $2 AND id < $3))
           ORDER BY created_at ASC, id ASC
           LIMIT $4
         )
         DELETE FROM chat_messages
         WHERE id IN (SELECT id FROM doomed)`,
        [m.id, chatCutoff.created_at, chatCutoff.id, batchSize]
      );
      chatDeleted += delChat.rowCount ?? 0;
    }

    // 3. Innings summaries: keep latest summaryRetention
    const { rows: sumCutoffRows } = await pool.query<{ innings: number }>(
      `SELECT innings
       FROM innings_summaries
       WHERE match_id = $1
       ORDER BY innings DESC
       OFFSET $2
       LIMIT 1`,
      [m.id, opts.summaryRetention - 1]
    );
    const sumCutoff = sumCutoffRows[0]?.innings;
    if (sumCutoff !== undefined) {
      const delSum = await pool.query(
        `WITH doomed AS (
           SELECT match_id, innings
           FROM innings_summaries
           WHERE match_id = $1 AND innings < $2
           ORDER BY innings ASC
           LIMIT $3
         )
         DELETE FROM innings_summaries s
         USING doomed d
         WHERE s.match_id = d.match_id AND s.innings = d.innings`,
        [m.id, sumCutoff, batchSize]
      );
      summariesDeleted += delSum.rowCount ?? 0;
    }
  }

  const durationMs = Number((performance.now() - startedAt).toFixed(1));
  return { ballsDeleted, chatDeleted, summariesDeleted, durationMs };
}

/**
 * Read-only audit: counts how many rows the retention job WOULD delete per match.
 */
export async function countRetentionCandidates(
  pool: DbPool,
  opts: RetentionOptions
): Promise<RetentionCandidates[]> {
  const graceMinutes = opts.unscoredGraceMinutes ?? 60;
  const { rows: matches } = opts.matchIds
    ? await pool.query<{ id: string }>(
        'SELECT id FROM matches WHERE id = ANY($1::text[]) ORDER BY id ASC',
        [opts.matchIds]
      )
    : await pool.query<{ id: string }>('SELECT id FROM matches ORDER BY id ASC');
  const results: RetentionCandidates[] = [];

  for (const m of matches) {
    const { rows: bTotal } = await pool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM balls WHERE match_id = $1',
      [m.id]
    );
    const { rows: cutoffRows } = await pool.query<{ cutoff_seq: number | null }>(
      `SELECT seq AS cutoff_seq FROM balls WHERE match_id = $1 ORDER BY seq DESC OFFSET $2 LIMIT 1`,
      [m.id, opts.ballRetention - 1]
    );
    let ballsToDelete = 0;
    if (cutoffRows[0]?.cutoff_seq != null) {
      const { rows: delCnt } = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM balls b
         WHERE b.match_id = $1
           AND b.seq < $2
           AND (
             b.created_at < NOW() - ($3::int * INTERVAL '1 minute')
             OR NOT EXISTS (
               SELECT 1 FROM predictions p
               WHERE p.match_id = b.match_id
                 AND p.innings = b.innings
                 AND p.over = b.over
                 AND p.scored = FALSE
             )
           )`,
        [m.id, cutoffRows[0].cutoff_seq, graceMinutes]
      );
      ballsToDelete = Number(delCnt[0]?.cnt ?? '0');
    }

    const { rows: cTotal } = await pool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM chat_messages WHERE match_id = $1',
      [m.id]
    );
    const totalChat = Number(cTotal[0]?.cnt ?? '0');

    const { rows: sTotal } = await pool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM innings_summaries WHERE match_id = $1',
      [m.id]
    );
    const totalSummaries = Number(sTotal[0]?.cnt ?? '0');

    results.push({
      matchId: m.id,
      totalBalls: Number(bTotal[0]?.cnt ?? '0'),
      ballsToDelete,
      totalChat,
      chatToDelete: Math.max(0, totalChat - opts.chatRetention),
      totalSummaries,
      summariesToDelete: Math.max(0, totalSummaries - opts.summaryRetention),
    });
  }

  return results;
}

/**
 * Starts a non-overlapping background retention timer running every `intervalMs` (default 3 min).
 */
export function startRetentionJob(
  pool: DbPool,
  opts: RetentionOptions,
  intervalMs = 30_000,
  hooks?: {
    shouldSkip?: () => boolean;
    onBatchState?: (active: boolean) => void;
  }
): () => void {
  let inFlight = false;

  const tick = () => {
    if (inFlight) return;
    if (hooks?.shouldSkip?.()) {
      logger.debug('Skipping retention cycle (adaptive guard: slow or failed recent tick)');
      return;
    }
    inFlight = true;
    hooks?.onBatchState?.(true);
    void runRetentionBatch(pool, opts)
      .then((res) => {
        if (res.ballsDeleted > 0 || res.chatDeleted > 0 || res.summariesDeleted > 0) {
          logger.info(res, 'Retention batch completed');
        }
      })
      .catch((err) => {
        logger.warn(
          { code: getErrorCode(err), error: sanitizeDbErrorMessage(err) },
          'Retention job failed; will retry next cycle'
        );
      })
      .finally(() => {
        hooks?.onBatchState?.(false);
        inFlight = false;
      });
  };

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
