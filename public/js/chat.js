
const socket = io();
if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", event => {
        const message = event.data || {};

        if (
            message.type !== "PIACHAT_RESTORE_INCOMING_CALL" ||
            !message.call_id
        ) {
            return;
        }

        socket.emit("restore_incoming_call", {
            call_id: message.call_id
        });
    });
}

const app = document.querySelector(".app");
const conversationList = document.getElementById("conversationList");
const userList = document.getElementById("userList");
const archivedList = document.getElementById("archivedList");
const messageList = document.getElementById("messageList");
const welcomeScreen = document.getElementById("welcomeScreen");
const chatWindow = document.getElementById("chatWindow");

let currentUser = null;
let currentConversation = null;
let conversations = [];
let archivedConversations = [];
let users = [];
let activeTab = "chats";

let typingTimer = null;
let typingActiveConversationId = null;

function stopTyping() {
    if (typingTimer) {
        clearTimeout(typingTimer);
        typingTimer = null;
    }

    if (typingActiveConversationId) {
        socket.emit("typing_stop", {
            conversation_id: typingActiveConversationId
        });
        typingActiveConversationId = null;
    }
}

let selectedAttachment = null;
let attachmentObjectUrl = null;

// API işlemleri
async function api(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    const requestOptions = { ...options };

    if (requestOptions.body != null && !(requestOptions.body instanceof FormData)) {
        if (typeof requestOptions.body !== "string") {
            requestOptions.body = JSON.stringify(requestOptions.body);
        }
        headers["Content-Type"] = headers["Content-Type"] || "application/json";
    }

    const response = await fetch(url, {
        credentials: "same-origin",
        ...requestOptions,
        headers
    });

    const data = await response.json();

    if (!response.ok) {
        throw new Error(data.message || "İşlem başarısız.");
    }

    return data;
}

// Bildirim
function toast(message) {
    const element = document.getElementById("toast");
    if (!element) return;

    element.textContent = message;
    element.style.display = "block";

    setTimeout(() => {
        element.style.display = "none";
    }, 2500);
}

// Mesaj sesi ve masaüstü bildirimleri
let piaAudioContext = null;

function playNotificationSound() {
    try {
        const AudioContextClass = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextClass) return;

        if (!piaAudioContext) piaAudioContext = new AudioContextClass();
        if (piaAudioContext.state === "suspended") piaAudioContext.resume();

        const oscillator = piaAudioContext.createOscillator();
        const gain = piaAudioContext.createGain();

        oscillator.type = "sine";
        oscillator.frequency.setValueAtTime(880, piaAudioContext.currentTime);
        oscillator.frequency.setValueAtTime(660, piaAudioContext.currentTime + 0.12);

        gain.gain.setValueAtTime(0.0001, piaAudioContext.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.18, piaAudioContext.currentTime + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, piaAudioContext.currentTime + 0.28);

        oscillator.connect(gain);
        gain.connect(piaAudioContext.destination);
        oscillator.start();
        oscillator.stop(piaAudioContext.currentTime + 0.3);
    } catch (error) {
        console.warn("Bildirim sesi çalınamadı:", error);
    }
}

function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding)
        .replace(/-/g, "+")
        .replace(/_/g, "/");

    const rawData = window.atob(base64);
    const output = new Uint8Array(rawData.length);

    for (let i = 0; i < rawData.length; ++i) {
        output[i] = rawData.charCodeAt(i);
    }

    return output;
}

let piaNotificationsEnabled = false;

function updateNotificationBell(enabled) {
    piaNotificationsEnabled = enabled;

    const button = document.getElementById("notificationBellBtn");
    if (!button) return;

    button.innerHTML = enabled
        ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"></path><path d="M10 21h4"></path></svg>'
        : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"></path><path d="M10 21h4"></path><path d="M3 3l18 18"></path></svg>';

    button.classList.toggle("is-enabled", enabled);
    button.setAttribute("aria-label", enabled ? "Bildirimleri kapat" : "Bildirimleri aç");
    button.title = enabled ? "Bildirimleri kapat" : "Bildirimleri aç";
    button.setAttribute("aria-pressed", String(enabled));
}

function notificationPreferenceKey() {
    return "pia_notifications_disabled_" + (currentUser?.id || "unknown");
}

async function createPushSubscription(registration) {
    const response = await fetch("/api/push/public-key", {
        credentials: "same-origin"
    });

    const data = await response.json();

    if (!response.ok || !data.publicKey) {
        throw new Error(data.message || "Push anahtarı alınamadı.");
    }

    return await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(data.publicKey)
    });
}

async function savePushSubscription(subscription) {
    const response = await fetch("/api/push/subscribe", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subscription: subscription.toJSON() })
    });

    const data = await response.json();

    if (!response.ok || !data.success) {
        throw new Error(data.message || "Bildirim aboneliği kaydedilemedi.");
    }
}

async function enablePiaNotifications() {
    try {
        if (!("Notification" in window) ||
            !("serviceWorker" in navigator) ||
            !("PushManager" in window)) {
            toast("Tarayıcınız push bildirimlerini desteklemiyor.");
            return;
        }

        let permission = Notification.permission;

        if (permission === "default") {
            permission = await Notification.requestPermission();
        }

        if (permission !== "granted") {
            toast("Bildirim izni verilmedi. Tarayıcı site ayarlarından izin vermelisiniz.");
            updateNotificationBell(false);
            return;
        }

        const registration = await navigator.serviceWorker.ready;
        let subscription = await registration.pushManager.getSubscription();

        if (!subscription) {
            subscription = await createPushSubscription(registration);
        }

        await savePushSubscription(subscription);

        localStorage.removeItem(notificationPreferenceKey());
        updateNotificationBell(true);

        const AudioContextClass = window.AudioContext || window.webkitAudioContext;

        if (AudioContextClass && !piaAudioContext) {
            piaAudioContext = new AudioContextClass();
        }

        if (piaAudioContext?.state === "suspended") {
            await piaAudioContext.resume();
        }

        playNotificationSound();
        toast("Bildirimler etkinleştirildi.");
    } catch (error) {
        console.error("Push bildirim ayarı hatası:", error);
        updateNotificationBell(false);
        toast("Bildirimler etkinleştirilemedi: " + error.message);
    }
}

async function disablePiaNotifications() {
    try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();

        if (subscription) {
            const response = await fetch("/api/push/unsubscribe", {
                method: "POST",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ endpoint: subscription.endpoint })
            });

            const data = await response.json();

            if (!response.ok || !data.success) {
                throw new Error(data.message || "Abonelik silinemedi.");
            }

            await subscription.unsubscribe();
        }

        localStorage.setItem(notificationPreferenceKey(), "1");
        updateNotificationBell(false);
        toast("Bildirimler kapatıldı.");
    } catch (error) {
        console.error("Push kapatma hatası:", error);
        toast("Bildirimler kapatılamadı: " + error.message);
    }
}

async function initializePiaNotifications() {
    updateNotificationBell(false);

    if (!("Notification" in window) ||
        Notification.permission !== "granted") {
        return;
    }

    if (localStorage.getItem(notificationPreferenceKey()) === "1") {
        return;
    }

    try {
        const registration = await navigator.serviceWorker.ready;
        let subscription = await registration.pushManager.getSubscription();

        if (!subscription) {
            subscription = await createPushSubscription(registration);
        }

        await savePushSubscription(subscription);
        updateNotificationBell(true);
    } catch (error) {
        console.warn("Otomatik bildirim aboneliği başarısız:", error);
        updateNotificationBell(false);
    }
}

document.getElementById("notificationBellBtn")?.addEventListener("click", () => {
    if (piaNotificationsEnabled) {
        disablePiaNotifications();
    } else {
        enablePiaNotifications();
    }
});
function notifyIncomingMessage(message) {
    playNotificationSound();

    const shouldNotify =
        document.hidden ||
        !document.hasFocus() ||
        currentConversation?.id !== message.conversation_id;

    if (!shouldNotify || !("Notification" in window) ||
        Notification.permission !== "granted") return;

    const title = message.sender_name || message.full_name || "Yeni mesaj";
    const body = message.content || (
        message.message_type === "image" ? "Fotoğraf gönderdi." :
        message.message_type === "file" ? "Dosya gönderdi." :
        "Size yeni bir mesaj gönderdi."
    );

    navigator.serviceWorker.ready.then(registration =>
        registration.showNotification(title, {
            body: String(body).slice(0, 180),
            icon: "/icons/icon-192.png",
            badge: "/icons/icon-192.png",
            tag: "piachat-" + message.conversation_id,
            renotify: true,
            data: { url: "/chat.html" }
        })
    ).catch(error => console.warn("Bildirim gösterilemedi:", error));
}
// Güvenli metin
function safeText(value) {
    return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[char]);
}

// İsim baş harfleri
function initials(name) {
    return (name || "?")
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map(part => part[0])
        .join("")
        .toLocaleUpperCase("tr-TR");
}

// Saat biçimi
function formatTime(date) {
    if (!date) return "";

    return new Date(date).toLocaleTimeString("tr-TR", {
        hour: "2-digit",
        minute: "2-digit"
    });
}

