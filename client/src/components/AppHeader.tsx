import type { ConnectionState } from '../hooks/useMatchSocket';
import type { PublicUser } from '../lib/types';
import type { ThemeMode } from '../lib/theme';
import { ConnectionBadge } from './ConnectionBadge';

interface AppHeaderProps {
  user: PublicUser | null;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onGoHome: () => void;
  onGoAuth: () => void;
  onLogout: () => void;
  connectionState?: ConnectionState;
  showBackToMatches?: boolean;
}

export function AppHeader({
  user,
  theme,
  onToggleTheme,
  onGoHome,
  onGoAuth,
  onLogout,
  connectionState,
  showBackToMatches = false,
}: AppHeaderProps) {
  return (
    <header className="sticky top-0 z-40 border-b border-slate-200/80 bg-white/90 backdrop-blur dark:border-slate-800/80 dark:bg-slate-950/90">
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between gap-2 px-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onGoHome}
            className="inline-flex min-h-[44px] items-center gap-2 rounded-lg px-1.5 text-left hover:opacity-90"
            aria-label={showBackToMatches ? 'Back to matches list' : 'Krikbuzz Live home'}
          >
            <span
              aria-hidden="true"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-600 to-emerald-800 text-white shadow-sm"
            >
              <svg className="h-4.5 w-4.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.2}>
                <circle cx="12" cy="12" r="8" />
                <path strokeLinecap="round" d="M8.5 7.5c2 2.5 2 6.5 0 9M15.5 7.5c-2 2.5-2 6.5 0 9" />
              </svg>
            </span>
            <span className="truncate text-base font-extrabold tracking-tight text-slate-900 dark:text-white">
              Krikbuzz <span className="text-emerald-700 dark:text-emerald-400">Live</span>
            </span>
          </button>

          {connectionState && (
            <div className="hidden sm:block">
              <ConnectionBadge state={connectionState} />
            </div>
          )}
        </div>

        <nav aria-label="Primary actions" className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="inline-flex h-11 w-11 items-center justify-center rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-slate-900"
          >
            {theme === 'dark' ? (
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <circle cx="12" cy="12" r="4" />
                <path strokeLinecap="round" d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41m11.32-11.32l1.41-1.41" />
              </svg>
            ) : (
              <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"
                />
              </svg>
            )}
          </button>

          {user ? (
            <div className="flex items-center gap-1.5">
              <div className="hidden text-right sm:block">
                <p className="max-w-[140px] truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                  {user.name}
                </p>
                <p className="text-[11px] uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  {user.role}
                </p>
              </div>
              <button
                type="button"
                onClick={onLogout}
                className="inline-flex min-h-[44px] items-center rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-slate-900"
              >
                Log out
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={onGoAuth}
              className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-700 px-3.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500"
            >
              Sign in
            </button>
          )}
        </nav>
      </div>
    </header>
  );
}
