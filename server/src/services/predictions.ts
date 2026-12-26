import crypto from 'node:crypto';
import type { DbPool } from '../db/pool.js';
import { queryWithRetry, withTransaction } from '../db/pool.js';
import {
  bucketForRuns,
  rankLeaderboard,
  scorePrediction,
  type LeaderboardEntry,
  type PredictionBucket,
} from '../domain/predictions.js';
import type { BallEventPayload } from '../domain/types.js';
import { AppError, isPgErrorCode } from '../errors.js';
import { logger } from '../logger.js';
import { responseCache } from './cache.js';

export interface PredictionRecord {
  id: string;
  userId: string;
  matchId: string;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  scored: boolean;
  actualRuns: number | null;
  createdAt: string;
}

interface PredictionRow {
  id: string;
  user_id: string;
  match_id: string;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number | null;
  scored: boolean;
  actual_runs: number | null;
  created_at: Date | string;
}

function mapPredictionRow(row: PredictionRow): PredictionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    matchId: row.match_id,
    innings: row.innings,
    over: row.over,
    bucket: row.bucket,
    points: row.points,
    scored: row.scored,
    actualRuns: row.actual_runs,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

/**
 * Computes the current predictable target (nextInnings, nextOver) strictly
 * from DB state inside an existing transaction (using a lightweight aggregate).
 */
async function computeCurrentTargetInTxn(
  client: { query: DbPool['query'] },
  matchId: string,
  oversPerInnings: number
): Promise<{ nextInnings: number; nextOver: number }> {
  const { rows: latestRows } = await client.query<{
    innings: number;
    max_over: number;
    legal_balls: string;
    wickets: string;
  }>(
    `SELECT
       innings,
       MAX(over) AS max_over,
       COALESCE(SUM(CASE WHEN legal THEN 1 ELSE 0 END), 0) AS legal_balls,
       COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0) AS wickets
     FROM balls
     WHERE match_id = $1
     GROUP BY innings
     ORDER BY innings DESC
     LIMIT 1`,
    [matchId]
  );

  const latest = latestRows[0];
  if (!latest) {
    return { nextInnings: 1, nextOver: 1 };
  }

  const legalBalls = Number(latest.legal_balls);
  const wickets = Number(latest.wickets);
  const completedOvers = Math.floor(legalBalls / 6);
  const inningsEndedByWickets = wickets >= 10;
  const inningsEndedByOvers = completedOvers >= oversPerInnings && legalBalls % 6 === 0;
  // When the final over of an innings has started, roll the target to (innings + 1, 1)
  const inOrPastLastOver = latest.max_over >= oversPerInnings;

  if (inningsEndedByWickets || inningsEndedByOvers || inOrPastLastOver) {
    return { nextInnings: latest.innings + 1, nextOver: 1 };
  }

  return {
    nextInnings: latest.innings,
    nextOver: latest.max_over + 1,
  };
}

/**
 * Places a prediction serialized against ball insertion via `FOR SHARE` on `matches`.
 * Since `insertBallWithSeq` performs `UPDATE matches SET last_seq = last_seq + 1`,
 * Postgres guarantees a prediction can never slip in after the first ball of that over commits.
 */
