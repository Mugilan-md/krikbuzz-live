import type { BallMessage, ConnectionState, ScoreSnapshot } from '../hooks/useMatchSocket';
import { formatMatchInnings } from '../lib/format';
import { BallBadge } from './BallBadge';
import { ConnectionBadge } from './ConnectionBadge';

interface ScoreboardHeaderProps {
  teamA: string;
  teamB: string;
  score: ScoreSnapshot;
  striker: string | null;
  bowler: string | null;
  thisOverBalls: BallMessage[];
  connectionState: ConnectionState;
}

export function ScoreboardHeader({
  teamA,
  teamB,
  score,
  striker,
  bowler,
  thisOverBalls,
  connectionState,
}: ScoreboardHeaderProps) {
  const battingTeam = score.innings % 2 === 1 ? teamA : teamB;
  const bowlingTeam = score.innings % 2 === 1 ? teamB : teamA;

  return (
    <section
      aria-label="Live scoreboard"
      className="sticky top-14 z-30 -mx-3 border-b border-slate-200 bg-white/95 px-3 py-3 shadow-sm backdrop-blur dark:border-slate-800 dark:bg-slate-950/95 sm:mx-0 sm:rounded-2xl sm:border sm:p-5"
    >
      {/* Top row: matchup + mobile connection badge */}
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-slate-500 dark:text-slate-400">
            <span className="font-bold text-slate-900 dark:text-white">{battingTeam}</span>
            <span className="mx-1.5 text-slate-400">vs</span>
            <span>{bowlingTeam}</span>
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-300">
            {formatMatchInnings(score.innings)}
          </span>
          <div className="sm:hidden">
            <ConnectionBadge state={connectionState} />
          </div>
        </div>
      </div>

      {/* Main score row */}
      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <div className="flex items-baseline gap-2.5">
          <span className="text-3xl font-extrabold tracking-tight text-slate-900 tabular-nums dark:text-white sm:text-4xl">
            {score.runs}/{score.wickets}
          </span>
          <span className="text-sm font-semibold text-slate-600 tabular-nums dark:text-slate-300 sm:text-base">
            ({score.overs} ov)
          </span>
        </div>

        <div className="flex items-center gap-3 text-xs font-semibold text-slate-600 tabular-nums dark:text-slate-300 sm:text-sm">
          <span>
            RR{' '}
            <span className="text-emerald-700 dark:text-emerald-400">{score.runRate}</span>
          </span>
        </div>
      </div>

      {/* Current players & This over strip */}
      <div className="mt-3 flex flex-col gap-2.5 border-t border-slate-100 pt-2.5 dark:border-slate-800/80 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="uppercase tracking-wider text-slate-400 dark:text-slate-500">Bat</span>
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              {striker ?? '—'}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="uppercase tracking-wider text-slate-400 dark:text-slate-500">Bowl</span>
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              {bowler ?? '—'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 overflow-x-auto pb-0.5 sm:pb-0">
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
            This over
          </span>
          {thisOverBalls.length === 0 ? (
            <span className="text-xs text-slate-400 dark:text-slate-500">New over</span>
          ) : (
            <div className="flex items-center gap-1.5">
              {thisOverBalls.map((ball) => (
                <BallBadge key={ball.seq} ball={ball} size="sm" />
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
