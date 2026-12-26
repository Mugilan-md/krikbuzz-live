const SHELL_CACHE = 'krikbuzz-shell-v2';
const API_CACHE = 'krikbuzz-api-v2';
const PRECACHE_URLS = ['/', '/index.html', '/manifest.webmanifest', '/icon-192.svg', '/icon-512.svg'];
const PREWARM_API_URLS = ['/api/matches', '/api/matches/demo/state'];
const MAX_BALLS_CACHE_ENTRIES = 3;

const CACHEABLE_API_RE = /^\/api\/matches(?:\/[^/]+\/(?:state|scorecard|summary|balls))?$/;
const IS_DEV =
  self.location.hostname === 'localhost' || self.location.hostname === '127.0.0.1';

function debugLog(...args) {
  if (IS_DEV) {
    console.debug('[krikbuzz-sw]', ...args);
  }
}

async function cacheWithTimestamp(cache, req, res) {
  const body = await res.clone().arrayBuffer();
  const headers = new Headers(res.headers);
  headers.set('X-Cached-At', new Date().toISOString());
  const copy = new Response(body, { status: res.status, statusText: res.statusText, headers });
  await cache.put(req, copy);
  debugLog('cache put', req.url || req);
}

async function pruneBallsCache(cache) {
  const keys = await cache.keys();
  const ballKeys = keys.filter((k) => {
    try {
      return new URL(k.url).pathname.endsWith('/balls');
    } catch {
      return false;
    }
  });
  while (ballKeys.length > MAX_BALLS_CACHE_ENTRIES) {
    const oldest = ballKeys.shift();
    if (oldest) await cache.delete(oldest);
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== API_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
      .then(async () => {
        // Pre-warm public match list and demo state right after activation
        const apiCache = await caches.open(API_CACHE);
        await Promise.all(
          PREWARM_API_URLS.map(async (u) => {
            try {
              const res = await fetch(u);
              if (res.ok) await cacheWithTimestamp(apiCache, u, res);
            } catch {}
          })
        );
      })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/ws')) return;
  if (url.pathname.startsWith('/api/auth')) return;
  if (req.headers.has('authorization')) return;

  // Network-first with cached fallback for public match list / state / scorecard / summary / balls
  if (CACHEABLE_API_RE.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(API_CACHE);
        try {
          const res = await fetch(req);
          if (res.ok) {
            await cacheWithTimestamp(cache, req, res);
            if (url.pathname.endsWith('/balls')) {
              await pruneBallsCache(cache);
            }
          }
          return res;
        } catch {
          const cached = await cache.match(req);
          if (cached) {
            debugLog('cache hit (offline)', url.pathname);
            return cached;
          }
          return new Response(
            JSON.stringify({ error: 'offline', message: 'Offline and no cached data available.' }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          );
        }
      })()
    );
    return;
  }

  // Never cache other API routes
  if (url.pathname.startsWith('/api/')) return;

  // Cache-first for Vite hashed assets
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) {
          debugLog('asset hit', url.pathname);
          return cached;
        }
        return fetch(req).then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put(req, clone)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  // Network-first for index.html / navigations
  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(SHELL_CACHE).then((c) => c.put('/index.html', clone)).catch(() => {});
          }
          return res;
        })
        .catch(async () => (await caches.match('/index.html')) || Response.error())
    );
  }
});

// Wicket Push Notifications
self.addEventListener('push', (event) => {
  if (!event.data) return;
  let data = { title: 'Krikbuzz Live', body: 'Wicket!', url: '/' };
  try {
    data = { ...data, ...event.data.json() };
  } catch {
    data.body = event.data.text();
  }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icon-192.svg',
      badge: '/icon-192.svg',
      tag: 'krikbuzz-wicket',
      data: { url: data.url || '/' },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if ('focus' in client) {
          client.navigate?.(targetUrl);
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