// Dosya boyutu
function formatFileSize(bytes) {
    if (!bytes) return "0 KB";

    if (bytes < 1024 * 1024) {
        return Math.max(1, Math.round(bytes / 1024)) + " KB";
    }

    return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

// Sohbet adı
function getOtherParticipant(conversation) {
    const participants = Array.isArray(conversation?.participants)
        ? conversation.participants
        : [];

    return participants.find(user =>
        String(user.id) !== String(currentUser?.id)
    ) || participants[0] || null;
}
function getConversationName(conversation) {
    if (conversation.type === "group") {
        return conversation.title || "Grup sohbeti";
    }

    const participant = getOtherParticipant(conversation);

    return participant?.full_name ||
        participant?.username ||
        conversation.title ||
        "Bilinmeyen kullanıcı";
}

// Sohbet avatarı
function getConversationAvatar(conversation) {
    if (conversation.type === "group") {
        return initials(conversation.title || "Grup");
    }

    const participant = getOtherParticipant(conversation);

    return initials(
        participant?.full_name ||
        participant?.username ||
        "?"
    );
}



// Sohbet listesi avatarını fotoğraf veya baş harflerle oluştur
function renderConversationListAvatar(element, conversation) {
    if (!element) return;

    const participant = conversation.type === "group"
        ? null
        : getOtherParticipant(conversation);

    const name = conversation.type === "group"
        ? (conversation.title || "Grup")
        : (participant?.full_name || participant?.username || "?");

    element.replaceChildren();

    if (!participant?.avatar_url) {
        element.textContent = initials(name);
        return;
    }

    const img = document.createElement("img");
    img.src = participant.avatar_url;
    img.alt = name;
    img.loading = "lazy";
    img.style.width = "100%";
    img.style.height = "100%";
    img.style.objectFit = "cover";
    img.style.borderRadius = "50%";

    img.addEventListener("error", () => {
        element.replaceChildren();
        element.textContent = initials(name);
    }, { once: true });

    element.appendChild(img);
}
// Sohbet kişi bilgileri ve paylaşılan medya paneli
let conversationMediaItems = [];
let conversationMediaConversationId = null;
let activeConversationMediaTab = "media";

function callHistoryLabel(call) {
    if (call.missed_at) {
        return call.direction === "outgoing" ? "Cevapsız arama" : "Cevapsız gelen arama";
    }
    if (call.status === "rejected") {
        return call.direction === "outgoing" ? "Arama reddedildi" : "Reddettiğiniz arama";
    }
    return call.direction === "outgoing" ? "Giden arama" : "Gelen arama";
}

function formatCallDuration(seconds) {
    const total = Math.max(0, Number(seconds) || 0);
    return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
}

function createCallHistoryElement(call, inPanel = false) {
    const outgoing = call.direction === "outgoing";
    const missed = !!call.missed_at;
    const answered = !!call.answered_at;

    const icon = document.createElement("span");
    icon.className = "call-history-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = `<svg viewBox="0 0 24 24" focusable="false"><path d="M7.2 3.8 10 7.2 8.1 9.1a14.2 14.2 0 0 0 6.8 6.8l1.9-1.9 3.4 2.8-.8 3.2c-.2.7-.9 1.1-1.6 1C10.2 19.8 4.2 13.8 3 6.2c-.1-.7.3-1.4 1-1.6l3.2-.8Z"/><path d="${outgoing ? "M14 4h6v6M20 4l-6 6" : "M10 4H4v6M4 4l6 6"}"/></svg>`;

    const details = document.createElement("div");
    details.className = "call-history-details";

    const title = document.createElement("strong");
    title.textContent = callHistoryLabel(call);

    const subtitle = document.createElement("small");
    const callType = call.call_type === "video" ? "Görüntülü arama" : "Sesli arama";
    const duration = answered && Number(call.duration_seconds) > 0
        ? " · " + formatCallDuration(call.duration_seconds)
        : "";
    subtitle.textContent = callType + duration;
    details.append(title, subtitle);

    const time = document.createElement("time");
    time.textContent = formatTime(call.created_at);

    const item = document.createElement("div");
    item.className = "call-history-item" +
        (missed ? " is-missed" : "") +
        (outgoing ? " is-outgoing" : " is-incoming") +
        (inPanel ? " in-panel" : "");
    item.dataset.callId = call.call_id;
    item.dataset.timestamp = String(new Date(call.created_at).getTime());
    item.append(icon, details, time);
    return item;
}

function sortConversationTimeline() {
    Array.from(messageList.children)
        .sort((a, b) => Number(a.dataset.timestamp || 0) - Number(b.dataset.timestamp || 0))
        .forEach(item => messageList.appendChild(item));
}

function renderCallHistoryList(target, calls, inPanel = false) {
    if (!target) return;
    target.replaceChildren();
    if (!calls.length) {
        const empty = document.createElement("div");
        empty.className = "call-history-empty";
        empty.textContent = "Henüz arama geçmişi yok.";
        target.appendChild(empty);
        return;
    }
    calls.forEach(call => target.appendChild(createCallHistoryElement(call, inPanel)));
}

async function loadConversationCallHistory(conversationId, renderTimeline = false) {
    try {
        const data = await api(`/api/conversations/${conversationId}/calls`);
        if (String(currentConversation?.id) !== String(conversationId)) return;
        const calls = data.calls || [];

        const panel = document.getElementById("conversationCallHistory");
        if (panel) renderCallHistoryList(panel, calls, true);

        if (renderTimeline) {
            messageList.querySelectorAll(".call-history-item").forEach(item => item.remove());
            calls.forEach(call => messageList.appendChild(createCallHistoryElement(call)));
            sortConversationTimeline();
            messageList.scrollTop = messageList.scrollHeight;
        }
    } catch (error) {
        console.error("Arama geçmişi yüklenemedi:", error);
    }
}

async function refreshCurrentCallHistory(conversationId) {
    if (String(currentConversation?.id) !== String(conversationId)) return;
    await loadConversationCallHistory(conversationId, true);
}

function renderConversationInfoPanel() {
    const content = document.getElementById("conversationInfoContent");
    if (!content || !currentConversation) return;

    const participants = Array.isArray(currentConversation.participants)
        ? currentConversation.participants
        : [];

    let profileHtml = "";

    if (currentConversation.type === "group") {
        const title = currentConversation.title || "Grup sohbeti";
        const canManageGroup = String(currentConversation.created_by) === String(currentUser?.id);

        profileHtml = `
            <div class="conversation-info-profile">
                <div class="conversation-info-avatar">${safeText(initials(title))}</div>
                <h3>${safeText(title)}</h3>
                <span>Grup sohbeti</span>${canManageGroup ? '<button type="button" id="renameGroupBtn" class="group-inline-action">Grup adını değiştir</button>' : ''}
            </div>
            <div class="conversation-info-section">
                <div class="group-members-head"><strong>Katılımcılar (${participants.length + 1})</strong>${canManageGroup ? '<button type="button" id="addGroupMembersBtn">＋ Katılımcı ekle</button>' : ""}</div>
                <div id="groupAddMembersArea" class="group-add-form-overlay hidden" aria-hidden="true"><form id="groupAddMembersForm" class="group-add-form" role="dialog" aria-modal="true" aria-labelledby="groupAddFormTitle"><div class="group-add-form-head"><div><strong id="groupAddFormTitle">Gruba katılımcı ekle</strong><small>Eklemek istediğiniz arkadaşları seçin.</small></div><button type="button" id="cancelAddGroupMembersBtn" aria-label="Formu kapat">×</button></div><input type="search" id="groupAddSearch" class="group-add-search" placeholder="Arkadaşlarda ara..." autocomplete="off"><div id="groupAddSelectionCount" class="group-add-selection-count">0 kişi seçildi</div><div id="groupAddFriendsList" class="group-add-friends-list"></div><div class="group-add-form-actions"><button type="button" id="cancelAddGroupMembersBtnBottom" class="group-add-cancel">Vazgeç</button><button type="submit" id="confirmAddGroupMembersBtn" class="group-add-submit" disabled>Gruba ekle</button></div></form></div>
                <div class="conversation-info-members">
                    ${participants.map(user => {
                        const name = user.full_name || user.username || "Kullanıcı";
                        const avatar = user.avatar_url
                            ? `<img src="${safeText(user.avatar_url)}" alt="">`
                            : safeText(initials(name));
                        const canRemove = String(currentConversation.created_by) === String(currentUser?.id);
                        const canTransfer = canManageGroup;
                        return `
                            <div class="conversation-info-member">
                                <div class="conversation-info-member-avatar">${avatar}</div>
                                <div class="conversation-info-member-details">
                                    <strong>${safeText(name)}</strong>
                                    <small>@${safeText(user.username || "")}</small>
                                </div>
                                ${canRemove ? `<button type="button" class="group-member-remove" data-remove-member="${safeText(user.id)}" data-member-name="${safeText(name)}" title="Gruptan çıkar" aria-label="${safeText(name)} kişisini gruptan çıkar">Çıkar</button>` : ""}
                                ${canTransfer ? `<button type="button" class="group-transfer-owner" data-transfer-owner="${safeText(user.id)}" data-member-name="${safeText(name)}">Yönetimi devret</button>` : ""}
                            </div>
                        `;
                    }).join("")}
                </div>
                ${!canManageGroup ? '<button type="button" id="leaveGroupBtn" class="group-leave-button">Gruptan ayrıl</button>' : ""}
            </div>
        `;
    } else {
        const user = getOtherParticipant(currentConversation) || {};
        const name = user.full_name || user.username || getConversationName(currentConversation);
        const avatar = user.avatar_url
            ? `<img src="${safeText(user.avatar_url)}" alt="Profil fotoğrafı">`
            : safeText(initials(name));

        const lastSeen = user.last_seen_at
            ? new Date(user.last_seen_at).toLocaleString("tr-TR")
            : "Bilgi yok";

        const detail = (label, value) => value
            ? `<div class="conversation-info-detail"><small>${label}</small><strong>${safeText(value)}</strong></div>`
            : "";

        profileHtml = `
            <div class="conversation-info-profile">
                <div class="conversation-info-avatar">${avatar}</div>
                <h3>${safeText(name)}</h3>
                <span>@${safeText(user.username || "")}</span>
            </div>
            <div class="conversation-info-section">
                ${detail("Telefon", user.phone)}
                ${detail("E-posta", user.email)}
                <div class="conversation-info-detail">
                    <small>Son görülme</small>
                    <strong>${safeText(lastSeen)}</strong>
                </div>
            </div>
        `;
    }

    content.innerHTML = `
        ${profileHtml}
        <section class="conversation-call-history-section">
            <h3 class="conversation-media-heading">Arama geçmişi</h3>
            <div id="conversationCallHistory">
                <div class="call-history-empty">Arama geçmişi yükleniyor...</div>
            </div>
        </section>
        <section class="conversation-media-browser">
            <h3 class="conversation-media-heading">Sohbette paylaşılanlar</h3>

            <div class="conversation-media-tabs">
                <button type="button" data-media-tab="media" class="active">Medya</button>
                <button type="button" data-media-tab="files">Belgeler</button>
                <button type="button" data-media-tab="audio">Ses</button>
                <button type="button" data-media-tab="links">Bağlantılar</button>
            </div>

            <div id="conversationMediaResults">
                <div class="conversation-media-loading">Paylaşılanlar yükleniyor...</div>
            </div>
        </section>
    `;

    loadConversationCallHistory(currentConversation.id, false);


    content.querySelector("#addGroupMembersBtn")?.addEventListener("click", async () => {
        const area = content.querySelector("#groupAddMembersArea");
        const list = content.querySelector("#groupAddFriendsList");
        const search = content.querySelector("#groupAddSearch");
        if (!area || !list) return;
        area.classList.remove("hidden");
        area.setAttribute("aria-hidden", "false");
        if (area.dataset.loaded !== "true") {
            list.innerHTML = '<div class="group-add-loading">Arkadaşlar yükleniyor...</div>';
            try {
                const data = await api("/api/friends");
                const existing = new Set((currentConversation?.participants || []).map(user => String(user.id)));
                existing.add(String(currentUser?.id));
                const choices = (data.friends || []).filter(user => !existing.has(String(user.id)));
                list.innerHTML = choices.length ? choices.map(user => {
                    const name = user.full_name || user.username || "Kullanıcı";
                    const avatar = user.avatar_url
                        ? '<img src="' + safeText(user.avatar_url) + '" alt="">'
                        : '<span>' + safeText(initials(name)) + '</span>';
                    return '<label class="group-add-friend-option"><input type="checkbox" value="' + safeText(user.id) + '"><span class="group-add-friend-avatar">' + avatar + '</span><span class="group-add-friend-name"><strong>' + safeText(name) + '</strong><small>@' + safeText(user.username || "") + '</small></span><span class="group-add-checkmark">✓</span></label>';
                }).join("") : '<div class="empty-list">Eklenecek yeni arkadaş bulunamadı.</div>';
                area.dataset.loaded = "true";
            } catch (error) {
                list.textContent = error.message || "Arkadaşlar yüklenemedi.";
            }
        }
        if (search) { search.value = ""; search.focus(); }
        updateGroupAddSelection();
    });
    function updateGroupAddSelection() {
        const area = content.querySelector("#groupAddMembersArea");
        const list = content.querySelector("#groupAddFriendsList");
        const search = content.querySelector("#groupAddSearch");
        const count = content.querySelector("#groupAddSelectionCount");
        const submit = content.querySelector("#confirmAddGroupMembersBtn");
        if (!area || !list) return;
        const query = String(search?.value || "").trim().toLocaleLowerCase("tr-TR");
        list.querySelectorAll(".group-add-friend-option").forEach(option => {
            const label = option.querySelector(".group-add-friend-name")?.textContent || option.textContent;
            option.classList.toggle("is-filtered-out", !!query && !label.toLocaleLowerCase("tr-TR").includes(query));
        });
        const selected = list.querySelectorAll('input[type="checkbox"]:checked').length;
        if (count) count.textContent = selected + " kişi seçildi";
        if (submit) submit.disabled = selected === 0;
    }
    const closeGroupAddForm = () => {
        const area = content.querySelector("#groupAddMembersArea");
        if (!area) return;
        area.classList.add("hidden");
        area.setAttribute("aria-hidden", "true");
    };
    content.querySelector("#cancelAddGroupMembersBtn")?.addEventListener("click", closeGroupAddForm);
    content.querySelector("#cancelAddGroupMembersBtnBottom")?.addEventListener("click", closeGroupAddForm);
    content.querySelector("#groupAddSearch")?.addEventListener("input", updateGroupAddSelection);
    content.querySelector("#groupAddFriendsList")?.addEventListener("change", updateGroupAddSelection);
    content.querySelector("#groupAddMembersForm")?.addEventListener("submit", async event => {
        event.preventDefault();
        const button = content.querySelector("#confirmAddGroupMembersBtn");
        const user_ids = [...content.querySelectorAll("#groupAddFriendsList input:checked")].map(input => input.value);
        if (!user_ids.length) return;
        button.disabled = true;
        button.textContent = "Ekleniyor...";
        try {
            const result = await api('/api/conversations/' + encodeURIComponent(currentConversation.id) + '/members', { method: "POST", body: { user_ids } });
            currentConversation.participants = [...(currentConversation.participants || []), ...(result.users || [])];
            closeGroupAddForm();
            renderConversationInfoPanel();
            await loadConversations();
            toast("Katılımcılar gruba eklendi.");
        } catch (error) {
            toast(error.message || "Katılımcılar eklenemedi.");
        } finally {
            if (button.isConnected) { button.disabled = false; button.textContent = "Gruba ekle"; updateGroupAddSelection(); }
        }
    });
    content.querySelector("#leaveGroupBtn")?.addEventListener("click",async()=>{
        if(!window.confirm("Bu gruptan ayrılmak istediğinize emin misiniz?"))return;
        try{await api('/api/conversations/'+encodeURIComponent(currentConversation.id)+'/leave',{method:"POST"});currentConversation=null;document.getElementById("conversationInfoPanel")?.classList.add("hidden");chatWindow.classList.add("hidden");welcomeScreen.classList.remove("hidden");app.classList.remove("chat-open");messageList.innerHTML="";await loadConversations();toast("Gruptan ayrıldınız.");}catch(error){toast(error.message||"Gruptan ayrılınamadı.");}
    });

    content.querySelector("#renameGroupBtn")?.addEventListener("click",async()=>{
        const title=window.prompt("Yeni grup adı:",currentConversation?.title||"");if(title===null)return;
        try{const result=await api('/api/conversations/'+encodeURIComponent(currentConversation.id)+'/group',{method:"PATCH",body:{title}});currentConversation.title=result.title;document.getElementById("chatName").textContent=result.title;renderConversationInfoPanel();renderConversations();toast("Grup adı güncellendi.");}catch(error){toast(error.message||"Grup adı güncellenemedi.");}
    });
    content.querySelectorAll("[data-transfer-owner]").forEach(button=>button.addEventListener("click",async()=>{
        const name=button.dataset.memberName||"Bu üye";if(!window.confirm("Grup yöneticiliğini "+name+" kişisine devretmek istiyor musunuz?"))return;button.disabled=true;
        try{await api('/api/conversations/'+encodeURIComponent(currentConversation.id)+'/transfer/'+encodeURIComponent(button.dataset.transferOwner),{method:"POST"});currentConversation.created_by=button.dataset.transferOwner;renderConversationInfoPanel();renderConversations();toast("Grup yöneticiliği devredildi.");}catch(error){button.disabled=false;toast(error.message||"Yönetim devredilemedi.");}
    }));
    content.querySelectorAll("[data-remove-member]").forEach(button => {
        button.addEventListener("click", async () => {
            const userId = button.dataset.removeMember;
            const memberName = button.dataset.memberName || "Bu kullanıcı";
            if (!currentConversation || currentConversation.type !== "group") return;
            if (!window.confirm(`${memberName} kişisini bu gruptan çıkarmak istiyor musunuz?`)) return;
            button.disabled = true;
            try {
                await api(`/api/conversations/${encodeURIComponent(currentConversation.id)}/members/${encodeURIComponent(userId)}`, { method: "DELETE" });
                currentConversation.participants = (currentConversation.participants || []).filter(member => String(member.id) !== String(userId));
                renderConversationInfoPanel();
                await loadConversations();
                toast(`${memberName} gruptan çıkarıldı.`);
            } catch (error) {
                button.disabled = false;
                toast(error.message || "Üye gruptan çıkarılamadı.");
            }
        });
    });
    content.querySelectorAll("[data-media-tab]").forEach(button => {
        button.addEventListener("click", () => {
            activeConversationMediaTab = button.dataset.mediaTab;

            content.querySelectorAll("[data-media-tab]").forEach(tab => {
                tab.classList.toggle("active", tab.dataset.mediaTab === activeConversationMediaTab);
            });

            renderConversationMediaTab();
        });
    });

    if (conversationMediaConversationId === currentConversation.id) {
        renderConversationMediaTab();
    }
}

function getConversationSharedLinks() {
    const links = new Map();

    conversationMediaItems.forEach(item => {
        if (item.message_type !== "text" || !item.content) return;

        const matches = item.content.match(/https?:\/\/[^\s<>"']+/gi) || [];

        matches.forEach(rawUrl => {
            const cleaned = rawUrl.replace(/[),.!?;:]+$/g, "");

            try {
                const parsed = new URL(cleaned);
                if (!["http:", "https:"].includes(parsed.protocol)) return;

                if (!links.has(parsed.href)) {
                    links.set(parsed.href, {
                        url: parsed.href,
                        date: item.created_at,
                        sender: item.sender_name || ""
                    });
                }
            } catch (_) {}
        });
    });

    return Array.from(links.values());
}

function formatConversationMediaDate(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime())
        ? ""
        : date.toLocaleDateString("tr-TR");
}

function formatConversationMediaSize(value) {
    const size = Number(value || 0);
    if (!size) return "";

    if (size < 1024 * 1024) {
        return `${(size / 1024).toFixed(0)} KB`;
    }

    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function renderConversationMediaTab() {
    const result = document.getElementById("conversationMediaResults");
    if (!result) return;

    const items = conversationMediaItems;
    const imagesVideos = items.filter(item =>
        ["image", "video"].includes(item.message_type)
    );
    const files = items.filter(item => item.message_type === "file");
    const audios = items.filter(item => item.message_type === "audio");
    const links = getConversationSharedLinks();

    if (activeConversationMediaTab === "media") {
        if (!imagesVideos.length) {
            result.innerHTML = '<div class="conversation-media-empty">Bu sohbette henüz fotoğraf veya video paylaşılmamış.</div>';
            return;
        }

        result.innerHTML = `
            <div class="conversation-media-grid">
                ${imagesVideos.map(item => {
                    const url = getAttachmentUrl(item.attachment_url);
                    const date = formatConversationMediaDate(item.created_at);

                    if (item.message_type === "video") {
                        return `
                            <div class="conversation-media-card conversation-media-video">
                                <video controls preload="metadata" src="${safeText(url)}"></video>
                                <small>${safeText(date)}</small>
                            </div>
                        `;
                    }

                    return `
                        <a class="conversation-media-card conversation-media-image"
                           href="${safeText(url)}" target="_blank" rel="noopener noreferrer">
                            <img src="${safeText(url)}" alt="${safeText(item.attachment_name || "Paylaşılan fotoğraf")}" loading="lazy">
                            <small>${safeText(date)}</small>
                        </a>
                    `;
                }).join("")}
            </div>
        `;
        return;
    }

    if (activeConversationMediaTab === "files") {
        if (!files.length) {
            result.innerHTML = '<div class="conversation-media-empty">Bu sohbette henüz belge paylaşılmamış.</div>';
            return;
        }

        result.innerHTML = `
            <div class="conversation-media-list">
                ${files.map(item => {
                    const url = getAttachmentUrl(item.attachment_url);
                    const name = item.attachment_name || "Dosya";
                    const ext = name.includes(".") ? name.split(".").pop().toUpperCase() : "DOSYA";

                    return `
                        <a class="conversation-media-file" href="${safeText(url)}">
                            <span class="conversation-media-file-icon">${safeText(ext.slice(0, 5))}</span>
                            <span class="conversation-media-file-info">
                                <strong>${safeText(name)}</strong>
                                <small>${safeText(formatConversationMediaSize(item.attachment_size))} · ${safeText(formatConversationMediaDate(item.created_at))}</small>
                            </span>
                            <span class="conversation-media-download">↓</span>
                        </a>
                    `;
                }).join("")}
            </div>
        `;
        return;
    }

    if (activeConversationMediaTab === "audio") {
        if (!audios.length) {
            result.innerHTML = '<div class="conversation-media-empty">Bu sohbette henüz ses kaydı paylaşılmamış.</div>';
            return;
        }

        result.innerHTML = `
            <div class="conversation-media-list">
                ${audios.map(item => `
                    <div class="conversation-media-audio">
                        <div class="conversation-media-audio-title">
                            <strong>${safeText(item.attachment_name || "Ses kaydı")}</strong>
                            <small>${safeText(formatConversationMediaDate(item.created_at))}</small>
                        </div>
                        <audio controls preload="none" src="${safeText(getAttachmentUrl(item.attachment_url))}"></audio>
                    </div>
                `).join("")}
            </div>
        `;
        return;
    }

    if (activeConversationMediaTab === "links") {
        if (!links.length) {
            result.innerHTML = '<div class="conversation-media-empty">Bu sohbette henüz bağlantı paylaşılmamış.</div>';
            return;
        }

        result.innerHTML = `
            <div class="conversation-media-list">
                ${links.map(item => `
                    <a class="conversation-media-link" href="${safeText(item.url)}" target="_blank" rel="noopener noreferrer">
                        <span class="conversation-media-link-icon">↗</span>
                        <span>
                            <strong>${safeText(item.url)}</strong>
                            <small>${safeText(item.sender)} · ${safeText(formatConversationMediaDate(item.date))}</small>
                        </span>
                    </a>
                `).join("")}
            </div>
        `;
    }
}

async function loadConversationMedia() {
    if (!currentConversation) return;

    const conversationId = currentConversation.id;

    if (conversationMediaConversationId === conversationId) {
        renderConversationMediaTab();
        return;
    }

    const result = document.getElementById("conversationMediaResults");
    if (result) {
        result.innerHTML = '<div class="conversation-media-loading">Paylaşılanlar yükleniyor...</div>';
    }

    try {
        const data = await api(`/api/conversations/${conversationId}/media`);

        if (currentConversation?.id !== conversationId) return;

        conversationMediaItems = data.items || [];
        conversationMediaConversationId = conversationId;

        renderConversationMediaTab();
    } catch (error) {
        if (result) {
            result.innerHTML = '<div class="conversation-media-empty">Paylaşılanlar yüklenemedi. Tekrar açarak deneyin.</div>';
        }
        toast(error.message);
    }
}

function refreshOpenConversationMedia(message) {
    if (!currentConversation || !message) return;
    if (String(currentConversation.id) !== String(message.conversation_id)) return;

    const panel = document.getElementById("conversationInfoPanel");
    if (!panel || panel.classList.contains("hidden")) return;

    const isMedia = ["image", "video", "audio", "file"].includes(message.message_type);
    const hasLink = message.message_type === "text" &&
        /https?:\/\/[^\s<>"']+/i.test(message.content || "");

    if (!isMedia && !hasLink) return;

    conversationMediaConversationId = null;
    loadConversationMedia();
}
document.getElementById("conversationInfoBtn")?.addEventListener("click", async () => {
    if (!currentConversation) return;

    const panel = document.getElementById("conversationInfoPanel");
    renderConversationInfoPanel();
    panel?.classList.remove("hidden");
    panel?.setAttribute("aria-hidden", "false");

    await loadConversationMedia();
});

function closeConversationInfoPanel(event) {
    event?.preventDefault();
    event?.stopPropagation();

    const panel = document.getElementById("conversationInfoPanel");
    panel?.classList.add("hidden");
    panel?.setAttribute("aria-hidden", "true");
}

document.getElementById("closeConversationInfoBtn")?.addEventListener(
    "click",
    closeConversationInfoPanel,
    true
);

// Profil avatarini guncelle
function renderProfileAvatar(element, user) {
    if (!element) return;

    const name = user?.full_name || user?.username || "Kullanici";

    if (user?.avatar_url) {
        const img = document.createElement("img");
        img.src = user.avatar_url;
        img.alt = "Profil fotografi";
        img.style.width = "100%";
        img.style.height = "100%";
        img.style.objectFit = "cover";
        img.style.borderRadius = "50%";
        element.replaceChildren(img);
    } else {
        element.textContent = initials(name);
    }
}

// Profil penceresini ac
function openMyProfile() {
    const modal = document.getElementById("myProfileModal");
    if (!modal || !currentUser) return;

    document.getElementById("profileFullName").value =
        currentUser.full_name || "";

    document.getElementById("profileUsername").value =
        currentUser.username || "";

    renderProfileAvatar(
        document.getElementById("profilePreviewAvatar"),
        currentUser
    );

    document.getElementById("profileEditMessage").textContent = "";
    document.getElementById("profilePhotoInput").value = "";

    const removePhotoButton = document.getElementById("removeProfilePhotoBtn");
    if (removePhotoButton) {
        removePhotoButton.classList.toggle("hidden", !currentUser.avatar_url);
    }

    modal.classList.remove("hidden");
}

// Profil penceresi olaylari
function setupProfileEditor() {
    const modal = document.getElementById("myProfileModal");
    if (!modal || modal.dataset.bound === "1") return;

    modal.dataset.bound = "1";

    const closeModal = () => modal.classList.add("hidden");

    document.getElementById("closeProfileModal")
        ?.addEventListener("click", closeModal);

    document.getElementById("cancelProfileBtn")
        ?.addEventListener("click", closeModal);

    modal.addEventListener("click", event => {
        if (event.target === modal) closeModal();
    });

    document.getElementById("profilePhotoInput")
        ?.addEventListener("change", async event => {
            const file = event.target.files?.[0];
            if (!file) return;

            const message = document.getElementById("profileEditMessage");

            if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
                message.textContent = "JPG, PNG veya WEBP fotograf secin.";
                event.target.value = "";
                return;
            }

            if (file.size > 5 * 1024 * 1024) {
                message.textContent = "Fotograf en fazla 5 MB olabilir.";
                event.target.value = "";
                return;
            }

            message.textContent = "Fotograf yukleniyor...";

            try {
                const formData = new FormData();
                formData.append("avatar", file);

                const data = await api("/api/auth/avatar", {
                    method: "POST",
                    body: formData
                });

                currentUser = data.user || currentUser;

                renderProfileAvatar(
                    document.getElementById("profilePreviewAvatar"),
                    currentUser
                );

                renderProfileAvatar(
                    document.getElementById("myAvatar"),
                    currentUser
                );

                document.getElementById("removeProfilePhotoBtn")
                    ?.classList.remove("hidden");

                message.textContent = data.message || "Fotograf guncellendi.";
                toast("Profil fotografi guncellendi.");
            } catch (error) {
                message.textContent = error.message || "Fotograf yuklenemedi.";
            } finally {
                event.target.value = "";
            }
        });

    document.getElementById("removeProfilePhotoBtn")
        ?.addEventListener("click", async () => {
            const button = document.getElementById("removeProfilePhotoBtn");
            const message = document.getElementById("profileEditMessage");

            if (!currentUser?.avatar_url) {
                message.textContent = "Kaldirilacak profil fotografi yok.";
                return;
            }

            button.disabled = true;
            message.textContent = "Fotograf kaldiriliyor...";

            try {
                const data = await api("/api/auth/avatar", {
                    method: "DELETE"
                });

                currentUser = data.user || currentUser;

                renderProfileAvatar(
                    document.getElementById("profilePreviewAvatar"),
                    currentUser
                );

                renderProfileAvatar(
                    document.getElementById("myAvatar"),
                    currentUser
                );

                document.getElementById("removeProfilePhotoBtn")
                    ?.classList.add("hidden");

                message.textContent = data.message || "Fotograf kaldirildi.";
                toast("Profil fotografi kaldirildi.");
            } catch (error) {
                message.textContent = error.message || "Fotograf kaldirilamadi.";
            } finally {
                button.disabled = false;
            }
        });
    document.getElementById("saveProfileBtn")
        ?.addEventListener("click", async () => {
            const button = document.getElementById("saveProfileBtn");
            const message = document.getElementById("profileEditMessage");
            const fullName = document.getElementById("profileFullName")
                .value.trim();

            if (!fullName) {
                message.textContent = "Ad soyad bos birakilamaz.";
                return;
            }

            button.disabled = true;
            message.textContent = "Kaydediliyor...";

            try {
                const data = await api("/api/auth/profile", {
                    method: "PATCH",
                    body: JSON.stringify({ full_name: fullName })
                });

                currentUser = data.user || currentUser;

                document.getElementById("myName").textContent =
                    currentUser.full_name || currentUser.username;

                renderProfileAvatar(
                    document.getElementById("myAvatar"),
                    currentUser
                );

                renderProfileAvatar(
                    document.getElementById("profilePreviewAvatar"),
                    currentUser
                );

                message.textContent = data.message || "Profil guncellendi.";
                toast("Profil bilgileri kaydedildi.");
            } catch (error) {
                message.textContent = error.message || "Profil kaydedilemedi.";
            } finally {
                button.disabled = false;
            }
        });

    document.addEventListener("keydown", event => {
        if (event.key === "Escape") closeModal();
    });
}

// Kullanıcı bilgileri
function setupProfileMenu() {
    const avatar = document.getElementById("myAvatar");
    const menu = document.getElementById("profileMenu");
    const adminLink = document.getElementById("adminPanelLink");
    const profileLogout = document.getElementById("profileLogoutBtn");
    const addFriendQuickButton = document.getElementById("addFriendQuickBtn");
    const myProfileButton = document.getElementById("myProfileBtn");

    if (!avatar || !menu) return;

    if (currentUser?.role === "admin") {
        adminLink?.classList.remove("hidden");
    } else {
        adminLink?.classList.add("hidden");
    }

    renderProfileAvatar(avatar, currentUser);

    avatar.addEventListener("click", event => {
        event.stopPropagation();
        menu.classList.toggle("hidden");
        avatar.setAttribute(
            "aria-expanded",
            String(!menu.classList.contains("hidden"))
        );
    });

    menu.addEventListener("click", event => event.stopPropagation());

    document.addEventListener("click", () => {
        menu.classList.add("hidden");
        avatar.setAttribute("aria-expanded", "false");
    });

    addFriendQuickButton?.addEventListener("click", event => {
        event.stopPropagation();
        menu.classList.add("hidden");
        avatar.setAttribute("aria-expanded", "false");
        openFriendFinderModal();
    });

    myProfileButton?.addEventListener("click", () => {
        menu.classList.add("hidden");
        avatar.setAttribute("aria-expanded", "false");
        openMyProfile();
    });

    profileLogout?.addEventListener("click", async () => {
        menu.classList.add("hidden");
        try {
            await api("/api/auth/logout", { method: "POST" });
        } catch (error) {
            console.error("Çıkış işlemi tamamlanamadı:", error);
            toast(error.message || "Çıkış işlemi tamamlanamadı.");
        } finally {
            location.href = "/";
        }
    });

    setupProfileEditor();
}

async function loadMe() {
    const data = await api("/api/auth/me");

    currentUser = data.user || data;

    document.getElementById("myName").textContent =
        currentUser.full_name || currentUser.username;

    renderProfileAvatar(
        document.getElementById("myAvatar"),
        currentUser
    );

    setupProfileMenu();
}
// Kullanıcıları yükle
async function loadUsers() {
    const data = await api("/api/conversations/users");

    users = data.users || [];

    renderUsers();
}

// Sohbetleri yükle
async function loadConversations(archived = false) {
    const endpoint = archived
        ? "/api/conversations/?archived=true"
        : "/api/conversations/";

    const data = await api(endpoint);

    if (archived) {
        archivedConversations = data.conversations || [];
        renderArchivedConversations();
        refreshChatTabCounts();
    } else {
        conversations = data.conversations || [];
        renderConversations();
        refreshChatTabCounts();
    }
}

// Sohbet listesini çiz
function renderConversations() {
    if (!document.body.dataset.piaConversationMenuOutsideHandler) {
        document.body.dataset.piaConversationMenuOutsideHandler = "1";
        document.addEventListener("pointerdown", event => {
            if (event.target.closest(".conversation-menu-wrap")) return;
            document.querySelectorAll(".conversation-menu:not(.hidden)").forEach(menu => {
                menu.classList.add("hidden");
                menu.closest(".conversation-menu-wrap")?.querySelector(".conversation-menu-btn")?.setAttribute("aria-expanded", "false");
            });
        }, true);
    }
    conversationList.innerHTML = "";
    if (!conversations.length) {
        conversationList.innerHTML = '<div class="empty-list">Henüz sohbet bulunmuyor.</div>';
        return;
    }
    conversations.forEach(conversation => {
        const item = document.createElement("div");
        item.className = "conversation-item";
        if (currentConversation?.id === conversation.id) item.classList.add("selected");
        const name = getConversationName(conversation);
        const unreadCount = Number(conversation.unread_count || 0);
        const participant = conversation.type === "group" ? null : getOtherParticipant(conversation);
        const lastSeen = participant?.last_seen_at ? new Date(participant.last_seen_at).getTime() : 0;
        const isOnline = !!lastSeen && (Date.now() - lastSeen) >= 0 && (Date.now() - lastSeen) <= 120000;
        item.innerHTML = `
            <div class="conversation-avatar-wrap">
                <div class="avatar"></div>
                ${isOnline ? '<span class="presence-dot is-online" role="img" aria-label="Çevrimiçi" title="Çevrimiçi"></span>' : ""}
            </div>
            <div class="conversation-details">
                <strong>${safeText(name)}</strong>
                <small>${safeText(conversation.last_message || "Mesajlaşmaya başlayın")}</small>
            </div>
            <div class="conversation-meta">
                ${conversation.last_message_at ? `<small>${safeText(formatTime(conversation.last_message_at))}</small>` : ""}
                ${unreadCount > 0 ? `<span class="unread-count" aria-label="${unreadCount} okunmamış mesaj">${unreadCount > 99 ? "99+" : unreadCount}</span>` : ""}
            </div>
            <div class="conversation-menu-wrap">
                <button type="button" class="conversation-menu-btn" aria-label="${safeText(name)} sohbet seçenekleri" aria-expanded="false">⋮</button>
                <div class="conversation-menu hidden">
                    <button type="button" data-chat-action="pin">${conversation.pinned_at ? "Sabitlemeyi kaldır" : "Sohbeti sabitle"}</button>
                    <button type="button" data-chat-action="archive">Arşive al</button>
                    <button type="button" data-chat-action="clear">Sohbeti temizle</button>
                    <button type="button" data-chat-action="delete" class="danger">Kalıcı sil</button>
                </div>
            </div>`;
        renderConversationListAvatar(item.querySelector(".avatar"), conversation);
        const menuButton = item.querySelector(".conversation-menu-btn");
        const menu = item.querySelector(".conversation-menu");
        menuButton.addEventListener("click", event => {
            event.stopPropagation();
            document.querySelectorAll(".conversation-menu").forEach(el => {
                if (el !== menu) {
                    el.classList.add("hidden");
                    el.closest(".conversation-menu-wrap")?.querySelector(".conversation-menu-btn")?.setAttribute("aria-expanded", "false");
                }
            });
            menu.classList.toggle("hidden");
            menuButton.setAttribute("aria-expanded", String(!menu.classList.contains("hidden")));
        });
        menu.addEventListener("click", event => event.stopPropagation());
        item.querySelector('[data-chat-action="pin"]').addEventListener("click", async event => {
            event.stopPropagation();
            menu.classList.add("hidden");
            menuButton.setAttribute("aria-expanded", "false");
            const shouldPin = !conversation.pinned_at;
            try {
                await api(`/api/conversations/${conversation.id}/pin`, { method: "POST", body: { pinned: shouldPin } });
                conversation.pinned_at = shouldPin ? new Date().toISOString() : null;
                conversations.sort((a, b) => {
                    const ap = a.pinned_at ? 1 : 0, bp = b.pinned_at ? 1 : 0;
                    if (ap !== bp) return bp - ap;
                    return new Date(b.last_message_at || b.created_at || 0) - new Date(a.last_message_at || a.created_at || 0);
                });
                renderConversations();
                toast(shouldPin ? "Sohbet listenin en üstüne sabitlendi." : "Sohbet sabitlemesi kaldırıldı.");
            } catch (error) { toast(error.message || "Sohbet sabitlenemedi."); }
        });
        item.querySelector('[data-chat-action="archive"]').addEventListener("click", async event => {
            event.stopPropagation(); menu.classList.add("hidden");
            try {
                await api(`/api/conversations/${conversation.id}/archive`, {method:"POST"});
                await loadConversations(); await loadConversations(true); toast("Sohbet arşivlendi.");
            } catch(error) { toast(error.message || "Sohbet arşivlenemedi."); }
        });
        item.querySelector('[data-chat-action="clear"]').addEventListener("click", async event => {
            event.stopPropagation(); menu.classList.add("hidden");
            if (!confirm("Bu sohbetin mesajları yalnızca sizin ekranınızdan temizlenecek. Karşı tarafın mesajları etkilenmeyecek. Devam edilsin mi?")) return;
            try {
                await api(`/api/conversations/${conversation.id}/clear`, {method:"POST"});
                if (currentConversation?.id === conversation.id) {
                    messageList.innerHTML = "";
                }
                await loadConversations();
                toast("Sohbet yalnızca sizin ekranınızda temizlendi.");
            } catch(error) { toast(error.message || "Sohbet temizlenemedi."); }
        });
        item.querySelector('[data-chat-action="delete"]').addEventListener("click", async event => {
            event.stopPropagation(); menu.classList.add("hidden");
            if (!confirm("Bu sohbet yalnızca sizin listenizden kalıcı olarak kaldırılacak. Diğer kişinin sohbeti ve arkadaşlığınız etkilenmez. Devam edilsin mi?")) return;
            try {
                await api(`/api/conversations/${conversation.id}`, {method:"DELETE"});
                if (currentConversation?.id === conversation.id) {
                    currentConversation = null;
                    document.getElementById("chatWindow")?.classList.add("hidden");
                    document.getElementById("welcomeScreen")?.classList.remove("hidden");
                }
                await loadConversations(); await loadConversations(true); toast("Sohbet listenizden kaldırıldı.");
            } catch(error) { toast(error.message || "Sohbet silinemedi."); }
        });
        item.addEventListener("click", event => {
            if (event.target.closest(".conversation-menu-wrap")) return;
            openConversation(conversation);
        });
        conversationList.appendChild(item);
    });
}

// Kullanıcı listesini çiz
function renderArchivedConversations() {
    archivedList.innerHTML = "";

    if (!archivedConversations.length) {
        archivedList.innerHTML =
            '<div class="empty-list">Arşivlenmiş sohbet bulunmuyor.</div>';
        return;
    }

    archivedConversations.forEach(conversation => {
        const item = document.createElement("div");
        item.className = "conversation-item";

        const name = getConversationName(conversation);

        item.innerHTML = `
            <div class="avatar"></div>

            <div class="conversation-details">
                <strong>${safeText(name)}</strong>
                <small>${safeText(conversation.last_message || "Mesajlaşmaya başlayın")}</small>
            </div>

            <div class="conversation-menu-wrap">
                <button type="button" class="conversation-menu-btn" aria-label="Sohbet seçenekleri">⋮</button>
                <div class="conversation-menu hidden">
                    <button type="button" class="unarchive-btn">Arşivden çıkar</button>
                    <button type="button" class="delete-chat-btn">Sohbeti sil</button>
                </div>
            </div>
        `;

        renderConversationListAvatar(item.querySelector(".avatar"), conversation);

        const menuButton = item.querySelector(".conversation-menu-btn");
        const menu = item.querySelector(".conversation-menu");

        menuButton.addEventListener("click", event => {
            event.stopPropagation();
            document.querySelectorAll(".conversation-menu").forEach(element => {
                if (element !== menu) element.classList.add("hidden");
            });
            menu.classList.toggle("hidden");
        });

        menu.addEventListener("click", event => event.stopPropagation());

        item.querySelector(".unarchive-btn").addEventListener("click", async event => {
            event.stopPropagation();

            try {
                await api(`/api/conversations/${conversation.id}/unarchive`, {
                    method: "POST"
                });

                await loadConversations(true);
                await loadConversations();
                toast("Sohbet arşivden çıkarıldı.");
            } catch (error) {
                toast(error.message || "İşlem gerçekleştirilemedi.");
            }
        });

        item.querySelector(".delete-chat-btn").addEventListener("click", async event => {
            event.stopPropagation();

            if (!confirm("Bu sohbeti kendi listenizden silmek istiyor musunuz?")) {
                return;
            }

            try {
                await api(`/api/conversations/${conversation.id}`, {
                    method: "DELETE"
                });

                await loadConversations(true);
                toast("Sohbet listenizden silindi.");
            } catch (error) {
                toast(error.message || "Sohbet silinemedi.");
            }
        });

        item.addEventListener("click", () => {
            openConversation(conversation);
        });

        archivedList.appendChild(item);
    });
}
function renderUsers() {
    userList.innerHTML = "";

    const searchInput = document.getElementById("searchInput");
    const term = searchInput.value.trim().toLocaleLowerCase("tr");

    if (!term) {
        userList.innerHTML =
            '<div class="empty-list">Kullan\u0131c\u0131 ad\u0131 yazarak aray\u0131n.</div>';
        return;
    }

    const filteredUsers = users.filter(user =>
        String(user.username || "").toLocaleLowerCase("tr").includes(term)
    );

    if (!filteredUsers.length) {
        userList.innerHTML =
            '<div class="empty-list">Kullan\u0131c\u0131 bulunamad\u0131.</div>';
        return;
    }

    filteredUsers.forEach(user => {
        const item = document.createElement("div");
        item.className = "conversation-item";

        item.innerHTML = `
            <div class="avatar">
                ${safeText(initials(user.full_name))}
            </div>
            <div class="conversation-details">
                <strong>${safeText(user.full_name)}</strong>
                <small>@${safeText(user.username)}</small>
            </div>
        `;

        item.addEventListener("click", () => {
            startDirect(user.id);
        });

        userList.appendChild(item);
    });
}


let groupFriendsCache = [];
function openGroupCreateModal() {
    const modal = document.getElementById("groupCreateModal");
    if (!modal) return;
    modal.classList.remove("hidden");
    document.getElementById("groupTitleInput").value = "";
    document.getElementById("groupCreateError").textContent = "";
    document.getElementById("groupFriendsList").innerHTML = '<div class="empty-list">Arkadaşlar yükleniyor...</div>';
    document.getElementById("groupSelectedCount").textContent = "0 kişi seçildi";
    loadGroupFriends();
    window.setTimeout(() => document.getElementById("groupTitleInput")?.focus(), 40);
}
function closeGroupCreateModal() {
    document.getElementById("groupCreateModal")?.classList.add("hidden");
}
function renderGroupFriendChoices() {
    const list = document.getElementById("groupFriendsList");
    if (!list) return;
    if (!groupFriendsCache.length) {
        list.innerHTML = '<div class="empty-list">Grup oluşturmak için önce arkadaş eklemelisin.</div>';
        return;
    }
    list.innerHTML = groupFriendsCache.map(user => {
        const name = user.full_name || user.username || "Kullanıcı";
        const avatar = user.avatar_url ? '<img src="' + safeText(user.avatar_url) + '" alt="">' : '<span>' + safeText(initials(name)) + '</span>';
        return '<label class="group-friend-option"><input type="checkbox" value="' + safeText(user.id) + '"><span class="group-friend-avatar">' + avatar + '</span><span class="group-friend-name"><strong>' + safeText(name) + '</strong><small>@' + safeText(user.username || "") + '</small></span><span class="group-friend-check">✓</span></label>';
    }).join("");
    list.querySelectorAll('input[type="checkbox"]').forEach(input => input.addEventListener("change", updateGroupSelectedCount));
}
async function loadGroupFriends() {
    try {
        const data = await api("/api/friends");
        groupFriendsCache = data.friends || [];
        renderGroupFriendChoices();
    } catch (error) {
        document.getElementById("groupFriendsList").innerHTML = '<div class="empty-list">' + safeText(error.message || "Arkadaşlar yüklenemedi.") + '</div>';
    }
}
function updateGroupSelectedCount() {
    const count = document.querySelectorAll("#groupFriendsList input[type='checkbox']:checked").length;
    const label = document.getElementById("groupSelectedCount");
    if (label) label.textContent = count + " kişi seçildi";
}
async function submitGroupCreate(event) {
    event.preventDefault();
    const title = document.getElementById("groupTitleInput").value.trim();
    const user_ids = [...document.querySelectorAll("#groupFriendsList input[type='checkbox']:checked")].map(input => input.value);
    const button = document.getElementById("submitGroupCreate");
    const errorBox = document.getElementById("groupCreateError");
    errorBox.textContent = "";
    if (!title) { errorBox.textContent = "Grup adı gerekli."; return; }
    if (!user_ids.length) { errorBox.textContent = "En az bir arkadaş seçmelisin."; return; }
    button.disabled = true;
    button.textContent = "Oluşturuluyor...";
    try {
        const data = await api("/api/conversations/group", {
            method: "POST",
            body: JSON.stringify({ title, user_ids })
        });
        closeGroupCreateModal();
        activeTab = "chats";
        document.querySelectorAll(".tab").forEach(tab => tab.classList.toggle("active", tab.dataset.tab === "chats"));
        conversationList.classList.remove("hidden");
        userList.classList.add("hidden");
        archivedList.classList.add("hidden");
        document.getElementById("friendsPanel")?.classList.add("hidden");
        await loadConversations();
        const conversation = conversations.find(item => String(item.id) === String(data.conversation_id));
        if (conversation) await openConversation(conversation);
        toast("Grup oluşturuldu.");
    } catch (error) {
        errorBox.textContent = error.message || "Grup oluşturulamadı.";
    } finally {
        button.disabled = false;
        button.textContent = "Grubu oluştur";
    }
}

// Birebir sohbet başlat
let activeFriendView = "friends";
let friendSearchTimer = null;

function openFriendFinderModal() {
    const modal = document.getElementById("friendFinderModal");
    const input = document.getElementById("friendSearchInput");
    const results = document.getElementById("friendFinderResults");
    if (!modal || !input || !results) return;
    modal.classList.remove("hidden");
    input.value = "";
    results.innerHTML = '<div class="empty-list">Aramak için en az 2 karakter yazın.</div>';
    window.setTimeout(() => input.focus(), 40);
}

function closeFriendFinderModal() {
    document.getElementById("friendFinderModal")?.classList.add("hidden");
}

async function openFriendsPanel(view = "friends") {
    if (view === "search") {
        openFriendFinderModal();
        return;
    }
    activeTab = "friends";
    conversationList.classList.add("hidden");
    userList.classList.add("hidden");
    archivedList.classList.add("hidden");
    document.getElementById("friendsPanel").classList.remove("hidden");
    await refreshFriendCounts();
    document.querySelectorAll(".tab").forEach(tab => {
        tab.classList.toggle("active", tab.dataset.tab === "friends");
    });
    await setFriendView(view);
}


// Arkadaş ve sekme adetlerini güncelle
async function refreshFriendCounts() {
    const endpoints = [
        { url: "/api/friends", key: "friends", id: "friendCount" },
        { url: "/api/friends/requests/incoming", key: "requests", id: "incomingCount" },
        { url: "/api/friends/requests/outgoing", key: "requests", id: "outgoingCount" },
        { url: "/api/friends/blocks", key: "users", id: "blocksCount" }
    ];

    let totalFriends = 0;

    await Promise.all(endpoints.map(async item => {
        try {
            const data = await api(item.url);
            const count = Array.isArray(data[item.key]) ? data[item.key].length : 0;

            const element = document.getElementById(item.id);
            if (element) element.textContent = `(${count})`;

            if (item.id === "friendCount") totalFriends = count;
        } catch (error) {
            console.warn(item.url, "sayacı güncellenemedi:", error);
        }
    }));}

function refreshChatTabCounts() {
    const unread = conversations.reduce(
        (sum, item) => sum + Number(item.unread_count || 0), 0
    );

    const chatsCount = document.getElementById("chatsTabCount");
    const archivedCount = document.getElementById("archivedTabCount");

    if (chatsCount) {
        chatsCount.textContent = unread > 99 ? "99+" : String(unread);
        chatsCount.hidden = unread <= 0;
    }
    const archivedTotal = archivedConversations.length;
    if (archivedCount) {
        archivedCount.textContent = archivedTotal > 99 ? "99+" : String(archivedTotal);
        archivedCount.hidden = archivedTotal <= 0;
    }
}
async function setFriendView(view) {
    activeFriendView = view;

    document.querySelectorAll(".friend-nav").forEach(button => {
        button.classList.toggle("active", button.dataset.friendView === view);
    });

    const content = document.getElementById("friendsListContent");
    content.innerHTML = '<div class="empty-list">Yükleniyor...</div>';

    try {
        let data;

        if (view === "friends") {
            data = await api("/api/friends");
            renderFriendItems(data.friends || [], "friends");
        } else if (view === "incoming") {
            data = await api("/api/friends/requests/incoming");
            renderFriendItems(data.requests || [], "incoming");
        } else if (view === "outgoing") {
            data = await api("/api/friends/requests/outgoing");
            renderFriendItems(data.requests || [], "outgoing");
        } else if (view === "blocks") {
            data = await api("/api/friends/blocks");
            renderFriendItems(data.users || [], "blocks");
        }
    } catch (error) {
        content.innerHTML = "";
        toast(error.message);
    }
}

function renderFriendItems(items, type, targetId = "friendsListContent") {
    const content = document.getElementById(targetId);
    if (!content) return;
    content.innerHTML = "";

    if (!items.length) {
        const messages = {
            friends: "Henüz kişilerinizde kimse yok.",
            incoming: "Bekleyen gelen arkadaşlık isteği yok.",
            outgoing: "Bekleyen gönderilmiş istek yok.",
            blocks: "Engellediğiniz kullanıcı yok."
        };
        content.innerHTML = `<div class="empty-list">${messages[type]}</div>`;
        return;
    }

    items.forEach(item => {
        const user = type === "incoming" || type === "outgoing"
            ? { id: item.user_id, username: item.username, full_name: item.full_name, avatar_url: item.avatar_url }
            : item;

        const row = document.createElement("div");
        row.className = "friend-contact-card";

        let actions = "";

        if (type === "search") {
            actions = `<button class="friend-action-btn" data-action="request" data-user-id="${safeText(user.id)}">İstek gönder</button>`;
        } else if (type === "incoming") {
            actions = `
                <button class="friend-action-btn" data-action="accept" data-request-id="${safeText(item.id)}">Kabul et</button>
                <button class="friend-action-btn secondary" data-action="reject" data-request-id="${safeText(item.id)}">Reddet</button>`;
        } else if (type === "outgoing") {
            actions = `<button class="friend-action-btn secondary" data-action="cancel" data-request-id="${safeText(item.id)}">Geri çek</button>`;
        } else if (type === "friends") {
            actions = `
                <button class="friend-action-btn secondary" data-action="message" data-user-id="${safeText(user.id)}">Mesaj gönder</button>
                <button class="friend-action-btn secondary" data-action="audio-call" data-user-id="${safeText(user.id)}">Sesli ara</button>
                <button class="friend-action-btn secondary" data-action="video-call" data-user-id="${safeText(user.id)}">Görüntülü ara</button>
                <button class="friend-action-btn danger" data-action="remove" data-user-id="${safeText(user.id)}">Arkadaşlıktan çıkar</button>
                <button class="friend-action-btn danger" data-action="block" data-user-id="${safeText(user.id)}">Engelle</button>`;
        } else if (type === "blocks") {
            actions = `<button class="friend-action-btn secondary" data-action="unblock" data-user-id="${safeText(user.id)}">Engeli kaldır</button>`;
        }

        const isSearchResult = type === "search";
        row.innerHTML = `
            <div class="avatar">${safeText(initials(user.full_name || user.username))}</div>
            <div class="conversation-details">
                <strong>${safeText(user.full_name || user.username)}</strong>
                <small>@${safeText(user.username)}</small>
            </div>
            ${isSearchResult ? "" : '<button type="button" class="friend-actions-toggle" aria-expanded="false" aria-label="İşlemleri aç">⋮</button>'}
            <div class="friend-item-actions ${isSearchResult ? "" : "hidden"}">${actions}</div>
        `;

        content.appendChild(row);
    });
}
async function searchFriendUsers(term, targetId = "friendFinderResults") {
    const content = document.getElementById(targetId);
    if (!content) return;
    if (term.trim().length < 2) {
        content.innerHTML = '<div class="empty-list">Aramak için en az 2 karakter yazın.</div>';
        return;
    }
    content.innerHTML = '<div class="empty-list">Aranıyor...</div>';
    try {
        const data = await api("/api/friends/search?q=" + encodeURIComponent(term.trim()));
        renderFriendItems(data.users || [], "search", targetId);
    } catch (error) {
        content.innerHTML = '<div class="empty-list">Arama yapılamadı. Tekrar deneyin.</div>';
        toast(error.message);
    }
}

document.querySelectorAll(".friend-nav").forEach(button => {
    button.addEventListener("click", () => setFriendView(button.dataset.friendView));
});

document.getElementById("friendSearchInput").addEventListener("input", event => {
    clearTimeout(friendSearchTimer);
    const term = event.target.value;
    friendSearchTimer = setTimeout(() => searchFriendUsers(term, "friendFinderResults"), 300);
});
document.getElementById("closeFriendFinder")?.addEventListener("click", closeFriendFinderModal);
document.getElementById("friendFinderModal")?.addEventListener("click", event => {
    if (event.target.id === "friendFinderModal") closeFriendFinderModal();
});
document.addEventListener("keydown", event => {
    if (event.key === "Escape") closeFriendFinderModal();
});
document.getElementById("friendsAddBtn")?.addEventListener("click", openFriendFinderModal);


// Açık üç nokta işlem menüsünü, menü dışındaki herhangi bir yere basıldığında kapat.
if (!document.documentElement.dataset.friendMenuOutside) {
    document.addEventListener("click", event => {
        if (event.target.closest("#friendsListContent .friend-actions-toggle, #friendsListContent .friend-item-actions")) return;
        document.querySelectorAll("#friendsListContent .friend-item-actions:not(.hidden)").forEach(panel => {
            panel.classList.add("hidden");
            const card = panel.closest(".friend-contact-card");
            card?.querySelector(".friend-actions-toggle")?.setAttribute("aria-expanded", "false");
        });
    });
    document.documentElement.dataset.friendMenuOutside = "1";
}

async function handleFriendResultAction(event) {
    const toggle = event.target.closest(".friend-actions-toggle");
    if (toggle) {
        const card = toggle.closest(".friend-contact-card");
        const panel = card.querySelector(".friend-item-actions");
        const opening = panel.classList.contains("hidden");

        panel.classList.toggle("hidden", !opening);
        toggle.setAttribute("aria-expanded", String(opening));
        toggle.textContent = "⋮";
        return;
    }
    const button = event.target.closest("[data-action]");
    if (!button) return;

    const action = button.dataset.action;
    const userId = button.dataset.userId;
    const requestId = button.dataset.requestId;

    try {
        if (action === "request") {
            await api("/api/friends/requests", {
                method: "POST",
                body: JSON.stringify({ user_id: userId })
            });
            toast("Arkadaslik istegi gonderildi.");
            await searchFriendUsers(document.getElementById("friendSearchInput").value, "friendFinderResults");
        } else if (action === "accept") {
            await api(`/api/friends/requests/${requestId}/accept`, { method: "POST" });
            toast("Arkadaslik istegi kabul edildi.");
            await setFriendView("incoming");
        } else if (action === "reject") {
            await api(`/api/friends/requests/${requestId}/reject`, { method: "POST" });
            toast("Istek reddedildi.");
            await setFriendView("incoming");
        } else if (action === "cancel") {
            await api(`/api/friends/requests/${requestId}`, { method: "DELETE" });
            toast("Gonderilen istek geri cekildi.");
            await setFriendView("outgoing");
        } else if (action === "message") {
            await startDirect(userId);
        } else if (action === "audio-call" || action === "video-call") {
            await startDirect(userId);
            if (currentConversation) await startCall(action === "audio-call" ? "audio" : "video");
        } else if (action === "remove") {
            if (!confirm("Bu kisiyi arkadas listenizden silmek istiyor musunuz?")) return;
            await api(`/api/friends/${userId}`, { method: "DELETE" });
            toast("Kisi listenizden silindi.");
            await setFriendView("friends");
        } else if (action === "block") {
            if (!confirm("Bu kullaniciyi engellemek istiyor musunuz?")) return;
            await api(`/api/friends/blocks/${userId}`, { method: "POST" });
            toast("Kullanici engellendi.");
            await setFriendView("friends");
        } else if (action === "unblock") {
            await api(`/api/friends/blocks/${userId}`, { method: "DELETE" });
            toast("Engel kaldirildi.");
            await setFriendView("blocks");
        }
    } catch (error) {
        toast(error.message || "Islem tamamlanamadi.");
    }
}

document.getElementById("friendsListContent").addEventListener("click", handleFriendResultAction);
document.getElementById("friendFinderResults").addEventListener("click", handleFriendResultAction);

socket.on("friend_request_received", () => {
    toast("Yeni bir arkadaşlık isteğiniz var.");
    refreshFriendCounts();
    if (activeFriendView === "incoming" &&
        !document.getElementById("friendsPanel").classList.contains("hidden")) {
        setFriendView("incoming");
    }
});

socket.on("friend_request_updated", () => {
    refreshFriendCounts();
    if (!document.getElementById("friendsPanel").classList.contains("hidden")) {
        setFriendView(activeFriendView);
    }
});
async function startDirect(userId) {
    try {
        const data = await api("/api/conversations/direct", {
            method: "POST",
            body: JSON.stringify({ user_id: userId })
        });

        const id = data.conversation_id ||
            data.conversation?.id ||
            data.id;

        await loadConversations();

        const conversation = conversations.find(
            item => String(item.id) === String(id)
        );

        if (conversation) {
            await openConversation(conversation);
        } else {
            toast("Sohbet oluşturuldu ancak listeye alınamadı.");
        }

    } catch (error) {
        toast(error.message);
    }
}

// Sohbeti aç
async function openConversation(conversation) {
    currentConversation = conversation;
    stopTyping();

    clearAttachmentPreview();

    welcomeScreen.classList.add("hidden");
    chatWindow.classList.remove("hidden");
    app.classList.add("chat-open");

    document.getElementById("chatName").textContent =
        getConversationName(conversation);

    renderConversationListAvatar(
        document.getElementById("chatAvatar"),
        conversation
    );

    document.getElementById("chatStatus").textContent = (currentConversation?.participants || []).find(p => String(p.id) !== String(currentUser?.id))?.phone || "";
    document.getElementById("conversationInfoPanel")?.classList.add("hidden");
    renderConversationInfoPanel();

    renderConversations();
        refreshChatTabCounts();

    messageList.innerHTML = "";

    try {
        socket.emit("join_conversation", conversation.id);

        const data = await api(
            `/api/conversations/${conversation.id}/messages`
        );

        if (currentConversation?.id !== conversation.id) return;

        messageList.innerHTML = "";

        const messages = data.messages || [];

        messages.forEach(addMessage);
        await loadConversationCallHistory(conversation.id, true);

        messages.forEach(message => {
            if (message.sender_id !== currentUser.id) {
                markMessageRead(message);
            }
        });

        messageList.scrollTop = messageList.scrollHeight;

        await loadConversations();

    } catch (error) {
        toast(error.message);
    }
}

// Dosya URL'si
function getAttachmentUrl(filename) {
    return `/api/uploads/file/${encodeURIComponent(filename)}`;
}

// Mesajı ekrana ekle
function createMessageActions(message, isMine) {
    if (!currentConversation || message.deleted_at) return null;

    const wrapper = document.createElement("div");
    wrapper.className = "message-action-wrapper";

    const menu = document.createElement("div");
    menu.className = "message-action-menu hidden";

    const iconPaths = {
        reply: ["M10 15 5 10l5-5", "M5 10h8a6 6 0 0 1 6 6v1"],
        forward: ["M14 7 19 12l-5 5", "M19 12H9a5 5 0 0 0-5 5"],
        copy: ["M8 8h11v13H8z", "M5 16H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"],
        edit: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"],
        delete: ["M3 6h18", "M8 6V4h8v2", "M19 6l-1 14H6L5 6", "M10 11v5", "M14 11v5"]
    };

    function addOption(label, iconName, callback, danger = false) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "message-action-item" + (danger ? " danger" : "");

        const icon = document.createElement("span");
        icon.className = "message-action-icon";
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("width", "17");
        svg.setAttribute("height", "17");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", "1.8");
        svg.setAttribute("stroke-linecap", "round");
        svg.setAttribute("stroke-linejoin", "round");
        (iconPaths[iconName] || []).forEach(d => {
            const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
            path.setAttribute("d", d);
            svg.appendChild(path);
        });
        icon.appendChild(svg);

        const text = document.createElement("span");
        text.textContent = label;
        button.append(icon, text);

        button.addEventListener("click", async event => {
            event.stopPropagation();
            menu.classList.add("hidden");
            wrapper.classList.remove("is-open");
            await callback();
        });
        menu.appendChild(button);
    }

    addOption("Yanıtla", "reply", async () => {
        toast("Yanıtlama özelliğini sonraki aşamada etkinleştireceğiz.");
    });

    addOption("İlet", "forward", async () => {
        toast("İletme özelliğini sonraki aşamada etkinleştireceğiz.");
    });

    if (message.message_type === "text") {
        addOption("Kopyala", "copy", async () => {
            try {
                await navigator.clipboard.writeText(message.content || "");
                toast("Mesaj kopyalandı.");
            } catch {
                toast("Mesaj kopyalanamadı.");
            }
        });
    }

    if (isMine && message.message_type === "text") {
        addOption("Düzenle", "edit", async () => {
            const overlay = document.createElement("div");
            overlay.className = "pia-message-edit-overlay";
            overlay.innerHTML = '<section class="pia-message-edit-dialog" role="dialog" aria-modal="true" aria-label="Mesajı düzenle"><div class="pia-message-edit-title">Mesajı düzenle</div><textarea class="pia-message-edit-input" maxlength="5000"></textarea><div class="pia-message-edit-actions"><button type="button" class="pia-message-edit-cancel">Vazgeç</button><button type="button" class="pia-message-edit-save">Kaydet</button></div></section>';
            const input = overlay.querySelector("textarea");
            input.value = message.content || "";
            document.body.appendChild(overlay);
            requestAnimationFrame(() => {
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
            });

            const close = () => overlay.remove();
            overlay.addEventListener("click", event => {
                if (event.target === overlay) close();
            });
            overlay.querySelector(".pia-message-edit-cancel").addEventListener("click", close);
            overlay.querySelector(".pia-message-edit-save").addEventListener("click", async event => {
                const updated = input.value.trim();
                if (!updated) {
                    toast("Mesaj boş olamaz.");
                    input.focus();
                    return;
                }
                if (updated === (message.content || "")) {
                    close();
                    return;
                }
                const save = event.currentTarget;
                save.disabled = true;
                save.textContent = "Kaydediliyor…";
                try {
                    await api(`/api/conversations/${currentConversation.id}/messages/${message.id}`, {
                        method: "PUT",
                        body: JSON.stringify({ content: updated })
                    });
                    message.content = updated;
                    const messageElement = document.querySelector(`[data-message-id="${message.id}"]`);
                    const messageContent = messageElement?.querySelector(".message-content");
                    if (messageContent) {
                        messageContent.textContent = updated;
                        const editedLabel = document.createElement("small");
                        editedLabel.className = "message-edited";
                        editedLabel.textContent = "Düzenlendi";
                        messageContent.appendChild(editedLabel);
                    }
                    close();
                    toast("Mesaj güncellendi.");
                } catch (error) {
                    save.disabled = false;
                    save.textContent = "Kaydet";
                    toast(error.message || "Mesaj düzenlenemedi.");
                }
            });
        });
    }

    if (isMine) {
        addOption("Mesajı sil", "delete", async () => {
            if (!confirm("Bu mesajı herkesten silmek istiyor musunuz?")) return;
            try {
                await api(`/api/conversations/${currentConversation.id}/messages/${message.id}`, {
                    method: "DELETE"
                });
                const messageElement = document.querySelector(`[data-message-id="${message.id}"]`);
                const messageContent = messageElement?.querySelector(".message-content");
                if (messageContent) messageContent.textContent = "Bu mesaj silindi.";
                messageElement?.querySelector(".message-action-wrapper")?.remove();
                toast("Mesaj herkesten silindi.");
            } catch (error) {
                toast(error.message || "Mesaj silinemedi.");
            }
        }, true);
    }

    function openMenu() {
        document.querySelectorAll(".message-action-menu").forEach(item => {
            if (item !== menu) item.classList.add("hidden");
        });
        menu.classList.remove("hidden");
        wrapper.classList.add("is-open");
    }

    menu.addEventListener("click", event => event.stopPropagation());

    if (!document.documentElement.dataset.messageMenuOutside) {
        document.addEventListener("click", event => {
            if (!event.target.closest(".message-action-wrapper")) {
                document.querySelectorAll(".message-action-menu").forEach(item => item.classList.add("hidden"));
                document.querySelectorAll(".message-action-wrapper").forEach(item => item.classList.remove("is-open"));
            }
        });
        document.documentElement.dataset.messageMenuOutside = "1";
    }

    wrapper.append(menu);
    return wrapper;
}
function attachMessageLongPress(messageElement, actions) {
    if (!messageElement || !actions) return;
    const menu = actions.querySelector(".message-action-menu");
    if (!menu) return;

    let holdTimer = null;
    let startX = 0;
    let startY = 0;
    let longPressOpened = false;

    const openMenu = () => {
        document.querySelectorAll(".message-action-menu").forEach(item => {
            if (item !== menu) {
                item.classList.add("hidden");
                item.style.left = "";
                item.style.top = "";
            }
        });
        document.querySelectorAll(".message-action-wrapper").forEach(item => {
            if (item !== actions) item.classList.remove("is-open");
        });

        // Menüyü seçilen mesaj balonunun yanına, ekranın içinde konumlandır.
        menu.classList.remove("hidden");
        // CSS'teki eski mobil bottom/right kurallari !important oldugundan,
        // koordinatlari da important onceligiyle yazarak alt saga sabitlenmesini engelle.
        menu.style.setProperty("position", "fixed", "important");
        menu.style.setProperty("right", "auto", "important");
        menu.style.setProperty("bottom", "auto", "important");
        menu.style.setProperty("transform", "none", "important");
        menu.style.setProperty("max-height", "min(48vh, 360px)", "important");
        menu.style.setProperty("overflow-y", "auto", "important");
        menu.style.setProperty("z-index", "9999", "important");

        const rect = messageElement.getBoundingClientRect();
        const vw = document.documentElement.clientWidth;
        const vh = document.documentElement.clientHeight;
        const menuRect = menu.getBoundingClientRect();
        const width = Math.min(menuRect.width || 190, vw - 28);
        const height = Math.min(menuRect.height || 180, Math.floor(vh * 0.48));
        const left = Math.max(14, Math.min(rect.left, vw - width - 14));
        const below = vh - rect.bottom;
        const top = below >= height + 14
            ? rect.bottom + 8
            : Math.max(12, rect.top - height - 8);

        menu.style.setProperty("left", left + "px", "important");
        menu.style.setProperty("top", top + "px", "important");
        actions.classList.add("is-open");
        longPressOpened = true;
        if (navigator.vibrate) navigator.vibrate(18);
    };

    const cancelHold = () => {
        if (holdTimer) clearTimeout(holdTimer);
        holdTimer = null;
    };

    // iOS Safari/PWA için Touch Events: pointerdown tek başına güvenilir değil.
    messageElement.addEventListener("touchstart", event => {
        if (event.touches.length !== 1) return;
        if (event.target.closest(".message-action-menu, button, a, audio, video, input")) return;

        const touch = event.touches[0];
        startX = touch.clientX;
        startY = touch.clientY;
        longPressOpened = false;
        cancelHold();

        holdTimer = setTimeout(() => {
            holdTimer = null;
            openMenu();
        }, 500);
    }, { passive: true });

    messageElement.addEventListener("touchmove", event => {
        if (!holdTimer || !event.touches.length) return;
        const touch = event.touches[0];
        if (Math.abs(touch.clientX - startX) > 10 || Math.abs(touch.clientY - startY) > 10) {
            cancelHold();
        }
    }, { passive: true });

    messageElement.addEventListener("touchend", cancelHold, { passive: true });
    messageElement.addEventListener("touchcancel", cancelHold, { passive: true });

    // Masaüstü ve destekleyen tarayıcılar için pointer fallback.
    let pointerTimer = null;
    let pointerX = 0;
    let pointerY = 0;
    messageElement.addEventListener("pointerdown", event => {
        if (event.pointerType !== "mouse" || event.button !== 0) return;
        if (event.target.closest(".message-action-menu, button, a, audio, video, input")) return;
        pointerX = event.clientX;
        pointerY = event.clientY;
        clearTimeout(pointerTimer);
        pointerTimer = setTimeout(openMenu, 500);
    });
    messageElement.addEventListener("pointermove", event => {
        if (pointerTimer && (Math.abs(event.clientX - pointerX) > 10 || Math.abs(event.clientY - pointerY) > 10)) {
            clearTimeout(pointerTimer);
            pointerTimer = null;
        }
    });
    ["pointerup", "pointercancel", "pointerleave"].forEach(type => {
        messageElement.addEventListener(type, () => {
            clearTimeout(pointerTimer);
            pointerTimer = null;
        });
    });

    messageElement.addEventListener("contextmenu", event => {
        event.preventDefault();
        openMenu();
    });
}

function addMessage(message) {
    if (!message?.id) return;

    if (document.querySelector(
        `[data-message-id="${message.id}"]`
    )) {
        return;
    }

    const isMine = String(message.sender_id) === String(currentUser.id);

    const element = document.createElement("div");

    element.className = "message" + (isMine ? " mine" : "");
    element.dataset.messageId = message.id;
    element.dataset.timestamp = String(new Date(message.created_at).getTime());

    // Grup sohbetlerinde gönderen adını mesaj balonunun üstünde göster.
    if (currentConversation?.type === "group") {
        const sender = document.createElement("div");
        sender.className = "message-sender";
        sender.textContent = isMine
            ? "Sen"
            : (message.sender_name || message.full_name || "Kullanıcı");
        element.appendChild(sender);
    }

    const content = document.createElement("div");
    content.className = "message-content";

    // Fotoğraf
    if (
        message.message_type === "image" &&
        message.attachment_url
    ) {
        const img = document.createElement("img");

        img.src = getAttachmentUrl(message.attachment_url);
        img.alt = message.attachment_name || "Fotoğraf";
        img.className = "message-image";
        img.loading = "lazy";

        img.addEventListener("click", () => {
            window.open(img.src, "_blank", "noopener");
        });

        content.appendChild(img);

        if (message.content) {
            const caption = document.createElement("div");
            caption.textContent = message.content;
            content.appendChild(caption);
        }    // Video
    } else if (
        message.message_type === "video" &&
        message.attachment_url
    ) {
        const video = document.createElement("video");
        video.src = getAttachmentUrl(message.attachment_url);
        video.className = "message-video";
        video.controls = true;
        video.playsInline = true;
        video.preload = "metadata";
        content.appendChild(video);

        if (message.content) {
            const caption = document.createElement("div");
            caption.textContent = message.content;
            content.appendChild(caption);
        }

    // Ses
    } else if (
        message.message_type === "audio" &&
        message.attachment_url
    ) {
        const audio = document.createElement("audio");
        audio.src = getAttachmentUrl(message.attachment_url);
        audio.className = "message-audio";
        audio.controls = true;
        audio.preload = "metadata";
        content.appendChild(audio);

        if (message.content) {
            const caption = document.createElement("div");
            caption.textContent = message.content;
            content.appendChild(caption);
        }

    // PDF ve diğer belgeler
    } else if (
        message.message_type === "file" &&
        message.attachment_url
    ) {
        const link = document.createElement("a");

        link.href = getAttachmentUrl(message.attachment_url);
        link.textContent = "📎 " + (message.attachment_name || "Dosya");
        link.className = "message-file";
        link.target = "_blank";
        link.rel = "noopener";

        content.appendChild(link);

        if (message.content) {
            const caption = document.createElement("div");
            caption.textContent = message.content;
            content.appendChild(caption);
        }

    // Normal metin
    } else {
        content.textContent = message.content || "";
        element.classList.add("has-text");
        content.classList.add("message-text-content");
    }

    const footer = document.createElement("div");
    footer.className = "message-footer";

    const time = document.createElement("span");
    time.className = "message-time";
    time.textContent = formatTime(message.created_at);

    footer.appendChild(time);

    if (isMine) {
        const tick = document.createElement("span");

        tick.className = "message-tick";

        if (message.is_read === true) {
            tick.classList.add("read");
            tick.textContent = "✓✓";
        } else {
            tick.textContent = "✓";
        }

        footer.appendChild(tick);
    }

    element.appendChild(content);

    const actions = createMessageActions(message, isMine);
    if (actions) {
        element.appendChild(actions);
        attachMessageLongPress(element, actions);
    }

    element.appendChild(footer);

    messageList.appendChild(element);

    messageList.scrollTop = messageList.scrollHeight;
}

// Mesaj okundu bilgisi
function markMessageRead(message) {
    if (!message?.id || !currentConversation) return;
    if (message.sender_id === currentUser.id) return;

    socket.emit("mark_read", {
        conversation_id: currentConversation.id,
        message_id: message.id
    });
}

// Metin mesajı gönder
function sendMessage() {
    const input = document.getElementById("messageInput");
    const content = input.value.trim();

    if (!content || !currentConversation) return;

    socket.emit("send_message", {
        conversation_id: currentConversation.id,
        content
    }, response => {
        if (!response?.success) {
            toast(response?.message || "Mesaj gönderilemedi.");
            return;
        }

        // Sunucu onayını alan mesajı gönderen ekranda da anında göster.
        // Socket olayı aynı anda gelirse addMessage kimlik kontrolüyle tekrarı engeller.
        if (response.message) {
            addMessage(response.message);
            refreshOpenConversationMedia(response.message);
        }

        input.value = "";
        input.style.height = "auto";
    });
}

// Dosya türü kontrolü
function validateAttachment(file) {
    const allowedExtensions = [
        ".jpg", ".jpeg", ".png", ".gif", ".webp",
        ".pdf", ".doc", ".docx", ".xls", ".xlsx",
        ".mp4", ".webm", ".mov", ".mp3", ".wav", ".m4a", ".ogg"
    ];

    const extension = "." + file.name.split(".").pop().toLowerCase();

    if (!allowedExtensions.includes(extension)) {
        toast("Bu dosya türüne izin verilmiyor.");
        return false;
    }

    if (file.size > 10 * 1024 * 1024) {
        toast("Dosya boyutu en fazla 10 MB olabilir.");
        return false;
    }

    if (file.size === 0) {
        toast("Boş dosya gönderilemez.");
        return false;
    }

    return true;
}

// Dosya ikonunu belirle
function getFileIcon(filename) {
    const ext = filename.split(".").pop().toLowerCase();

    if (["mp4", "webm", "mov"].includes(ext)) return "🎬";
    if (["mp3", "wav", "m4a", "ogg"].includes(ext)) return "🎵";
    if (ext === "pdf") return "📕";
    if (["doc", "docx"].includes(ext)) return "📘";
    if (["xls", "xlsx"].includes(ext)) return "📗";

    return "📄";
}

// Dosya önizlemesini göster
function showAttachmentPreview(file) {
    const preview = document.getElementById("attachmentPreview");
    const previewImage = document.getElementById("attachmentPreviewImage");
    const previewFile = document.getElementById("attachmentPreviewFile");
    const previewVideo = document.getElementById("attachmentPreviewVideo");
    const previewAudio = document.getElementById("attachmentPreviewAudio");
    const fileName = document.getElementById("attachmentFileName");
    const fileSize = document.getElementById("attachmentFileSize");
    const fileIcon = document.getElementById("attachmentFileIcon");
    const caption = document.getElementById("attachmentCaption");

    if (!preview || !previewImage || !previewFile) {
        toast("Dosya önizleme alanı bulunamadı.");
        return;
    }

    clearAttachmentPreview();
    selectedAttachment = file;

    const extension = "." + file.name.split(".").pop().toLowerCase();
    const isImage = [".jpg", ".jpeg", ".png", ".gif", ".webp"].includes(extension);
    const isVideo = [".mp4", ".webm", ".mov"].includes(extension);
    const isAudio = [".mp3", ".wav", ".m4a", ".ogg"].includes(extension);

    if (isImage || isVideo || isAudio) {
        attachmentObjectUrl = URL.createObjectURL(file);
    }

    if (isImage) {
        previewImage.src = attachmentObjectUrl;
        previewImage.classList.remove("hidden");
    } else if (isVideo && previewVideo) {
        previewVideo.src = attachmentObjectUrl;
        previewVideo.classList.remove("hidden");
    } else if (isAudio && previewAudio) {
        previewAudio.src = attachmentObjectUrl;
        previewAudio.classList.remove("hidden");
    } else {
        fileName.textContent = file.name;
        fileSize.textContent = formatFileSize(file.size);
        fileIcon.textContent = getFileIcon(file.name);
        previewFile.classList.remove("hidden");
    }

    if (caption) caption.value = "";
    preview.classList.remove("hidden");

    const sendButton = document.getElementById("sendAttachmentBtn");
    if (sendButton) sendButton.disabled = false;
}

// Önizlemeyi temizle
function clearAttachmentPreview() {
    selectedAttachment = null;

    const preview = document.getElementById("attachmentPreview");
    const previewImage = document.getElementById("attachmentPreviewImage");
    const previewFile = document.getElementById("attachmentPreviewFile");
    const previewVideo = document.getElementById("attachmentPreviewVideo");
    const previewAudio = document.getElementById("attachmentPreviewAudio");
    const fileInput = document.getElementById("fileInput");

    if (preview) preview.classList.add("hidden");

    if (previewImage) {
        previewImage.classList.add("hidden");
        previewImage.removeAttribute("src");
    }

    if (previewVideo) {
        previewVideo.pause();
        previewVideo.removeAttribute("src");
        previewVideo.load();
        previewVideo.classList.add("hidden");
    }

    if (previewAudio) {
        previewAudio.pause();
        previewAudio.removeAttribute("src");
        previewAudio.load();
        previewAudio.classList.add("hidden");
    }

    if (previewFile) previewFile.classList.add("hidden");

    if (attachmentObjectUrl) {
        URL.revokeObjectURL(attachmentObjectUrl);
        attachmentObjectUrl = null;
    }

    const caption = document.getElementById("attachmentCaption");
    if (caption) caption.value = "";

    if (fileInput) fileInput.value = "";

    const sendButton = document.getElementById("sendAttachmentBtn");
    if (sendButton) {
        sendButton.disabled = false;
        sendButton.textContent = "Gönder ➤";
    }
}
// Dosyayı gönder
async function sendAttachment() {
    if (!selectedAttachment || !currentConversation) {
        toast("Gönderilecek dosya bulunamadı.");
        return;
    }

    const file = selectedAttachment;
    const conversationId = currentConversation.id;

    const caption = document.getElementById("attachmentCaption").value.trim();

    const formData = new FormData();

    formData.append("file", file);
    formData.append("caption", caption);

    const sendButton = document.getElementById("sendAttachmentBtn");

    sendButton.disabled = true;
    sendButton.textContent = "Gönderiliyor...";

    try {
        const data = await api(
            `/api/uploads/${conversationId}`,
            {
                method: "POST",
                body: formData
            }
        );

        if (data.message && currentConversation?.id === conversationId) {
            addMessage(data.message);
        }

        clearAttachmentPreview();

        await loadConversations();

        toast("Dosya başarıyla gönderildi.");

    } catch (error) {
        sendButton.disabled = false;
        sendButton.textContent = "Gönder ➤";
        toast(error.message);
    }
}

// Yeni gruba eklendiğinde sohbet listesini yenile
socket.on("conversation_added", () => { loadConversations().catch(() => {}); });

socket.on("conversation_member_changed", data => {
    if (!data?.conversation_id || String(currentConversation?.id) !== String(data.conversation_id)) { loadConversations().catch(() => {}); return; }
    if (String(data.removed_user_id) === String(currentUser?.id)) {
        currentConversation = null;
        document.getElementById("conversationInfoPanel")?.classList.add("hidden");
        chatWindow.classList.add("hidden"); welcomeScreen.classList.remove("hidden"); app.classList.remove("chat-open"); messageList.innerHTML = "";
        toast("Bu gruptan çıkarıldınız.");
    } else {
        currentConversation.participants = (currentConversation.participants || []).filter(user => String(user.id) !== String(data.removed_user_id));
        if (!document.getElementById("conversationInfoPanel")?.classList.contains("hidden")) renderConversationInfoPanel();
    }
    loadConversations().catch(() => {});
});


socket.on("conversation_member_added",data=>{
 if(data?.conversation_id&&String(currentConversation?.id)===String(data.conversation_id)&&data.user){const list=currentConversation.participants||[];if(!list.some(user=>String(user.id)===String(data.user.id))&&String(data.user.id)!==String(currentUser?.id))currentConversation.participants=[...list,data.user];if(!document.getElementById("conversationInfoPanel")?.classList.contains("hidden"))renderConversationInfoPanel();}
 loadConversations().catch(()=>{});
});
socket.on("conversation_group_updated",data=>{
 if(!data?.conversation_id||String(currentConversation?.id)!==String(data.conversation_id))return;
 if(data.title){currentConversation.title=data.title;document.getElementById("chatName").textContent=data.title;}if(data.created_by)currentConversation.created_by=data.created_by;renderConversations();if(!document.getElementById("conversationInfoPanel")?.classList.contains("hidden"))renderConversationInfoPanel();
});
socket.on("conversation_member_removed", data => {
    if (data?.conversation_id && String(currentConversation?.id) === String(data.conversation_id)) {
        currentConversation = null;
        document.getElementById("conversationInfoPanel")?.classList.add("hidden");
        chatWindow.classList.add("hidden"); welcomeScreen.classList.remove("hidden"); app.classList.remove("chat-open"); messageList.innerHTML = "";
        toast("Bu gruptan çıkarıldınız.");
    }
    loadConversations().catch(() => {});
});

// Yeni mesaj geldiğinde
socket.on("new_message", message => {
    if (String(message.sender_id) !== String(currentUser?.id)) {
        notifyIncomingMessage(message);
    }
    if (currentConversation?.id === message.conversation_id) {
        addMessage(message);
        refreshOpenConversationMedia(message);

        if (String(message.sender_id) !== String(currentUser?.id)) {
            markMessageRead(message);
        }
    }

    loadConversations().catch(() => {});
});

// Mesaj okunduğunda çift tik
socket.on("message_updated", message => {
    if (message.conversation_id !== currentConversation?.id) return;

    const element = document.querySelector(
        `[data-message-id="${message.id}"]`
    );

    if (!element) return;

    const content = element.querySelector(".message-content");
    if (!content) return;

    content.textContent = message.content || "";

    const edited = document.createElement("small");
    edited.className = "message-edited";
    edited.textContent = "Düzenlendi";
    content.appendChild(edited);
});

socket.on("message_deleted", message => {
    if (message.conversation_id !== currentConversation?.id) return;

    const element = document.querySelector(
        `[data-message-id="${message.id}"]`
    );

    if (!element) return;

    const content = element.querySelector(".message-content");
    if (content) content.textContent = "Bu mesaj silindi.";
    element.querySelector(".message-action-wrapper")?.remove();
});
socket.on("message_read", data => {
    if (!data?.message_id) return;

    const messageElement = document.querySelector(
        `[data-message-id="${data.message_id}"]`
    );

    if (messageElement) {
        const tick = messageElement.querySelector(".message-tick");

        if (tick) {
            tick.textContent = "✓✓";
            tick.classList.add("read");
        }
    }

    loadConversations().catch(() => {});
});

// Socket bağlantı hatası
socket.on("typing", data => {
    if (
        !data ||
        data.conversation_id !== currentConversation?.id ||
        data.user_id === currentUser?.id
    ) return;

    document.getElementById("chatStatus").textContent =
        data.is_typing ? "Yazıyor..." : ((currentConversation?.participants || []).find(p => String(p.id) !== String(currentUser?.id))?.phone || "");
});

socket.on("connect_error", () => {
    toast("Mesajlaşma sunucusuna bağlanılamadı.");
});

// Mesaj gönderme butonu
document.getElementById("sendBtn")
    .addEventListener("click", sendMessage);

// Enter ile mesaj gönder
document.getElementById("messageInput")
    .addEventListener("input", () => {
        if (!currentConversation) return;

        const conversationId = currentConversation.id;

        if (typingActiveConversationId !== conversationId) {
            stopTyping();
            typingActiveConversationId = conversationId;

            socket.emit("typing_start", {
                conversation_id: conversationId
            });
        }

        if (typingTimer) clearTimeout(typingTimer);
        typingTimer = setTimeout(stopTyping, 1200);
    });
document.getElementById("messageInput")
    .addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            sendMessage();
        }
    });

