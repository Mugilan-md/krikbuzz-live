import type { ConnectionState } from '../hooks/useMatchSocket';

interface ConnectionBadgeProps {
  state: ConnectionState;
}

const CONFIG: Record<
  ConnectionState,
  { label: string; badgeClass: string; dotClass: string; ping?: boolean }
> = {
  live: {
    label: 'Live',
    badgeClass:
      'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/70 dark:text-emerald-300 dark:border-emerald-800',
    dotClass: 'bg-emerald-500',
    ping: true,
  },
  reconnecting: {
    label: 'Reconnecting',
    badgeClass:
      'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/70 dark:text-amber-300 dark:border-amber-800',
    dotClass: 'bg-amber-500',
    ping: true,
  },
  offline: {
    label: 'Offline',
    badgeClass:
      'bg-rose-50 text-rose-800 border-rose-200 dark:bg-rose-950/70 dark:text-rose-300 dark:border-rose-800',
    dotClass: 'bg-rose-500',
    ping: false,
  },
};

export function ConnectionBadge({ state }: ConnectionBadgeProps) {
  const c = CONFIG[state];
  return (
    <span
      role="status"
      aria-live="polite"
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold leading-none whitespace-nowrap ${c.badgeClass}`}
    >
      <span className="relative flex h-2 w-2" aria-hidden="true">
        {c.ping && (
          <span
            className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 ${c.dotClass}`}
          />
        )}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${c.dotClass}`} />
      </span>
      <span>{c.label}</span>
    </span>
  );
}
