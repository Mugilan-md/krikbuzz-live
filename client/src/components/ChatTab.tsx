import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ApiError, apiGetChatMessages, apiPostChatMessage } from '../lib/api';
import type { ChatMessage, PublicUser } from '../lib/types';
import { EmptyState, ErrorState } from './States';

interface ChatTabProps {
  matchId: string;
  user: PublicUser | null;
  liveMessages: ChatMessage[];
  reconnectSignal: number;
  onGoAuth: () => void;
}

const MAX_LEN = 280;

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function mergeById(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const map = new Map<string, ChatMessage>();
  for (const m of existing) map.set(m.id, m);
  for (const m of incoming) map.set(m.id, m);
  return [...map.values()].sort((a, b) => a.ts.localeCompare(b.ts));
}

export function ChatTab({
  matchId,
  user,
  liveMessages,
  reconnectSignal,
  onGoAuth,
}: ChatTabProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'warn' | 'err'; text: string } | null>(null);
  const [cooldownSec, setCooldownSec] = useState(0);

  const listRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);

  const loadMessages = useCallback(async () => {
    setError(null);
    try {
      const res = await apiGetChatMessages(matchId);
      setMessages((prev) => mergeById(prev, res.messages));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to load chat messages.');
    } finally {
      setLoading(false);
    }
  }, [matchId]);

  // Initial load + refetch after WebSocket reconnect (deduping by id)
  useEffect(() => {
    void loadMessages();
  }, [loadMessages, reconnectSignal]);

  // Merge incoming live WS chat messages
  useEffect(() => {
    if (liveMessages.length === 0) return;
    setMessages((prev) => mergeById(prev, liveMessages));
  }, [liveMessages]);

  // Auto-scroll chat container to newest message ONLY if user hasn't scrolled up
  useEffect(() => {
    const el = listRef.current;
    if (!el || !isNearBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  // Live countdown timer on HTTP 429
  useEffect(() => {
    if (cooldownSec <= 0) return;
    const t = window.setTimeout(() => setCooldownSec((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [cooldownSec]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distFromBottom < 80;
  };

  const handleSend = async () => {
    if (!user || sending || cooldownSec > 0) return;
    const trimmed = draft.trim();
    if (!trimmed) {
      setFeedback({ kind: 'err', text: 'Type a message first.' });
      return;
    }
    if (trimmed.length > MAX_LEN) {
      setFeedback({ kind: 'err', text: `Keep messages under ${MAX_LEN} characters.` });
      return;
    }

    setSending(true);
    setFeedback(null);
    try {
      const res = await apiPostChatMessage(matchId, trimmed);
      setMessages((prev) => mergeById(prev, [res.message]));
      setDraft('');
      isNearBottomRef.current = true;
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 429) {
          const secs = err.retryAfterSeconds ?? 5;
          setCooldownSec(secs);
          setFeedback(null);
        } else if (err.status === 422 || err.code === 'message_blocked') {
          setFeedback({
            kind: 'warn',
            text: 'Keep it respectful — your message was blocked by moderation.',
          });
        } else {
          setFeedback({ kind: 'err', text: err.message });
        }
      } else {
        setFeedback({ kind: 'err', text: 'Could not send message. Please retry.' });
      }
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  return (
    <section
      aria-label="Live fan chat"
      className="flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900"
    >
      {/* Message list */}
      <div
        ref={listRef}
        onScroll={handleScroll}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        className="h-[360px] space-y-2.5 overflow-y-auto p-3.5 sm:h-[420px] sm:p-4"
      >
        {loading && messages.length === 0 && (
          <div className="space-y-3" aria-busy="true">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-12 w-3/4 animate-pulse rounded-2xl bg-slate-200 dark:bg-slate-800"
              />
            ))}
          </div>
        )}

        {error && messages.length === 0 && (
          <ErrorState message={error} onRetry={() => void loadMessages()} />
        )}

        {!loading && !error && messages.length === 0 && (
          <EmptyState
            title="Be the first to say something"
            description="React to every ball, over, and wicket with fellow fans."
          />
        )}

        {messages.map((m) => {
          const isMe = user?.id === m.user.id;
          return (
            <div
              key={m.id}
              className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}
            >
              <div className="mb-0.5 flex items-center gap-1.5 px-1 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                <span className={isMe ? 'font-semibold text-emerald-700 dark:text-emerald-400' : ''}>
                  {isMe ? 'You' : m.user.name}
                </span>
                <span>{formatTime(m.ts)}</span>
              </div>
              <div
                className={`max-w-[85%] whitespace-pre-wrap break-words rounded-2xl px-3.5 py-2 text-sm leading-relaxed ${
                  isMe
                    ? 'rounded-tr-sm bg-emerald-700 text-white dark:bg-emerald-600'
                    : 'rounded-tl-sm bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100'
                }`}
              >
                {m.text}
              </div>
            </div>
          );
        })}
      </div>

      {/* Composer */}
      <div className="border-t border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/60">
        {!user ? (
          <div className="flex flex-wrap items-center justify-between gap-3 px-1 py-1">
            <p className="text-sm text-slate-600 dark:text-slate-400">
              Sign in to join the live chat.
            </p>
            <button
              type="button"
              onClick={onGoAuth}
              className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-700 px-4 text-sm font-semibold text-white hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500"
            >
              Sign in
            </button>
          </div>
        ) : (
          <div className="space-y-2">
            {cooldownSec > 0 && (
              <p
                role="alert"
                className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/50 dark:text-amber-200"
              >
                Slow down, try again in <span className="tabular-nums">{cooldownSec}</span> s
              </p>
            )}

            {feedback && (
              <p
                role="alert"
                className={`rounded-xl border px-3 py-2 text-xs font-semibold ${
                  feedback.kind === 'warn'
                    ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-200'
                    : 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/50 dark:text-amber-200'
                }`}
              >
                {feedback.text}
              </p>
            )}

            <div className="flex items-end gap-2">
              <div className="relative flex-1">
                <label htmlFor="chat-input" className="sr-only">
                  Chat message
                </label>
                <textarea
                  id="chat-input"
                  rows={2}
                  maxLength={MAX_LEN}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="Say something… (Enter to send, Shift+Enter for new line)"
                  className="w-full resize-none rounded-xl border border-slate-300 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                />
                <span
                  aria-live="off"
                  className={`pointer-events-none absolute bottom-2 right-2.5 text-[10px] font-semibold tabular-nums ${
                    draft.length >= MAX_LEN
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-slate-400 dark:text-slate-500'
                  }`}
                >
                  {draft.length}/{MAX_LEN}
                </span>
              </div>

              <button
                type="button"
                disabled={sending || cooldownSec > 0 || draft.trim().length === 0}
                onClick={() => void handleSend()}
                className="inline-flex min-h-[44px] shrink-0 items-center justify-center rounded-xl bg-emerald-700 px-4 text-sm font-semibold text-white shadow-sm hover:bg-emerald-800 disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-500"
              >
                {sending ? '…' : 'Send'}
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
