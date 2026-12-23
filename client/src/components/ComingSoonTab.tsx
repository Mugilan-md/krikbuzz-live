interface ComingSoonTabProps {
  title: string;
  description: string;
}

export function ComingSoonTab({ title, description }: ComingSoonTabProps) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-14 text-center dark:border-slate-700 dark:bg-slate-900/60">
      <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
        Coming soon
      </span>
      <h2 className="mt-3 text-lg font-bold text-slate-900 dark:text-white">{title}</h2>
      <p className="mt-1.5 max-w-sm text-sm text-slate-600 dark:text-slate-400">{description}</p>
    </div>
  );
}
