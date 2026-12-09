// Offline support: the app shell is cached, so Pure Vox opens without a connection.
// Bump VERSION whenever a file changes so phones pick up the new one.
const VERSION = 'purevox-2';
const FILES = [
  './', 'index.html', 'style.css', 'app.js', 'dsp.js', 'worker.js', 'recorder-worklet.js',
  'transcript.js', 'transcribe-worker.js',
  'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// network first (so updates arrive), cache when offline
// Only the app's own files: the speech model and its library are cached by the browser
// (transformers.js keeps them itself), so they are not stored twice.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request)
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
