// Offline support: the app shell is cached, so Pure Vox opens without a connection.
// Bump VERSION whenever a file changes so phones pick up the new one.
const VERSION = 'purevox-6';
const FILES = [
  './', 'index.html', 'style.css', 'app.js', 'dsp.js', 'worker.js', 'recorder-worklet.js',
  'transcript.js', 'transcribe-worker.js',
  'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];
// the speech library (transcript.js TRANSFORMERS_URL: keep the two in step). Its version is
// pinned, so the cached copy never goes stale. Not stored in the repo: GitHub's secret scanner
// mistakes its long minified names for a key.
const LIBRARY = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION)
      // cache: 'reload' so a new version never stores stale copies from the phone's HTTP cache
      .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))).then(() => c.addAll([LIBRARY]).catch(() => {}))) // the app installs even if the CDN is down
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('purevox-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// network first (so updates arrive), cache when offline; 'no-cache' asks the server every
// time (GitHub Pages lets phones keep files 10 minutes), which is cheap when nothing changed.
// Otherwise only the app's own files: the speech model and the WASM runtime are cached by
// transformers.js itself, so they are not stored twice.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  if (event.request.url === LIBRARY) { // cache first: the pinned file never changes
    event.respondWith(caches.match(event.request).then((hit) => hit || fetch(event.request).then((response) => {
      if (response.ok) { const copy = response.clone(); caches.open(VERSION).then((c) => c.put(event.request, copy)); }
      return response;
    })));
    return;
  }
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
