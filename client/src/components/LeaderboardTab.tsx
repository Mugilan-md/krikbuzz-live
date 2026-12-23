import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiGetLeaderboard } from '../lib/api';
import type { LeaderboardEntry, PublicUser } from '../lib/types';
import { EmptyState, ErrorState } from './States';

interface LeaderboardTabProps {
  matchId: string;
  user: PublicUser | null;
  liveLeaderboard: LeaderboardEntry[] | null;
}

function getRankBadgeClass(rank: number): string {
  if (rank === 1) return 'bg-amber-400 text-amber-950';
  if (rank === 2) return 'bg-slate-300 text-slate-900';
  if (rank === 3) return 'bg-orange-300 text-orange-950';
  return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300';
}

export function LeaderboardTab({ matchId, user, liveLeaderboard }: LeaderboardTabProps) {
  const [entries, setEntries] = useState<LeaderboardEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiGetLeaderboard(matchId);
      setEntries(res.leaderboard);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load leaderboard.');
    } finally {
      setLoading(false);
    }
  }, [matchId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Apply real-time WS leaderboard updates immediately
  useEffect(() => {
    if (liveLeaderboard) {
      setEntries(liveLeaderboard);
      setLoading(false);
      setError(null);
    }
  }, [liveLeaderboard]);

  if (loading) {
    return (
      <div className="space-y-2.5" aria-busy="true" aria-label="Loading leaderboard">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="h-14 animate-pulse rounded-xl bg-slate-200 dark:bg-slate-800" />
        ))}
      </div>
    );
  }

  if (error) {
    return <ErrorState message={error} onRetry={() => void load()} />;
  }

  if (entries.length === 0) {
    return (
      <EmptyState
        title="No predictions scored yet"
        description="Make a prediction in the Predict tab to climb the live fan rankings."
      />
    );
  }

  return (
    <section aria-label="Prediction leaderboard" className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div className="grid grid-cols-[3rem_1fr_5rem_4.5rem] items-center border-b border-slate-200 bg-slate-50 px-3 py-2.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400 sm:px-4">
        <span>Rank</span>
        <span>Fan</span>
        <span className="text-right">Picks</span>
        <span className="text-right">Points</span>
      </div>

      <ul className="divide-y divide-slate-100 dark:divide-slate-800">
        {entries.map((entry) => {
          const isMe = user?.id === entry.userId;
          return (
            <li
              key={entry.userId}
              className={`grid grid-cols-[3rem_1fr_5rem_4.5rem] items-center px-3 py-3 text-sm sm:px-4 ${
                isMe
                  ? 'bg-emerald-50/90 font-semibold dark:bg-emerald-950/40'
                  : entry.rank <= 3
                    ? 'bg-amber-50/30 dark:bg-amber-950/10'
                    : ''
              }`}
            >
              <div>
                <span
                  className={`inline-flex h-7 w-7 items-center justify-center rounded-full text-xs font-extrabold tabular-nums ${getRankBadgeClass(entry.rank)}`}
                >
                  {entry.rank}
                </span>
              </div>

              <div className="min-w-0 pr-2">
                <span className="truncate font-semibold text-slate-900 dark:text-white">
                  {entry.name}
                </span>
                {isMe && (
                  <span className="ml-2 inline-flex rounded bg-emerald-700 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white dark:bg-emerald-600">
                    You
                  </span>
                )}
              </div>

              <span className="text-right text-xs font-medium text-slate-600 tabular-nums dark:text-slate-400">
                {entry.predictions}
              </span>

              <span className="text-right font-extrabold text-emerald-700 tabular-nums dark:text-emerald-400">
                {entry.points}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
