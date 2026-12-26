import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiGetMatches } from '../lib/api';
import { formatMatchInnings } from '../lib/format';
import {
  formatSavedAtHhMm,
  loadMatchesSnapshot,
  saveMatchesSnapshot,
} from '../lib/offlineSnapshot';
import type { MatchSummary } from '../lib/types';
import { EmptyState, ErrorState, MatchListSkeleton } from '../components/States';

interface MatchListViewProps {
  onSelectMatch: (matchId: string) => void;
}

export function MatchListView({ onSelectMatch }: MatchListViewProps) {
  const [matches, setMatches] = useState<MatchSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [offlineSavedAt, setOfflineSavedAt] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setOfflineSavedAt(null);

    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (isOffline) {
      const snap = loadMatchesSnapshot();
      if (snap) {
        setMatches(snap.matches);
        setOfflineSavedAt(snap.savedAt);
        setLoading(false);
        return;
      }
      setMatches([]);
      setError('You are offline and no saved scorecard is available yet. Connect once to cache the live match.');
      setLoading(false);
      return;
    }

    try {
      const res = await apiGetMatches();
      setMatches(res.matches);
      saveMatchesSnapshot(res.matches);
    } catch (err) {
      const isNetworkErr = err instanceof ApiError && err.status === 0;
      if (isNetworkErr) {
        const snap = loadMatchesSnapshot();
        if (snap) {
          setMatches(snap.matches);
          setOfflineSavedAt(snap.savedAt);
          return;
        }
        setError('You are offline and no saved scorecard is available yet. Connect once to cache the live match.');
        return;
      }
      setError(err instanceof ApiError ? err.message : 'Unable to load matches.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const onOnline = () => void load();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [load]);

  const savedLabel = formatSavedAtHhMm(offlineSavedAt);

  return (
    <div className="space-y-5 py-4 sm:py-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-slate-900 dark:text-white">
            Live Matches
          </h1>
          <p className="mt-0.5 text-sm text-slate-600 dark:text-slate-400">
            Real-time ball-by-ball updates straight from the pitch.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex min-h-[44px] items-center rounded-xl border border-slate-200 bg-white px-4 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
        >
          Refresh
        </button>
      </div>

      {savedLabel && (
        <div
          role="status"
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-semibold text-amber-950 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-100"
        >
          <span>Offline, showing the last update at {savedLabel}</span>
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex min-h-[36px] items-center rounded-lg bg-amber-700 px-3 text-xs font-semibold text-white hover:bg-amber-800"
          >
            Retry
          </button>
        </div>
      )}

      {loading && <MatchListSkeleton />}

      {!loading && error && <ErrorState message={error} onRetry={() => void load()} />}

      {!loading && !error && matches.length === 0 && (
        <EmptyState
          title="No matches available right now"
          description="Check back in a moment once a match goes live."
        />
      )}

      {!loading && !error && matches.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          {matches.map((match) => {
            const battingTeam = match.score.innings % 2 === 1 ? match.teamA : match.teamB;
            return (
              <article
                key={match.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition-shadow hover:shadow-md dark:border-slate-800 dark:bg-slate-900"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-semibold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                      <span className="relative flex h-2 w-2" aria-hidden="true">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-75" />
                        <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                      </span>
                      {savedLabel ? 'Cached' : match.status === 'live' ? 'Live' : match.status}
                    </span>
                    <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      {formatMatchInnings(match.score.innings)}
                    </span>
                  </div>

                  <h2 className="mt-3 text-lg font-bold tracking-tight text-slate-900 dark:text-white">
                    {match.teamA} <span className="font-normal text-slate-400">vs</span>{' '}
                    {match.teamB}
                  </h2>

                  <div className="mt-3 flex items-baseline justify-between gap-3 rounded-xl bg-slate-50 px-3.5 py-2.5 dark:bg-slate-950/70">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        {battingTeam}
                      </p>
                      <p className="mt-0.5 text-2xl font-extrabold text-slate-900 tabular-nums dark:text-white">
                        {match.score.runs}/{match.score.wickets}
                        <span className="ml-2 text-sm font-semibold text-slate-500 dark:text-slate-400">
                          ({match.score.overs})
                        </span>
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                        Run Rate
                      </p>
                      <p className="mt-0.5 text-sm font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
                        {match.score.runRate}
                      </p>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onSelectMatch(match.id)}
                  className="mt-4 inline-flex min-h-[44px] w-full items-center justify-center rounded-xl bg-emerald-700 px-4 text-sm font-semibold text-white shadow-sm hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500"
                >
                  Open Match Centre
                </button>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
