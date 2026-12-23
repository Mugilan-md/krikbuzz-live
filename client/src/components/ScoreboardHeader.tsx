import { useEffect, useState } from 'react';
import type { BallMessage, ConnectionState, ScoreSnapshot } from '../hooks/useMatchSocket';
import { formatMatchInnings } from '../lib/format';
import { BallBadge } from './BallBadge';
import { ConnectionBadge } from './ConnectionBadge';

interface ScoreboardHeaderProps {
  teamA: string;
  teamB: string;
  score: ScoreSnapshot;
  striker: string | null;
  nonStriker: string | null;
  bowler: string | null;
  thisOverBalls: BallMessage[];
  connectionState: ConnectionState;
}

const DOT_CLASS: Record<ConnectionState, string> = {
  live: 'bg-emerald-500',
  reconnecting: 'bg-amber-500',
  offline: 'bg-rose-500',
};

const DOT_LABEL: Record<ConnectionState, string> = {
  live: 'Live connection',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};

export function ScoreboardHeader({
  teamA,
  teamB,
  score,
  striker,
  nonStriker,
  bowler,
  thisOverBalls,
  connectionState,
}: ScoreboardHeaderProps) {
  const [compact, setCompact] = useState(false);

  useEffect(() => {
    const onScroll = () => {
      const y = window.scrollY;
      setCompact((prev) => {
        if (!prev && y > 96) return true;
        if (prev && y < 36) return false;
        return prev;
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  const battingTeam = score.innings % 2 === 1 ? teamA : teamB;
  const bowlingTeam = score.innings % 2 === 1 ? teamB : teamA;

  return (
    <section
      aria-label="Live scoreboard"
      className={`sticky top-14 z-30 -mx-3 border-b border-slate-200 bg-white/95 px-3 shadow-sm backdrop-blur transition-all duration-200 motion-reduce:transition-none dark:border-slate-800 dark:bg-slate-950/95 sm:mx-0 sm:rounded-2xl sm:border ${
        compact ? 'py-2 sm:px-5 sm:py-2.5' : 'py-3 sm:p-5'
      }`}
    >
      {compact ? (
        /* Compact single-line scoreboard when scrolled */
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="text-xl font-extrabold tracking-tight text-slate-900 tabular-nums dark:text-white">
              {score.runs}/{score.wickets}
            </span>
            <span className="text-xs font-semibold text-slate-600 tabular-nums dark:text-slate-300 sm:text-sm">
              ({score.overs} ov)
            </span>
            <span className="hidden truncate text-xs font-medium text-slate-500 dark:text-slate-400 sm:inline">
              · {battingTeam}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <span className="text-xs font-semibold text-slate-600 tabular-nums dark:text-slate-300 sm:text-sm">
              RR <span className="text-emerald-700 dark:text-emerald-400">{score.runRate}</span>
            </span>
            <span
              className="relative flex h-2.5 w-2.5"
              role="status"
              aria-label={DOT_LABEL[connectionState]}
              title={DOT_LABEL[connectionState]}
            >
              {connectionState === 'live' && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75 motion-reduce:hidden" />
              )}
              <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${DOT_CLASS[connectionState]}`} />
            </span>
          </div>
        </div>
      ) : (
        /* Full expanded scoreboard at top */
        <>
          {/* Row 1: Match/Innings chip + mobile Live badge on their own row */}
          <div className="flex items-center justify-between gap-2">
            <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700 dark:bg-slate-800 dark:text-slate-300">
              {formatMatchInnings(score.innings)}
            </span>
            <div className="sm:hidden">
              <ConnectionBadge state={connectionState} />
            </div>
          </div>

          {/* Row 2: Both team names fully visible (wraps cleanly on 360px phones) */}
          <p className="mt-1.5 text-sm leading-snug text-slate-600 dark:text-slate-300 sm:text-base">
            <span className="font-bold text-slate-900 dark:text-white">{battingTeam}</span>
            <span className="mx-1.5 text-slate-400 dark:text-slate-500">vs</span>
            <span className="font-medium text-slate-700 dark:text-slate-200">{bowlingTeam}</span>
          </p>

          {/* Row 3: Main score + run rate */}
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

          {/* Row 4: Both batters (striker*) + bowler + This Over dots */}
          <div className="mt-3 flex flex-col gap-2.5 border-t border-slate-100 pt-2.5 dark:border-slate-800/80 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-col gap-1 text-xs sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-4">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Bat
                </span>
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {striker ? `${striker}*` : '—'}
                </span>
                {nonStriker && nonStriker !== striker && (
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    {nonStriker}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  Bowl
                </span>
                <span className="font-semibold text-slate-900 dark:text-slate-100">
                  {bowler ?? '—'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 overflow-x-auto pb-0.5 sm:pb-0">
              <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                This over
              </span>
              {thisOverBalls.length === 0 ? (
                <span className="text-xs text-slate-500 dark:text-slate-400">New over</span>
              ) : (
                <div className="flex items-center gap-1.5">
                  {thisOverBalls.map((ball) => (
                    <BallBadge key={ball.seq} ball={ball} size="sm" />
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
