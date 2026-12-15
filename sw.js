// Service Worker for offline-ready DiffPDF Web.
const CACHE_NAME = 'diffpdf-web-v3';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.webmanifest',
  './js/app.js',
  './js/diff-core.js',
  './js/diff-worker.js',
  './js/parsers.js',
  './js/exporters.js',
  './js/viewer.js',
  './vendor/pdfjs/pdf.min.mjs',
  './vendor/pdfjs/pdf.worker.min.mjs',
];

const CACHEABLE_HOSTS = new Set([
  'cdnjs.cloudflare.com',
  'cdn.sheetjs.com',
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
]);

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
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Never cache analytics
  if (url.hostname.includes('googletagmanager.com') || url.hostname.includes('google-analytics.com')) {
    return;
  }

  const isSameOrigin = url.origin === self.location.origin;
  const isLibraryCdn = CACHEABLE_HOSTS.has(url.hostname);
  if (!isSameOrigin && !isLibraryCdn) return;

  // Stale-while-revalidate for app shell & CDN dependencies
  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req);
      const netPromise = fetch(req).then((res) => {
        if (res && (res.status === 200 || res.type === 'opaque')) {
          cache.put(req, res.clone());
        }
        return res;
      }).catch(() => cached);
      return cached || netPromise;
    })
  );
});
