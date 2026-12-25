import { useEffect, useState } from 'react';

interface WicketAlertsToggleProps {
  matchId: string;
}

type PushUiState = 'hidden' | 'unsupported' | 'idle' | 'enabled' | 'denied' | 'error';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export function WicketAlertsToggle({ matchId }: WicketAlertsToggleProps) {
  const [state, setState] = useState<PushUiState>('hidden');
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const supported =
      typeof window !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window;

    let cancelled = false;
    fetch('/api/push/public-key')
      .then((r) => (r.ok ? r.json() : { enabled: false, publicKey: null }))
      .then(async (data: { enabled?: boolean; publicKey?: string | null }) => {
        if (cancelled) return;
        if (!data.enabled || !data.publicKey) {
          setState('hidden');
          return;
        }
        setPublicKey(data.publicKey);
        if (!supported) {
          setState('unsupported');
          return;
        }
        if (Notification.permission === 'denied') {
          setState('denied');
          return;
        }
        try {
          const reg = await navigator.serviceWorker.ready;
          const existing = await reg.pushManager.getSubscription();
          if (!cancelled) setState(existing ? 'enabled' : 'idle');
        } catch {
          if (!cancelled) setState('idle');
        }
      })
      .catch(() => {
        if (!cancelled) setState('hidden');
      });

    return () => {
      cancelled = true;
    };
  }, []);

  if (state === 'hidden') return null;

  const handleToggle = async () => {
    if (!publicKey || busy) return;
    setBusy(true);
    try {
      const reg = await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();

      if (state === 'enabled' && existing) {
        await fetch('/api/push/subscribe', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ endpoint: existing.endpoint }),
        });
        await existing.unsubscribe();
        setState('idle');
        return;
      }

      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setState('denied');
        return;
      }

      const sub =
        existing ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        }));

      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ matchId, subscription: sub.toJSON() }),
      });
      if (!res.ok) throw new Error('subscribe_failed');
      setState('enabled');
    } catch {
      setState('error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200 bg-white px-3.5 py-2.5 text-xs shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div>
        <p className="font-semibold text-slate-900 dark:text-slate-100">Wicket alerts</p>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          {state === 'unsupported'
            ? 'Push alerts are not supported in this browser.'
            : state === 'denied'
              ? 'Notification permission denied in browser settings.'
              : state === 'enabled'
                ? 'Enabled for 6 hours (max 1 alert / min).'
                : state === 'error'
                  ? 'Could not update alerts. Tap to retry.'
                  : 'Get a browser notification whenever a wicket falls.'}
        </p>
      </div>

      {state !== 'unsupported' && state !== 'denied' && (
        <button
          type="button"
          disabled={busy}
          aria-pressed={state === 'enabled'}
          onClick={() => void handleToggle()}
          className={`inline-flex min-h-[44px] items-center rounded-xl px-3.5 text-xs font-semibold transition-colors disabled:opacity-60 ${
            state === 'enabled'
              ? 'bg-emerald-700 text-white hover:bg-emerald-800 dark:bg-emerald-600'
              : 'border border-slate-300 bg-slate-50 text-slate-800 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100'
          }`}
        >
          {busy ? 'Saving…' : state === 'enabled' ? 'On' : 'Enable'}
        </button>
      )}
    </div>
  );
}
