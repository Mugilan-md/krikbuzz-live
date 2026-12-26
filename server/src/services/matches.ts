import type { DbPool } from '../db/pool.js';
import { queryWithRetry } from '../db/pool.js';
import type {
  BallEventPayload,
  BallRecord,
  DeliveryInput,
  ExtraType,
  MatchSummary,
  ScoreboardState,
  WicketType,
} from '../domain/types.js';
import { computeScoreboard, applyBallToScoreboard, formatOvers, formatRunRate, toScoreSnapshot } from '../domain/scoreboard.js';
import { buildTemplateCommentary } from '../ai/commentary.js';
import { AppError } from '../errors.js';

interface MatchRow {
  id: string;
  title: string;
  team_a: string;
  team_b: string;
  status: string;
  last_seq: number;
}

interface BallRow {
  id: string;
  match_id: string;
  seq: number;
  innings: number;
  over: number;
  ball_in_over: number;
  delivery_in_over: number;
  legal: boolean;
  runs_bat: number;
  extras: number;
  extra_type: ExtraType;
  wicket: boolean;
  wicket_type: WicketType;
  batter: string;
  non_striker: string | null;
  bowler: string;
  commentary: string | null;
  commentary_source?: 'template' | 'ai' | null;
  created_at: Date | string;
}