// Yeni sohbet ve grup oluşturma
document.getElementById("newChatBtn")?.addEventListener("click", openFriendFinderModal);
document.getElementById("createGroupBtn")?.addEventListener("click", openGroupCreateModal);
document.getElementById("closeGroupCreate")?.addEventListener("click", closeGroupCreateModal);
document.getElementById("cancelGroupCreate")?.addEventListener("click", closeGroupCreateModal);
document.getElementById("groupCreateModal")?.addEventListener("click", event => { if (event.target.id === "groupCreateModal") closeGroupCreateModal(); });
document.getElementById("groupCreateForm")?.addEventListener("submit", submitGroupCreate);

// Sekmeler
document.querySelectorAll(".tab").forEach(button => {
    button.addEventListener("click", async () => {
        document.querySelectorAll(".tab").forEach(tab => {
            tab.classList.remove("active");
        });

        button.classList.add("active");
        activeTab = button.dataset.tab;

        conversationList.classList.toggle("hidden", activeTab !== "chats");
        userList.classList.toggle("hidden", activeTab !== "users");
        archivedList.classList.toggle("hidden", activeTab !== "archived");

        const friendsPanel = document.getElementById("friendsPanel");
        friendsPanel.classList.toggle("hidden", activeTab !== "friends");

        if (activeTab === "friends") {
            await refreshFriendCounts();
            await setFriendView("friends");
        } else if (activeTab === "archived") {
            await loadConversations(true);
        }
    });
});
// Sohbet ve kullanıcı arama
document.getElementById("searchInput")
    .addEventListener("input", event => {
        if (activeTab === "users") {
            renderUsers();
            return;
        }

        const term = event.target.value.toLocaleLowerCase("tr");

        document.querySelectorAll(
            activeTab === "chats"
                ? "#conversationList .conversation-item"
                : "#archivedList .conversation-item"
        ).forEach(item => {
            item.style.display =
                item.textContent.toLocaleLowerCase("tr").includes(term)
                    ? "flex"
                    : "none";
        });
    });

