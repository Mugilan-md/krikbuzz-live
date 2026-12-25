import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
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

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const READ_ALOUD_KEY = 'krikbuzz_ask_read_aloud';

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

  // Voice Ask state (hidden gracefully when unsupported)
  const [speechSupported] = useState(() => Boolean(getSpeechRecognitionCtor()));
  const [ttsSupported] = useState(
    () => typeof window !== 'undefined' && 'speechSynthesis' in window
  );
  const [listening, setListening] = useState(false);
  const [voiceStatus, setVoiceStatus] = useState('');
  const [readAloud, setReadAloud] = useState<boolean>(() => {
    try {
      return localStorage.getItem(READ_ALOUD_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const cancelledVoiceRef = useRef(false);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.abort();
      } catch {}
    };
  }, []);

  const toggleReadAloud = () => {
    setReadAloud((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(READ_ALOUD_KEY, String(next));
      } catch {}
      if (!next && ttsSupported) {
        try {
          window.speechSynthesis.cancel();
        } catch {}
      }
      return next;
    });
  };

  const speakAnswer = (text: string) => {
    if (!readAloud || !ttsSupported) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'en-IN';
      window.speechSynthesis.speak(utter);
    } catch {}
  };

  const submitQuestion = async (raw: string) => {
    const q = raw.trim();
    if (!user || loading || q.length === 0 || q.length > MAX_LEN) return;

    setLoading(true);
    setError(null);
    try {
      const res = await apiAskMatch(matchId, q);
      setHistory((prev) => [{ id: Date.now(), question: q, response: res }, ...prev]);
      setQuestion('');
      speakAnswer(res.answer);
    } catch (err) {
      setError({
        text: err instanceof ApiError ? err.message : 'Unable to answer right now. Please retry.',
        lastQuestion: q,
      });
    } finally {
      setLoading(false);
    }
  };

  const stopVoice = (cancel = false) => {
    cancelledVoiceRef.current = cancel;
    try {
      if (cancel) recognitionRef.current?.abort();
      else recognitionRef.current?.stop();
    } catch {}
    setListening(false);
    if (cancel) setVoiceStatus('Voice input cancelled.');
  };

  const startVoice = () => {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      setVoiceStatus('Voice input is not supported in this browser.');
      return;
    }
    if (listening) {
      stopVoice(false);
      return;
    }

    cancelledVoiceRef.current = false;
    setVoiceStatus('Listening… speak your question.');
    const rec = new Ctor();
    rec.lang = 'en-IN';
    rec.interimResults = true;
    rec.continuous = false;

    let finalTranscript = '';

    rec.onresult = (ev) => {
      let interim = '';
      for (let i = 0; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        if (!res) continue;
        const text = res[0]?.transcript ?? '';
        if (res.isFinal) finalTranscript += text;
        else interim += text;
      }
      const combined = (finalTranscript || interim).trim().slice(0, MAX_LEN);
      setQuestion(combined);
      if (finalTranscript && !cancelledVoiceRef.current) {
        setVoiceStatus('Question captured. Asking…');
        setListening(false);
        void submitQuestion(finalTranscript);
      }
    };

    rec.onerror = (ev) => {
      if (ev.error === 'language-not-supported' && rec.lang === 'en-IN') {
        rec.lang = 'en-US';
        try {
          rec.start();
          return;
        } catch {}
      }
      setListening(false);
      if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
        setVoiceStatus('Microphone permission denied. Please allow access or type your question.');
      } else if (ev.error === 'no-speech') {
        setVoiceStatus('No speech detected. Please try again.');
      } else {
        setVoiceStatus('Voice input error. Please try typing your question.');
      }
    };

    rec.onend = () => {
      setListening(false);
    };

    recognitionRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      setListening(false);
      setVoiceStatus('Could not start microphone.');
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
        <div className="flex flex-wrap items-center justify-between gap-2">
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

          {ttsSupported && (
            <button
              type="button"
              aria-pressed={readAloud}
              onClick={toggleReadAloud}
              className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-full border px-3 text-xs font-semibold ${
                readAloud
                  ? 'border-emerald-600 bg-emerald-50 text-emerald-800 dark:border-emerald-500 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'border-slate-200 bg-white text-slate-600 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-300'
              }`}
            >
              <span>Read answer aloud: {readAloud ? 'On' : 'Off'}</span>
            </button>
          )}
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

          {speechSupported && (
            <button
              type="button"
              onClick={startVoice}
              aria-label={listening ? 'Stop voice input' : 'Ask with voice'}
              aria-pressed={listening}
              className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border transition-colors ${
                listening
                  ? 'border-rose-600 bg-rose-600 text-white'
                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200'
              }`}
            >
              <svg aria-hidden="true" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 10v2a7 7 0 01-14 0v-2M12 19v4M8 23h8" />
              </svg>
            </button>
          )}

          {listening && (
            <button
              type="button"
              onClick={() => stopVoice(true)}
              aria-label="Cancel voice input"
              className="inline-flex min-h-[44px] shrink-0 items-center rounded-xl border border-slate-300 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-200"
            >
              Cancel
            </button>
          )}

          <button
            type="button"
            disabled={loading || question.trim().length === 0}
            onClick={() => void submitQuestion(question)}
            className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-xl bg-emerald-700 px-5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-800 disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-500"
          >
            {loading ? 'Asking…' : 'Ask'}
          </button>
        </div>

        <p role="status" aria-live="polite" className="mt-2 min-h-[1rem] text-xs font-medium text-slate-600 dark:text-slate-400">
          {voiceStatus}
        </p>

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
