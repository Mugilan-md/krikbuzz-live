import type { DbPool } from '../db/pool.js';
import { queryWithRetry } from '../db/pool.js';
import { formatOvers, formatRunRate } from '../domain/scoreboard.js';
import type { BallEventPayload } from '../domain/types.js';
import { logger } from '../logger.js';
import { formatMatchInningsLabel } from './askTools.js';

export function plural(count: number, singular: string, pluralForm?: string): string {
  const form = count === 1 ? singular : (pluralForm ?? `${singular}s`);
  return `${count} ${form}`;
}

export interface InningsSummaryPayload {
  innings: number;
  headline: string;
  highlights: [string, string, string];
  createdAt: string;
}

/**
 * Generates and idempotently persists a deterministic innings summary
 * strictly from stored SQL aggregates (headline + exactly 3 highlights).
 */
export async function generateInningsSummary(
  pool: DbPool,
  matchId: string,
  innings: number
): Promise<InningsSummaryPayload | null> {
  // Check if already stored (strictly idempotent)
  const existing = await pool.query<{
    summary: { headline: string; highlights: [string, string, string] };
    created_at: Date | string;
  }>(
    'SELECT summary, created_at FROM innings_summaries WHERE match_id = $1 AND innings = $2',
    [matchId, innings]
  );
  if (existing.rows[0]) {
    return {
      innings,
      headline: existing.rows[0].summary.headline,
      highlights: existing.rows[0].summary.highlights,
      createdAt:
        existing.rows[0].created_at instanceof Date
          ? existing.rows[0].created_at.toISOString()
          : String(existing.rows[0].created_at),
    };
  }

  const totalsRes = await queryWithRetry<{
    runs: string;
    wickets: string;
    legal_balls: string;
    fours: string;
    sixes: string;
    extras: string;
    ball_count: string;
  }>(
    pool,
    `SELECT
       COALESCE(SUM(runs_bat + extras), 0)::text AS runs,
       COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0)::text AS wickets,
       COALESCE(SUM(CASE WHEN legal THEN 1 ELSE 0 END), 0)::text AS legal_balls,
       COALESCE(SUM(CASE WHEN runs_bat = 4 THEN 1 ELSE 0 END), 0)::text AS fours,
       COALESCE(SUM(CASE WHEN runs_bat = 6 THEN 1 ELSE 0 END), 0)::text AS sixes,
       COALESCE(SUM(extras), 0)::text AS extras,
       COUNT(*)::text AS ball_count
     FROM balls
     WHERE match_id = $1 AND innings = $2`,
    [matchId, innings]
  );

  const t = totalsRes.rows[0];
  if (!t || Number(t.ball_count) === 0) return null;

  const runs = Number(t.runs);
  const wickets = Number(t.wickets);
  const legalBalls = Number(t.legal_balls);
  const fours = Number(t.fours);
  const sixes = Number(t.sixes);
  const extras = Number(t.extras);
  const overs = formatOvers(legalBalls);
  const rr = formatRunRate(runs, legalBalls);

  const [topBatRes, topBowlRes, bigOverRes] = await Promise.all([
    queryWithRetry<{ batter: string; runs: string }>(
      pool,
      `SELECT batter, COALESCE(SUM(runs_bat), 0)::text AS runs
       FROM balls WHERE match_id = $1 AND innings = $2
       GROUP BY batter ORDER BY SUM(runs_bat) DESC, batter ASC LIMIT 1`,
      [matchId, innings]
    ),
    queryWithRetry<{ bowler: string; wickets: string }>(
      pool,
      `SELECT bowler, COUNT(*)::text AS wickets
       FROM balls
       WHERE match_id = $1 AND innings = $2 AND wicket = TRUE AND COALESCE(wicket_type, '') <> 'run-out'
       GROUP BY bowler ORDER BY COUNT(*) DESC, bowler ASC LIMIT 1`,
      [matchId, innings]
    ),
    queryWithRetry<{ over: number; runs: string }>(
      pool,
      `SELECT over, COALESCE(SUM(runs_bat + extras), 0)::text AS runs
       FROM balls WHERE match_id = $1 AND innings = $2
       GROUP BY over ORDER BY SUM(runs_bat + extras) DESC, over ASC LIMIT 1`,
      [matchId, innings]
    ),
  ]);

  const label = formatMatchInningsLabel(innings);
  const headline = `${label} complete: ${runs}/${wickets} in ${overs} ${overs === '1.0' ? 'over' : 'overs'} (RR ${rr})`;

  const h1 = topBatRes.rows[0]
    ? `Top scorer: ${topBatRes.rows[0].batter} with ${plural(Number(topBatRes.rows[0].runs), 'run')}`
    : 'No batter scored runs';

  const h2 = topBowlRes.rows[0]
    ? `Best bowler: ${topBowlRes.rows[0].bowler} with ${plural(Number(topBowlRes.rows[0].wickets), 'wicket')}`
    : 'No bowler wickets taken (run-outs excluded)';

  const h3 = bigOverRes.rows[0]
    ? `Boundaries: ${plural(fours, 'four')} & ${plural(sixes, 'six', 'sixes')} · Biggest over: Over ${bigOverRes.rows[0].over} (${plural(Number(bigOverRes.rows[0].runs), 'run')}) · ${plural(extras, 'extra')}`
    : `Boundaries: ${plural(fours, 'four')} & ${plural(sixes, 'six', 'sixes')} · ${plural(extras, 'extra')}`;

  const summary = {
    headline,
    highlights: [h1, h2, h3] as [string, string, string],
  };

  const insertRes = await pool.query<{ created_at: Date | string }>(
    `INSERT INTO innings_summaries (match_id, innings, summary)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (match_id, innings) DO NOTHING
     RETURNING created_at`,
    [matchId, innings, JSON.stringify(summary)]
  );

  const createdAt =
    insertRes.rows[0]?.created_at instanceof Date
      ? insertRes.rows[0].created_at.toISOString()
      : new Date().toISOString();

  return {
    innings,
    headline: summary.headline,
    highlights: summary.highlights,
    createdAt,
  };
}

