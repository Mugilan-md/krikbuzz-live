import { useMemo } from 'react';
import type { BallMessage } from '../hooks/useMatchSocket';
import { BallBadge } from './BallBadge';
import { EmptyState } from './States';

interface OverGroup {
  key: string;
  innings: number;
  over: number;
  totalRuns: number;
  wickets: number;
  balls: BallMessage[];
}

interface BallFeedProps {
  balls: BallMessage[];
  liveAnnouncement: string;
}

function getBallCardClasses(ball: BallMessage): string {
  if (ball.wicket) {
    return 'border-rose-300 bg-rose-50/90 dark:border-rose-900 dark:bg-rose-950/40';
  }
  if (ball.runs === 6) {
    return 'border-violet-300 bg-violet-50/80 dark:border-violet-900 dark:bg-violet-950/35';
  }
  if (ball.runs === 4) {
    return 'border-emerald-300 bg-emerald-50/80 dark:border-emerald-900 dark:bg-emerald-950/35';
  }
  if (ball.extraType === 'wide' || ball.extraType === 'no-ball') {
    return 'border-amber-200 bg-amber-50/60 dark:border-amber-900/70 dark:bg-amber-950/25';
  }
  return 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900';
}

function describeBall(ball: BallMessage): string {
  if (ball.wicket) {
    const how = ball.wicketType ? ` (${ball.wicketType})` : '';
    return `WICKET${how}! ${ball.bowler} to ${ball.batter}`;
  }
  if (ball.extraType === 'wide') {
    return `Wide ball — ${ball.extras} extra. ${ball.bowler} to ${ball.batter}`;
  }
  if (ball.extraType === 'no-ball') {
    const batPart = ball.runs > 0 ? ` + ${ball.runs} off bat` : '';
    return `No ball — ${ball.extras} extra${batPart}. ${ball.bowler} to ${ball.batter}`;
  }
  if (ball.extraType === 'bye') {
    return `${ball.extras} bye${ball.extras === 1 ? '' : 's'}. ${ball.bowler} to ${ball.batter}`;
  }
  if (ball.extraType === 'leg-bye') {
    return `${ball.extras} leg-bye${ball.extras === 1 ? '' : 's'}. ${ball.bowler} to ${ball.batter}`;
  }
  if (ball.runs === 6) return `SIX! ${ball.batter} smashes ${ball.bowler}`;
  if (ball.runs === 4) return `FOUR! ${ball.batter} hits ${ball.bowler}`;
  if (ball.runs === 0) return `Dot ball. ${ball.bowler} to ${ball.batter}`;
  return `${ball.runs} run${ball.runs === 1 ? '' : 's'}. ${ball.bowler} to ${ball.batter}`;
}

export function BallFeed({ balls, liveAnnouncement }: BallFeedProps) {
  const overGroups = useMemo<OverGroup[]>(() => {
    if (balls.length === 0) return [];

    // Sort newest first by seq
    const sorted = [...balls].sort((a, b) => b.seq - a.seq);
    const map = new Map<string, OverGroup>();
    const order: string[] = [];

    for (const ball of sorted) {
      const key = `${ball.innings}-${ball.over}`;
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          innings: ball.innings,
          over: ball.over,
          totalRuns: 0,
          wickets: 0,
          balls: [],
        };
        map.set(key, group);
        order.push(key);
      }
      group.balls.push(ball);
      group.totalRuns += ball.runs + ball.extras;
      if (ball.wicket) group.wickets += 1;
    }

    return order.map((k) => map.get(k)!);
  }, [balls]);

  if (overGroups.length === 0) {
    return (
      <EmptyState
        title="Waiting for the first ball"
        description="Live deliveries will appear here the moment the bowler runs in."
      />
    );
  }

  return (
    <div className="space-y-5">
      {/* Throttled screen-reader announcement region */}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      {overGroups.map((group) => (
        <section key={group.key} aria-label={`Innings ${group.innings} Over ${group.over}`} className="space-y-2.5">
          <div className="flex items-center justify-between border-b border-slate-200 pb-1.5 dark:border-slate-800">
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300">
              Over {group.over}
              <span className="ml-2 font-medium normal-case text-slate-400 dark:text-slate-500">
                Inn {group.innings}
              </span>
            </h3>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-bold text-slate-800 tabular-nums dark:bg-slate-800 dark:text-slate-200">
              {group.totalRuns} {group.totalRuns === 1 ? 'run' : 'runs'}
              {group.wickets > 0 ? ` · ${group.wickets}W` : ''}
            </span>
          </div>

          <ul className="space-y-2">
            {group.balls.map((ball) => (
              <li
                key={ball.seq}
                className={`animate-ball-in flex items-start gap-3 rounded-xl border p-3 shadow-sm transition-colors sm:p-3.5 ${getBallCardClasses(ball)}`}
              >
                <div className="flex flex-col items-center gap-1 pt-0.5">
                  <BallBadge ball={ball} size="md" />
                  <span className="text-[11px] font-semibold text-slate-500 tabular-nums dark:text-slate-400">
                    {ball.over - 1}.{ball.ball}
                  </span>
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                      {describeBall(ball)}
                    </p>
                    <span className="text-xs font-semibold text-slate-500 tabular-nums dark:text-slate-400">
                      {ball.score.runs}/{ball.score.wickets}
                    </span>
                  </div>

                  {ball.commentary && (
                    <p className="mt-1 text-sm leading-relaxed text-slate-700 dark:text-slate-300">
                      {ball.commentary}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
