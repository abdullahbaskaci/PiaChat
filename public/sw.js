const CACHE_NAME = "piachat-v5";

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

    event.waitUntil((async () => {
        // Uygulama ekranda açık ve odaktaysa Socket.IO zaten tam ekran
        // arama penceresini açar; ikinci bir bildirim göstermeyelim.
        if (data.type === "call") {
            const windows = await self.clients.matchAll({
                type: "window",
                includeUncontrolled: true
            });

            const appIsVisible = windows.some(client =>
                client.visibilityState === "visible" && client.focused
            );

            if (appIsVisible) return;
        }

        await self.registration.showNotification(title, options);
    })());
});

self.addEventListener("notificationclick", event => {
    event.notification.close();

    const notificationData = event.notification.data || {};
    const isCall = notificationData.type === "call";
    const target = new URL(
        notificationData.url || "/chat.html",
        self.location.origin
    );

    if (isCall && notificationData.call_id) {
        target.searchParams.set("incoming_call", notificationData.call_id);
    }

    const targetUrl = target.href;

    event.waitUntil((async () => {
        const clientList = await self.clients.matchAll({
            type: "window",
            includeUncontrolled: true
        });

        let appClient = clientList.find(client =>
            client.url.startsWith(self.location.origin)
        );

        if (appClient) {
            if (appClient.url !== targetUrl && "navigate" in appClient) {
                appClient = await appClient.navigate(targetUrl) || appClient;
            }

            if (isCall && notificationData.call_id) {
                appClient.postMessage({
                    type: "PIACHAT_RESTORE_INCOMING_CALL",
                    call_id: notificationData.call_id,
                    conversation_id: notificationData.conversation_id || null
                });
            }

            if ("focus" in appClient) {
                await appClient.focus();
            }

            return;
        }

        await self.clients.openWindow(targetUrl);
    })());
});