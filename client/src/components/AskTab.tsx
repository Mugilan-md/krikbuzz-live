import { useState, type KeyboardEvent } from 'react';
import { ApiError, apiAskMatch } from '../lib/api';
import type { AskResponse, PublicUser } from '../lib/types';

interface AskTabProps {
  matchId: string;
  user: PublicUser | null;
  onGoAuth: () => void;
}

interface AskHistoryItem {
  id: number;
  question: string;
  response: AskResponse;
}

const SUGGESTED_QUESTIONS = [
  'Who is the top scorer?',
  'Who took the most wickets?',
  'How many sixes?',
  "What's the run rate?",
  'Last over summary',
];

const MAX_LEN = 300;

export function AskTab({ matchId, user, onGoAuth }: AskTabProps) {
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<{ text: string; lastQuestion: string } | null>(null);
  const [history, setHistory] = useState<AskHistoryItem[]>([]);

  const submitQuestion = async (raw: string) => {
    const q = raw.trim();
    if (!user || loading || q.length === 0 || q.length > MAX_LEN) return;

    setLoading(true);
    setError(null);
    try {
      const res = await apiAskMatch(matchId, q);
      setHistory((prev) => [{ id: Date.now(), question: q, response: res }, ...prev]);
      setQuestion('');
    } catch (err) {
      setError({
        text: err instanceof ApiError ? err.message : 'Unable to answer right now. Please retry.',
        lastQuestion: q,
      });
    } finally {
      setLoading(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void submitQuestion(question);
    }
  };

  if (!user) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:p-8">
        <span className="inline-flex rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
          Grounded Match Q&amp;A
        </span>
        <h2 className="mt-3 text-lg font-bold text-slate-900 dark:text-white">
          Sign in to Ask the Match
        </h2>
        <p className="mx-auto mt-1 max-w-sm text-sm text-slate-600 dark:text-slate-400">
          Every answer is computed directly from stored ball-by-ball SQL data — zero guesswork, zero invented stats.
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
    <div className="space-y-4">
      <section
        aria-label="Ask the match"
        className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 sm:p-5"
      >
        <div className="flex flex-wrap gap-2">
          {SUGGESTED_QUESTIONS.map((chip) => (
            <button
              key={chip}
              type="button"
              disabled={loading}
              onClick={() => void submitQuestion(chip)}
              className="inline-flex min-h-[38px] items-center rounded-full border border-slate-200 bg-slate-50 px-3.5 text-xs font-semibold text-slate-700 hover:border-emerald-400 hover:bg-emerald-50 hover:text-emerald-800 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300 dark:hover:border-emerald-600 dark:hover:bg-emerald-950/40 dark:hover:text-emerald-300"
            >
              {chip}
            </button>
          ))}
        </div>

        <div className="mt-4 flex items-center gap-2">
          <div className="relative flex-1">
            <label htmlFor="ask-input" className="sr-only">
              Ask a question about this match
            </label>
            <input
              id="ask-input"
              type="text"
              maxLength={MAX_LEN}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Ask about runs, wickets, overs, boundaries…"
              className="h-11 w-full rounded-xl border border-slate-300 bg-white pl-3.5 pr-14 text-sm text-slate-900 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[10px] font-semibold tabular-nums text-slate-400 dark:text-slate-500">
              {question.length}/{MAX_LEN}
            </span>
          </div>

          <button
            type="button"
            disabled={loading || question.trim().length === 0}
            onClick={() => void submitQuestion(question)}
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-xl bg-emerald-700 px-5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-800 disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-500"
          >
            {loading ? 'Asking…' : 'Ask'}
          </button>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-200"
          >
            <span>{error.text}</span>
            <button
              type="button"
              onClick={() => void submitQuestion(error.lastQuestion)}
              className="inline-flex min-h-[36px] items-center rounded-lg bg-rose-700 px-3 text-xs font-semibold text-white hover:bg-rose-800"
            >
              Retry
            </button>
          </div>
        )}
      </section>

      {loading && (
        <div
          aria-busy="true"
          className="h-24 animate-pulse rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900"
        />
      )}

      {history.length > 0 && (
        <div className="space-y-3" aria-live="polite">
          {history.map((item) => {
            const isRefusal = item.response.source === 'refusal';
            return (
              <article
                key={item.id}
                className={`rounded-2xl border p-4 shadow-sm ${
                  isRefusal
                    ? 'border-amber-200 bg-amber-50/70 dark:border-amber-900/70 dark:bg-amber-950/30'
                    : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                }`}
              >
                <p className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {item.question}
                </p>
                <p className="mt-1.5 whitespace-pre-line text-sm leading-relaxed text-slate-900 dark:text-slate-100">
                  {item.response.answer}
                </p>
                {!isRefusal && (
                  <p className="mt-2 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Scope: {item.response.scope ?? 'stored data'} · {(item.response.ballCount ?? 0).toLocaleString()} balls
                  </p>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