export async function placePrediction(
  pool: DbPool,
  input: {
    userId: string;
    matchId: string;
    innings: number;
    over: number;
    bucket: PredictionBucket;
    oversPerInnings: number;
  }
): Promise<PredictionRecord> {
  const { userId, matchId, innings, over, bucket, oversPerInnings } = input;

  try {
    return await withTransaction(pool, async (client) => {
      // Serialize against ball insertion (which UPDATEs this matches row)
      const matchRes = await client.query<{ id: string }>(
        'SELECT id FROM matches WHERE id = $1 FOR SHARE',
        [matchId]
      );
      if (!matchRes.rows[0]) {
        throw new AppError(404, 'match_not_found', `Match '${matchId}' not found`);
      }

      // Check if any delivery already exists for (match, innings, over)
      const ballCheck = await client.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM balls WHERE match_id = $1 AND innings = $2 AND over = $3',
        [matchId, innings, over]
      );
      const deliveriesInTarget = Number(ballCheck.rows[0]?.cnt ?? '0');

      const { nextInnings, nextOver } = await computeCurrentTargetInTxn(
        client,
        matchId,
        oversPerInnings
      );

      // Reject overs beyond the innings limit explicitly with a clear message
      if (over > oversPerInnings) {
        throw new AppError(
          400,
          'invalid_over',
          `Over ${over} exceeds the ${oversPerInnings}-over limit per innings. Expected innings ${nextInnings}, over ${nextOver}.`
        );
      }

      // Already started or in the past -> over_locked (409)
      if (
        deliveriesInTarget > 0 ||
        innings < nextInnings ||
        (innings === nextInnings && over < nextOver)
      ) {
        throw new AppError(
          409,
          'over_locked',
          `Over ${over} (Innings ${innings}) has already started or finished and is locked.`
        );
      }

      // Strictly further in the future than the next over -> invalid_over (400)
      if (innings > nextInnings || (innings === nextInnings && over > nextOver)) {
        throw new AppError(
          400,
          'invalid_over',
          `Only the next over can be predicted. Expected innings ${nextInnings}, over ${nextOver}.`
        );
      }

      const id = crypto.randomUUID();
      const insertRes = await client.query<PredictionRow>(
        `INSERT INTO predictions (id, user_id, match_id, innings, over, bucket, points, scored, actual_runs)
         VALUES ($1, $2, $3, $4, $5, $6, NULL, FALSE, NULL)
         RETURNING id, user_id, match_id, innings, over, bucket, points, scored, actual_runs, created_at`,
        [id, userId, matchId, innings, over, bucket]
      );

      return mapPredictionRow(insertRes.rows[0]!);
    });
  } catch (err) {
    if (isPgErrorCode(err, '23505')) {
      throw new AppError(
        409,
        'already_predicted',
        `You have already placed a prediction for innings ${innings}, over ${over}.`
      );
    }
    throw err;
  }
}

export interface OverScoringResult {
  innings: number;
  over: number;
  runs: number;
  bucket: PredictionBucket;
  scoredCount: number;
}

/**
 * Idempotently scores all unscored predictions for a completed (or ended-innings partial) over.
 * Only rows with scored=FALSE are updated inside one transaction.
 */
export async function scoreOverPredictions(
  pool: DbPool,
  matchId: string,
  innings: number,
  over: number
): Promise<OverScoringResult | null> {
  return withTransaction(pool, async (client) => {
    const runsRes = await client.query<{ total_runs: string; cnt: string }>(
      `SELECT COALESCE(SUM(runs_bat + extras), 0)::text AS total_runs, COUNT(*)::text AS cnt
       FROM balls
       WHERE match_id = $1 AND innings = $2 AND over = $3`,
      [matchId, innings, over]
    );

    const deliveryCount = Number(runsRes.rows[0]?.cnt ?? '0');
    if (deliveryCount === 0) {
      return null;
    }

    const actualRuns = Number(runsRes.rows[0]?.total_runs ?? '0');
    const actualBucket = bucketForRuns(actualRuns);

    const unscored = await client.query<{ id: string; bucket: PredictionBucket }>(
      `SELECT id, bucket
       FROM predictions
       WHERE match_id = $1 AND innings = $2 AND over = $3 AND scored = FALSE
       FOR UPDATE`,
      [matchId, innings, over]
    );

    for (const row of unscored.rows) {
      const pts = scorePrediction(row.bucket, actualRuns);
      await client.query(
        `UPDATE predictions
         SET points = $1, scored = TRUE, actual_runs = $2
         WHERE id = $3 AND scored = FALSE`,
        [pts, actualRuns, row.id]
      );
    }

    return {
      innings,
      over,
      runs: actualRuns,
      bucket: actualBucket,
      scoredCount: unscored.rows.length,
    };
  });
}

