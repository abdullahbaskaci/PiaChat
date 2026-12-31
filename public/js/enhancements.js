/* ============================================================
   PiaChat - Ek Özellikler (enhancements)
   - Emoji seçici
   - Sohbet duvar kağıdı (localStorage'da saklanır)
   - "En alta in" kayan butonu + okunmamış sayacı
   Mevcut chat.js'e dokunmaz. Her şey savunmacıdır: beklenen
   eleman yoksa ilgili özellik sessizce atlanır, uygulama bozulmaz.
   ============================================================ */
(function () {
    "use strict";

    /* ---- Kayıtlı duvar kağıdını olabildiğince erken uygula (flaş olmasın) ---- */
    try {
        var savedWp = localStorage.getItem("pia_wallpaper");
        if (savedWp) document.documentElement.setAttribute("data-pia-wp", savedWp);
    } catch (e) { /* localStorage kapalı olabilir */ }

    function onReady(fn) {
        if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", fn, { once: true });
        } else {
            fn();
        }
    }

    /* ================= EMOJI SEÇİCİ ================= */
    var EMOJI = {
        "😀": ["😀","😁","😂","🤣","😊","😇","🙂","😉","😍","🥰","😘","😋","😜","🤪","🤗","🤔","🤨","😐","😴","😎","🥳","😏","😒","😞","😢","😭","😤","😡","🥺","😱","😳","🤯","😬","🙄","😮","🤭","🤫","😷","🤒","🤕","🤧","🥶","🥵","😈","🤡","👻","💀"],
        "👍": ["👍","👎","👌","✌️","🤞","🤙","👏","🙌","🙏","💪","👊","✊","🤛","🤜","🫶","👋","🤝","🫵","☝️","✍️","💅","👀","🧠","👶","🧑","👨","👩","🧓"],
        "❤️": ["❤️","🧡","💛","💚","💙","💜","🖤","🤍","🤎","💔","❣️","💕","💞","💓","💗","💖","💘","💝","💟","✨","⭐","🌟","💥","🔥","💯","🎉","🎊","🎈","🎁","🏆","🥇","👑","💎","🔔","💬","💭"],
        "🐶": ["🐶","🐱","🐭","🐹","🐰","🦊","🐻","🐼","🐨","🐯","🦁","🐮","🐷","🐸","🐵","🐔","🐧","🐦","🦆","🦉","🐴","🦄","🐝","🦋","🐞","🐢","🐙","🐠","🐬","🌸","🌺","🌻","🌹","🌷","🌲","🌴","🍀","🌙","☀️","⛅","🌈","❄️"],
        "🍎": ["🍎","🍏","🍊","🍋","🍌","🍉","🍇","🍓","🍒","🍑","🥭","🍍","🥝","🍅","🥑","🌽","🥕","🍔","🍟","🍕","🌭","🥪","🌮","🍝","🍜","🍲","🍣","🍱","🍚","🍞","🧀","🍗","🍖","🥚","🍳","🥞","🍩","🍪","🎂","🍰","🍫","🍬","🍭","☕","🍵","🥤","🍺","🍷"],
        "⚽": ["⚽","🏀","🏈","⚾","🎾","🏐","🏉","🎱","🏓","🏸","🥊","⛳","🎯","🎳","🎮","🎲","🧩","🎸","🎹","🎺","🎻","🥁","🎤","🎧","🎬","📷","📱","💻","⌚","💡","🔑","🔒","📌","📎","✂️","📝","📚","💰","🛒"],
        "✈️": ["✈️","🚗","🚕","🚌","🚑","🚒","🚓","🚲","🛵","🏍️","🚂","🚀","🛸","⛵","🚢","🏠","🏢","🏥","🏦","🏖️","🏝️","⛰️","🗻","🌋","🗽","🗼","🎡","🎢","⛲","🚦","🧭","🌍","🌎","🌏"],
    };

    function insertAtCursor(textarea, text) {
        if (!textarea) return;
        var start = textarea.selectionStart;
        var end = textarea.selectionEnd;
        if (typeof start !== "number") {
            textarea.value += text;
        } else {
            var v = textarea.value;
            textarea.value = v.slice(0, start) + text + v.slice(end);
            var pos = start + text.length;
            textarea.selectionStart = textarea.selectionEnd = pos;
        }
        // Mevcut auto-resize / "yazıyor" mantığını tetikle.
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.focus();
    }

    function setupEmoji() {
        var compose = document.querySelector(".message-compose");
        var input = document.getElementById("messageInput");
        var sendBtn = document.getElementById("sendBtn");
        var container = document.getElementById("chatWindow") || compose;
        if (!compose || !input || !container) return;

        // Panelin konumlanabilmesi için kapsayıcıyı göreli yap.
        if (getComputedStyle(container).position === "static") {
            container.style.position = "relative";
        }

        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pia-emoji-btn";
        btn.title = "Emoji ekle";
        btn.textContent = "😊";
        compose.insertBefore(btn, sendBtn || null);

        var panel = document.createElement("div");
        panel.className = "pia-emoji-panel";
        panel.hidden = true;

        var tabs = document.createElement("div");
        tabs.className = "pia-emoji-tabs";
        var grid = document.createElement("div");
        grid.className = "pia-emoji-grid";
        panel.appendChild(tabs);
        panel.appendChild(grid);
        container.appendChild(panel);

        function renderCategory(key) {
            grid.innerHTML = "";
            (EMOJI[key] || []).forEach(function (emo) {
                if (!emo) return;
                var b = document.createElement("button");
                b.type = "button";
                b.textContent = emo;
                b.addEventListener("click", function () { insertAtCursor(input, emo); });
                grid.appendChild(b);
            });
        }

        Object.keys(EMOJI).forEach(function (key, i) {
            var t = document.createElement("button");
            t.type = "button";
            t.className = "pia-emoji-tab" + (i === 0 ? " active" : "");
            t.textContent = key;
            t.addEventListener("click", function () {
                tabs.querySelectorAll(".pia-emoji-tab").forEach(function (x) { x.classList.remove("active"); });
                t.classList.add("active");
                renderCategory(key);
            });
            tabs.appendChild(t);
        });
        renderCategory(Object.keys(EMOJI)[0]);

        function closePanel() { panel.hidden = true; }
        btn.addEventListener("click", function (ev) {
            ev.stopPropagation();
            panel.hidden = !panel.hidden;
        });
        document.addEventListener("click", function (ev) {
            if (!panel.hidden && !panel.contains(ev.target) && ev.target !== btn) closePanel();
        });
        document.addEventListener("keydown", function (ev) {
            if (ev.key === "Escape") closePanel();
        });
    }

    /* ================= EN ALTA İN BUTONU ================= */
    function setupScrollBottom() {
        var list = document.getElementById("messageList");
        var container = document.getElementById("chatWindow") || list;
        if (!list || !container) return;

        if (getComputedStyle(container).position === "static") {
            container.style.position = "relative";
        }

        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pia-scroll-bottom";
        btn.title = "En alta in";
        btn.innerHTML = "⌄<span class=\"pia-unread\"></span>";
        var badge = btn.querySelector(".pia-unread");
        container.appendChild(btn);

        var unread = 0;

        function nearBottom() {
            return list.scrollHeight - list.scrollTop - list.clientHeight < 120;
        }
        function refresh() {
            if (nearBottom()) {
                btn.classList.remove("show");
                unread = 0;
                badge.classList.remove("show");
                badge.textContent = "";
            } else {
                btn.classList.add("show");
            }
        }
        function scrollToBottom() {
            list.scrollTop = list.scrollHeight;
            unread = 0;
            badge.classList.remove("show");
            badge.textContent = "";
            btn.classList.remove("show");
        }

        btn.addEventListener("click", scrollToBottom);
        list.addEventListener("scroll", refresh);

        // Yeni mesaj eklenmesini izle (chat.js'e dokunmadan).
        var observer = new MutationObserver(function (mutations) {
            var added = mutations.some(function (m) { return m.addedNodes && m.addedNodes.length; });
            if (!added) return;
            if (nearBottom()) {
                unread = 0;
                badge.classList.remove("show");
            } else {
                unread++;
                badge.textContent = unread > 99 ? "99+" : String(unread);
                badge.classList.add("show");
                btn.classList.add("show");
            }
        });
        observer.observe(list, { childList: true });
    }

    /* ================= DUVAR KAĞIDI ================= */
    var WALLPAPERS = [
        { key: "varsayilan", label: "Varsayılan" },
        { key: "sade", label: "Sade" },
        { key: "koyu", label: "Koyu" },
        { key: "dogal", label: "Doğal" },
        { key: "okyanus", label: "Okyanus" },
        { key: "gunbatimi", label: "Gün batımı" },
        { key: "desen", label: "Desen" }
    ];

    function applyWallpaper(key) {
        document.documentElement.setAttribute("data-pia-wp", key);
        try { localStorage.setItem("pia_wallpaper", key); } catch (e) { /* yoksay */ }
    }

    function setupWallpaper() {
        var menu = document.getElementById("profileMenu");
        var logoutItem = document.getElementById("profileLogoutBtn");

        // Profil menüsüne "Duvar kağıdı" girişi ekle.
        if (menu) {
            var item = document.createElement("button");
            item.type = "button";
            item.className = "profile-menu-item";
            item.innerHTML = '<span class="profile-menu-icon">🖼</span><span>Sohbet duvar kağıdı</span>';
            if (logoutItem) menu.insertBefore(item, logoutItem);
            else menu.appendChild(item);
            item.addEventListener("click", function () {
                menu.classList.add("hidden");
                openWallpaperModal();
            });
        }

        // Modal (body'ye bir kez eklenir).
        var modal = document.createElement("div");
        modal.className = "call-modal hidden";
        modal.id = "piaWallpaperModal";
        modal.innerHTML =
            '<div class="call-modal-content" style="max-width:420px;text-align:left">' +
            '<h3 style="margin-top:0">Sohbet duvar kağıdı</h3>' +
            '<p style="color:var(--muted,#858078);margin:.2em 0 0;font-size:13px">Bir arka plan seçin. Seçiminiz bu cihazda saklanır.</p>' +
            '<div class="pia-wp-grid" id="piaWpGrid"></div>' +
            '<div class="profile-edit-actions" style="margin-top:16px">' +
            '<button type="button" id="piaWpClose">Kapat</button>' +
            '</div></div>';
        document.body.appendChild(modal);

        var grid = modal.querySelector("#piaWpGrid");
        var current = (function () {
            try { return localStorage.getItem("pia_wallpaper") || "varsayilan"; }
            catch (e) { return "varsayilan"; }
        })();

        WALLPAPERS.forEach(function (wp) {
            var opt = document.createElement("button");
            opt.type = "button";
            opt.className = "pia-wp-option pia-wp-sw-" + wp.key + (wp.key === current ? " selected" : "");
            opt.innerHTML = '<span>' + wp.label + '</span>';
            opt.addEventListener("click", function () {
                applyWallpaper(wp.key);
                grid.querySelectorAll(".pia-wp-option").forEach(function (x) { x.classList.remove("selected"); });
                opt.classList.add("selected");
            });
            grid.appendChild(opt);
        });

        function closeModal() { modal.classList.add("hidden"); }
        modal.querySelector("#piaWpClose").addEventListener("click", closeModal);
        modal.addEventListener("click", function (ev) { if (ev.target === modal) closeModal(); });

        window.openWallpaperModal = function () { modal.classList.remove("hidden"); };
    }

    /* ================= BAŞLAT ================= */
    onReady(function () {
        try { setupEmoji(); } catch (e) { console.error("PiaChat emoji:", e); }
        try { setupScrollBottom(); } catch (e) { console.error("PiaChat scroll:", e); }
        try { setupWallpaper(); } catch (e) { console.error("PiaChat wallpaper:", e); }
    });
})();
