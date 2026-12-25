import type { DbClient, DbPool } from '../db/pool.js';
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
  pushDeleted?: number;
  durationMs: number;
  slot?: 'balls' | 'chat' | 'summaries' | 'push' | 'none';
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

const BALLS_RETENTION_CTE = `
WITH cutoff AS (
  SELECT seq AS cutoff_seq
  FROM balls
  WHERE match_id = $1
  ORDER BY seq DESC
  OFFSET $2
  LIMIT 1
),
doomed AS (
  SELECT b.match_id, b.seq
  FROM balls b, cutoff c
  WHERE b.match_id = $1
    AND b.seq < c.cutoff_seq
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
),
deleted AS (
  DELETE FROM balls b
  USING doomed d
  WHERE b.match_id = d.match_id AND b.seq = d.seq
  RETURNING 1
)
SELECT COUNT(*)::int AS cnt FROM deleted`;

const CHAT_RETENTION_CTE = `
WITH cutoff AS (
  SELECT created_at, id
  FROM chat_messages
  WHERE match_id = $1
  ORDER BY created_at DESC, id DESC
  OFFSET $2
  LIMIT 1
),
doomed AS (
  SELECT cm.id
  FROM chat_messages cm, cutoff c
  WHERE cm.match_id = $1
    AND (cm.created_at < c.created_at OR (cm.created_at = c.created_at AND cm.id < c.id))
  ORDER BY cm.created_at ASC, cm.id ASC
  LIMIT $3
),
deleted AS (
  DELETE FROM chat_messages
  WHERE id IN (SELECT id FROM doomed)
  RETURNING 1
)
SELECT COUNT(*)::int AS cnt FROM deleted`;

const SUMMARY_RETENTION_CTE = `
WITH cutoff AS (
  SELECT innings
  FROM innings_summaries
  WHERE match_id = $1
  ORDER BY innings DESC
  OFFSET $2
  LIMIT 1
),
doomed AS (
  SELECT s.match_id, s.innings
  FROM innings_summaries s, cutoff c
  WHERE s.match_id = $1 AND s.innings < c.innings
  ORDER BY s.innings ASC
  LIMIT $3
),
deleted AS (
  DELETE FROM innings_summaries s
  USING doomed d
  WHERE s.match_id = d.match_id AND s.innings = d.innings
  RETURNING 1
)
SELECT COUNT(*)::int AS cnt FROM deleted`;

/**
 * Deletes at most ONE small batch per match using single-CTE statements.
 * Kept for backwards compatibility with direct integration tests.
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
    const bRes = await pool.query<{ cnt: number }>(BALLS_RETENTION_CTE, [
      m.id,
      opts.ballRetention - 1,
      batchSize,
      graceMinutes,
    ]);
    ballsDeleted += Number(bRes.rows[0]?.cnt ?? 0);

    const cRes = await pool.query<{ cnt: number }>(CHAT_RETENTION_CTE, [
      m.id,
      opts.chatRetention - 1,
      batchSize,
    ]);
    chatDeleted += Number(cRes.rows[0]?.cnt ?? 0);

    const sRes = await pool.query<{ cnt: number }>(SUMMARY_RETENTION_CTE, [
      m.id,
      opts.summaryRetention - 1,
      batchSize,
    ]);
    summariesDeleted += Number(sRes.rows[0]?.cnt ?? 0);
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
 * Sequential ONE-round-trip retention scheduler meant to run strictly AFTER
 * a ball commit & broadcast completes inside the simulator loop.
 * - Uses a dedicated connection (separate from the simulator's query path) with
 *   session-level `SET statement_timeout = 800` applied ONCE on connect.
 * - Each batch executes as a SINGLE CTE statement (no BEGIN/COMMIT/SET LOCAL).
 * - Runs at most ONE table slot per call (balls OR chat OR summaries).
 * - Backs off for 5 minutes on any timeout or error and resets the client.
 */
export class SequentialRetentionScheduler {
  private lastRunAt = 0;
  private backoffUntil = 0;
  private nextSlot: 'balls' | 'chat' | 'summaries' | 'push' = 'balls';
  private dedicatedClient: DbClient | null = null;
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
    this.statementTimeoutMs = Math.max(100, Math.floor(opts.statementTimeoutMs ?? 800));
    this.batchSize = Math.min(200, Math.max(1, opts.batchSize ?? 150));
    this.graceMinutes = opts.unscoredGraceMinutes ?? 60;
    this.now = opts.now ?? (() => Date.now());
  }

  isBackedOff(): boolean {
    return this.now() < this.backoffUntil;
  }

  private async ensureClient(): Promise<DbClient> {
    if (this.dedicatedClient) return this.dedicatedClient;
    const client = await this.pool.connect();
    client.on?.('error', () => {
      this.releaseClient(true);
    });
    await client.query(`SET statement_timeout = ${this.statementTimeoutMs}`);
    this.dedicatedClient = client;
    return client;
  }

  private releaseClient(destroy = false): void {
    const c = this.dedicatedClient;
    this.dedicatedClient = null;
    if (!c) return;
    try {
      c.release(destroy ? true : undefined);
    } catch {}
  }

  close(): void {
    this.releaseClient(false);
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
    this.nextSlot =
      slot === 'balls'
        ? 'chat'
        : slot === 'chat'
          ? 'summaries'
          : slot === 'summaries'
            ? 'push'
            : 'balls';
    this.lastRunAt = ts;

    const startedAt = performance.now();
    try {
      const client = await this.ensureClient();
      let ballsDeleted = 0;
      let chatDeleted = 0;
      let summariesDeleted = 0;
      let pushDeleted = 0;

      if (slot === 'balls') {
        const res = await client.query<{ cnt: number }>(BALLS_RETENTION_CTE, [
          matchId,
          this.opts.ballRetention - 1,
          this.batchSize,
          this.graceMinutes,
        ]);
        ballsDeleted = Number(res.rows[0]?.cnt ?? 0);
      } else if (slot === 'chat') {
        const res = await client.query<{ cnt: number }>(CHAT_RETENTION_CTE, [
          matchId,
          this.opts.chatRetention - 1,
          this.batchSize,
        ]);
        chatDeleted = Number(res.rows[0]?.cnt ?? 0);
      } else if (slot === 'summaries') {
        const res = await client.query<{ cnt: number }>(SUMMARY_RETENTION_CTE, [
          matchId,
          this.opts.summaryRetention - 1,
          this.batchSize,
        ]);
        summariesDeleted = Number(res.rows[0]?.cnt ?? 0);
      } else {
        const res = await client.query(
          `WITH doomed AS (
             SELECT id FROM push_subscriptions
             WHERE expires_at <= NOW()
             LIMIT $1
           )
           DELETE FROM push_subscriptions WHERE id IN (SELECT id FROM doomed)`,
          [this.batchSize]
        );
        pushDeleted = res.rowCount ?? 0;
      }

      const durationMs = Number((performance.now() - startedAt).toFixed(1));
      if (ballsDeleted > 0 || chatDeleted > 0 || summariesDeleted > 0 || pushDeleted > 0) {
        logger.info({ matchId, slot, ballsDeleted, chatDeleted, summariesDeleted, pushDeleted, durationMs }, 'Sequential retention batch completed');
      }
      return { ballsDeleted, chatDeleted, summariesDeleted, pushDeleted, durationMs, slot };
    } catch (err) {
      this.releaseClient(true);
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
