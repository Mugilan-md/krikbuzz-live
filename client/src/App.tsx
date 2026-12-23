import { useEffect, useState } from 'react';
import { AppHeader } from './components/AppHeader';
import type { ConnectionState } from './hooks/useMatchSocket';
import { apiGetMe } from './lib/api';
import { clearStoredToken, getStoredToken } from './lib/auth';
import { useTheme } from './lib/theme';
import type { PublicUser } from './lib/types';
import { AuthView } from './views/AuthView';
import { MatchCentreView } from './views/MatchCentreView';
import { MatchListView } from './views/MatchListView';

type Route =
  | { view: 'list' }
  | { view: 'auth' }
  | { view: 'match'; matchId: string };

export function App() {
  const { theme, toggleTheme } = useTheme();
  const [route, setRoute] = useState<Route>({ view: 'list' });
  const [user, setUser] = useState<PublicUser | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState | undefined>(undefined);

  // Restore session if a stored bearer token exists
  useEffect(() => {
    const token = getStoredToken();
    if (!token) return;
    let cancelled = false;
    apiGetMe(token)
      .then((res) => {
        if (!cancelled) setUser(res.user);
      })
      .catch(() => {
        if (!cancelled) {
          clearStoredToken();
          setUser(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleLogout = () => {
    clearStoredToken();
    setUser(null);
  };

  const handleGoHome = () => {
    setConnectionState(undefined);
    setRoute({ view: 'list' });
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-emerald-700 focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-white"
      >
        Skip to content
      </a>

      <AppHeader
        user={user}
        theme={theme}
        onToggleTheme={toggleTheme}
        onGoHome={handleGoHome}
        onGoAuth={() => setRoute({ view: 'auth' })}
        onLogout={handleLogout}
        connectionState={route.view === 'match' ? connectionState : undefined}
        showBackToMatches={route.view === 'match'}
      />

      <main id="main-content" className="mx-auto max-w-5xl px-3 sm:px-5">
        {route.view === 'list' && (
          <MatchListView
            onSelectMatch={(matchId) => setRoute({ view: 'match', matchId })}
          />
        )}

        {route.view === 'auth' && (
          <AuthView
            onSuccess={(loggedInUser) => {
              setUser(loggedInUser);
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
      </main>
    </div>
  );
}
