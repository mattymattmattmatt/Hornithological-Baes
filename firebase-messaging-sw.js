/* Hornithological Baes — Firebase Cloud Messaging service worker.
 * Receives push messages when the app is in the background or fully closed,
 * and renders the "new birb" / "someone rated your birb" notifications.
 * Registered from index.html at a dedicated narrow scope so it never collides
 * with the app-shell sw.js.
 */
importScripts("https://www.gstatic.com/firebasejs/13.4.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/13.4.0/firebase-messaging-compat.js");

firebase.initializeApp({
  apiKey: "AIzaSyDkmpTvNw1IOCxS1NFr9_fqkZY73N0f1P8",
  authDomain: "hornithological-baes.firebaseapp.com",
  projectId: "hornithological-baes",
  storageBucket: "hornithological-baes.firebasestorage.app",
  messagingSenderId: "909306883752",
  appId: "1:909306883752:web:daf920bede5aa6fadf1c9d",
  measurementId: "G-T9VSSKQS0Q"
});

const messaging = firebase.messaging();

// The Cloud Function sends DATA-only messages so we fully control display here
// (and can share a per-photo tag with the in-page notifications to de-dupe).
messaging.onBackgroundMessage((payload) => {
  const d = payload.data || {};
  const title = d.title || "New birb! 🦜";
  // Returned so the browser keeps this worker awake until the alert is showing.
  // Otherwise it can be shut down first, and the alert is lost.
  return self.registration.showNotification(title, {
    body: d.body || "A new sighting was just added.",
    icon: d.icon || "icons/icon-192.png",
    badge: "icons/icon-192.png",
    image: d.image || undefined,
    tag: d.tag || "new-birb",
    renotify: false,
    data: { url: d.url || "./?source=push", photoId: d.photoId || "", open: d.open || "" }
  });
});

// Tap → bring the app forward and jump to the photo. This worker's scope is
// narrow, so it never *controls* the app window (client.navigate() would fail);
// instead we message the open window, or open a fresh one at the deep link.
// Only match windows of this app: every GitHub Pages site on the account
// shares one origin.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = data.url || "./";
  const appRoot = new URL("./", self.location.href).href;
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      for (const client of list) {
        if (client.url.startsWith(appRoot) && "focus" in client) {
          if (data.photoId) client.postMessage({ type: "hb-open-photo", photoId: data.photoId });
          else if (data.open) client.postMessage({ type: "hb-open-feature", what: data.open });
          return client.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});
