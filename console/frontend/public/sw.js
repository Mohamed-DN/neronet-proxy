/*
 * One job: when there is no connection, show a page that says so instead of the
 * browser's own error, which in an app opened from the home screen has no way back.
 *
 * Nothing else is stored. Pages, scripts and API answers always come from the
 * network: this console shows who is on a private network, and a copy of that on
 * the phone would outlive the session. The cache holds the offline page alone.
 */
// The build replaces `dev` with a hash of the offline page: a changed page changes this file, and only a
// changed file makes a phone install the worker again and fetch the page.
const CACHE = 'neronet-offline-dev';
const PAGE = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.add(new Request(PAGE, { cache: 'reload' })))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  // Opening a page is the only request it touches; everything else goes through as if it were not here.
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => caches.match(PAGE).then((page) => page || Response.error())));
});