export async function getInningsSummary(
  pool: DbPool,
  matchId: string,
  innings?: number
): Promise<InningsSummaryPayload | null> {
  if (innings !== undefined) {
    const res = await queryWithRetry<{
      innings: number;
      summary: { headline: string; highlights: [string, string, string] };
      created_at: Date | string;
    }>(
      pool,
      'SELECT innings, summary, created_at FROM innings_summaries WHERE match_id = $1 AND innings = $2',
      [matchId, innings]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      innings: row.innings,
      headline: row.summary.headline,
      highlights: row.summary.highlights,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    };
  }

  const res = await queryWithRetry<{
    innings: number;
    summary: { headline: string; highlights: [string, string, string] };
    created_at: Date | string;
  }>(
    pool,
    'SELECT innings, summary, created_at FROM innings_summaries WHERE match_id = $1 ORDER BY innings DESC LIMIT 1',
    [matchId]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    innings: row.innings,
    headline: row.summary.headline,
    highlights: row.summary.highlights,
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export function handleBallForInningsSummary(
  pool: DbPool,
  event: BallEventPayload,
  oversPerInnings: number,
  broadcast: (matchId: string, payload: Record<string, unknown>) => void
): void {
  const inningsEndedByOvers =
    event.legal && event.ball === 6 && event.over >= oversPerInnings;
  const inningsEndedByWickets = event.wicket && event.score.wickets >= 10;
  if (!inningsEndedByOvers && !inningsEndedByWickets) return;

  void generateInningsSummary(pool, event.matchId, event.innings)
    .then((summary) => {
      if (!summary) return;
      broadcast(event.matchId, {
        type: 'summary',
        innings: summary.innings,
        headline: summary.headline,
        highlights: summary.highlights,
      });
    })
    .catch((err) => {
      logger.warn(
        { matchId: event.matchId, innings: event.innings, err: err instanceof Error ? err.message : String(err) },
        'Async innings summary generation failed'
      );
    });
}
