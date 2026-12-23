import { useState } from 'react';
import { ApiError, apiSimulate } from '../lib/api';

interface SimulatorPanelProps {
  matchId: string;
  initialRunning: boolean;
  onStatusChange?: (running: boolean) => void;
}

export function SimulatorPanel({ matchId, initialRunning, onStatusChange }: SimulatorPanelProps) {
  const [running, setRunning] = useState(initialRunning);
  const [busy, setBusy] = useState<'step' | 'start' | 'pause' | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const runAction = async (action: 'step' | 'start' | 'pause') => {
    setBusy(action);
    setFeedback(null);
    try {
      const res = await apiSimulate(matchId, action);
      setRunning(res.running);
      onStatusChange?.(res.running);
      setFeedback({
        kind: 'ok',
        text:
          action === 'step'
            ? `Delivered ball #${res.ball?.seq ?? ''}`
            : action === 'start'
              ? 'Simulator started'
              : 'Simulator paused',
      });
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: err instanceof ApiError ? err.message : 'Action failed',
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section
      aria-label="Admin simulator controls"
      className="rounded-2xl border border-emerald-200 bg-emerald-50/70 p-3.5 dark:border-emerald-900/70 dark:bg-emerald-950/30"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="rounded-md bg-emerald-700 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white dark:bg-emerald-600">
            Admin
          </span>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">Simulator</h2>
          <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
            {running ? 'Running' : 'Paused'}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void runAction('step')}
            className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-700 px-3.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-60 dark:bg-emerald-600 dark:hover:bg-emerald-500"
          >
            {busy === 'step' ? 'Stepping…' : 'Step +1'}
          </button>
          <button
            type="button"
            disabled={busy !== null || running}
            onClick={() => void runAction('start')}
            className="inline-flex min-h-[44px] items-center rounded-xl border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
          >
            Start
          </button>
          <button
            type="button"
            disabled={busy !== null || !running}
            onClick={() => void runAction('pause')}
            className="inline-flex min-h-[44px] items-center rounded-xl border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800"
          >
            Pause
          </button>
        </div>
      </div>

      {feedback && (
        <p
          role="status"
          className={`mt-2 text-xs font-medium ${
            feedback.kind === 'ok'
              ? 'text-emerald-800 dark:text-emerald-300'
              : 'text-rose-700 dark:text-rose-300'
          }`}
        >
          {feedback.text}
        </p>
      )}
    </section>
  );
}
