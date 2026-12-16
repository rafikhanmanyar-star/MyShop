// Retire the older marketing site worker on this origin. Leave other caches intact.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await caches.delete('obo-store-v5');
    await self.registration.unregister();
  })());
});
