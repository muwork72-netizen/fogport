// 先連網路拿最新版，連不上才用快取，所以 app 圖示永遠點得開。遊戲資料（/api、/poll）不經過快取。
const CACHE = 'fogport-1', SHELL = ['/', '/qrcode.js', '/icon-192.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || !SHELL.includes(u.pathname)) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(CACHE).then(c => c.put(u.pathname, copy))); return r; }
    return caches.match(u.pathname).then(hit => hit || r);
  }, () => caches.match(u.pathname).then(hit => hit || Response.error())));
});
