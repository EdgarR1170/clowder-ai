/* Clowder Pocket static shell. Shell documents/scripts are NetworkFirst so a
 * new build can never be trapped behind an old CacheFirst entry. */
const CACHE = 'clowder-pocket-v2';
const SHELL = ['./index.html', './pocket.css', './pocket.js', './manifest.webmanifest', './icon.svg'];
const NETWORK_FIRST = new Set(['./index.html', './pocket.js', './pocket.css']);

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put(request, response.clone());
    return response;
  } catch {
    return (await cache.match(request)) || (await cache.match('./index.html')) || Response.error();
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  const path = `./${url.pathname.split('/').pop() || 'index.html'}`;
  event.respondWith(NETWORK_FIRST.has(path) ? networkFirst(event.request) : cacheFirst(event.request));
});
