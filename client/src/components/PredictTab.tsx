import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiGetMyPredictions, apiPlacePrediction } from '../lib/api';
import { formatMatchInnings } from '../lib/format';
import type { MyPrediction, PredictionBucket, PublicUser } from '../lib/types';
import { EmptyState, ErrorState } from './States';

interface PredictTabProps {
  matchId: string;
  user: PublicUser | null;
  nextInnings: number;
  nextOver: number;
  onGoAuth: () => void;
  refreshSignal: number;
  onMyPointsChange?: (announcement: string) => void;
}

const BUCKETS: Array<{ value: PredictionBucket; label: string; hint: string }> = [
  { value: '0-5', label: '0–5', hint: 'Quiet over' },
  { value: '6-10', label: '6–10', hint: 'Steady over' },
  { value: '11+', label: '11+', hint: 'Big over' },
];

export function PredictTab({
  matchId,
  user,
  nextInnings,
  nextOver,
  onGoAuth,
  refreshSignal,
  onMyPointsChange,
}: PredictTabProps) {
  const [predictions, setPredictions] = useState<MyPrediction[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<PredictionBucket | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadMine = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiGetMyPredictions(matchId);
      setPredictions((prev) => {
        const prevTotal = prev.reduce((s, p) => s + (p.points ?? 0), 0);
        const nextTotal = res.predictions.reduce((s, p) => s + (p.points ?? 0), 0);
        if (prev.length > 0 && nextTotal !== prevTotal) {
          onMyPointsChange?.(
            `Prediction scored! You earned ${nextTotal - prevTotal} points. Total ${nextTotal} points.`
          );
        }
        return res.predictions;
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load your predictions.');
    } finally {
      setLoading(false);
    }
  }, [matchId, user, onMyPointsChange]);

  useEffect(() => {
    if (user) {
      void loadMine();
    } else {
      setPredictions([]);
    }
  }, [user, loadMine, refreshSignal]);

  const existingForTarget = predictions.find(
    (p) => p.innings === nextInnings && p.over === nextOver
  );

  // Reset optimistic picker choice when the target over rolls forward
  useEffect(() => {
    setSelected(null);
    setFeedback(null);
  }, [nextInnings, nextOver]);

  const handleSubmit = async (bucket: PredictionBucket) => {
    if (!user || existingForTarget || submitting) return;
    setSelected(bucket);
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await apiPlacePrediction(matchId, {
        innings: nextInnings,
        over: nextOver,
        bucket,
      });
      setPredictions((prev) => [res.prediction, ...prev]);
      setFeedback({
        kind: 'ok',
        text: `Locked in ${bucket} runs for Over ${nextOver} (${formatMatchInnings(nextInnings)}).`,
      });
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.code === 'over_locked') {
          setFeedback({
            kind: 'err',
            text: 'That over just started and is now locked. Pick the next over!',
          });
        } else if (err.code === 'already_predicted') {
          setFeedback({
            kind: 'err',
            text: 'You have already submitted a prediction for this over.',
          });
          void loadMine();
        } else {
          setFeedback({ kind: 'err', text: err.message });
        }
      } else {
        setFeedback({ kind: 'err', text: 'Failed to submit prediction. Please retry.' });
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (!user) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:p-8">
        <span className="inline-flex rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
          Next: Over {nextOver} · Innings {((nextInnings - 1) % 2) + 1}
        </span>
        <h2 className="mt-3 text-lg font-bold text-slate-900 dark:text-white">
          Sign in to predict the next over
        </h2>
        <p className="mx-auto mt-1 max-w-sm text-sm text-slate-600 dark:text-slate-400">
          Pick 0–5, 6–10, or 11+ runs. Exact match earns <strong className="text-slate-900 dark:text-white">10 pts</strong>, neighbour earns <strong className="text-slate-900 dark:text-white">3 pts</strong>.
        </p>
        <button
          type="button"
          onClick={onGoAuth}
          className="mt-5 inline-flex min-h-[46px] items-center justify-center rounded-xl bg-emerald-700 px-6 text-sm font-semibold text-white shadow-sm hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500"
        >
          Sign in / Sign up
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Next over prediction card */}
      <section
        aria-label="Predict next over runs"
        className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-white sm:text-lg">
              Over {nextOver} · Innings {((nextInnings - 1) % 2) + 1}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {formatMatchInnings(nextInnings)} · Locks when Over {nextOver} starts
            </p>
          </div>
          <span
            className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
              existingForTarget
                ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300'
                : 'bg-amber-50 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
            }`}
          >
            {existingForTarget ? `Picked: ${existingForTarget.bucket}` : 'Open'}
          </span>
        </div>

        <div className="mt-4 grid grid-cols-3 gap-2.5 sm:gap-3">
          {BUCKETS.map((b) => {
            const isPicked = (existingForTarget?.bucket ?? selected) === b.value;
            const disabled = submitting || Boolean(existingForTarget);
            return (
              <button
                key={b.value}
                type="button"
                aria-pressed={isPicked}
                disabled={disabled}
                onClick={() => void handleSubmit(b.value)}
                className={`flex min-h-[72px] flex-col items-center justify-center rounded-2xl border px-2 py-3 text-center transition-colors disabled:cursor-not-allowed ${
                  isPicked
                    ? 'border-emerald-600 bg-emerald-700 text-white shadow-sm dark:border-emerald-500 dark:bg-emerald-600'
                    : 'border-slate-200 bg-slate-50 text-slate-900 hover:border-emerald-400 hover:bg-emerald-50/70 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:hover:border-emerald-600 dark:hover:bg-emerald-950/40'
                }`}
              >
                <span className="text-lg font-extrabold tabular-nums">{b.label}</span>
                <span
                  className={`mt-0.5 text-[11px] font-medium ${
                    isPicked ? 'text-emerald-100' : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  {b.hint}
                </span>
              </button>
            );
          })}
        </div>

        <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
          Scoring: <strong>10 pts</strong> exact bucket · <strong>3 pts</strong> neighbouring bucket · <strong>0 pts</strong> otherwise.
        </p>

        {feedback && (
          <div
            role={feedback.kind === 'err' ? 'alert' : 'status'}
            className={`mt-3 rounded-xl border px-3.5 py-2.5 text-sm font-medium ${
              feedback.kind === 'ok'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-300'
                : 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-200'
            }`}
          >
            {feedback.text}
          </div>
        )}
      </section>

      {/* Past predictions list */}
      <section aria-label="My predictions" className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-extrabold uppercase tracking-wider text-slate-700 dark:text-slate-300">
            My Predictions
          </h3>
          {predictions.length > 0 && (
            <span className="text-xs font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
              Total: {predictions.reduce((sum, p) => sum + (p.points ?? 0), 0)} pts
            </span>
          )}
        </div>

        {loading && predictions.length === 0 && (
          <div className="space-y-2" aria-busy="true">
            {[1, 2].map((i) => (
              <div key={i} className="h-14 animate-pulse rounded-xl bg-slate-200 dark:bg-slate-800" />
            ))}
          </div>
        )}

        {error && <ErrorState message={error} onRetry={() => void loadMine()} />}

        {!loading && !error && predictions.length === 0 && (
          <EmptyState
            title="No predictions yet"
            description="Pick a bucket for the next over above to appear on the leaderboard."
          />
        )}

        {!error && predictions.length > 0 && (
          <ul className="space-y-2">
            {predictions.map((p) => (
              <li
                key={p.id}
                className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm dark:border-slate-800 dark:bg-slate-900"
              >
                <div>
                  <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                    Over {p.over}{' '}
                    <span className="font-normal text-slate-500 dark:text-slate-400">
                      · {formatMatchInnings(p.innings)}
                    </span>
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Picked <strong className="text-slate-800 dark:text-slate-200">{p.bucket}</strong>
                    {p.scored && p.actualRuns !== null && (
                      <>
                        {' '}· Actual <strong className="tabular-nums text-slate-800 dark:text-slate-200">{p.actualRuns} runs</strong>
                      </>
                    )}
                  </p>
                </div>

                {p.scored ? (
                  <span
                    className={`rounded-full px-3 py-1 text-xs font-extrabold tabular-nums ${
                      p.points === 10
                        ? 'bg-emerald-600 text-white'
                        : p.points === 3
                          ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200'
                          : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                    }`}
                  >
                    +{p.points ?? 0} pts
                  </span>
                ) : (
                  <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    Pending
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
