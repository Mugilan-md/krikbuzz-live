import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import { queryWithRetry } from '../db/pool.js';
import { formatOvers, formatRunRate } from '../domain/scoreboard.js';

export type AskScopeKind = 'all' | 'innings' | 'current_innings' | 'current_match' | 'last_over';

export const askToolArgsSchemas = {
  get_score: z.object({ innings: z.number().int().min(1).optional() }),
  top_scorers: z.object({
    innings: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(10).default(3),
  }),
  top_wicket_takers: z.object({
    innings: z.number().int().min(1).optional(),
    limit: z.number().int().min(1).max(10).default(3),
  }),
  batter_stats: z.object({
    name: z.string().trim().min(1).max(80),
    innings: z.number().int().min(1).optional(),
  }),
  bowler_stats: z.object({
    name: z.string().trim().min(1).max(80),
    innings: z.number().int().min(1).optional(),
  }),
  boundaries: z.object({ innings: z.number().int().min(1).optional() }),
  extras: z.object({ innings: z.number().int().min(1).optional() }),
  over_runs: z.object({
    innings: z.number().int().min(1),
    over: z.number().int().min(1),
  }),
  highest_over: z.object({ innings: z.number().int().min(1).optional() }),
  last_balls: z.object({
    n: z.number().int().min(1).max(12).default(6),
    innings: z.number().int().min(1).optional(),
  }),
  run_rate: z.object({ innings: z.number().int().min(1).optional() }),
  fall_of_wickets: z.object({ innings: z.number().int().min(1).optional() }),
  last_over: z.object({}),
} as const;

export type AskToolName = keyof typeof askToolArgsSchemas;

export interface AskToolCall {
  name: AskToolName;
  args: Record<string, unknown>;
  scope: AskScopeKind;
}

export interface ToolExecutionResult {
  tool: AskToolName;
  scopeLabel: string;
  ballCount: number;
  answer: string;
  data: unknown;
}

export function formatMatchInningsLabel(innings: number): string {
  const safe = Math.max(1, Math.floor(innings));
  const match = Math.ceil(safe / 2);
  const inn = ((safe - 1) % 2) + 1;
  return `Match ${match} · Innings ${inn}`;
}

export function formatInt(n: number): string {
  return n.toLocaleString('en-US');
}

export async function getDistinctPlayerNames(pool: DbPool, matchId: string): Promise<string[]> {
  const { rows } = await queryWithRetry<{ name: string }>(
    pool,
    `SELECT DISTINCT batter AS name FROM balls WHERE match_id = $1
     UNION
     SELECT DISTINCT bowler AS name FROM balls WHERE match_id = $1`,
    [matchId]
  );
  return rows.map((r) => r.name);
}

async function resolveScope(
  pool: DbPool,
  matchId: string,
  scope: AskScopeKind,
  explicitInnings?: number
): Promise<{
  whereSql: string;
  params: unknown[];
  scopeLabel: string;
  currentInnings: number;
}> {
  const latestRes = await queryWithRetry<{ innings: number; over: number }>(
    pool,
    'SELECT innings, over FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1',
    [matchId]
  );
  const latest = latestRes.rows[0] ?? { innings: 1, over: 1 };
  const currentInnings = latest.innings;

  if (scope === 'innings' && explicitInnings !== undefined) {
    return {
      whereSql: 'match_id = $1 AND innings = $2',
      params: [matchId, explicitInnings],
      scopeLabel: formatMatchInningsLabel(explicitInnings),
      currentInnings,
    };
  }

  if (scope === 'current_innings') {
    return {
      whereSql: 'match_id = $1 AND innings = $2',
      params: [matchId, currentInnings],
      scopeLabel: `current innings (${formatMatchInningsLabel(currentInnings)})`,
      currentInnings,
    };
  }

  if (scope === 'current_match') {
    const matchStart = currentInnings % 2 === 1 ? currentInnings : currentInnings - 1;
    const matchNum = Math.ceil(currentInnings / 2);
    return {
      whereSql: 'match_id = $1 AND innings IN ($2, $3)',
      params: [matchId, matchStart, matchStart + 1],
      scopeLabel: `Match ${matchNum}`,
      currentInnings,
    };
  }

  if (scope === 'last_over') {
    return {
      whereSql: 'match_id = $1 AND innings = $2 AND over = $3',
      params: [matchId, latest.innings, latest.over],
      scopeLabel: `Over ${latest.over} (${formatMatchInningsLabel(latest.innings)})`,
      currentInnings,
    };
  }

  return {
    whereSql: 'match_id = $1',
    params: [matchId],
    scopeLabel: 'stored data',
    currentInnings,
  };
}

