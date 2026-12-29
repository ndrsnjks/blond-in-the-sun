// Blond in the Sun — service worker: offline app shell + installability.
//
// Strategy: NETWORK-FIRST for same-origin GETs. Online everything is always
// fresh, so HTML/CSS/JS can never come from different deploys (the version-skew
// bug that once broke the header). Offline, the last seen copy is served.
// Cross-origin requests (map tiles, CDNs, APIs) are left to the browser, and
// the app's venue cache ('map-data-v1') is managed by app.js, not here.

const SHELL_CACHE = 'shell-v1';
const SHELL = [
  '/', '/index.html', '/styles.css', '/app.js', '/time.js', '/geo.js', '/util.js',
  '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(cache =>
      // individual adds: one missing file must not fail the whole install
      Promise.all(SHELL.map(url => cache.add(url).catch(() => undefined)))
    )
  );
  // Deliberately no skipWaiting(): a new worker takes over only once old tabs
  // are closed, so a page and its worker always belong to the same deploy.
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(
      keys
        .filter(key => key.startsWith('shell-') && key !== SHELL_CACHE)
        .map(key => caches.delete(key))
    ))
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // tiles, CDNs, APIs: browser default

  event.respondWith(
    fetch(req).then(res => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(SHELL_CACHE).then(cache => cache.put(req, copy));
      }
      return res;
    }).catch(() =>
      caches.match(req).then(hit => {
        if (hit) return hit;
        if (req.mode === 'navigate') return caches.match('/index.html');
        return Response.error();
      })
    )
  );
});