// Çıkış işlemi profil menüsündeki profileLogout düğmesinden yönetilir.

// Dosya seçme
const attachBtn = document.getElementById("attachBtn");
const fileInput = document.getElementById("fileInput");

if (attachBtn && fileInput) {
    attachBtn.addEventListener("click", () => {
        if (!currentConversation) {
            toast("Önce bir sohbet açmalısınız.");
            return;
        }

        fileInput.click();
    });

    fileInput.addEventListener("change", () => {
        const file = fileInput.files[0];

        if (!file) return;

        if (!currentConversation) {
            toast("Önce bir sohbet açmalısınız.");
            fileInput.value = "";
            return;
        }

        if (validateAttachment(file)) {
            showAttachmentPreview(file);
        } else {
            fileInput.value = "";
        }
    });
}

// Önizleme kapatma
const removeAttachmentBtn = document.getElementById("removeAttachmentBtn");
const cancelAttachmentBtn = document.getElementById("cancelAttachmentBtn");
const sendAttachmentBtn = document.getElementById("sendAttachmentBtn");

if (removeAttachmentBtn) {
    removeAttachmentBtn.addEventListener("click", clearAttachmentPreview);
}

if (cancelAttachmentBtn) {
    cancelAttachmentBtn.addEventListener("click", clearAttachmentPreview);
}

