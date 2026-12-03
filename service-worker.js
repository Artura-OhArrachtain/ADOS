import { firebaseConfig } from "./firebase-options.js";
import { getApps, initializeApp } from "firebase/app";
import { getMessaging, onBackgroundMessage } from "firebase/messaging/sw";

const CACHE_NAME = "daylight-shell-v22";
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./auth.js",
  "./firebase-config.js",
  "./firebase-options.js",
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
  "./nav-home.png",
  "./nav-planner.png",
  "./nav-all-tasks.png",
  "./nav-home.svg",
  "./nav-planner.svg",
  "./nav-all-tasks.svg"
];

try {
  const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
  const messaging = getMessaging(app);

  onBackgroundMessage(messaging, (payload) => {
    const title = payload.notification?.title || "ADOS reminder";
    const body = payload.notification?.body || "You have a reminder.";
    const requestedUrl = payload.data?.url;
    const fallbackUrl = new URL("./", self.location.origin).href;
    let url = fallbackUrl;

    if (typeof requestedUrl === "string") {
      try {
        const parsedUrl = new URL(requestedUrl, self.location.origin);
        if (parsedUrl.origin === self.location.origin) url = parsedUrl.href;
      } catch (error) {
        console.error("Ignoring an invalid URL in a push notification.", error);
      }
    }

    return self.registration.showNotification(title, {
      body,
      icon: "./icon-192.png",
      data: { url }
    });
  });
} catch (error) {
  console.error("Firebase Messaging isn’t available in this browser.", error);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || new URL("./", self.location.origin).href;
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
