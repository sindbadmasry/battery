/* Service worker — offline app shell (GitHub Pages, Firebase Hosting or any sub-path: all URLs are relative).
   - Pages and app code: network-first (so updates arrive), the kept copy without a connection.
   - Fonts, icons, images: cache-first.
   - Firebase (Auth / Firestore) & non-GET requests: never cached here;
     Firestore keeps its own offline copy in IndexedDB. */
const PREFIX = 'workshop-', CACHE_NAME = PREFIX + 'v1.0.0';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './css/odoo.css',
  './css/icons.css',
  './css/public.css',
  './js/firebase-config.js',
  './js/local-db.js',
  './js/util.js',
  './js/plans.js',
  './js/activity.js',
  './js/pricing.js',
  './js/look.js',
  './js/server.js',
  './js/core.js',
  './js/account.js',
  './js/engine.js',
  './js/domain.js',
  './js/ext.js',
  './js/wallet-calc.js',
  './js/wallets.js',
  './js/coa.js',
  './js/accounting.js',
  './js/reports.js',
  './js/features.js',
  './js/modules.js',
  './js/workshop.js',
  './js/registry.js',
  './js/main.js',
  './vendor/alpine.min.js',
  './vendor/firebase/firebase-app-compat.js',
  './vendor/firebase/firebase-auth-compat.js',
  './vendor/firebase/firebase-firestore-compat.js',
  './vendor/html5-qrcode.min.js',
  './vendor/qrcode.js',
  './track.html',
  './catalog.html',
  './display.html',
  './vendor/fontawesome/css/all.min.css',
  './vendor/fontawesome/webfonts/fa-solid-900.woff2',
  './vendor/fontawesome/webfonts/fa-regular-400.woff2',
  './vendor/fontawesome/webfonts/fa-brands-400.woff2',
  './vendor/fonts/cairo-arabic-400-normal.woff2',
  './vendor/fonts/cairo-arabic-600-normal.woff2',
  './vendor/fonts/cairo-arabic-700-normal.woff2',
  './vendor/fonts/cairo-latin-400-normal.woff2',
  './vendor/fonts/cairo-latin-600-normal.woff2',
  './vendor/fonts/cairo-latin-700-normal.woff2'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      // only this app's older copies: another app on the same address keeps its own
      .then(names => Promise.all(names.filter(n => n.startsWith(PREFIX) && n !== CACHE_NAME).map(n => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

const own = () => caches.open(CACHE_NAME);
const keep = (key, res) => { if (res.ok) { const copy = res.clone(); own().then(c => c.put(key, copy)).catch(() => { }); } return res; };
const saved = (key, opts) => own().then(c => c.match(key, opts));
/** From the site, and kept for offline work. The kept copy is used when there is no connection or the site cannot serve the file (a fault, or over its daily limit). */
const fresh = (key, req, opts) => fetch(req, opts).then(res => (res.status < 400 ? keep(key, res) : saved(key).then(r => r || res)), () => saved(key));
/** The copy for offline work may have been cleared (by the browser, or by another app on the same address): build it again. */
const ensureShell = () => saved('./js/main.js', { ignoreSearch: true }).then(hit => hit || own().then(c => c.addAll(APP_SHELL))).catch(() => { });

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Firebase and other origins: straight to network

  if (req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('/index.html')) {
    // each page keeps its own copy (the public tracking / catalog / display pages are not the app)
    const page = url.pathname.split('/').pop();
    const key = !page || page === 'index.html' ? './index.html' : './' + page;
    event.respondWith(fresh(key, req).then(r => r || saved('./index.html')));
    event.waitUntil(ensureShell());
    return;
  }

  // App code (js/css): network first (revalidated, so a new release is picked up at once), cache when offline.
  if (/\.(js|css)$/.test(url.pathname)) {
    // one copy of each file whatever its ?v=, so offline work never gets an older one
    event.respondWith(fresh(url.origin + url.pathname, req, { cache: 'no-cache' }));
    return;
  }

  // Fonts, icons, images: cache first.
  event.respondWith(
    saved(req, { ignoreSearch: true }).then(cached => cached || fetch(req).then(res => keep(req, res)))
  );
});
