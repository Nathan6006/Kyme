/* kyme's service worker: shows push notifications and, when one is tapped,
   opens (or focuses) the app on the view it's about. It caches nothing. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "kyme", {
    body: d.body || "",
    tag: d.tag || "kyme",
    renotify: true,
    icon: "/kyme-any-192.png",
    data: { url: d.url || "/" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  /* The timer notification's "Stop and mark" button opens the app with run=stop. */
  const path = e.action === "stop" ? "/?view=score&run=stop" : (e.notification.data && e.notification.data.url) || "/";
  const url = new URL(path, self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin !== self.location.origin) continue;
      await w.focus();
      w.postMessage({ kyme: "open", url });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
