// Keeps PDF Scan working offline. Change VERSION with every release, so phones fetch the new files.

const VERSION = 'pdfscan-8'; // the same as APP_VERSION in js/config.js

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/config.js',
  'js/dropbox.js',
  'js/images.js',
  'js/levels.js',
  'js/ocr.js',
  'js/pdf.js',
  'js/store.js',
  'js/title.js',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'vendor/opencv.js',
];

self.addEventListener('install', (event) => {
  // Fresh from the website, not from the browser's own short-term cache, so no old file slips in.
  event.waitUntil(
    caches.open(VERSION)
      .then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// From the cache first. Files not in it (text recognition, about 8 MB) are kept once fetched.
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' || new URL(request.url).origin !== location.origin) return;
  event.respondWith(
    caches.open(VERSION).then(async (cache) => {
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok && response.type === 'basic') cache.put(request, response.clone());
      return response;
    }),
  );
});