export async function getLeaderboard(
  pool: DbPool,
  matchId: string,
  limit?: number
): Promise<LeaderboardEntry[]> {
  const { rows } = await queryWithRetry<{
    user_id: string;
    name: string;
    points: string;
    exact_hits: string;
    predictions: string;
    signup_at: Date | string;
  }>(
    pool,
    `SELECT
       u.id AS user_id,
       u.name,
       COALESCE(SUM(COALESCE(p.points, 0)), 0)::text AS points,
       COALESCE(SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END), 0)::text AS exact_hits,
       COUNT(p.id)::text AS predictions,
       u.created_at AS signup_at
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY u.id, u.name, u.created_at`,
    [matchId]
  );

  const ranked = rankLeaderboard(
    rows.map((r) => ({
      userId: r.user_id,
      name: r.name,
      points: Number(r.points),
      exactHits: Number(r.exact_hits),
      predictions: Number(r.predictions),
      signupAt: r.signup_at instanceof Date ? r.signup_at.toISOString() : String(r.signup_at),
    }))
  );

  return limit !== undefined ? ranked.slice(0, limit) : ranked;
}

export async function getMyPredictions(
  pool: DbPool,
  userId: string,
  matchId: string
): Promise<PredictionRecord[]> {
  const { rows } = await queryWithRetry<PredictionRow>(
    pool,
    `SELECT id, user_id, match_id, innings, over, bucket, points, scored, actual_runs, created_at
     FROM predictions
     WHERE match_id = $1 AND user_id = $2
     ORDER BY innings DESC, over DESC`,
    [matchId, userId]
  );
  return rows.map(mapPredictionRow);
}

export interface SweepResult {
  scoredOvers: number;
  scoredPredictions: number;
  voidedPredictions: number;
}

/**
 * Catch-up sweeper: finds every (match, innings, over) with unscored predictions.
 * - Completed overs (6 legal balls) or ended innings (10 wickets or later innings exists):
 *   scores idempotently and broadcasts `over_complete` + `leaderboard`.
 * - Impossible/ghost predictions (0 deliveries stored AND either over > oversPerInnings
 *   OR a later innings has already started): deletes (voids) them safely.
 *
 * Never throws — errors are logged cleanly so the server keeps running.
 */
