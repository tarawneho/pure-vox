// Offline support: the app shell is cached, so Pure Vox opens without a connection.
// Bump VERSION whenever a file changes so phones pick up the new one.
const VERSION = 'purevox-13';
const FILES = [
  './', 'index.html', 'style.css', 'app.js', 'dsp.js', 'worker.js', 'recorder-worklet.js',
  'recording.js', 'analysis.js', 'settings.js', 'tune.js',
  'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];
// the browser cache where transformers.js 4.3.2 kept the old transcriber's speech model
// (its env.cacheKey default, read from dist/transformers.min.js); deleted on activate
const OLD_MODEL_CACHE = 'transformers-cache';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      // cache: 'reload' so a new version never stores stale copies from the phone's HTTP cache
      .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys
        .filter((k) => (k.startsWith('purevox-') && k !== VERSION) || k === OLD_MODEL_CACHE)
        .map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// network first (so updates arrive), cache when offline; 'no-cache' asks the server every
// time (GitHub Pages lets phones keep files 10 minutes), which is cheap when nothing changed.
// Only the app's own files: requests to any other site are left to the browser.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(VERSION).then((c) => c.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })),
  );
});
