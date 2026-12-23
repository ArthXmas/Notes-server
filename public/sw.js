'use strict';
// Keeps the app itself on the phone so it opens with no connection.
// The server fills in VERSION with a hash of the app files, so a new server image
// installs a fresh copy automatically. API calls (/api/...) are never cached.
const VERSION = '__VERSION__';
const CACHE = 'notes-shell-' + VERSION;
const SHELL = [
  '/',
  '/app.js',
  '/styles.css',
  '/skins.js',
  '/skins.css',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];
// The skins' fonts never change, so they have a cache of their own that updates leave alone.
const FONT_CACHE = 'notes-fonts';
const FONTS = [
  'archivo', 'barlow-semi-condensed-400', 'barlow-semi-condensed-500', 'barlow-semi-condensed-600', 'barlow-semi-condensed-700',
  'figtree', 'gabarito', 'handjet', 'instrument-sans', 'newsreader', 'newsreader-italic', 'onest', 'outfit', 'shantell-sans',
].map((f) => `/fonts/${f}.woff2`);

// Fetch any font this phone doesn't have yet, so every skin works offline. A font that can't be
// fetched now never stops an update: it is fetched and kept the first time a skin uses it.
async function cacheFonts() {
  const c = await caches.open(FONT_CACHE);
  await Promise.all(FONTS.map(async (u) => { if (!(await c.match(u))) await c.add(u).catch(() => {}); }));
}
async function font(req) {
  const hit = await caches.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) { const c = await caches.open(FONT_CACHE); await c.put(req, res.clone()); }
  return res;
}

self.addEventListener('install', (event) => {
  event.waitUntil(cacheFonts().catch(() => {}));
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('notes-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    // The app is one page: always answer with the cached shell, so it opens instantly and offline.
    event.respondWith(caches.match('/').then((hit) => hit || fetch(req)));
    return;
  }
  if (url.pathname.startsWith('/fonts/')) { event.respondWith(font(req)); return; }
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
});

// Reminders sent by the server when a note is due.
self.addEventListener('push', (event) => {
  let msg = {};
  try { msg = event.data ? event.data.json() : {}; } catch { msg = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(msg.title || 'Notes', {
    body: msg.body || '',
    tag: msg.tag,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: msg.url || '/#lists' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/#lists';
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if ('focus' in w) { await w.focus(); if ('navigate' in w) await w.navigate(url).catch(() => {}); return; }
    }
    await self.clients.openWindow(url);
  })());
});
