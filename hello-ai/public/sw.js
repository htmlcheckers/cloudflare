// Installability only: the worker never caches, so every request goes to the network and
// deployments are never served stale. The empty fetch listener satisfies the install criteria.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
