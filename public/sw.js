/* This worker exists so Android offers to install the app; it deliberately
   caches nothing. ChipClip is live-synced from the server, and a stale shell
   handed back from a cache would be worse than a slow one. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
