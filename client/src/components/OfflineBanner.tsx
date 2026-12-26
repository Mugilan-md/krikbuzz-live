import { useEffect, useState } from 'react';
import { formatSavedAtHhMm, getLastSnapshotTime } from '../lib/offlineSnapshot';

export function recordCachedScorecardTime(iso?: string): void {
  try {
    localStorage.setItem('krikbuzz_last_cached_at', iso ?? new Date().toISOString());
  } catch {}
}

export function OfflineBanner() {
  const [online, setOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [cachedLabel, setCachedLabel] = useState<string | null>(() =>
    formatSavedAtHhMm(getLastSnapshotTime())
  );

  useEffect(() => {
    const syncTime = () => {
      setCachedLabel(formatSavedAtHhMm(getLastSnapshotTime()));
    };
    const onOnline = () => setOnline(true);
    const onOffline = () => {
      syncTime();
      setOnline(false);
    };
    syncTime();
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  if (online) return null;

  return (
    <div
      role="alert"
      aria-live="assertive"
      className="border-b border-amber-300 bg-amber-100 px-3 py-2 text-center text-xs font-semibold text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100"
    >
      {cachedLabel
        ? `Offline, showing the last update at ${cachedLabel}`
        : 'Offline — no saved scorecard yet. Connect once to cache the live match.'}
    </div>
  );
}
