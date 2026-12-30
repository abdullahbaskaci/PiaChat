const CACHE_NAME = "piachat-v3";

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

self.addEventListener("push", event => {
    let data = {};

    try {
        data = event.data ? event.data.json() : {};
    } catch (error) {
        data = {
            title: "PiaChat",
            body: event.data ? event.data.text() : "Yeni bildiriminiz var."
        };
    }

    const title = data.title || "PiaChat";
    const options = {
        body: data.body || "Yeni bildiriminiz var.",
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        tag: data.tag || "piachat-notification",
        renotify: true,
        requireInteraction: data.type === "call",
        data: {
            url: data.url || "/chat.html",
            type: data.type || "general",
            call_id: data.call_id || null,
            conversation_id: data.conversation_id || null
        }
    };

    event.waitUntil(
        self.registration.showNotification(title, options)
    );
});

self.addEventListener("notificationclick", event => {
    event.notification.close();

    const notificationData = event.notification.data || {};
    const targetUrl = new URL(
        notificationData.url || "/chat.html",
        self.location.origin
    ).href;

    event.waitUntil(
        self.clients.matchAll({
            type: "window",
            includeUncontrolled: true
        }).then(async clientList => {
            for (const client of clientList) {
                if (client.url.startsWith(self.location.origin)) {
                    if ("navigate" in client && client.url !== targetUrl) {
                        await client.navigate(targetUrl);
                    }

                    if ("focus" in client) {
                        return client.focus();
                    }
                }
            }

            return self.clients.openWindow(targetUrl);
        })
    );
});