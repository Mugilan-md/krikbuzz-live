import { useEffect } from 'react';

interface CaughtUpToastProps {
  count: number;
  onDismiss: () => void;
}

export function CaughtUpToast({ count, onDismiss }: CaughtUpToastProps) {
  useEffect(() => {
    const t = window.setTimeout(onDismiss, 4500);
    return () => window.clearTimeout(t);
  }, [count, onDismiss]);

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 left-1/2 z-50 -translate-x-1/2 md:bottom-6 animate-ball-in"
    >
      <div className="flex items-center gap-3 rounded-full border border-emerald-300 bg-emerald-950/95 px-4 py-2 text-sm font-medium text-emerald-50 shadow-xl backdrop-blur dark:border-emerald-700">
        <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
        <span>
          Caught up <span className="tabular-nums font-bold">{count}</span>{' '}
          {count === 1 ? 'ball' : 'balls'}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss notification"
          className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded-full text-emerald-200 hover:bg-emerald-800/80 hover:text-white"
        >
          ×
        </button>
      </div>
    </div>
  );
}
