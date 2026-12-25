import { useEffect, useState } from 'react';

const LAST_CACHED_KEY = 'krikbuzz_last_cached_at';

export function recordCachedScorecardTime(iso?: string): void {
  try {
    localStorage.setItem(LAST_CACHED_KEY, iso ?? new Date().toISOString());
  } catch {}
}

function formatHhMm(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function OfflineBanner() {
  const [online, setOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [cachedLabel, setCachedLabel] = useState<string | null>(null);

  useEffect(() => {
    const syncTime = () => {
      try {
        setCachedLabel(formatHhMm(localStorage.getItem(LAST_CACHED_KEY)));
      } catch {
        setCachedLabel(null);
      }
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
        ? `Offline, last updated ${cachedLabel}. Reconnecting automatically when online.`
        : 'Offline. Showing cached data when available.'}
    </div>
  );
}
