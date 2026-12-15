// Service Worker for offline-ready DiffPDF Web.
const CACHE_NAME = 'diffpdf-web-v4';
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
    // 只刪自己的舊版：cormort.github.io 上的其他專案共用同一網域的快取空間
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('diffpdf-web-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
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
  // 介紹影片不攔截也不快取：檔案大，且要保留 Range 才能拖曳
  if (isSameOrigin && url.pathname.includes('/videos/')) return;

  // Own files change with every deploy: network first (revalidating past the HTTP cache) so a new version
  // shows on the first load, with the cached copy only as the offline fallback.
  // ponytail: no timeout, so a stalled (not failed) connection waits for the browser's own timeout.
  if (isSameOrigin) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const res = await fetch(req.url, { cache: 'no-cache' });
          if (res.ok) cache.put(req, res.clone());
          return res;
        } catch {
          return (await cache.match(req)) ?? Response.error();
        }
      })
    );
    return;
  }

  // CDN files are pinned to a version, so the cached copy is always right: stale-while-revalidate.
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
