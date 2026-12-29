const CACHE_NAME = "piachat-v2";

self.addEventListener("install", event => {
    self.skipWaiting();
});

self.addEventListener("activate", event => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", event => {
    if (event.request.method !== "GET") return;

    event.respondWith(fetch(event.request));
});

self.addEventListener("notificationclick", event => {
    event.notification.close();

    const targetUrl = new URL(
        event.notification.data?.url || "/chat.html",
        self.location.origin
    ).href;

    event.waitUntil(
        self.clients.matchAll({ type: "window", includeUncontrolled: true })
            .then(clientList => {
                for (const client of clientList) {
                    if (client.url.startsWith(self.location.origin) && "focus" in client) {
                        return client.focus();
                    }
                }
                return self.clients.openWindow(targetUrl);
            })
    );
});