// A new name drops what older versions cached (activate deletes every other cache).
const CACHE_NAME = "trouteai-pwa-v4";
const APP_SHELL = [
  "/",
  "/offline",
  "/manifest.webmanifest",
  "/icon-512.png",
  "/apple-touch-icon.png",
];
// Never handled by the service worker: the API and its client aliases (they carry keys and live
// answers), and the sign-in pages (an OAuth callback URL carries a one-time code). Lower case;
// matched against the lower-cased path, as the server matches routes without regard to case.
const EXCLUDED_PATH_PREFIXES = [
  "/api/",
  "/a2a",
  "/dashboard/endpoint",
  "/v1",
  "/v1beta",
  "/models",
  "/chat",
  "/responses",
  "/codex",
  "/anthropic",
  "/openai",
  "/metrics",
  "/debug",
  "/healthz",
  "/callback",
  "/login",
  "/auth",
  "/connect",
  "/forgot-password",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      )
      // Deleting every other cache name drops older generations: a release that must drop what
      // this one cached raises the version in CACHE_NAME. Files under /_next/static/ carry their
      // build in the path, so a new build never reads an old one's file from here.
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }

  const requestUrl = new URL(event.request.url);
  const isSameOrigin = requestUrl.origin === self.location.origin;
  const lowerPath = requestUrl.pathname.toLowerCase();
  const isExcludedPath = EXCLUDED_PATH_PREFIXES.some((prefix) => lowerPath.startsWith(prefix));
  const isNextAsset = requestUrl.pathname.startsWith("/_next/");
  const destination = event.request.destination;
  const isStaticAsset = ["style", "script", "image", "font"].includes(destination);
  const isNavigateRequest = event.request.mode === "navigate";

  // Never cache API/dashboard traffic with potentially auth-sensitive content.
  // Only pages and static assets are handled here: anything else (RSC and prefetch fetches such
  // as /dashboard?_rsc=...) goes to the browser untouched, so an aborted or failed request never
  // becomes a rejected respondWith.
  if (!isSameOrigin || isExcludedPath || (!isNavigateRequest && !isStaticAsset)) {
    return;
  }

  event.respondWith(
    (async () => {
      if (isNavigateRequest) {
        try {
          const networkResponse = await fetch(event.request);
          if (networkResponse && networkResponse.status === 200) {
            const responseClone = networkResponse.clone();
            void caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(event.request, responseClone))
              .catch(() => {});
          }
          return networkResponse;
        } catch {
          return (await navigationFallback(event.request)) || Response.error();
        }
      }

      if (isNextAsset) {
        try {
          const networkResponse = await fetch(event.request);
          if (networkResponse && networkResponse.status === 200) {
            const responseClone = networkResponse.clone();
            void caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(event.request, responseClone))
              .catch(() => {});
          }
          return networkResponse;
        } catch {
          return (await caches.match(event.request)) || Response.error();
        }
      }

      const cachedResponse = await caches.match(event.request);
      if (cachedResponse) {
        return cachedResponse;
      }

      try {
        const networkResponse = await fetch(event.request);
        if (networkResponse && networkResponse.status === 200) {
          const responseClone = networkResponse.clone();
          void caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(event.request, responseClone))
            .catch(() => {});
        }
        return networkResponse;
      } catch {
        return (await caches.match(event.request)) || Response.error();
      }
    })().catch(() => Response.error())
  );
});

async function navigationFallback(request) {
  return (await caches.match(request)) || (await caches.match("/")) || (await caches.match("/offline"));
}

// ── Push Notifications ───────────────────────────────────────────────────────

self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "TRouteAI", body: event.data?.text() || "New notification" };
  }

  const title = data.title || "TRouteAI";
  const options = {
    body: data.body || "",
    icon: data.icon || "/icon-512.png",
    badge: data.badge || "/icon-192.png",
    tag: data.tag || "trouteai-default",
    data: {
      url: data.url || "/dashboard",
      timestamp: Date.now(),
    },
    vibrate: [200, 100, 200],
    requireInteraction: true,
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// ── Notification Click ───────────────────────────────────────────────────────

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const urlToOpen = event.notification.data?.url || "/dashboard";

  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url.includes(self.location.origin) && "focus" in client) {
          client.focus();
          if ("navigate" in client) {
            client.navigate(urlToOpen);
          }
          return;
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(urlToOpen);
      }
    })
  );
});