if (sendAttachmentBtn) {
    sendAttachmentBtn.addEventListener("click", sendAttachment);
}

// Uygulamayı başlat
/* PIA CHAT CALL MODULE */
let incomingCallData = null;
let activeCallData = null;
let localCallStream = null;
let callPeerConnections = new Map();
let pendingIceCandidates = new Map();
let callMuted = false;
let callCameraEnabled = true;
let callFacingMode = "user";
let incomingCallRingtoneTimer = null;

function startIncomingCallRingtone() {
    stopIncomingCallRingtone();
    playNotificationSound();
    incomingCallRingtoneTimer = setInterval(playNotificationSound, 1200);
}

function stopIncomingCallRingtone() {
    if (incomingCallRingtoneTimer) {
        clearInterval(incomingCallRingtoneTimer);
        incomingCallRingtoneTimer = null;
    }
}

const incomingCallModal = document.getElementById("incomingCallModal");
const activeCallModal = document.getElementById("activeCallModal");

function showCallModal(element) {
    if (element) element.classList.remove("hidden");
}

function hideCallModal(element) {
    if (element) element.classList.add("hidden");
}

let callControlsHideTimer = null;

function showCallControls() {
    if (!activeCallModal || activeCallModal.classList.contains("hidden")) return;

    activeCallModal.classList.remove("call-ui-hidden");

    clearTimeout(callControlsHideTimer);
    callControlsHideTimer = setTimeout(() => {
        if (!activeCallModal.classList.contains("hidden")) {
            activeCallModal.classList.add("call-ui-hidden");
        }
    }, 5000);
}

