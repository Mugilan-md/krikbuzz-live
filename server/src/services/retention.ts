import type { DbPool } from '../db/pool.js';
import { getErrorCode, sanitizeDbErrorMessage } from '../db/pool.js';
import { logger } from '../logger.js';

export interface RetentionOptions {
  ballRetention: number;
  chatRetention: number;
  summaryRetention: number;
  batchSize?: number; // 100..200 recommended (max 500 for explicit callers)
  unscoredGraceMinutes?: number; // default 60
  matchIds?: string[]; // optional filter for isolated tests
}

export interface RetentionResult {
  ballsDeleted: number;
  chatDeleted: number;
  summariesDeleted: number;
  durationMs: number;
  slot?: 'balls' | 'chat' | 'summaries' | 'none';
  skippedReason?: string;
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

/**
 * Deletes at most ONE small batch per match (kept for backwards compatibility with
 * direct tests). Never touches `matches.last_seq` or reuses `seq`.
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
           SELECT b.match_id, b.seq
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
         DELETE FROM balls b
         USING doomed d
         WHERE b.match_id = d.match_id AND b.seq = d.seq`,
        [m.id, cutoffSeq, batchSize, graceMinutes]
      );
      ballsDeleted += delBalls.rowCount ?? 0;
    }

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

export interface RetentionSchedulerOptions extends RetentionOptions {
  intervalMs?: number; // default 30_000
  backoffMs?: number; // default 5 * 60_000 (5 min)
  statementTimeoutMs?: number; // default 800
  now?: () => number;
}

/**
 * Sequential retention scheduler meant to be invoked INSIDE the simulator loop
 * strictly AFTER a ball commit & broadcast completes.
 * - Never overlaps a simulator tick.
 * - Runs at most ONE table slot per call (balls OR chat OR summaries).
 * - Uses `SET LOCAL statement_timeout = 800` inside a transaction.
 * - Backs off for 5 minutes on any timeout or error.
 */
export class SequentialRetentionScheduler {
  private lastRunAt = 0;
  private backoffUntil = 0;
  private nextSlot: 'balls' | 'chat' | 'summaries' = 'balls';
  private readonly intervalMs: number;
  private readonly backoffMs: number;
  private readonly statementTimeoutMs: number;
  private readonly batchSize: number;
  private readonly graceMinutes: number;
  private readonly now: () => number;

  constructor(
    private readonly pool: DbPool,
    private readonly opts: RetentionSchedulerOptions
  ) {
    this.intervalMs = opts.intervalMs ?? 30_000;
    this.backoffMs = opts.backoffMs ?? 5 * 60_000;
    this.statementTimeoutMs = opts.statementTimeoutMs ?? 800;
    this.batchSize = Math.min(200, Math.max(1, opts.batchSize ?? 150));
    this.graceMinutes = opts.unscoredGraceMinutes ?? 60;
    this.now = opts.now ?? (() => Date.now());
  }

  isBackedOff(): boolean {
    return this.now() < this.backoffUntil;
  }

  async maybeRun(matchId: string, health: AdaptiveHealthInput): Promise<RetentionResult> {
    const ts = this.now();
    if (ts < this.backoffUntil) {
      return { ballsDeleted: 0, chatDeleted: 0, summariesDeleted: 0, durationMs: 0, slot: 'none', skippedReason: 'backoff' };
    }
    if (this.lastRunAt > 0 && ts - this.lastRunAt < this.intervalMs) {
      return { ballsDeleted: 0, chatDeleted: 0, summariesDeleted: 0, durationMs: 0, slot: 'none', skippedReason: 'interval' };
    }
    if (shouldSkipRetention(health)) {
      return { ballsDeleted: 0, chatDeleted: 0, summariesDeleted: 0, durationMs: 0, slot: 'none', skippedReason: 'slow_or_failed_tick' };
    }

    const slot = this.nextSlot;
    this.nextSlot = slot === 'balls' ? 'chat' : slot === 'chat' ? 'summaries' : 'balls';
    this.lastRunAt = ts;

    const startedAt = performance.now();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL statement_timeout = ${Math.max(100, Math.floor(this.statementTimeoutMs))}`);

      let ballsDeleted = 0;
      let chatDeleted = 0;
      let summariesDeleted = 0;

      if (slot === 'balls') {
        const { rows: cutoffRows } = await client.query<{ cutoff_seq: number | null }>(
          `SELECT seq AS cutoff_seq
           FROM balls
           WHERE match_id = $1
           ORDER BY seq DESC
           OFFSET $2
           LIMIT 1`,
          [matchId, this.opts.ballRetention - 1]
        );
        const cutoffSeq = cutoffRows[0]?.cutoff_seq;
        if (cutoffSeq !== undefined && cutoffSeq !== null) {
          // Delete oldest rows by (match_id, seq) index range below retention cutoff
          const del = await client.query(
            `WITH doomed AS (
               SELECT b.match_id, b.seq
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
             DELETE FROM balls b
             USING doomed d
             WHERE b.match_id = d.match_id AND b.seq = d.seq`,
            [matchId, cutoffSeq, this.batchSize, this.graceMinutes]
          );
          ballsDeleted = del.rowCount ?? 0;
        }
      } else if (slot === 'chat') {
        const { rows: chatCutoffRows } = await client.query<{ created_at: Date | string; id: string }>(
          `SELECT created_at, id
           FROM chat_messages
           WHERE match_id = $1
           ORDER BY created_at DESC, id DESC
           OFFSET $2
           LIMIT 1`,
          [matchId, this.opts.chatRetention - 1]
        );
        const chatCutoff = chatCutoffRows[0];
        if (chatCutoff) {
          const del = await client.query(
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
            [matchId, chatCutoff.created_at, chatCutoff.id, this.batchSize]
          );
          chatDeleted = del.rowCount ?? 0;
        }
      } else {
        const { rows: sumCutoffRows } = await client.query<{ innings: number }>(
          `SELECT innings
           FROM innings_summaries
           WHERE match_id = $1
           ORDER BY innings DESC
           OFFSET $2
           LIMIT 1`,
          [matchId, this.opts.summaryRetention - 1]
        );
        const sumCutoff = sumCutoffRows[0]?.innings;
        if (sumCutoff !== undefined) {
          const del = await client.query(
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
            [matchId, sumCutoff, this.batchSize]
          );
          summariesDeleted = del.rowCount ?? 0;
        }
      }

      await client.query('COMMIT');
      const durationMs = Number((performance.now() - startedAt).toFixed(1));
      if (ballsDeleted > 0 || chatDeleted > 0 || summariesDeleted > 0) {
        logger.info({ matchId, slot, ballsDeleted, chatDeleted, summariesDeleted, durationMs }, 'Sequential retention batch completed');
      }
      return { ballsDeleted, chatDeleted, summariesDeleted, durationMs, slot };
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {}
      this.backoffUntil = this.now() + this.backoffMs;
      const durationMs = Number((performance.now() - startedAt).toFixed(1));
      logger.warn(
        {
          matchId,
          slot,
          code: getErrorCode(err),
          error: sanitizeDbErrorMessage(err),
          durationMs,
          backoffMinutes: Math.round(this.backoffMs / 60_000),
        },
        'Retention batch timed out or failed; backing off for 5 minutes'
      );
      return { ballsDeleted: 0, chatDeleted: 0, summariesDeleted: 0, durationMs, slot, skippedReason: 'error_backoff' };
    } finally {
      client.release();
    }
  }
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
