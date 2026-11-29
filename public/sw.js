const CACHE_VERSION = 'tiq-v1';
const SHELL_CACHE = `${CACHE_VERSION}-shell`;
const DATA_CACHE = `${CACHE_VERSION}-data`;
const PHOTO_CACHE = `${CACHE_VERSION}-photos`;

const APP_SHELL = [
  '/',
  '/index.html',
  '/trip.html',
  '/add.html',
  '/share.html',
  '/story.html',
  '/login.html',
  '/css/style.css',
  '/js/app.js',
  '/js/dashboard.js',
  '/js/trip.js',
  '/js/trip-map.js',
  '/js/trip-story.js',
  '/js/add.js',
  '/js/share.js',
  '/js/story.js',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([SHELL_CACHE, DATA_CACHE, PHOTO_CACHE]);
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isPhotoRequest(pathname) {
  return pathname.startsWith('/api/stories/photos/') ||
    /^\/api\/shared\/[^/]+\/photos\//.test(pathname);
}

function isCacheableApiGet(pathname) {
  return pathname.startsWith('/api/trips') ||
    pathname.startsWith('/api/stories/trip/') ||
    pathname.startsWith('/api/shared/') ||
    pathname.startsWith('/api/destinations') ||
    pathname.startsWith('/api/travelers');
}

async function networkFirst(request, cacheName) {
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    const cached = await caches.match(request);
    if (cached) return cached;
    // For clean URLs like /trip?id=... fall back to /trip.html if cached
    if (request.mode === 'navigate') {
      const url = new URL(request.url);
      if (url.pathname === '/trip') {
        const tripPage = await caches.match('/trip.html');
        if (tripPage) return tripPage;
      }
      const indexPage = await caches.match('/index.html');
      if (indexPage) return indexPage;
    }
    throw err;
  }
}

async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response && response.ok) {
    const cache = await caches.open(cacheName);
    cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Only handle same-origin requests; let external CDNs, map tiles, and OAuth pass through directly
  if (url.origin !== self.location.origin) return;

  // Never intercept auth endpoints so Google OAuth and session checks stay authoritative
  if (url.pathname.startsWith('/api/auth/')) return;

  if (isPhotoRequest(url.pathname)) {
    event.respondWith(cacheFirst(request, PHOTO_CACHE));
    return;
  }

  if (isCacheableApiGet(url.pathname)) {
    event.respondWith(networkFirst(request, DATA_CACHE));
    return;
  }

  // HTML navigations and static assets: network-first so deployments take effect immediately
  if (request.mode === 'navigate' || !url.pathname.startsWith('/api/')) {
    event.respondWith(networkFirst(request, SHELL_CACHE));
  }
});
