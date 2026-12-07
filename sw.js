// Service worker : l'app s'ouvre tout de suite, même avec un réseau faible ou absent.
// Chaque mise en ligne change VERSION : la nouvelle version est préchargée en entier, puis remplace l'ancienne
// d'un bloc (jamais un mélange d'anciens et de nouveaux fichiers).
const VERSION = '26380cddb63d';
const CACHE = `pointage-${VERSION}`;
const SHELL = [
  './', './index.html', './styles.css', './app.js', './logic.js', './store.js', './calendar.js', './sheet.js',
  './export-pdf.js', './travel.js', './cloud.js', './sync.js', './vendor/jspdf.umd.min.js', './manifest.json', './icon.svg',
  './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  // Si un seul fichier manque, l'installation échoue et l'ancienne version reste en place.
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('pointage-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

// Cache d'abord pour les fichiers de l'app ; réseau seulement pour ce qui n'est pas encore en cache.
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true })
      || (req.mode === 'navigate' ? await cache.match('./index.html') : undefined);
    if (hit) return hit;
    try {
      const fresh = await fetch(req);
      if (fresh.ok) event.waitUntil(cache.put(req, fresh.clone()));
      return fresh;
    } catch {
      return (await cache.match('./index.html')) || Response.error();
    }
  })());
});
