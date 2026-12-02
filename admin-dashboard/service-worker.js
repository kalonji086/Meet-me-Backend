const CACHE_NAME = 'acem-admin-shell-v1';
const APP_SHELL = [
  '/admin-portal/',
  '/admin-portal/manifest.webmanifest',
  '/admin-portal/icon-192.png',
  '/admin-portal/icon-512.png',
  '/admin-portal/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((cacheNames) => Promise.all(
        cacheNames
          .filter((cacheName) => cacheName.startsWith('acem-admin-shell-') && cacheName !== CACHE_NAME)
          .map((cacheName) => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const requestUrl = new URL(event.request.url);
  if (event.request.method !== 'GET' || requestUrl.origin !== self.location.origin || event.request.mode !== 'navigate') {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => response)
      .catch(async () => {
        const cachedShell = await caches.match('/admin-portal/');
        if (cachedShell) return cachedShell;
        throw new Error('The Acemia Admin app shell is not available offline.');
      })
  );
});
