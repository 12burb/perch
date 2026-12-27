/**
 * Perch's service worker (task 2.3). It exists for one thing so far: a push message arriving while
 * nobody is looking at the tab, which is what makes a mention reach a phone.
 *
 * It caches nothing. Offline is not promised yet, and a stale shell would be worse than a slow one.
 */

self.addEventListener("install", () => {
  // The newest worker takes over immediately: an old one would show the old notification.
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data ? event.data.json() : {};
  } catch {
    message = { title: "Perch", body: event.data ? event.data.text() : "" };
  }
  const title = typeof message.title === "string" && message.title ? message.title : "Perch";
  const body = typeof message.body === "string" ? message.body : "";
  const url = typeof message.url === "string" && message.url ? message.url : "/";
  const tag = typeof message.tag === "string" && message.tag ? message.tag : "perch";

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const seen = clients.filter((client) => client.visibilityState === "visible");
      await self.registration.showNotification(title, {
        body,
        tag,
        data: { url },
        // Somebody is talking to you: it may make a sound and stay on screen.
        renotify: seen.length === 0,
        silent: seen.length > 0,
      });
      if (seen.length === 0) return;
      // Perch is on screen, and says it in place. The browser still wants a notification for every
      // push (one that sees none may stop delivering them), so there was one, and it goes at once.
      for (const shown of await self.registration.getNotifications({ tag })) shown.close();
      for (const client of seen) client.postMessage({ type: "push", title, body, url, tag });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clients) {
        if ("focus" in client) {
          await client.focus();
          if ("navigate" in client) await client.navigate(url);
          return;
        }
      }
      await self.clients.openWindow(url);
    })(),
  );
});
