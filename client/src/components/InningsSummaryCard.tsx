import type { InningsSummary } from '../lib/types';

interface InningsSummaryCardProps {
  summary: InningsSummary;
}

export function InningsSummaryCard({ summary }: InningsSummaryCardProps) {
  return (
    <section
      aria-label={`Innings ${summary.innings} summary`}
      className="rounded-2xl border border-emerald-200 bg-gradient-to-br from-emerald-50 to-white p-4 shadow-sm dark:border-emerald-900/70 dark:from-emerald-950/50 dark:to-slate-900 sm:p-5"
    >
      <div className="flex items-center gap-2">
        <span className="rounded-md bg-emerald-700 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white dark:bg-emerald-600">
          Innings Summary
        </span>
      </div>
      <h3 className="mt-2 text-base font-extrabold tracking-tight text-slate-900 dark:text-white">
        {summary.headline}
      </h3>
      <ul className="mt-2.5 space-y-1.5 text-sm text-slate-700 dark:text-slate-300">
        {summary.highlights.slice(0, 3).map((item, idx) => (
          <li key={idx} className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-600 dark:bg-emerald-400"
            />
            <span>{item}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
