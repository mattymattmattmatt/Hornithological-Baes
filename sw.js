/* Hornithological Baes — app-shell service worker
 * Handles offline support + install. Push notifications are handled
 * separately by firebase-messaging-sw.js (registered from the page).
 *
 * Bump CACHE_VERSION whenever you ship changes so clients refresh.
 */
const CACHE_VERSION = "hb-v3";
const APP_SHELL = [
  "./",
  "./index.html",
  "./species-au.json",
  "./logo.webp",
  "./favicon.ico",
  "./badges/small/rarity-very-common.webp",
  "./badges/small/rarity-common.webp",
  "./badges/small/rarity-uncommon.webp",
  "./badges/small/rarity-rare.webp",
  "./badges/small/rarity-super-rare.webp",
  "./icons/icon-192.png"
];

// The app can't start without Firebase, so it's kept too, or there'd be nothing
// to see with no signal. These addresses have the version in them and never
// change, so they get their own cache that outlives CACHE_VERSION. Keep in step
// with the imports in index.html.
const LIB_CACHE = "hb-libs-v1";
const FIREBASE = "https://www.gstatic.com/firebasejs/13.4.0/";
const LIBS = ["firebase-app.js", "firebase-firestore.js", "firebase-storage.js", "firebase-messaging.js"].map((f) => FIREBASE + f);
const isLib = (url) => url.href.startsWith(FIREBASE)
  || url.origin === "https://fonts.googleapis.com"
  || url.origin === "https://fonts.gstatic.com"
  || (url.origin === "https://cdn.jsdelivr.net" && url.pathname.startsWith("/npm/@google/model-viewer@4.0.0/"));

self.addEventListener("install", (event) => {
  event.waitUntil(
    // Best-effort: don't fail the whole install if one asset 404s.
    Promise.all([[CACHE_VERSION, APP_SHELL], [LIB_CACHE, LIBS]].map(([name, urls]) =>
      caches.open(name).then((cache) => Promise.allSettled(urls.map((url) => cache.add(url))))
    )).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      // Only this app's caches: other sites on the same github.io address share the list.
      Promise.all(keys.filter((k) => k.startsWith("hb-") && k !== CACHE_VERSION && k !== LIB_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Allow the page to trigger an immediate update.
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (isLib(url)) {
    event.respondWith(
      caches.open(LIB_CACHE).then((cache) => cache.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) cache.put(req, res.clone());
        return res;
      })))
    );
    return;
  }
  // Otherwise only manage our own origin. Let database and photo requests pass through.
  if (url.origin !== self.location.origin) return;

  // HTML navigations: network-first so content updates are seen immediately,
  // falling back to the saved copy when offline, or when the signal is too weak to
  // answer within a few seconds. Only cache good responses so a 404 or error page
  // never becomes the offline copy of the app.
  if (req.mode === "navigate") {
    const saved = () => caches.match("./index.html").then((r) => r || caches.match("./"));
    const fresh = fetch(req).then((res) => {
      if (!res.ok) return res;
      const copy = res.clone();
      return caches.open(CACHE_VERSION).then((cache) => cache.put("./index.html", copy)).catch(() => {}).then(() => res);
    });
    event.waitUntil(fresh.catch(() => {}));
    const slow = new Promise((resolve) => setTimeout(resolve, 4000)).then(saved).then((r) => r || fresh);
    event.respondWith(Promise.race([fresh, slow]).catch(() => saved().then((r) => r || Response.error())));
    return;
  }

  // Species list, bird-call list and silhouette list: network-first too, so
  // edits reach installed apps without needing a CACHE_VERSION bump. (The call
  // clips and silhouettes themselves fall through to cache-first below.)
  if (url.pathname.endsWith("/species-au.json") || url.pathname.endsWith("/sounds/sounds.json")
      || url.pathname.endsWith("/silhouettes/silhouettes.json")) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  // Static same-origin assets: cache-first, then network (and cache the result).
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.status === 200 && res.type === "basic") {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
        }
        return res;
      });
    })
  );
});

// Tapping a lite alert that was shown through this registration (used when
// full push isn't available). This worker controls the page, so it can message
// the open window or open a fresh one at the deep link.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = data.url || "./";
  const appRoot = new URL("./", self.location.href).href;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.startsWith(appRoot) && "focus" in client) {
          if (data.photoId) client.postMessage({ type: "hb-open-photo", photoId: data.photoId });
          else if (data.open) client.postMessage({ type: "hb-open-feature", what: data.open });
          return client.focus();
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
    })
  );
});