function mapBallRow(row: BallRow): BallRecord {
  return {
    id: row.id,
    matchId: row.match_id,
    seq: row.seq,
    innings: row.innings,
    over: row.over,
    ballInOver: row.ball_in_over,
    deliveryInOver: row.delivery_in_over,
    legal: row.legal,
    runsBat: row.runs_bat,
    extras: row.extras,
    extraType: row.extra_type,
    wicket: row.wicket,
    wicketType: row.wicket_type,
    batter: row.batter,
    nonStriker: row.non_striker ?? null,
    bowler: row.bowler,
    commentary: row.commentary,
    commentarySource: row.commentary_source ?? (row.commentary ? 'template' : null),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function getMatchRow(pool: DbPool, matchId: string): Promise<MatchRow> {
  const { rows } = await queryWithRetry<MatchRow>(
    pool,
    'SELECT id, title, team_a, team_b, status, last_seq FROM matches WHERE id = $1',
    [matchId]
  );
  const match = rows[0];
  if (!match) {
    throw new AppError(404, 'match_not_found', `Match '${matchId}' not found`);
  }
  return match;
}

export async function listMatches(pool: DbPool): Promise<MatchSummary[]> {
  const { rows: matchRows } = await queryWithRetry<MatchRow>(
    pool,
    'SELECT id, title, team_a, team_b, status, last_seq FROM matches ORDER BY created_at ASC'
  );

  const summaries: MatchSummary[] = [];
  for (const m of matchRows) {
    // Use SQL aggregation for latest innings so listMatches never loads all balls into memory
    const { rows: aggRows } = await queryWithRetry<{
      innings: number;
      runs: string;
      wickets: string;
      legal_balls: string;
    }>(
      pool,
      `WITH latest AS (
         SELECT innings FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1
       )
       SELECT
         b.innings,
         COALESCE(SUM(b.runs_bat + b.extras), 0) AS runs,
         COALESCE(SUM(CASE WHEN b.wicket THEN 1 ELSE 0 END), 0) AS wickets,
         COALESCE(SUM(CASE WHEN b.legal THEN 1 ELSE 0 END), 0) AS legal_balls
       FROM balls b
       JOIN latest l ON b.innings = l.innings
       WHERE b.match_id = $1
       GROUP BY b.innings`,
      [m.id]
    );
    const agg = aggRows[0];
    const runs = agg ? Number(agg.runs) : 0;
    const wickets = agg ? Number(agg.wickets) : 0;
    const legalBalls = agg ? Number(agg.legal_balls) : 0;
    const innings = agg ? agg.innings : 1;

    summaries.push({
      id: m.id,
      title: m.title,
      teamA: m.team_a,
      teamB: m.team_b,
      status: m.status,
      lastSeq: m.last_seq,
      score: {
        runs,
        wickets,
        overs: formatOvers(legalBalls),
        legalBalls,
        runRate: formatRunRate(runs, legalBalls),
        innings,
      },
    });
  }
  return summaries;
}

export const DEFAULT_BALLS_PAGE_LIMIT = 10_000;

export interface PaginatedBallsResult {
  balls: BallRecord[];
  hasMore: boolean;
  nextSince: number | null;
}

export async function getBallsSincePaginated(
  pool: DbPool,
  matchId: string,
  since = 0,
  limit = DEFAULT_BALLS_PAGE_LIMIT
): Promise<PaginatedBallsResult> {
  const safeLimit = Math.max(1, Math.floor(limit));
  const { rows } = await queryWithRetry<BallRow>(
    pool,
    `SELECT id, match_id, seq, innings, over, ball_in_over, delivery_in_over,
            legal, runs_bat, extras, extra_type, wicket, wicket_type,
            batter, non_striker, bowler, commentary, commentary_source, created_at
     FROM balls
     WHERE match_id = $1 AND seq > $2
     ORDER BY seq ASC
     LIMIT $3`,
    [matchId, since, safeLimit + 1]
  );
  const hasMore = rows.length > safeLimit;
  const pageRows = hasMore ? rows.slice(0, safeLimit) : rows;
  const balls = pageRows.map(mapBallRow);
  const nextSince = hasMore && balls.length > 0 ? balls[balls.length - 1]!.seq : null;
  return { balls, hasMore, nextSince };
}

export async function getBallsSince(
  pool: DbPool,
  matchId: string,
  since = 0,
  limit = DEFAULT_BALLS_PAGE_LIMIT
): Promise<BallRecord[]> {
  const { balls } = await getBallsSincePaginated(pool, matchId, since, limit);
  return balls;
}

export async function getLatestInningsBalls(
  pool: DbPool,
  matchId: string
): Promise<BallRecord[]> {
  const { rows: latestRows } = await queryWithRetry<{ innings: number }>(
    pool,
    'SELECT innings FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1',
    [matchId]
  );
  const latestInnings = latestRows[0]?.innings;
  if (latestInnings === undefined) return [];

  const { rows } = await queryWithRetry<BallRow>(
    pool,
    `SELECT id, match_id, seq, innings, over, ball_in_over, delivery_in_over,
            legal, runs_bat, extras, extra_type, wicket, wicket_type,
            batter, non_striker, bowler, commentary, commentary_source, created_at
     FROM balls
     WHERE match_id = $1 AND innings = $2
     ORDER BY seq ASC`,
    [matchId, latestInnings]
  );
  return rows.map(mapBallRow);
}

export function toBallEventPayload(
  ball: BallRecord,
  score: ReturnType<typeof toScoreSnapshot>
): BallEventPayload {
  return {
    type: 'ball',
    seq: ball.seq,
    matchId: ball.matchId,
    innings: ball.innings,
    over: ball.over,
    ball: ball.ballInOver,
    deliveryInOver: ball.deliveryInOver,
    legal: ball.legal,
    runs: ball.runsBat,
    extras: ball.extras,
    extraType: ball.extraType,
    wicket: ball.wicket,
    wicketType: ball.wicketType,
    batter: ball.batter,
    ...(ball.nonStriker ? { nonStriker: ball.nonStriker } : {}),
    bowler: ball.bowler,
    commentary: ball.commentary,
    ...(ball.commentarySource ? { commentarySource: ball.commentarySource } : {}),
    score,
    ts: ball.createdAt,
  };
}

export async function getOldestSeq(pool: DbPool, matchId: string): Promise<number | null> {
  const { rows } = await queryWithRetry<{ oldest_seq: number | null }>(
    pool,
    'SELECT MIN(seq) AS oldest_seq FROM balls WHERE match_id = $1',
    [matchId]
  );
  return rows[0]?.oldest_seq ?? null;
}

/**
 * Allocates seq and inserts the ball atomically in ONE SQL statement (CTE).
 * Deliberately NOT wrapped in a retry: if a network drop happens after Postgres
 * commits the CTE, retrying could allocate a second seq and insert a duplicate ball.
 *
 * When `previousScoreboard` is supplied, updates the score in O(1) without reloading
 * all balls of the innings from Postgres.
 */
export async function insertBallWithSeq(
  pool: DbPool,
  matchId: string,
  delivery: DeliveryInput,
  previousScoreboard?: ScoreboardState | null
): Promise<{ event: BallEventPayload; scoreboard: ScoreboardState }> {
  // Deterministic template commentary generated synchronously with zero LLM latency
  const templateScore = previousScoreboard
    ? {
        runs: previousScoreboard.runs + delivery.runsBat + delivery.extras,
        wickets: previousScoreboard.wickets + (delivery.wicket ? 1 : 0),
        overs: formatOvers(
          (previousScoreboard.innings === delivery.innings ? previousScoreboard.legalBalls : 0) +
            (delivery.legal ? 1 : 0)
        ),
      }
    : undefined;
  const templateText = buildTemplateCommentary(
    delivery.over * 10 + delivery.deliveryInOver,
    delivery,
    templateScore
  );

  const insertRes = await pool.query<BallRow>(
    `WITH next_seq AS (
       UPDATE matches
       SET last_seq = last_seq + 1
       WHERE id = $1
       RETURNING id AS match_id, last_seq
     )
     INSERT INTO balls (
       match_id, seq, innings, over, ball_in_over, delivery_in_over,
       legal, runs_bat, extras, extra_type, wicket, wicket_type,
       batter, non_striker, bowler, commentary, commentary_source
     )
     SELECT
       next_seq.match_id, next_seq.last_seq, $2, $3, $4, $5,
       $6, $7, $8, $9, $10, $11,
       $12, $13, $14, $15, 'template'
     FROM next_seq
     RETURNING id, match_id, seq, innings, over, ball_in_over, delivery_in_over,
               legal, runs_bat, extras, extra_type, wicket, wicket_type,
               batter, non_striker, bowler, commentary, commentary_source, created_at`,
    [
      matchId,
      delivery.innings,
      delivery.over,
      delivery.ballInOver,
      delivery.deliveryInOver,
      delivery.legal,
      delivery.runsBat,
      delivery.extras,
      delivery.extraType,
      delivery.wicket,
      delivery.wicketType,
      delivery.batter,
      delivery.nonStriker ?? null,
      delivery.bowler,
      templateText,
    ]
  );

  const row = insertRes.rows[0];
  if (!row) {
    throw new AppError(404, 'match_not_found', `Match '${matchId}' not found`);
  }

  const ball = mapBallRow(row);

  let scoreboard: ScoreboardState;
  if (previousScoreboard !== undefined) {
    scoreboard = applyBallToScoreboard(previousScoreboard, ball);
  } else {
    const inningsRes = await pool.query<BallRow>(
      `SELECT id, match_id, seq, innings, over, ball_in_over, delivery_in_over,
              legal, runs_bat, extras, extra_type, wicket, wicket_type,
              batter, non_striker, bowler, commentary, created_at
       FROM balls
       WHERE match_id = $1 AND innings = $2
       ORDER BY seq ASC`,
      [matchId, delivery.innings]
    );
    scoreboard = computeScoreboard(inningsRes.rows.map(mapBallRow), delivery.innings);
  }

  const event = toBallEventPayload(ball, toScoreSnapshot(scoreboard));
  if (delivery.nonStriker) {
    event.nonStriker = delivery.nonStriker;
  }

  return {
    event,
    scoreboard,
  };
}
