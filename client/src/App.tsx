export function App() {
  return (
    <main className="min-h-screen flex items-center justify-center p-6">
      <div className="max-w-md w-full rounded-2xl border border-emerald-500/30 bg-slate-900 p-6 text-center shadow-lg">
        <p className="text-xs font-semibold uppercase tracking-widest text-emerald-400">
          Krikbuzz Live
        </p>
        <h1 className="mt-2 text-2xl font-bold tracking-tight">
          Phase 1 Foundation Ready
        </h1>
        <p className="mt-2 text-sm text-slate-400">
          API, Postgres migrations, auth, scoreboard engine, and live ball simulator are online.
          Full Match Centre UI arrives in Phase 3.
        </p>
      </div>
    </main>
  );
}