function resetCallControls() {
    clearTimeout(callControlsHideTimer);
    callControlsHideTimer = null;

    activeCallModal?.classList.remove("call-ui-hidden");
    activeCallModal?.classList.remove("audio-call-mode");
    activeCallModal?.classList.remove("call-muted");
    activeCallModal?.classList.remove("call-camera-off");
}

function prepareActiveCallUI() {
    if (!activeCallModal) return;

    activeCallModal.classList.remove("call-ui-hidden");
    activeCallModal.classList.toggle(
        "audio-call-mode",
        activeCallData?.call_type === "audio"
    );

    const cameraButton = document.getElementById("cameraCallBtn");
    const switchButton = document.getElementById("switchCameraBtn");

    if (cameraButton) cameraButton.disabled = activeCallData?.call_type !== "video";
    if (switchButton) switchButton.disabled = activeCallData?.call_type !== "video";

    showCallControls();
}

activeCallModal?.addEventListener("pointerdown", () => {
    showCallControls();
});

document.getElementById("muteCallBtn")?.addEventListener("click", () => {
    if (!localCallStream) return;

    callMuted = !callMuted;

    localCallStream.getAudioTracks().forEach(track => {
        track.enabled = !callMuted;
    });

    activeCallModal?.classList.toggle("call-muted", callMuted);

    const button = document.getElementById("muteCallBtn");
    if (button) {
        button.title = callMuted ? "Mikrofonu aç" : "Mikrofonu kapat";
        button.setAttribute("aria-label", button.title);
    }

    showCallControls();
});

document.getElementById("cameraCallBtn")?.addEventListener("click", () => {
    if (!localCallStream || activeCallData?.call_type !== "video") return;

    const tracks = localCallStream.getVideoTracks();
    if (!tracks.length) return;

    callCameraEnabled = !callCameraEnabled;

    tracks.forEach(track => {
        track.enabled = callCameraEnabled;
    });

    activeCallModal?.classList.toggle("call-camera-off", !callCameraEnabled);

    const button = document.getElementById("cameraCallBtn");
    if (button) {
        button.title = callCameraEnabled ? "Kamerayı kapat" : "Kamerayı aç";
        button.setAttribute("aria-label", button.title);
    }

    showCallControls();
});

document.getElementById("switchCameraBtn")?.addEventListener("click", async () => {
    if (!localCallStream || activeCallData?.call_type !== "video") return;

    let newStream = null;

    try {
        const nextFacingMode = callFacingMode === "user" ? "environment" : "user";

        newStream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { facingMode: { ideal: nextFacingMode } }
        });

        const newTrack = newStream.getVideoTracks()[0];
        const oldTrack = localCallStream.getVideoTracks()[0];

        if (!newTrack) {
            throw new Error("Yeni kamera görüntüsü alınamadı.");
        }

        const replaceJobs = [];

        callPeerConnections.forEach(pc => {
            pc.getSenders().forEach(sender => {
                if (sender.track?.kind === "video") {
                    replaceJobs.push(sender.replaceTrack(newTrack));
                }
            });
        });

        await Promise.all(replaceJobs);

        if (oldTrack) {
            localCallStream.removeTrack(oldTrack);
            oldTrack.stop();
        }

        localCallStream.addTrack(newTrack);
        newTrack.enabled = callCameraEnabled;

        const localVideo = document.getElementById("localCallVideo");
        localVideo.srcObject = localCallStream;
        localVideo.classList.remove("hidden");

        callFacingMode = nextFacingMode;

        showCallControls();
    } catch (error) {
        console.error("Kamera değiştirme hatası:", error);

        if (newStream) {
            newStream.getTracks().forEach(track => track.stop());
        }

        toast("Kamera değiştirilemedi: " + error.message);
    }
});
function resetCallUI() {
    stopIncomingCallRingtone();
    resetCallControls();
    hideCallModal(incomingCallModal);
    hideCallModal(activeCallModal);

    document.getElementById("remoteVideos").innerHTML = "";
    document.getElementById("localCallVideo").srcObject = null;
    document.getElementById("localCallVideo").classList.add("hidden");

    if (localCallStream) {
        localCallStream.getTracks().forEach(track => track.stop());
    }

    callPeerConnections.forEach(pc => pc.close());
    callPeerConnections.clear();
pendingIceCandidates.clear();

    localCallStream = null;
    activeCallData = null;
    incomingCallData = null;
    callMuted = false;
    callCameraEnabled = true;
}

