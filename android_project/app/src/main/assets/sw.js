const CACHE_NAME = 'musiqora-v88-release';
const CORE_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/rooms.css',
  '/motion.css',
  '/ui.css',
  '/motion.js',
  '/rooms.js',
  '/errorReporter.js',
  '/recommendationEngine.js',
  '/wrapped.js',
  '/home.js',
  '/blockedContentManager.js',
  '/qrcode.min.js',
  '/app.js',
  '/manifest.json',
  '/icon.svg',
  '/icon-192.png',
  '/icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((k) => {
          if (k !== CACHE_NAME) return caches.delete(k);
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);

  // Always pass through streaming, resolving, and live API endpoints to network
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/download') || url.pathname.endsWith('.apk')) {
    return;
  }

  // Network-First strategy for UI & assets (prevents stale HTML/JS mismatch; falls back to cache offline)
  e.respondWith(
    fetch(e.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && e.request.method === 'GET') {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
        }
        return networkResponse;
      })
      .catch(() => caches.match(e.request))
  );
});
