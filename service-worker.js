// build-web.mjs replaces __BUILD_HASH__ with a hash of the built app shell.
const CACHE_NAME = "daylight-shell-__BUILD_HASH__";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./task-merge.js",
  "./calendar-ics.js",
  "./analytics.js",
  "./backup.js",
  "./assistant.js",
  "./assistant-worker.js",
  "./auth.js",
  "./azure-sync.js",
  "./native-google-auth.js",
  "./google-calendar-config.js",
  "./GOOGLE_CALENDAR_SETUP.md",
  "./manifest.webmanifest",
  "./icon-180.png",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-180.svg",
  "./icon-192.svg",
  "./icon-512.svg",
  "./nav-pal.png",
  "./nav-pal-notes.png",
  "./nav-home.svg",
  "./nav-planner.svg",
  "./nav-all-tasks.svg"
];

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let payload;
    try {
      payload = event.data?.json();
    } catch (error) {
      console.error("Invalid reminder payload.", error);
    }
    const body = typeof payload?.body === "string" && payload.body.length <= 120
      ? payload.body : "You have a reminder.";
    const tag = typeof payload?.taskId === "string" ? `ados-${payload.taskId}` : "ados-reminder";
    await self.registration.showNotification("ADOS reminder", {
      body,
      icon: "./icon-192.png",
      tag,
      data: { url: new URL("./", self.location.origin).href }
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = new URL("./", self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
    const existing = clients.find((client) => client.url === targetUrl);
    if (existing) return existing.focus();
    return self.clients.openWindow(targetUrl);
  }));
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((cacheNames) => Promise.all(
        cacheNames
          .filter((cacheName) => cacheName.startsWith("daylight-shell-") && cacheName !== CACHE_NAME)
          .map((cacheName) => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== self.location.origin) return;

  if (new URL(event.request.url).pathname.endsWith("/google-calendar-config.js")) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (!response.ok) return response;
        return caches.open(CACHE_NAME)
          .then((cache) => cache.put(event.request, response.clone()))
          .then(() => response)
          .catch((error) => {
            console.error("Could not update the cached Google Calendar config.", error);
            return response;
          });
      }).catch((error) => caches.match(event.request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;
        throw error;
      }))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).then((response) => {
        if (response.ok) {
          return caches.open(CACHE_NAME)
            .then((cache) => cache.put(event.request, response.clone()))
            .then(() => response);
        }
        return response;
      }).catch((error) => {
        if (event.request.mode === "navigate") return caches.match("./index.html");
        throw error;
      });
    })
  );
});