export async function sweepUnscoredPredictions(
  pool: DbPool,
  oversPerInnings: number,
  broadcast?: (matchId: string, payload: Record<string, unknown>) => void
): Promise<SweepResult> {
  const result: SweepResult = {
    scoredOvers: 0,
    scoredPredictions: 0,
    voidedPredictions: 0,
  };

  try {
    // Cheap existence check: skip the full pending GROUP BY scan when nothing is unscored
    const existsRes = await pool.query('SELECT 1 FROM predictions WHERE scored = FALSE LIMIT 1');
    if (existsRes.rows.length === 0) {
      return result;
    }

    const { rows: pendingGroups } = await queryWithRetry<{
      match_id: string;
      innings: number;
      over: number;
      ball_count: string;
      legal_count: string;
      innings_wickets: string;
      max_innings: string | null;
    }>(
      pool,
      `SELECT
         p.match_id,
         p.innings,
         p.over,
         (SELECT COUNT(*) FROM balls b WHERE b.match_id = p.match_id AND b.innings = p.innings AND b.over = p.over)::text AS ball_count,
         (SELECT COUNT(*) FROM balls b WHERE b.match_id = p.match_id AND b.innings = p.innings AND b.over = p.over AND b.legal = TRUE)::text AS legal_count,
         (SELECT COUNT(*) FROM balls b WHERE b.match_id = p.match_id AND b.innings = p.innings AND b.wicket = TRUE)::text AS innings_wickets,
         (SELECT MAX(b.innings) FROM balls b WHERE b.match_id = p.match_id)::text AS max_innings
       FROM predictions p
       WHERE p.scored = FALSE
       GROUP BY p.match_id, p.innings, p.over
       ORDER BY p.match_id, p.innings, p.over`
    );

    const matchesToBroadcastLeaderboard = new Set<string>();

    for (const g of pendingGroups) {
      const ballCount = Number(g.ball_count);
      const legalCount = Number(g.legal_count);
      const inningsWickets = Number(g.innings_wickets);
      const maxInnings = g.max_innings !== null ? Number(g.max_innings) : 0;
      const inningsPassed = maxInnings > g.innings;

      // Ghost prediction for an over that never existed and never will
      if (ballCount === 0 && (g.over > oversPerInnings || inningsPassed)) {
        const delRes = await pool.query(
          `DELETE FROM predictions
           WHERE match_id = $1 AND innings = $2 AND over = $3 AND scored = FALSE`,
          [g.match_id, g.innings, g.over]
        );
        const voided = delRes.rowCount ?? 0;
        result.voidedPredictions += voided;
        if (voided > 0) {
          logger.info(
            { matchId: g.match_id, innings: g.innings, over: g.over, voided },
            'Sweeper voided ghost predictions for non-existent over'
          );
        }
        continue;
      }

      // Score completed over (6 legal balls) or ended innings partial over
      const shouldScore =
        ballCount > 0 && (legalCount >= 6 || inningsWickets >= 10 || inningsPassed);
      if (shouldScore) {
        const scored = await scoreOverPredictions(pool, g.match_id, g.innings, g.over);
        if (scored && scored.scoredCount > 0) {
          responseCache.invalidate(`leaderboard:${g.match_id}`);
          result.scoredOvers += 1;
          result.scoredPredictions += scored.scoredCount;
          matchesToBroadcastLeaderboard.add(g.match_id);
          broadcast?.(g.match_id, {
            type: 'over_complete',
            innings: scored.innings,
            over: scored.over,
            runs: scored.runs,
            bucket: scored.bucket,
          });
          logger.info(
            {
              matchId: g.match_id,
              innings: scored.innings,
              over: scored.over,
              runs: scored.runs,
              scoredCount: scored.scoredCount,
            },
            'Sweeper caught up unscored completed over'
          );
        }
      }
    }

    if (broadcast) {
      for (const matchId of matchesToBroadcastLeaderboard) {
        const top20 = await getLeaderboard(pool, matchId, 20);
        broadcast(matchId, { type: 'leaderboard', leaderboard: top20 });
      }
    }
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      'Prediction catch-up sweeper failed (will retry next interval)'
    );
  }

  return result;
}

/**
 * Triggered asynchronously AFTER a ball is broadcast on the WebSocket hot path.
 * When an over completes (6th legal ball) or an innings ends mid-over (10 wickets),
 * scores unscored predictions idempotently and broadcasts `over_complete` + `leaderboard`.
 */
export async function handleBallForOverScoring(
  pool: DbPool,
  broadcast: (matchId: string, payload: Record<string, unknown>) => void,
  event: BallEventPayload
): Promise<void> {
  const overCompleted = event.legal && event.ball === 6;
  const inningsEndedMidOver = event.wicket && event.score.wickets >= 10;
  if (!overCompleted && !inningsEndedMidOver) return;

  try {
    const result = await scoreOverPredictions(pool, event.matchId, event.innings, event.over);
    if (!result) return;

    responseCache.invalidate(`leaderboard:${event.matchId}`);

    broadcast(event.matchId, {
      type: 'over_complete',
      innings: result.innings,
      over: result.over,
      runs: result.runs,
      bucket: result.bucket,
    });

    const top20 = await getLeaderboard(pool, event.matchId, 20);
    broadcast(event.matchId, {
      type: 'leaderboard',
      leaderboard: top20,
    });
  } catch (err) {
    logger.warn(
      {
        matchId: event.matchId,
        innings: event.innings,
        over: event.over,
        err: err instanceof Error ? err.message : String(err),
      },
      'Async over scoring failed (will retry on next over end or manual call)'
    );
  }
}
