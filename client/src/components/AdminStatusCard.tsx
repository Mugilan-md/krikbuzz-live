import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiGetAdminStatus, type AdminStatusResponse } from '../lib/api';

function formatUptime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function AdminStatusCard() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<AdminStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiGetAdminStatus();
      setData(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load admin status.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open && !data && !loading) {
      void load();
    }
  }, [open, data, loading, load]);

  return (
    <section
      aria-label="Admin system status"
      className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-sm dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg text-left text-sm font-semibold text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 dark:text-slate-100"
        >
          <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white dark:bg-slate-700">
            Status
          </span>
          <span>System &amp; AI status</span>
          <span aria-hidden="true" className="text-xs text-slate-500 dark:text-slate-400">
            {open ? '▲' : '▼'}
          </span>
        </button>

        {open && (
          <button
            type="button"
            disabled={loading}
            onClick={() => void load()}
            className="inline-flex min-h-[44px] items-center rounded-xl border border-slate-300 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        )}
      </div>

      {open && (
        <div className="mt-3 space-y-3 border-t border-slate-200 pt-3 text-xs dark:border-slate-800">
          {error && (
            <div role="alert" className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void load()}
                className="min-h-[44px] shrink-0 rounded-lg px-2.5 font-semibold underline"
              >
                Retry
              </button>
            </div>
          )}

          {loading && !data && (
            <p className="text-slate-500 dark:text-slate-400">Loading status…</p>
          )}

          {data && (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="rounded-xl bg-slate-50 p-2.5 dark:bg-slate-800/60">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Uptime</p>
                  <p className="font-bold tabular-nums">{formatUptime(data.uptimeSeconds)}</p>
                </div>
                <div className="rounded-xl bg-slate-50 p-2.5 dark:bg-slate-800/60">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Heap / RSS</p>
                  <p className="font-bold tabular-nums">
                    {data.memory.heapUsedMB} / {data.memory.rssMB} MB
                  </p>
                </div>
                <div className="rounded-xl bg-slate-50 p-2.5 dark:bg-slate-800/60">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">WS clients</p>
                  <p className="font-bold tabular-nums">{data.wsClients}</p>
                </div>
                <div className="rounded-xl bg-slate-50 p-2.5 dark:bg-slate-800/60">
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">Balls / Chat</p>
                  <p className="font-bold tabular-nums">
                    {data.demo.ballsRetained} / {data.demo.chatRows}
                  </p>
                </div>
              </div>

              <p className="text-[11px] text-slate-600 dark:text-slate-400">
                Oldest seq: <span className="font-semibold tabular-nums">{data.demo.oldestSeq ?? '—'}</span> · Retention:{' '}
                <span className="tabular-nums">{data.retention.ballRetention}</span> balls,{' '}
                <span className="tabular-nums">{data.retention.chatRetention}</span> chat,{' '}
                <span className="tabular-nums">{data.retention.summaryRetention}</span> summaries.
              </p>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-[11px]">
                  <caption className="sr-only">AI provider usage today</caption>
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 dark:border-slate-800 dark:text-slate-400">
                      <th className="py-1.5 pr-2 font-semibold">Model</th>
                      <th className="py-1.5 pr-2 font-semibold">Today</th>
                      <th className="py-1.5 pr-2 font-semibold">Commentary</th>
                      <th className="py-1.5 font-semibold">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.ai.providers.map((p) => (
                      <tr key={p.id} className="border-b border-slate-100 dark:border-slate-800/60">
                        <td className="py-1.5 pr-2 font-medium">{p.id}</td>
                        <td className="py-1.5 pr-2 tabular-nums">
                          {p.rpdUsed}/{p.rpdLimit}
                        </td>
                        <td className="py-1.5 pr-2 tabular-nums">
                          {p.commentaryUsedToday}/{p.rpdCommentaryCap}
                        </td>
                        <td className="py-1.5 text-slate-600 dark:text-slate-400">
                          {p.disabledUntil
                            ? `Disabled (${p.disabledReason ?? 'auth'})`
                            : p.selfTestResult
                              ? `Self-test: ${p.selfTestResult}`
                              : p.lastError
                                ? `Last error: ${p.lastError}`
                                : 'Healthy'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