async function startCallMedia(callType) {
    try {
        localCallStream = await navigator.mediaDevices.getUserMedia({
            audio: true,
            video: callType === "video"
                ? { facingMode: callFacingMode }
                : false
        });

        const localVideo = document.getElementById("localCallVideo");

        if (callType === "video") {
            localVideo.srcObject = localCallStream;
            localVideo.classList.remove("hidden");
        } else {
            localVideo.srcObject = null;
            localVideo.classList.add("hidden");
        }

        document.getElementById("activeCallStatus").textContent =
            "Mikrofon ve kamera hazır.";

        return true;
    } catch (error) {
        console.error("Medya erisimi hatasi:", error);
        toast("Mikrofon veya kamera erişimi sağlanamadı: " + error.message);
        return false;
    }
}
async function startCall(callType) {
    if (!currentConversation) {
        toast("Önce bir sohbet açmalısınız.");
        return;
    }

    if (activeCallData || incomingCallData) {
        toast("Zaten devam eden bir arama var.");
        return;
    }

    const mediaReady = await startCallMedia(callType);

    if (!mediaReady) return;

    socket.emit("call_start", {
        conversation_id: currentConversation.id,
        call_type: callType
    }, response => {
        if (!response?.success) {
            toast(response?.message || "Arama başlatılamadı.");
            resetCallUI();
            return;
        }

        activeCallData = {
            call_id: response.call_id,
            conversation_id: currentConversation.id,
            call_type: callType,
            is_caller: true
        };

        document.getElementById("activeCallTitle").textContent =
            callType === "video" ? "Görüntülü arama" : "Sesli arama";

        document.getElementById("activeCallStatus").textContent =
            "Katılımcılar bekleniyor...";

        prepareActiveCallUI();
        showCallModal(activeCallModal);
    });
}

document.getElementById("audioCallBtn")?.addEventListener("click", () => {
    startCall("audio");
});

document.getElementById("videoCallBtn")?.addEventListener("click", () => {
    startCall("video");
});

socket.on("call_incoming", data => {
    // incoming_call_restore_v2
    const incomingCallId = String(data?.call_id || "");
    if (!incomingCallId) return;

    // Ayn? arama tekrar g?nderilirse mevcut g?r??meyi koru.
    if (
        (incomingCallData?.call_id && String(incomingCallData.call_id) === incomingCallId) ||
        (activeCallData?.call_id && String(activeCallData.call_id) === incomingCallId)
    ) {
        return;
    }

    if (activeCallData || incomingCallData) {
        socket.emit("call_busy", { call_id: data.call_id });
        return;
    }

    incomingCallData = data;

    document.getElementById("incomingCallerName").textContent =
        data.caller_name || "Bilinmeyen kullanıcı";

    document.getElementById("incomingCallType").textContent =
        data.call_type === "video" ? "Görüntülü arama" : "Sesli arama";

    startIncomingCallRingtone();
    showCallModal(incomingCallModal);
});

document.getElementById("acceptCallBtn")?.addEventListener("click", async () => {
    if (!incomingCallData) return;
    stopIncomingCallRingtone();

    const call = incomingCallData;
    const mediaReady = await startCallMedia(call.call_type);

    if (!mediaReady) {
        socket.emit("call_reject", {
            call_id: call.call_id
        });
        resetCallUI();
        return;
    }

    socket.emit("call_accept", {
        call_id: call.call_id
    }, response => {
        if (!response?.success) {
            toast(response?.message || "Arama kabul edilemedi.");
            resetCallUI();
            return;
        }

        activeCallData = {
            call_id: call.call_id,
            conversation_id: call.conversation_id,
            call_type: call.call_type,
            is_caller: false,
            participants: response.participants || []
        };

        incomingCallData = null;

        document.getElementById("activeCallTitle").textContent =
            call.call_type === "video" ? "Görüntülü arama" : "Sesli arama";

        document.getElementById("activeCallStatus").textContent =
            "Bağlanıyor...";

        hideCallModal(incomingCallModal);
        prepareActiveCallUI();
        showCallModal(activeCallModal);
    });
});

document.getElementById("rejectCallBtn")?.addEventListener("click", () => {
    if (!incomingCallData) return;
    stopIncomingCallRingtone();

    socket.emit("call_reject", {
        call_id: incomingCallData.call_id
    });

    resetCallUI();
});

document.getElementById("endCallBtn")?.addEventListener("click", () => {
    if (!activeCallData) return;

    socket.emit("call_end", {
        call_id: activeCallData.call_id
    }, response => {
        if (!response?.success) {
            toast(response?.message || "Arama bitirilemedi.");
        }
        resetCallUI();
    });
});

socket.on("call_ended", data => {
    const matchesActive = activeCallData?.call_id === data.call_id;
    const matchesIncoming = incomingCallData?.call_id === data.call_id;

    if (matchesActive || matchesIncoming) {
        resetCallUI();
        if (data.reason === "no_answer") {
            toast("60 saniye içinde yanıt alınamadı. Arama sona erdi.");
        } else if (data.reason === "rejected") {
            toast("Arama karşı tarafça reddedildi.");
        } else if (data.reason === "busy") {
            toast("Karşı taraf şu anda meşgul.");
        } else {
            toast("Arama sona erdi.");
        }
    }

    if (data.conversation_id) {
        refreshCurrentCallHistory(data.conversation_id);
    }
});

socket.on("call_participant_rejected", data => {
    if (activeCallData?.call_id !== data.call_id) return;
    document.getElementById("activeCallStatus").textContent =
        data.busy ? "Katılımcı meşgul." : "Katılımcı aramayı reddetti.";
    if (activeCallData?.conversation_id) {
        refreshCurrentCallHistory(activeCallData.conversation_id);
    }
});

socket.on("call_participant_left", data => {
    if (activeCallData?.call_id !== data.call_id) return;

    const peerId = String(data.user_id);
    const video = document.getElementById("remote-video-" + peerId);

    if (video) {
        video.srcObject = null;
        video.remove();
    }

    const pc = callPeerConnections.get(peerId);
    if (pc) {
        pc.close();
        callPeerConnections.delete(peerId);
    }

    pendingIceCandidates.delete(peerId);

    document.getElementById("activeCallStatus").textContent =
        "Bir katilimci aramadan ayrildi.";
});
const callRtcConfig = {
    iceServers: [
        { urls: "stun:stun.l.google.com:19302" }
    ]
};

function createRemoteVideo(userId, stream) {
    const container = document.getElementById("remoteVideos");
    let video = document.getElementById("remote-video-" + userId);

    if (!video) {
        video = document.createElement("video");
        video.id = "remote-video-" + userId;
        video.autoplay = true;
        video.playsInline = true;
        video.className = "remote-call-video";
        container.appendChild(video);
    }

    video.srcObject = stream;
}

