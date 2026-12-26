import { useEffect, useState } from 'react';
import { AppHeader } from './components/AppHeader';
import { ErrorBoundary } from './components/ErrorBoundary';
import { OfflineBanner } from './components/OfflineBanner';
import { PwaUpdateToast } from './components/PwaUpdateToast';
import type { ConnectionState } from './hooks/useMatchSocket';
import { ApiError, apiGetMe } from './lib/api';
import { clearStoredToken, getStoredToken } from './lib/auth';
import { useTheme } from './lib/theme';
import type { PublicUser } from './lib/types';
import { AuthView } from './views/AuthView';
import { MatchCentreView } from './views/MatchCentreView';
import { MatchListView } from './views/MatchListView';

type Route =
  | { view: 'list' }
  | { view: 'auth' }
  | { view: 'match'; matchId: string }
  | { view: 'not_found' };

function getInitialRoute(): Route {
  if (typeof window === 'undefined') return { view: 'list' };
  const p = window.location.pathname;
  if (p === '/' || p === '' || p === '/index.html') return { view: 'list' };
  return { view: 'not_found' };
}

export function App() {
  const { theme, toggleTheme } = useTheme();
  const [route, setRoute] = useState<Route>(getInitialRoute);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState | undefined>(undefined);

  // Unique document title per view
  useEffect(() => {
    if (route.view === 'list') document.title = 'Matches — Krikbuzz Live';
    else if (route.view === 'auth') document.title = 'Sign in — Krikbuzz Live';
    else if (route.view === 'match') document.title = `Match Centre (${route.matchId}) — Krikbuzz Live`;
    else document.title = 'Page Not Found — Krikbuzz Live';
  }, [route]);

  // Automatic logout on expired/rejected bearer token (HTTP 401)
  useEffect(() => {
    const onUnauthorized = () => {
      clearStoredToken();
      setUser(null);
      setAuthNotice('Your session expired. Please sign in again.');
      setRoute({ view: 'auth' });
    };
    window.addEventListener('krikbuzz:unauthorized', onUnauthorized);
    return () => window.removeEventListener('krikbuzz:unauthorized', onUnauthorized);
  }, []);

  // Restore session and refresh role/name if a stored bearer token exists
  useEffect(() => {
    const token = getStoredToken();
    if (!token) return;
    let cancelled = false;
    apiGetMe(token)
      .then((res) => {
        if (!cancelled) setUser(res.user);
      })
      .catch((err) => {
        if (cancelled) return;
        // On 401 (expired/rejected token), clear it and send user to sign-in.
        // Leave the token intact on transient offline/503 errors.
        if (err instanceof ApiError && err.status === 401) {
          clearStoredToken();
          setUser(null);
          setAuthNotice('Your session expired. Please sign in again.');
          setRoute({ view: 'auth' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogout = () => {
    clearStoredToken();
    setUser(null);
    setAuthNotice(null);
  };

  const handleGoHome = () => {
    setConnectionState(undefined);
    setAuthNotice(null);
    if (typeof window !== 'undefined' && window.location.pathname !== '/') {
      window.history.replaceState(null, '', '/');
    }
    setRoute({ view: 'list' });
  };

  return (
    <ErrorBoundary>
      <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-emerald-700 focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
        >
          Skip to content
        </a>

        <OfflineBanner />

        <AppHeader
          user={user}
          theme={theme}
          onToggleTheme={toggleTheme}
          onGoHome={handleGoHome}
          onGoAuth={() => {
            setAuthNotice(null);
            setRoute({ view: 'auth' });
          }}
          onLogout={handleLogout}
          connectionState={route.view === 'match' ? connectionState : undefined}
          showBackToMatches={route.view === 'match'}
        />

        <main id="main-content" className="mx-auto max-w-5xl px-3 sm:px-5">
          {authNotice && (
            <div
              role="alert"
              className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-sm font-medium text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
            >
              <span>{authNotice}</span>
              <button
                type="button"
                onClick={() => setAuthNotice(null)}
                aria-label="Dismiss message"
                className="min-h-[44px] px-2 text-xs font-semibold underline"
              >
                Dismiss
              </button>
            </div>
          )}

          {route.view === 'list' && (
            <MatchListView
              onSelectMatch={(matchId) => setRoute({ view: 'match', matchId })}
            />
          )}

          {route.view === 'auth' && (
            <AuthView
              onSuccess={(loggedInUser) => {
                setUser(loggedInUser);
                setAuthNotice(null);
                setRoute({ view: 'list' });
              }}
              onCancel={handleGoHome}
            />
          )}

          {route.view === 'match' && (
            <MatchCentreView
              matchId={route.matchId}
              user={user}
              onConnectionStateChange={setConnectionState}
              onBack={handleGoHome}
              onGoAuth={() => setRoute({ view: 'auth' })}
            />
          )}

          {route.view === 'not_found' && (
            <section className="mx-auto my-12 max-w-md space-y-4 rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
              <h1 className="text-2xl font-extrabold">404 — Page not found</h1>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                We couldn&apos;t find that page. Head back to the live match list.
              </p>
              <button
                type="button"
                onClick={handleGoHome}
                className="inline-flex min-h-[44px] items-center rounded-xl bg-emerald-700 px-5 text-sm font-semibold text-white hover:bg-emerald-800 dark:bg-emerald-600 dark:hover:bg-emerald-500"
              >
                Go to matches
              </button>
            </section>
          )}
        </main>
        <PwaUpdateToast />
      </div>
    </ErrorBoundary>
  );
}
