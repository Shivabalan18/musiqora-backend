const CACHE_NAME = 'musiqora-v102-release';
const SLOW_MS = 2500;
const CORE_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/rooms.css',
  '/motion.css',
  '/ui.css',
  '/glass.css',
  '/royal.css',
  '/royal/clouds.webp',
  '/royal/plate.webp',
  '/royal/iron.webp',
  '/royal/frame.webp',
  '/royal/knob.webp',
  '/royal/cinzel.woff2',
  '/figtree.woff2',
  '/motion.js',
  '/royal.js',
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

  if (e.request.method !== 'GET') return;

  const fromNetwork = fetch(e.request).then((response) => {
    if (response && response.status === 200) {
      const clone = response.clone();
      e.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone)).catch(() => { }));
    }
    return response;
  });

  // Network first, so updates show up straight away. The server can take half a minute to
  // wake up though, so after SLOW_MS the saved copy is used and the network refreshes it.
  // Scripts and styles carry ?v= in their address, so a saved page only gets its own files.
  const fromCache = () => caches.match(e.request).then((hit) =>
    hit || (e.request.mode === 'navigate' ? caches.match('/') : undefined));

  if (url.origin !== self.location.origin || e.request.headers.has('range')) {
    e.respondWith(fromNetwork.catch(() => fromCache().then((hit) => hit || Response.error())));
    return;
  }

  const slow = new Promise((resolve) => setTimeout(resolve, SLOW_MS)).then(fromCache);
  e.respondWith(
    Promise.race([
      fromNetwork.catch(() => fromCache().then((hit) => hit || Response.error())),
      slow.then((hit) => hit || fromNetwork.catch(() => Response.error()))
    ])
  );
  e.waitUntil(fromNetwork.catch(() => { }));
});