async function flushPendingIceCandidates(peerId, pc) {
    const candidates = pendingIceCandidates.get(String(peerId)) || [];
    pendingIceCandidates.delete(String(peerId));

    for (const candidate of candidates) {
        try {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (error) {
            console.error("Bekleyen ICE adayi eklenemedi:", error);
        }
    }
}
function createPeerConnection(peerId) {
    peerId = String(peerId);
    if (callPeerConnections.has(peerId)) {
        return callPeerConnections.get(peerId);
    }

    const pc = new RTCPeerConnection(callRtcConfig);

    if (localCallStream) {
        localCallStream.getTracks().forEach(track => {
            pc.addTrack(track, localCallStream);
        });
    }

    pc.onicecandidate = event => {
        if (!event.candidate || !activeCallData) return;

        socket.emit("webrtc_ice_candidate", {
            call_id: activeCallData.call_id,
            to_user_id: peerId,
            signal: event.candidate.toJSON()
        });
    };

    pc.ontrack = event => {
        const stream = event.streams[0];
        if (stream) createRemoteVideo(peerId, stream);
    };

    pc.onconnectionstatechange = () => {
        if (pc.connectionState === "connected") {
            document.getElementById("activeCallStatus").textContent =
                "Görüşme bağlantısı kuruldu.";
        } else if (
            pc.connectionState === "failed" ||
            pc.connectionState === "disconnected"
        ) {
            document.getElementById("activeCallStatus").textContent =
                "Bağlantı kesildi veya yeniden bağlanıyor...";
        }
    };

    callPeerConnections.set(peerId, pc);
    return pc;
}

async function createCallOffer(peerId) {
    try {
        const pc = createPeerConnection(peerId);
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        socket.emit("webrtc_offer", {
            call_id: activeCallData.call_id,
            to_user_id: peerId,
            signal: pc.localDescription
        });
    } catch (error) {
        console.error("WebRTC teklif hatasi:", error);
        toast("Görüşme bağlantısı başlatılamadı.");
    }
}

socket.on("call_participant_joined", data => {
    if (!activeCallData || data.call_id !== activeCallData.call_id) return;
    createCallOffer(data.user_id);
});

socket.on("webrtc_offer", async data => {
    if (!activeCallData || data.call_id !== activeCallData.call_id) return;

    try {
        const pc = createPeerConnection(data.from_user_id);
        await pc.setRemoteDescription(new RTCSessionDescription(data.signal));
        await flushPendingIceCandidates(data.from_user_id, pc);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        socket.emit("webrtc_answer", {
            call_id: activeCallData.call_id,
            to_user_id: data.from_user_id,
            signal: pc.localDescription
        });
    } catch (error) {
        console.error("WebRTC cevap hatasi:", error);
    }
});

socket.on("webrtc_answer", async data => {
    if (!activeCallData || data.call_id !== activeCallData.call_id) return;

    const pc = callPeerConnections.get(String(data.from_user_id));
    if (!pc) return;

    try {
        await pc.setRemoteDescription(new RTCSessionDescription(data.signal));
        await flushPendingIceCandidates(data.from_user_id, pc);
    } catch (error) {
        console.error("WebRTC cevap isleme hatasi:", error);
    }
});

socket.on("webrtc_ice_candidate", async data => {
    if (!activeCallData || data.call_id !== activeCallData.call_id) return;

    const peerId = String(data.from_user_id);
    const pc = callPeerConnections.get(peerId);

    if (!pc || !pc.remoteDescription) {
        const candidates = pendingIceCandidates.get(peerId) || [];
        candidates.push(data.signal);
        pendingIceCandidates.set(peerId, candidates);
        return;
    }

    try {
        await pc.addIceCandidate(new RTCIceCandidate(data.signal));
    } catch (error) {
        console.error("ICE adayi ekleme hatasi:", error);
    }
});
/* PIA CHAT CALL MODULE END */

// Mobil sohbet ekranindan geri don
document.getElementById("mobileBackBtn")?.addEventListener("click", () => {
    stopTyping();
    document.getElementById("conversationInfoPanel")?.classList.add("hidden");
    app.classList.remove("chat-open");
});
async function initialize() {
    // Oturumu önce doğrula; ardından birbirinden bağımsız ekran verilerini
    // ayrı ayrı yükle. Kullanıcı/arkadaş listesi hatası sohbetleri engellemesin.
    try {
        await loadMe();
    } catch (error) {
        console.error("PiaChat oturum bilgisi yüklenemedi:", error);
        toast(error.message || "Oturum doğrulanamadı. Lütfen yeniden giriş yapın.");
        setTimeout(() => { location.href = "/"; }, 1500);
        return;
    }

    initializePiaNotifications();
    loadPiaStatuses();

    const results = await Promise.allSettled([
        loadUsers(),
        loadConversations(),
        loadConversations(true)
    ]);

    results.forEach((result, index) => {
        if (result.status === "rejected") {
            const section = ["Kullanıcılar", "Sohbetler", "Arşiv"][index];
            console.error(section + " yüklenemedi:", result.reason);
            toast(section + " yüklenemedi. Yenilemek için sayfayı aşağı çekin.");
        }
    });

    const pageParams = new URLSearchParams(location.search);
    if (pageParams.get("new_status") === "1") {
        pageParams.delete("new_status");
        const cleanUrl = location.pathname + (pageParams.toString() ? "?" + pageParams.toString() : "") + location.hash;
        history.replaceState({}, "", cleanUrl);
        await openStatusCreate();
    }

    const incomingCallId = new URLSearchParams(location.search).get("incoming_call");
    if (incomingCallId) {
        const restoreIncomingCall = () => socket.emit("restore_incoming_call", {
            call_id: incomingCallId
        });
        if (socket.connected) restoreIncomingCall();
        else socket.once("connect", restoreIncomingCall);
    }
}

initialize();



/* PIA 1.3.29 — durumlar */
let piaStatuses = [];
let piaStatusGroup = [];
let piaStatusIndex = 0;
let piaStatusBackground = "#1f2a44";
let piaStatusTimer = null;
let piaStatusCountdown = null;
let piaStatusFriends=[];let piaStatusEditingId=null;let piaStatusHoldTimer=null;let piaStatusPaused=false;let piaStatusRemaining=0;let piaStatusDeadline=0;let piaStatusDisplaySeconds=60;let piaStatusViewsPaused=false;

function statusAvatarMarkup(user, own=false) {
    const label = safeText(user.full_name || user.username || "Kullanıcı");
    const initialsText = safeText(initials(user.full_name || user.username || "?"));
    const avatar = user.avatar_url
        ? '<span class="status-avatar" style="background-image:url(\'' + safeText(user.avatar_url) + '\')"></span>'
        : '<span class="status-avatar">' + initialsText + '</span>';
    return '<span class="status-ring ' + (user.viewed ? "is-viewed" : "") + '">' + avatar + '</span>';
}
function renderStatusRail() {
    const list = document.getElementById("statusRailList");
    const ownAvatar = document.getElementById("statusOwnAvatar");
    if (!list || !currentUser) return;
    const own = piaStatuses.find(item => String(item.user_id) === String(currentUser.id));
    if (ownAvatar) {
        ownAvatar.style.backgroundImage = currentUser.avatar_url ? "url('" + currentUser.avatar_url + "')" : "";
        ownAvatar.textContent = currentUser.avatar_url ? "" : initials(currentUser.full_name || currentUser.username || "P");
    }
    list.innerHTML = "";
    const groups = new Map();
    piaStatuses.filter(item => String(item.user_id) !== String(currentUser.id)).forEach(item => {
        if (!groups.has(item.user_id)) groups.set(item.user_id, { user:item.user, items:[], viewed:true });
        const group = groups.get(item.user_id);
        group.items.push(item);
        if (!item.viewed) group.viewed = false;
    });
    [...groups.values()].forEach(group => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "status-rail-item";
        button.innerHTML = statusAvatarMarkup({...group.user, viewed:group.viewed}) +
            '<small>' + safeText((group.user.full_name || group.user.username || "Kullanıcı").split(" ")[0]) + '</small>';
        button.addEventListener("click", () => openStatusGroup(group.items));
        list.appendChild(button);
    });
    const ownButton = document.getElementById("statusOwnBtn");
    if (ownButton) ownButton.classList.toggle("has-status", !!own);
}
async function loadPiaStatuses() {
    try {
        const data = await api("/api/status");
        piaStatuses = data.statuses || [];
        piaStatusDisplaySeconds=Math.max(5,Math.min(300,Number(data.display_seconds)||60))*1000;
        renderStatusRail();
    } catch (error) {
        console.error("Durumlar yüklenemedi:", error);
        const list = document.getElementById("statusRailList");
        if (list) list.innerHTML = '<div class="status-rail-loading">Durumlar açılamadı</div>';
    }
}
async function loadStatusAudience(){try{const data=await api("/api/status/audience");piaStatusFriends=data.friends||[];renderStatusAudience([]);}catch(e){toast(e.message||"Arkadaş listesi alınamadı.");}}
function renderStatusAudience(ids){const list=document.getElementById("statusAudienceList");if(!list)return;list.innerHTML=piaStatusFriends.length?piaStatusFriends.map(friend=>'<label class="status-audience-person"><input type="checkbox" value="'+safeText(friend.id)+'"'+(ids.includes(String(friend.id))?' checked':'')+'><span>'+safeText(friend.full_name||friend.username)+'</span></label>').join(""):'<small>Henüz arkadaş eklenmemiş.</small>';}
function selectedStatusAudience(){return [...document.querySelectorAll("#statusAudienceList input:checked")].map(input=>input.value);}
let piaStatusComposerObjectUrl = null;
let piaStatusSelectedFiles = [];
function updateStatusComposerPreview() {
    const input = document.getElementById("statusMediaInput");
    const files = piaStatusSelectedFiles.slice();
    const editor = document.getElementById("statusMediaEditor");
    const image = document.getElementById("statusMediaEditorImage");
    const queue = document.getElementById("statusMediaQueue");
    if (piaStatusComposerObjectUrl) URL.revokeObjectURL(piaStatusComposerObjectUrl);
    piaStatusComposerObjectUrl = null;
    const firstImage = files.find(file => file.type.startsWith("image/"));
    if (firstImage) {
        piaStatusComposerObjectUrl = URL.createObjectURL(firstImage);
        image.src = piaStatusComposerObjectUrl;
        editor.classList.remove("hidden");
        document.getElementById("statusTextInput").classList.add("has-media-preview");
    } else {
        image.removeAttribute("src");
        editor.classList.add("hidden");
        document.getElementById("statusTextInput").classList.remove("has-media-preview");
    }
    if (!files.length) { queue.innerHTML=""; queue.classList.add("hidden"); return; }
    queue.classList.remove("hidden");
    queue.innerHTML = files.map((file,index) => {
        const url=URL.createObjectURL(file);
        const media=file.type.startsWith("video/")
            ? '<video src="'+url+'" muted playsinline></video>'
            : '<img src="'+url+'" alt="Seçilen medya '+(index+1)+'">';
        return '<div class="status-media-queue-item">'+media+'<span>'+(index+1)+'</span><button type="button" data-remove-status-media="'+index+'" aria-label="Seçimi kaldır">×</button></div>';
    }).join("");
}
function removeStatusMediaAt(index) {
    const input=document.getElementById("statusMediaInput");
    piaStatusSelectedFiles.splice(index,1);
    const transfer=new DataTransfer();
    piaStatusSelectedFiles.forEach(file=>transfer.items.add(file));
    input.files=transfer.files;
    document.getElementById("statusMediaName").textContent=piaStatusSelectedFiles.length?piaStatusSelectedFiles.length+" medya seçildi":"İsteğe bağlı";
    updateStatusComposerPreview();
}
async function openStatusCreate(){piaStatusEditingId=null;document.querySelector("#statusCreateModal .status-modal-head strong").textContent="Durum paylaş";document.getElementById("publishStatusBtn").textContent="Paylaş";
    document.getElementById("statusTextInput").value = "";
    document.getElementById("statusMediaInput").value = "";
    piaStatusSelectedFiles = [];
    updateStatusComposerPreview();
    document.getElementById("statusMediaName").textContent="İsteğe bağlı";
    piaStatusBackground="#1f2a44";
    document.querySelectorAll("[data-status-bg]").forEach(btn=>btn.classList.toggle("active",btn.dataset.statusBg===piaStatusBackground));
    document.getElementById("statusAudienceMode").value="friends";document.getElementById("statusAudienceList").classList.add("hidden");await loadStatusAudience();document.getElementById("statusCreateModal").classList.remove("hidden");
}
async function publishPiaStatus() {
    const textValue = document.getElementById("statusTextInput").value.trim();
    const files = piaStatusSelectedFiles.slice();
    if (!textValue && !files.length) return toast("Bir yazı veya fotoğraf/video ekleyin.");
    const button = document.getElementById("publishStatusBtn");
    const audienceMode = document.getElementById("statusAudienceMode").value;
    const audienceIds = selectedStatusAudience();
    const wasEditing = !!piaStatusEditingId;
    button.disabled = true;
    try {
        if (wasEditing) {
            const form = new FormData();
            form.append("text", textValue);
            form.append("background", piaStatusBackground);
            form.append("audience_mode", audienceMode);
            form.append("audience_user_ids", JSON.stringify(audienceIds));
            if (files[0]) form.append("file", files[0]);
            await api("/api/status/" + piaStatusEditingId, {method:"PUT",body:form});
        } else if (files.length) {
            for (let index = 0; index < files.length; index++) {
                button.textContent = "Paylaşılıyor " + (index + 1) + "/" + files.length + "...";
                const form = new FormData();
                form.append("text", textValue);
                form.append("background", piaStatusBackground);
                form.append("audience_mode", audienceMode);
                form.append("audience_user_ids", JSON.stringify(audienceIds));
                form.append("file", files[index]);
                await api("/api/status", {method:"POST",body:form});
            }
        } else {
            const form = new FormData();
            form.append("text", textValue);
            form.append("background", piaStatusBackground);
            form.append("audience_mode", audienceMode);
            form.append("audience_user_ids", JSON.stringify(audienceIds));
            await api("/api/status", {method:"POST",body:form});
        }
        document.getElementById("statusCreateModal").classList.add("hidden");
        const editedId = piaStatusEditingId;
        await loadPiaStatuses();
        if (wasEditing) {
            const refreshed = piaStatuses.find(status => String(status.id) === String(editedId));
            if (refreshed) { piaStatusGroup[piaStatusIndex] = refreshed; showPiaStatus(); }
            toast("Durum güncellendi.");
        } else if (files.length) toast(files.length + " durum paylaşıldı.");
        else toast("Durumun paylaşıldı.");
        piaStatusEditingId = null;
        document.getElementById("statusMediaInput").value = "";
        piaStatusSelectedFiles = [];
        updateStatusComposerPreview();
        document.getElementById("statusMediaName").textContent = "İsteğe bağlı";
    } catch (error) {
        toast(error.message || "Durum paylaşılamadı.");
        await loadPiaStatuses().catch(() => {});
    } finally {
        button.disabled = false;
        button.textContent = "Paylaş";
    }
}
function openStatusGroup(items) {
    piaStatusGroup = items;
    piaStatusIndex = 0;
    showPiaStatus();
    document.getElementById("statusViewerModal").classList.remove("hidden");
}
async function showPiaStatus() {
    const item = piaStatusGroup[piaStatusIndex];
    if (!item) return;
    const content = document.getElementById("statusViewerContent");
    const owner = document.getElementById("statusViewerOwner");
    const own = String(item.user_id) === String(currentUser.id);
    owner.textContent = (item.user.full_name || item.user.username) + " · " +
        new Date(item.created_at).toLocaleTimeString("tr-TR",{hour:"2-digit",minute:"2-digit"});
    content.style.background = item.background || "#1f2a44";
    if (item.media_url && (item.media_type === "image" || item.media_type === "video")) {
        const media = item.media_type === "image"
            ? '<img class="status-fullbleed-media" src="/api/status/file/' + encodeURIComponent(item.media_url) + '" alt="Durum fotoğrafı">'
            : '<video class="status-fullbleed-media" src="/api/status/file/' + encodeURIComponent(item.media_url) + '" autoplay controls playsinline></video>';
        const caption = item.text ? '<div class="status-media-caption">' + safeText(item.text) + '</div>' : '';
        content.innerHTML = '<div class="status-media-stage">' + media + '<div class="status-media-shade"></div>' + caption + '</div>';
    } else {
        content.innerHTML = '<div class="status-viewer-text">' + safeText(item.text || "") + '</div>';
    }
    document.getElementById("deleteOwnStatusBtn").classList.toggle("hidden", !own);
    const viewsButton=document.getElementById("statusViewerViews");
    viewsButton.textContent=own?"Görüntülenme: "+(item.views_count||0):"";
    viewsButton.classList.toggle("hidden",!own);
    viewsButton.setAttribute("aria-label",own?"Durumu görenleri görüntüle":"");
    document.getElementById("editOwnStatusBtn").classList.toggle("hidden",!own);
    if (!own) api("/api/status/"+item.id+"/view",{method:"POST"}).catch(error=>console.warn("Durum görüntülenmesi kaydedilemedi:",error));
    startPiaStatusPlayback(piaStatusDisplaySeconds,own);
}
function startPiaStatusPlayback(duration,own=false){clearTimeout(piaStatusTimer);clearInterval(piaStatusCountdown);piaStatusPaused=false;const progress=document.getElementById("statusViewerProgress"),fill=document.getElementById("statusViewerProgressFill"),label=document.getElementById("statusViewerRemaining");progress?.classList.toggle("hidden",own);if(label)label.classList.toggle("hidden",own);if(own){piaStatusRemaining=0;return;}piaStatusRemaining=duration;if(fill){fill.style.transition="none";fill.style.width="0%";}requestAnimationFrame(()=>{if(fill){fill.style.transition="width "+duration+"ms linear";fill.style.width="100%";}});piaStatusDeadline=Date.now()+duration;if(label)label.textContent=Math.ceil(duration/1000)+" sn";piaStatusCountdown=setInterval(()=>{if(label&&!piaStatusPaused)label.textContent=Math.ceil(Math.max(0,piaStatusDeadline-Date.now())/1000)+" sn";},200);piaStatusTimer=setTimeout(()=>{if(piaStatusIndex<piaStatusGroup.length-1){piaStatusIndex++;showPiaStatus();}else closePiaStatusViewer();},duration);}
function pausePiaStatusPlayback(){if(piaStatusPaused||document.getElementById("statusViewerModal").classList.contains("hidden"))return;piaStatusPaused=true;piaStatusRemaining=Math.max(0,piaStatusDeadline-Date.now());clearTimeout(piaStatusTimer);clearInterval(piaStatusCountdown);const fill=document.getElementById("statusViewerProgressFill");if(fill){const track=fill.parentElement.getBoundingClientRect();const percent=track.width?fill.getBoundingClientRect().width/track.width*100:0;fill.style.transition="none";fill.style.width=percent+"%";}const label=document.getElementById("statusViewerRemaining");if(label)label.textContent=Math.ceil(piaStatusRemaining/1000)+" sn · Duraklatıldı";const video=document.querySelector("#statusViewerContent video");if(video)video.pause();}
function resumePiaStatusPlayback(){if(!piaStatusPaused)return;piaStatusPaused=false;const remaining=piaStatusRemaining;const fill=document.getElementById("statusViewerProgressFill");if(fill){fill.style.transition="width "+remaining+"ms linear";fill.style.width="100%";}piaStatusDeadline=Date.now()+remaining;const label=document.getElementById("statusViewerRemaining");clearInterval(piaStatusCountdown);piaStatusCountdown=setInterval(()=>{if(label)label.textContent=Math.ceil(Math.max(0,piaStatusDeadline-Date.now())/1000)+" sn";},200);piaStatusTimer=setTimeout(()=>{if(piaStatusIndex<piaStatusGroup.length-1){piaStatusIndex++;showPiaStatus();}else closePiaStatusViewer();},remaining);const video=document.querySelector("#statusViewerContent video");if(video)video.play().catch(()=>{});}
async function editCurrentPiaStatus(){const item=piaStatusGroup[piaStatusIndex];if(!item)return;piaStatusEditingId=item.id;document.querySelector("#statusCreateModal .status-modal-head strong").textContent="Durumu düzenle";document.getElementById("publishStatusBtn").textContent="Değişiklikleri kaydet";document.getElementById("statusTextInput").value=item.text||"";document.getElementById("statusMediaInput").value="";piaStatusSelectedFiles=[];updateStatusComposerPreview();document.getElementById("statusMediaName").textContent=item.media_url?"Mevcut medya korunacak":"İsteğe bağlı";piaStatusBackground=item.background||"#1f2a44";document.querySelectorAll("[data-status-bg]").forEach(btn=>btn.classList.toggle("active",btn.dataset.statusBg===piaStatusBackground));await loadStatusAudience();document.getElementById("statusAudienceMode").value=item.audience_mode||"friends";renderStatusAudience((item.audience_user_ids||[]).map(String));document.getElementById("statusAudienceList").classList.toggle("hidden",item.audience_mode!=="selected");document.getElementById("statusViewerModal").classList.add("hidden");document.getElementById("statusCreateModal").classList.remove("hidden");document.getElementById("statusCreateModal").style.zIndex="10020";}
function closePiaStatusViewer() {
    clearTimeout(piaStatusTimer);
    clearInterval(piaStatusCountdown);clearTimeout(piaStatusHoldTimer);piaStatusPaused=false;
    document.getElementById("statusViewerModal").classList.add("hidden");
    const video = document.querySelector("#statusViewerContent video");
    if (video) video.pause();
}
document.getElementById("statusOwnBtn")?.addEventListener("click", () => {
    const own = piaStatuses.filter(item => String(item.user_id) === String(currentUser?.id));
    if (own.length) openStatusGroup(own);
    else openStatusCreate();
});
document.getElementById("closeStatusCreate")?.addEventListener("click", () => document.getElementById("statusCreateModal").classList.add("hidden"));
document.getElementById("publishStatusBtn")?.addEventListener("click", publishPiaStatus);
document.getElementById("statusMediaInput")?.addEventListener("change", event => {
    const incoming = Array.from(event.target.files || []);
    const remaining = Math.max(0, 10 - piaStatusSelectedFiles.length);
    piaStatusSelectedFiles = piaStatusSelectedFiles.concat(incoming.slice(0, remaining));
    const transfer = new DataTransfer();
    piaStatusSelectedFiles.forEach(file => transfer.items.add(file));
    event.target.files = transfer.files;
    document.getElementById("statusMediaName").textContent = piaStatusSelectedFiles.length ? piaStatusSelectedFiles.length + " medya seçildi" : "İsteğe bağlı";
    if (incoming.length > remaining) toast("En fazla 10 medya ekleyebilirsin.");
    updateStatusComposerPreview();
});
document.getElementById("statusMediaQueue")?.addEventListener("click",event=>{const button=event.target.closest("[data-remove-status-media]");if(button)removeStatusMediaAt(Number(button.dataset.removeStatusMedia));});
document.getElementById("statusTextInput")?.addEventListener("input", () => { document.getElementById("statusMediaEditor")?.classList.toggle("has-caption", !!document.getElementById("statusTextInput").value.trim()); });
document.querySelectorAll("[data-status-bg]").forEach(button => button.addEventListener("click", () => {
    piaStatusBackground = button.dataset.statusBg;
    document.querySelectorAll("[data-status-bg]").forEach(item => item.classList.toggle("active", item === button));
}));
document.getElementById("closeStatusViewer")?.addEventListener("click",closePiaStatusViewer);
async function openStatusViews(){
    const item=piaStatusGroup[piaStatusIndex];
    if(!item||String(item.user_id)!==String(currentUser?.id))return;
    const modal=document.getElementById("statusViewsModal"),list=document.getElementById("statusViewsList"),total=document.getElementById("statusViewsTotal");
    piaStatusViewsPaused=false;modal.classList.remove("hidden");list.innerHTML='<div class="status-views-empty">Yükleniyor...</div>';
    try{
        const data=await api("/api/status/"+item.id+"/views");
        const viewers=data.viewers||[];
        total.textContent=viewers.length+" görüntülenme";
        list.innerHTML=viewers.length?viewers.map(person=>{
            const initials=(person.full_name||person.username||"?").trim().split(/\\s+/).slice(0,2).map(x=>x[0]||"").join("").toUpperCase();
            const avatar=person.avatar_url?'<img src="'+safeText(person.avatar_url)+'" alt="">':'<span>'+safeText(initials)+'</span>';
            const date=person.viewed_at?new Date(person.viewed_at).toLocaleString("tr-TR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"}):"";
            return '<div class="status-viewer-person"><div class="status-viewer-person-avatar">'+avatar+'</div><div class="status-viewer-person-info"><strong>'+safeText(person.full_name||person.username)+'</strong><small>@'+safeText(person.username||"")+'</small></div><time>'+safeText(date)+'</time></div>';
        }).join(""):'<div class="status-views-empty">Bu durumu henüz kimse görüntülemedi.</div>';
    }catch(error){list.innerHTML='<div class="status-views-empty">'+safeText(error.message||"Görüntüleyenler alınamadı.")+'</div>';}
}
document.getElementById("statusViewerViews")?.addEventListener("click",openStatusViews);
document.getElementById("statusViewerViews")?.addEventListener("keydown",event=>{if(event.key==="Enter"||event.key===" "){event.preventDefault();openStatusViews();}});
function closeStatusViewsModal(event){if(event){event.preventDefault();event.stopPropagation();}document.getElementById("statusViewsModal").classList.add("hidden");piaStatusViewsPaused=false;document.getElementById("statusViewerModal").classList.remove("hidden");}
document.getElementById("closeStatusViews")?.addEventListener("click",closeStatusViewsModal);
document.getElementById("statusViewsModal")?.addEventListener("click",event=>{if(event.target.id==="statusViewsModal")closeStatusViewsModal();});

document.getElementById("statusAudienceMode")?.addEventListener("change",e=>document.getElementById("statusAudienceList").classList.toggle("hidden",e.target.value!=="selected"));
document.getElementById("editOwnStatusBtn")?.addEventListener("click",editCurrentPiaStatus);
const statusViewerCard=document.querySelector(".status-viewer-card");statusViewerCard?.addEventListener("pointerdown",e=>{if(e.target.closest("button"))return;clearTimeout(piaStatusHoldTimer);piaStatusHoldTimer=setTimeout(pausePiaStatusPlayback,180);});["pointerup","pointercancel","pointerleave"].forEach(t=>statusViewerCard?.addEventListener(t,()=>{clearTimeout(piaStatusHoldTimer);resumePiaStatusPlayback();}));
document.getElementById("statusNextBtn")?.addEventListener("click", () => {
    if (piaStatusIndex < piaStatusGroup.length-1) { piaStatusIndex++; showPiaStatus(); } else closePiaStatusViewer();
});
document.getElementById("statusPrevBtn")?.addEventListener("click", () => {
    if (piaStatusIndex > 0) { piaStatusIndex--; showPiaStatus(); }
});
document.getElementById("deleteOwnStatusBtn")?.addEventListener("click", async () => {
    const item = piaStatusGroup[piaStatusIndex];
    if (!item || !confirm("Bu durumu silmek istiyor musunuz?")) return;
    try {
        await api("/api/status/" + item.id, {method:"DELETE"});
        piaStatuses = piaStatuses.filter(status => status.id !== item.id);
        renderStatusRail();
        if (piaStatusGroup.length > 1) {
            piaStatusGroup.splice(piaStatusIndex,1);
            piaStatusIndex = Math.min(piaStatusIndex,piaStatusGroup.length-1);
            showPiaStatus();
        } else closePiaStatusViewer();
        toast("Durum silindi.");
    } catch (error) { toast(error.message); }
});