/**
 * Executes a validated closed-set read-only SQL tool and composes a deterministic,
 * fully grounded answer directly from the SQL result.
 */
export async function executeAskTool(
  pool: DbPool,
  matchId: string,
  call: AskToolCall
): Promise<ToolExecutionResult> {
  const explicitInnings =
    typeof call.args.innings === 'number' ? call.args.innings : undefined;
  const effectiveScope: AskScopeKind =
    call.name === 'last_over'
      ? 'last_over'
      : explicitInnings !== undefined && call.scope === 'all'
        ? 'innings'
        : call.scope;

  const { whereSql, params, scopeLabel, currentInnings } = await resolveScope(
    pool,
    matchId,
    effectiveScope,
    explicitInnings
  );

  // Total balls in scope
  const cntRes = await queryWithRetry<{ cnt: string }>(
    pool,
    `SELECT COUNT(*)::text AS cnt FROM balls WHERE ${whereSql}`,
    params
  );
  const ballCount = Number(cntRes.rows[0]?.cnt ?? '0');

  if (ballCount === 0) {
    return {
      tool: call.name,
      scopeLabel,
      ballCount: 0,
      answer: `In ${scopeLabel} (0 balls), no deliveries have been bowled yet.`,
      data: { ballCount: 0 },
    };
  }

  switch (call.name) {
    case 'get_score':
    case 'run_rate': {
      const targetSql =
        effectiveScope === 'all' ? 'match_id = $1 AND innings = $2' : whereSql;
      const targetParams =
        effectiveScope === 'all' ? [matchId, currentInnings] : params;
      const targetLabel =
        effectiveScope === 'all'
          ? `the current innings (${formatMatchInningsLabel(currentInnings)})`
          : scopeLabel;

      const res = await queryWithRetry<{
        runs: string;
        wickets: string;
        legal_balls: string;
        cnt: string;
      }>(
        pool,
        `SELECT
           COALESCE(SUM(runs_bat + extras), 0)::text AS runs,
           COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0)::text AS wickets,
           COALESCE(SUM(CASE WHEN legal THEN 1 ELSE 0 END), 0)::text AS legal_balls,
           COUNT(*)::text AS cnt
         FROM balls WHERE ${targetSql}`,
        targetParams
      );
      const r = res.rows[0]!;
      const runs = Number(r.runs);
      const wickets = Number(r.wickets);
      const legal = Number(r.legal_balls);
      const count = Number(r.cnt);
      const overs = formatOvers(legal);
      const rr = formatRunRate(runs, legal);

      const creaseRes = await queryWithRetry<{
        batter: string;
        non_striker: string | null;
        bowler: string;
      }>(
        pool,
        'SELECT batter, non_striker, bowler FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1',
        [matchId]
      );
      const crease = creaseRes.rows[0];
      const creaseSuffix = crease
        ? ` At the crease: ${crease.batter}*${crease.non_striker ? ` and ${crease.non_striker}` : ''}; bowler: ${crease.bowler}.`
        : '';

      const answer =
        call.name === 'run_rate'
          ? `In ${targetLabel} (${formatInt(count)} balls), the run rate is ${rr} (${runs}/${wickets} in ${overs} overs).`
          : `In ${targetLabel} (${formatInt(count)} balls), the score is ${runs}/${wickets} in ${overs} overs (run rate ${rr}).${creaseSuffix}`;

      return {
        tool: call.name,
        scopeLabel: targetLabel,
        ballCount: count,
        answer,
        data: { runs, wickets, overs, runRate: rr, ballCount: count },
      };
    }

    case 'top_scorers': {
      const limit = typeof call.args.limit === 'number' ? call.args.limit : 3;
      const res = await queryWithRetry<{ batter: string; runs: string }>(
        pool,
        `SELECT batter, COALESCE(SUM(runs_bat), 0)::text AS runs
         FROM balls WHERE ${whereSql}
         GROUP BY batter
         ORDER BY SUM(runs_bat) DESC, batter ASC
         LIMIT $${params.length + 1}`,
        [...params, limit]
      );
      const leaders = res.rows.map((r) => ({ name: r.batter, runs: Number(r.runs) }));
      const top = leaders[0]!;
      let answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), the top scorer is ${top.name} with ${formatInt(top.runs)} runs.`;

      if (effectiveScope === 'all') {
        const curRes = await queryWithRetry<{ batter: string; runs: string }>(
          pool,
          `SELECT batter, COALESCE(SUM(runs_bat), 0)::text AS runs
           FROM balls WHERE match_id = $1 AND innings = $2
           GROUP BY batter
           ORDER BY SUM(runs_bat) DESC, batter ASC
           LIMIT 1`,
          [matchId, currentInnings]
        );
        if (curRes.rows[0]) {
          answer += ` In the current innings (${formatMatchInningsLabel(currentInnings)}) it is ${curRes.rows[0].batter} with ${formatInt(Number(curRes.rows[0].runs))} runs.`;
        }
      }

      return { tool: call.name, scopeLabel, ballCount, answer, data: { leaders, ballCount } };
    }

    case 'top_wicket_takers': {
      const limit = typeof call.args.limit === 'number' ? call.args.limit : 3;
      // Run-outs are NOT credited to the bowler
      const res = await queryWithRetry<{ bowler: string; wickets: string }>(
        pool,
        `SELECT bowler, COUNT(*)::text AS wickets
         FROM balls
         WHERE ${whereSql} AND wicket = TRUE AND COALESCE(wicket_type, '') <> 'run-out'
         GROUP BY bowler
         ORDER BY COUNT(*) DESC, bowler ASC
         LIMIT $${params.length + 1}`,
        [...params, limit]
      );
      if (res.rows.length === 0) {
        return {
          tool: call.name,
          scopeLabel,
          ballCount,
          answer: `In ${scopeLabel} (${formatInt(ballCount)} balls), no bowler has taken a wicket yet (run-outs excluded).`,
          data: { leaders: [], ballCount },
        };
      }
      const leaders = res.rows.map((r) => ({ name: r.bowler, wickets: Number(r.wickets) }));
      const top = leaders[0]!;
      let answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), the top wicket taker is ${top.name} with ${formatInt(top.wickets)} wicket${top.wickets === 1 ? '' : 's'} (run-outs excluded).`;

      if (effectiveScope === 'all') {
        const curRes = await queryWithRetry<{ bowler: string; wickets: string }>(
          pool,
          `SELECT bowler, COUNT(*)::text AS wickets
           FROM balls
           WHERE match_id = $1 AND innings = $2 AND wicket = TRUE AND COALESCE(wicket_type, '') <> 'run-out'
           GROUP BY bowler
           ORDER BY COUNT(*) DESC, bowler ASC
           LIMIT 1`,
          [matchId, currentInnings]
        );
        if (curRes.rows[0]) {
          const w = Number(curRes.rows[0].wickets);
          answer += ` In the current innings (${formatMatchInningsLabel(currentInnings)}) it is ${curRes.rows[0].bowler} with ${w} wicket${w === 1 ? '' : 's'}.`;
        }
      }

      return { tool: call.name, scopeLabel, ballCount, answer, data: { leaders, ballCount } };
    }

    case 'boundaries': {
      const res = await queryWithRetry<{ fours: string; sixes: string }>(
        pool,
        `SELECT
           COALESCE(SUM(CASE WHEN runs_bat = 4 THEN 1 ELSE 0 END), 0)::text AS fours,
           COALESCE(SUM(CASE WHEN runs_bat = 6 THEN 1 ELSE 0 END), 0)::text AS sixes
         FROM balls WHERE ${whereSql}`,
        params
      );
      const fours = Number(res.rows[0]?.fours ?? '0');
      const sixes = Number(res.rows[0]?.sixes ?? '0');
      const total = fours + sixes;
      const answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), there are ${formatInt(fours)} fours and ${formatInt(sixes)} sixes (${formatInt(total)} total boundaries).`;
      return { tool: call.name, scopeLabel, ballCount, answer, data: { fours, sixes, total, ballCount } };
    }

    case 'extras': {
      const res = await queryWithRetry<{
        total_extras: string;
        wides: string;
        noballs: string;
      }>(
        pool,
        `SELECT
           COALESCE(SUM(extras), 0)::text AS total_extras,
           COALESCE(SUM(CASE WHEN extra_type = 'wide' THEN extras ELSE 0 END), 0)::text AS wides,
           COALESCE(SUM(CASE WHEN extra_type = 'no-ball' THEN extras ELSE 0 END), 0)::text AS noballs
         FROM balls WHERE ${whereSql}`,
        params
      );
      const totalExtras = Number(res.rows[0]?.total_extras ?? '0');
      const wides = Number(res.rows[0]?.wides ?? '0');
      const noballs = Number(res.rows[0]?.noballs ?? '0');
      const answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), there are ${formatInt(totalExtras)} extras (${formatInt(wides)} wides, ${formatInt(noballs)} no-balls).`;
      return { tool: call.name, scopeLabel, ballCount, answer, data: { totalExtras, wides, noballs, ballCount } };
    }

    case 'batter_stats': {
      const name = String(call.args.name);
      const res = await queryWithRetry<{
        runs: string;
        balls: string;
        fours: string;
        sixes: string;
      }>(
        pool,
        `SELECT
           COALESCE(SUM(runs_bat), 0)::text AS runs,
           COALESCE(SUM(CASE WHEN extra_type IS DISTINCT FROM 'wide' THEN 1 ELSE 0 END), 0)::text AS balls,
           COALESCE(SUM(CASE WHEN runs_bat = 4 THEN 1 ELSE 0 END), 0)::text AS fours,
           COALESCE(SUM(CASE WHEN runs_bat = 6 THEN 1 ELSE 0 END), 0)::text AS sixes
         FROM balls
         WHERE ${whereSql} AND LOWER(batter) = LOWER($${params.length + 1})`,
        [...params, name]
      );
      const runs = Number(res.rows[0]?.runs ?? '0');
      const ballsFaced = Number(res.rows[0]?.balls ?? '0');
      const fours = Number(res.rows[0]?.fours ?? '0');
      const sixes = Number(res.rows[0]?.sixes ?? '0');
      const sr = ballsFaced > 0 ? ((runs / ballsFaced) * 100).toFixed(1) : '0.0';
      const answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), ${name} has scored ${formatInt(runs)} runs off ${formatInt(ballsFaced)} balls (${formatInt(fours)} fours, ${formatInt(sixes)} sixes, SR ${sr}).`;
      return { tool: call.name, scopeLabel, ballCount, answer, data: { name, runs, ballsFaced, fours, sixes, sr } };
    }

    case 'bowler_stats': {
      const name = String(call.args.name);
      const res = await queryWithRetry<{
        runs_conceded: string;
        wickets: string;
        legal_balls: string;
      }>(
        pool,
        `SELECT
           COALESCE(SUM(runs_bat + extras), 0)::text AS runs_conceded,
           COALESCE(SUM(CASE WHEN wicket AND COALESCE(wicket_type, '') <> 'run-out' THEN 1 ELSE 0 END), 0)::text AS wickets,
           COALESCE(SUM(CASE WHEN legal THEN 1 ELSE 0 END), 0)::text AS legal_balls
         FROM balls
         WHERE ${whereSql} AND LOWER(bowler) = LOWER($${params.length + 1})`,
        [...params, name]
      );
      const runsConceded = Number(res.rows[0]?.runs_conceded ?? '0');
      const wickets = Number(res.rows[0]?.wickets ?? '0');
      const legalBalls = Number(res.rows[0]?.legal_balls ?? '0');
      const overs = formatOvers(legalBalls);
      const econ = formatRunRate(runsConceded, legalBalls);
      const answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), ${name} has bowled ${overs} overs, conceding ${formatInt(runsConceded)} runs for ${formatInt(wickets)} wicket${wickets === 1 ? '' : 's'} (economy ${econ}, run-outs excluded).`;
      return { tool: call.name, scopeLabel, ballCount, answer, data: { name, runsConceded, wickets, overs, econ } };
    }

    case 'over_runs':
    case 'last_over': {
      const res = await queryWithRetry<{ runs: string; wickets: string; over: number; innings: number }>(
        pool,
        `SELECT innings, over, COALESCE(SUM(runs_bat + extras), 0)::text AS runs,
                COALESCE(SUM(CASE WHEN wicket THEN 1 ELSE 0 END), 0)::text AS wickets
         FROM balls WHERE ${whereSql}
         GROUP BY innings, over
         ORDER BY innings DESC, over DESC
         LIMIT 1`,
        params
      );
      const r = res.rows[0];
      if (!r) {
        return {
          tool: call.name,
          scopeLabel,
          ballCount,
          answer: `No deliveries recorded for ${scopeLabel}.`,
          data: {},
        };
      }
      const runs = Number(r.runs);
      const wickets = Number(r.wickets);
      const answer = `In Over ${r.over} (${formatMatchInningsLabel(r.innings)}, ${formatInt(ballCount)} balls): ${runs} run${runs === 1 ? '' : 's'} and ${wickets} wicket${wickets === 1 ? '' : 's'}.`;
      return { tool: call.name, scopeLabel, ballCount, answer, data: { innings: r.innings, over: r.over, runs, wickets } };
    }

    case 'highest_over': {
      const res = await queryWithRetry<{ innings: number; over: number; runs: string }>(
        pool,
        `SELECT innings, over, COALESCE(SUM(runs_bat + extras), 0)::text AS runs
         FROM balls WHERE ${whereSql}
         GROUP BY innings, over
         ORDER BY SUM(runs_bat + extras) DESC, innings DESC, over DESC
         LIMIT 1`,
        params
      );
      const r = res.rows[0]!;
      const runs = Number(r.runs);
      const answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), the highest-scoring over is Over ${r.over} (${formatMatchInningsLabel(r.innings)}) with ${runs} runs.`;
      return { tool: call.name, scopeLabel, ballCount, answer, data: { innings: r.innings, over: r.over, runs } };
    }

    case 'last_balls': {
      const n = typeof call.args.n === 'number' ? call.args.n : 6;
      const res = await queryWithRetry<{
        over: number;
        ball_in_over: number;
        runs_bat: number;
        extras: number;
        extra_type: string | null;
        wicket: boolean;
        batter: string;
      }>(
        pool,
        `SELECT over, ball_in_over, runs_bat, extras, extra_type, wicket, batter
         FROM balls WHERE ${whereSql}
         ORDER BY seq DESC
         LIMIT $${params.length + 1}`,
        [...params, n]
      );
      const tokens = res.rows
        .reverse()
        .map((b) =>
          b.wicket
            ? 'W'
            : b.extra_type === 'wide'
              ? 'Wd'
              : b.extra_type === 'no-ball'
                ? 'Nb'
                : String(b.runs_bat)
        );
      const total = res.rows.reduce((sum, b) => sum + b.runs_bat + b.extras, 0);
      const answer = `In ${scopeLabel}, the last ${res.rows.length} balls went: ${tokens.join(', ')} (${total} runs).`;
      return { tool: call.name, scopeLabel, ballCount: res.rows.length, answer, data: { tokens, total } };
    }

    case 'fall_of_wickets': {
      const res = await queryWithRetry<{
        innings: number;
        over: number;
        ball_in_over: number;
        batter: string;
        wicket_type: string | null;
      }>(
        pool,
        `SELECT innings, over, ball_in_over, batter, wicket_type
         FROM balls WHERE ${whereSql} AND wicket = TRUE
         ORDER BY seq DESC
         LIMIT 10`,
        params
      );
      if (res.rows.length === 0) {
        return {
          tool: call.name,
          scopeLabel,
          ballCount,
          answer: `In ${scopeLabel} (${formatInt(ballCount)} balls), no wickets have fallen yet.`,
          data: { wickets: 0 },
        };
      }
      const list = res.rows
        .map((w) => `${w.batter} (${w.over - 1}.${w.ball_in_over}${w.wicket_type ? `, ${w.wicket_type}` : ''})`)
        .join('; ');
      const answer = `In ${scopeLabel} (${formatInt(ballCount)} balls), recent wickets: ${list}.`;
      return { tool: call.name, scopeLabel, ballCount, answer, data: { wickets: res.rows.length, list } };
    }
  }
}
