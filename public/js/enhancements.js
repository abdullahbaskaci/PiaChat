/* ============================================================
   PiaChat - Ek Özellikler (enhancements) v2
   - Emoji seçici
   - Sohbet duvar kağıdı (localStorage)
   - "En alta in" + okunmamış sayacı
   - Koyu / açık tema anahtarı (localStorage)
   - Sesli mesaj (mikrofon kaydı -> mevcut ekleme hattı)
   - Sohbet içi mesaj arama
   Mevcut chat.js'e DOKUNMAZ. Her şey savunmacıdır: beklenen eleman
   veya tarayıcı özelliği yoksa ilgili özellik sessizce atlanır.
   ============================================================ */
(function () {
    "use strict";

    /* ---- Kayıtlı tema + duvar kağıdını erken uygula (flaş olmasın) ---- */
    try {
        var savedTheme = localStorage.getItem("pia_theme");
        if (savedTheme === "dark") document.documentElement.setAttribute("data-pia-theme", "dark");
        var savedWp = localStorage.getItem("pia_wallpaper");
        if (savedWp) document.documentElement.setAttribute("data-pia-wp", savedWp);
    } catch (e) { /* localStorage kapalı olabilir */ }

    function onReady(fn) {
        if (document.readyState === "loading") {
            document.addEventListener("DOMContentLoaded", fn, { once: true });
        } else { fn(); }
    }
    function trLower(s) { return (s || "").toLocaleLowerCase("tr"); }

    /* ================= EMOJI SEÇİCİ ================= */
    var EMOJI = {
        "😀": ["😀","😁","😂","🤣","😊","😇","🙂","😉","😍","🥰","😘","😋","😜","🤪","🤗","🤔","🤨","😐","😴","😎","🥳","😏","😒","😞","😢","😭","😤","😡","🥺","😱","😳","🤯","😬","🙄","😮","🤭","🤫","😷","🤒","🤕","🤧","🥶","🥵","😈","🤡","👻","💀"],
        "👍": ["👍","👎","👌","✌️","🤞","🤙","👏","🙌","🙏","💪","👊","✊","🤛","🤜","🫶","👋","🤝","🫵","☝️","✍️","💅","👀","🧠","👶","🧑","👨","👩","🧓"],
        "❤️": ["❤️","🧡","💛","💚","💙","💜","🖤","🤍","🤎","💔","❣️","💕","💞","💓","💗","💖","💘","💝","💟","✨","⭐","🌟","💥","🔥","💯","🎉","🎊","🎈","🎁","🏆","🥇","👑","💎","🔔","💬","💭"],
        "🐶": ["🐶","🐱","🐭","🐹","🐰","🦊","🐻","🐼","🐨","🐯","🦁","🐮","🐷","🐸","🐵","🐔","🐧","🐦","🦆","🦉","🐴","🦄","🐝","🦋","🐞","🐢","🐙","🐠","🐬","🌸","🌺","🌻","🌹","🌷","🌲","🌴","🍀","🌙","☀️","⛅","🌈","❄️"],
        "🍎": ["🍎","🍏","🍊","🍋","🍌","🍉","🍇","🍓","🍒","🍑","🥭","🍍","🥝","🍅","🥑","🌽","🥕","🍔","🍟","🍕","🌭","🥪","🌮","🍝","🍜","🍲","🍣","🍱","🍚","🍞","🧀","🍗","🍖","🥚","🍳","🥞","🍩","🍪","🎂","🍰","🍫","🍬","🍭","☕","🍵","🥤","🍺","🍷"],
        "⚽": ["⚽","🏀","🏈","⚾","🎾","🏐","🏉","🎱","🏓","🏸","🥊","⛳","🎯","🎳","🎮","🎲","🧩","🎸","🎹","🎺","🎻","🥁","🎤","🎧","🎬","📷","📱","💻","⌚","💡","🔑","🔒","📌","📎","✂️","📝","📚","💰","🛒"],
        "✈️": ["✈️","🚗","🚕","🚌","🚑","🚒","🚓","🚲","🛵","🏍️","🚂","🚀","🛸","⛵","🚢","🏠","🏢","🏥","🏦","🏖️","🏝️","⛰️","🗻","🌋","🗽","🗼","🎡","🎢","⛲","🚦","🧭","🌍","🌎","🌏"]
    };

    function insertAtCursor(textarea, text) {
        if (!textarea) return;
        var start = textarea.selectionStart;
        if (typeof start !== "number") {
            textarea.value += text;
        } else {
            var end = textarea.selectionEnd;
            var v = textarea.value;
            textarea.value = v.slice(0, start) + text + v.slice(end);
            var pos = start + text.length;
            textarea.selectionStart = textarea.selectionEnd = pos;
        }
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.focus();
    }

    function setupEmoji(ctx) {
        var compose = document.querySelector(".message-compose");
        var input = document.getElementById("messageInput");
        var sendBtn = document.getElementById("sendBtn");
        if (!compose || !input) return;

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
        ctx.appendChild(panel);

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

        btn.addEventListener("click", function (ev) { ev.stopPropagation(); panel.hidden = !panel.hidden; });
        document.addEventListener("click", function (ev) {
            if (!panel.hidden && !panel.contains(ev.target) && ev.target !== btn) panel.hidden = true;
        });
        document.addEventListener("keydown", function (ev) { if (ev.key === "Escape") panel.hidden = true; });
    }

    /* ================= SESLİ MESAJ ================= */
    // 16-bit PCM mono WAV üretici (Chrome/Edge webm -> wav dönüşümü için).
    function audioBufferToWav(buffer) {
        var numCh = buffer.numberOfChannels;
        var rate = buffer.sampleRate;
        var samples = buffer.getChannelData(0);
        if (numCh > 1) {
            var tmp = new Float32Array(samples.length);
            for (var c = 0; c < numCh; c++) {
                var d = buffer.getChannelData(c);
                for (var i = 0; i < d.length; i++) tmp[i] += d[i] / numCh;
            }
            samples = tmp;
        }
        var dataLen = samples.length * 2;
        var ab = new ArrayBuffer(44 + dataLen);
        var view = new DataView(ab);
        function ws(off, str) { for (var k = 0; k < str.length; k++) view.setUint8(off + k, str.charCodeAt(k)); }
        ws(0, "RIFF"); view.setUint32(4, 36 + dataLen, true); ws(8, "WAVE");
        ws(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
        view.setUint16(22, 1, true); view.setUint32(24, rate, true);
        view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
        ws(36, "data"); view.setUint32(40, dataLen, true);
        var off = 44;
        for (var j = 0; j < samples.length; j++) {
            var s = Math.max(-1, Math.min(1, samples[j]));
            view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
            off += 2;
        }
        return new Blob([view], { type: "audio/wav" });
    }

    function pickRecordType() {
        if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return null;
        // Sunucunun doğrudan kabul ettiği biçimleri tercih et.
        if (MediaRecorder.isTypeSupported("audio/mp4")) return { mime: "audio/mp4", ext: ".m4a", type: "audio/mp4", convert: false };
        if (MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")) return { mime: "audio/ogg;codecs=opus", ext: ".ogg", type: "audio/ogg", convert: false };
        if (MediaRecorder.isTypeSupported("audio/ogg")) return { mime: "audio/ogg", ext: ".ogg", type: "audio/ogg", convert: false };
        if (MediaRecorder.isTypeSupported("audio/webm")) return { mime: "audio/webm", ext: ".wav", type: "audio/wav", convert: true };
        return { mime: "", ext: ".wav", type: "audio/wav", convert: true };
    }

    function setupVoice() {
        var compose = document.querySelector(".message-compose");
        var sendBtn = document.getElementById("sendBtn");
        var ctx = document.getElementById("chatWindow") || compose;
        if (!compose || !ctx) return;
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia ||
            typeof MediaRecorder === "undefined") return; // tarayıcı desteklemiyor

        var rec = pickRecordType();
        if (!rec) return;

        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pia-mic-btn";
        btn.title = "Sesli mesaj (basılı tutmaya gerek yok: başlat / durdur)";
        btn.textContent = "🎤";
        compose.insertBefore(btn, sendBtn || null);

        var bar = document.createElement("div");
        bar.className = "pia-recording-bar";
        bar.hidden = true;
        bar.innerHTML =
            '<span class="pia-rec-dot"></span>' +
            '<span class="pia-rec-time">0:00</span>' +
            '<span class="pia-rec-hint">Kaydediliyor…</span>' +
            '<button type="button" class="pia-rec-btn pia-rec-cancel">İptal</button>' +
            '<button type="button" class="pia-rec-btn pia-rec-stop">Bitir</button>';
        ctx.appendChild(bar);
        var timeEl = bar.querySelector(".pia-rec-time");

        var mediaRecorder = null, chunks = [], stream = null;
        var startTs = 0, timer = null, canceled = false;
        var MAX_MS = 120000; // 120 sn üst sınır (boyut güvenliği)

        function cleanup() {
            if (timer) { clearInterval(timer); timer = null; }
            if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; }
            bar.hidden = true;
            btn.classList.remove("recording");
        }
        function tick() {
            var sec = Math.floor((Date.now() - startTs) / 1000);
            timeEl.textContent = Math.floor(sec / 60) + ":" + ("0" + (sec % 60)).slice(-2);
            if (Date.now() - startTs >= MAX_MS) stopRecording(false);
        }

        async function startRecording() {
            try {
                stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            } catch (e) {
                if (window.toast) window.toast("Mikrofona erişilemedi. Tarayıcı iznini ve güvenli bağlantıyı (https) kontrol edin.");
                return;
            }
            chunks = []; canceled = false;
            try {
                mediaRecorder = rec.mime ? new MediaRecorder(stream, { mimeType: rec.mime }) : new MediaRecorder(stream);
            } catch (e) {
                mediaRecorder = new MediaRecorder(stream);
            }
            mediaRecorder.addEventListener("dataavailable", function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); });
            mediaRecorder.addEventListener("stop", onStop);
            mediaRecorder.start();
            startTs = Date.now();
            timeEl.textContent = "0:00";
            bar.hidden = false;
            btn.classList.add("recording");
            timer = setInterval(tick, 250);
        }

        function stopRecording(cancel) {
            canceled = !!cancel;
            if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
            else cleanup();
        }

        async function onStop() {
            var wasCanceled = canceled;
            cleanup();
            if (wasCanceled || !chunks.length) return;

            var raw = new Blob(chunks, { type: rec.mime || "application/octet-stream" });
            var finalBlob = raw, type = rec.type, ext = rec.ext;

            if (rec.convert) {
                try {
                    var AC = window.AudioContext || window.webkitAudioContext;
                    var actx = new AC();
                    var arr = await raw.arrayBuffer();
                    var decoded = await actx.decodeAudioData(arr);
                    finalBlob = audioBufferToWav(decoded);
                    type = "audio/wav"; ext = ".wav";
                    actx.close();
                } catch (e) {
                    if (window.toast) window.toast("Ses kaydı işlenemedi.");
                    return;
                }
            }

            if (finalBlob.size > 10 * 1024 * 1024) {
                if (window.toast) window.toast("Ses kaydı çok uzun (en fazla 10 MB). Daha kısa kaydedin.");
                return;
            }

            var name = "ses-mesaji-" + Date.now() + ext;
            var file;
            try { file = new File([finalBlob], name, { type: type }); }
            catch (e) { file = finalBlob; file.name = name; }

            // Mevcut ekleme/önizleme hattına ver; kullanıcı "Gönder" ile yollar.
            if (typeof window.showAttachmentPreview === "function") {
                window.showAttachmentPreview(file);
            } else if (window.toast) {
                window.toast("Önizleme açılamadı.");
            }
        }

        btn.addEventListener("click", function () {
            if (!window.currentConversation && !document.querySelector(".message")) {
                // currentConversation global değilse yine de deneriz; sohbet yoksa uyar.
            }
            if (mediaRecorder && mediaRecorder.state === "recording") stopRecording(false);
            else startRecording();
        });
        bar.querySelector(".pia-rec-stop").addEventListener("click", function () { stopRecording(false); });
        bar.querySelector(".pia-rec-cancel").addEventListener("click", function () { stopRecording(true); });
    }

    /* ================= SOHBET İÇİ ARAMA ================= */
    function setupSearch(ctx) {
        var list = document.getElementById("messageList");
        var actions = document.querySelector(".chat-call-actions");
        var infoBtn = document.getElementById("conversationInfoBtn");
        if (!list || !actions) return;

        var toggle = document.createElement("button");
        toggle.type = "button";
        toggle.id = "piaSearchToggle";
        toggle.title = "Sohbette ara";
        toggle.textContent = "🔍";
        actions.insertBefore(toggle, infoBtn || null);

        var bar = document.createElement("div");
        bar.className = "pia-search-bar";
        bar.hidden = true;
        bar.innerHTML =
            '<input type="search" placeholder="Bu sohbette ara…" autocomplete="off">' +
            '<span class="pia-search-count"></span>' +
            '<button type="button" class="pia-search-prev" title="Önceki">▲</button>' +
            '<button type="button" class="pia-search-next" title="Sonraki">▼</button>' +
            '<button type="button" class="pia-search-close" title="Kapat">×</button>';
        ctx.appendChild(bar);

        var input = bar.querySelector("input");
        var countEl = bar.querySelector(".pia-search-count");
        var hits = [], current = -1;

        function clearHits() {
            hits.forEach(function (el) { el.classList.remove("pia-msg-hit", "pia-msg-current"); });
            hits = []; current = -1; countEl.textContent = "";
        }
        function doSearch() {
            clearHits();
            var term = trLower(input.value.trim());
            if (!term) return;
            var msgs = list.querySelectorAll(".message");
            msgs.forEach(function (m) {
                var content = m.querySelector(".message-content");
                if (content && trLower(content.textContent).indexOf(term) !== -1) {
                    m.classList.add("pia-msg-hit");
                    hits.push(m);
                }
            });
            if (hits.length) { current = hits.length - 1; focusCurrent(); }
            else countEl.textContent = "0";
        }
        function focusCurrent() {
            hits.forEach(function (el) { el.classList.remove("pia-msg-current"); });
            if (current < 0 || current >= hits.length) return;
            var el = hits[current];
            el.classList.add("pia-msg-current");
            el.scrollIntoView({ block: "center", behavior: "smooth" });
            countEl.textContent = (current + 1) + " / " + hits.length;
        }
        function open() {
            bar.hidden = false; input.focus();
        }
        function close() {
            clearHits(); input.value = ""; bar.hidden = true;
        }

        toggle.addEventListener("click", function () { bar.hidden ? open() : close(); });
        input.addEventListener("input", doSearch);
        bar.querySelector(".pia-search-close").addEventListener("click", close);
        bar.querySelector(".pia-search-prev").addEventListener("click", function () {
            if (!hits.length) return; current = (current - 1 + hits.length) % hits.length; focusCurrent();
        });
        bar.querySelector(".pia-search-next").addEventListener("click", function () {
            if (!hits.length) return; current = (current + 1) % hits.length; focusCurrent();
        });
        input.addEventListener("keydown", function (ev) {
            if (ev.key === "Escape") close();
            else if (ev.key === "Enter") {
                ev.preventDefault();
                if (hits.length) { current = (current + (ev.shiftKey ? -1 : 1) + hits.length) % hits.length; focusCurrent(); }
            }
        });
    }

    /* ================= EN ALTA İN ================= */
    function setupScrollBottom(ctx) {
        var list = document.getElementById("messageList");
        if (!list) return;

        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pia-scroll-bottom";
        btn.title = "En alta in";
        btn.innerHTML = "⌄<span class=\"pia-unread\"></span>";
        var badge = btn.querySelector(".pia-unread");
        ctx.appendChild(btn);
        var unread = 0;

        function nearBottom() { return list.scrollHeight - list.scrollTop - list.clientHeight < 120; }
        function refresh() {
            if (nearBottom()) { btn.classList.remove("show"); unread = 0; badge.classList.remove("show"); badge.textContent = ""; }
            else { btn.classList.add("show"); }
        }
        btn.addEventListener("click", function () {
            list.scrollTop = list.scrollHeight; unread = 0; badge.classList.remove("show"); badge.textContent = ""; btn.classList.remove("show");
        });
        list.addEventListener("scroll", refresh);

        var observer = new MutationObserver(function (mutations) {
            if (!mutations.some(function (m) { return m.addedNodes && m.addedNodes.length; })) return;
            if (nearBottom()) { unread = 0; badge.classList.remove("show"); }
            else {
                unread++; badge.textContent = unread > 99 ? "99+" : String(unread);
                badge.classList.add("show"); btn.classList.add("show");
            }
        });
        observer.observe(list, { childList: true });
    }

    /* ================= TEMA + DUVAR KAĞIDI ================= */
    function applyTheme(dark) {
        if (dark) document.documentElement.setAttribute("data-pia-theme", "dark");
        else document.documentElement.removeAttribute("data-pia-theme");
        try { localStorage.setItem("pia_theme", dark ? "dark" : "light"); } catch (e) { /* yoksay */ }
    }
    function applyWallpaper(key) {
        document.documentElement.setAttribute("data-pia-wp", key);
        try { localStorage.setItem("pia_wallpaper", key); } catch (e) { /* yoksay */ }
    }
    var WALLPAPERS = [
        { key: "varsayilan", label: "Varsayılan" }, { key: "sade", label: "Sade" },
        { key: "koyu", label: "Koyu" }, { key: "dogal", label: "Doğal" },
        { key: "okyanus", label: "Okyanus" }, { key: "gunbatimi", label: "Gün batımı" },
        { key: "desen", label: "Desen" }
    ];

    function setupThemeAndWallpaper() {
        var menu = document.getElementById("profileMenu");
        var logoutItem = document.getElementById("profileLogoutBtn");

        // Tema anahtarı
        if (menu) {
            var isDark = document.documentElement.getAttribute("data-pia-theme") === "dark";
            var themeItem = document.createElement("button");
            themeItem.type = "button";
            themeItem.className = "profile-menu-item";
            function label() {
                return document.documentElement.getAttribute("data-pia-theme") === "dark"
                    ? '<span class="profile-menu-icon">☀</span><span>Açık tema</span>'
                    : '<span class="profile-menu-icon">🌙</span><span>Koyu tema</span>';
            }
            themeItem.innerHTML = label();
            themeItem.addEventListener("click", function () {
                var nowDark = document.documentElement.getAttribute("data-pia-theme") === "dark";
                applyTheme(!nowDark);
                themeItem.innerHTML = label();
            });
            if (logoutItem) menu.insertBefore(themeItem, logoutItem); else menu.appendChild(themeItem);

            // Duvar kağıdı girişi
            var wpItem = document.createElement("button");
            wpItem.type = "button";
            wpItem.className = "profile-menu-item";
            wpItem.innerHTML = '<span class="profile-menu-icon">🖼</span><span>Sohbet duvar kağıdı</span>';
            if (logoutItem) menu.insertBefore(wpItem, logoutItem); else menu.appendChild(wpItem);
            wpItem.addEventListener("click", function () { menu.classList.add("hidden"); window.openWallpaperModal(); });
        }

        // Duvar kağıdı penceresi
        var modal = document.createElement("div");
        modal.className = "call-modal hidden";
        modal.id = "piaWallpaperModal";
        modal.innerHTML =
            '<div class="call-modal-content" style="max-width:420px;text-align:left">' +
            '<h3 style="margin-top:0">Sohbet duvar kağıdı</h3>' +
            '<p style="color:var(--muted,#667781);margin:.2em 0 0;font-size:13px">Bir arka plan seçin. (Koyu temadayken sohbet arka planı temaya göre ayarlanır.)</p>' +
            '<div class="pia-wp-grid" id="piaWpGrid"></div>' +
            '<div class="profile-edit-actions" style="margin-top:16px"><button type="button" id="piaWpClose">Kapat</button></div>' +
            '</div>';
        document.body.appendChild(modal);

        var grid = modal.querySelector("#piaWpGrid");
        var current = (function () { try { return localStorage.getItem("pia_wallpaper") || "varsayilan"; } catch (e) { return "varsayilan"; } })();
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

    /* Mobil klavye açıldığında gerçek görünür alan yüksekliğini uygula. */
    function setupMobileViewport() {
        var viewport = window.visualViewport;
        var baseHeight = window.innerHeight;
        var root = document.documentElement;
        var framePending = false;

        function isTextEntryFocused() {
            var el = document.activeElement;
            return !!el && (
                el.matches("textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=tel], input[type=url], [contenteditable=true]")
            );
        }

        function syncViewport() {
            if (framePending) return;
            framePending = true;

            window.requestAnimationFrame(function () {
                framePending = false;

                var focused = isTextEntryFocused();

                if (!focused) {
                    baseHeight = window.innerHeight;
                }

                var keyboardHeight = 0;

                if (viewport && focused) {
                    keyboardHeight = Math.max(
                        0,
                        baseHeight - viewport.height - (viewport.offsetTop || 0)
                    );
                }

                root.style.setProperty(
                    "--pia-viewport-height",
                    Math.round(baseHeight) + "px"
                );

                root.style.setProperty(
                    "--pia-keyboard-height",
                    Math.round(keyboardHeight) + "px"
                );
            });
        }

        syncViewport();

        window.addEventListener("resize", syncViewport, { passive: true });

        window.addEventListener("orientationchange", function () {
            setTimeout(syncViewport, 250);
        }, { passive: true });

        document.addEventListener("focusin", function () {
            setTimeout(syncViewport, 100);
        });

        document.addEventListener("focusout", function () {
            setTimeout(syncViewport, 250);
        });

        if (viewport) {
            viewport.addEventListener("resize", syncViewport, { passive: true });
            viewport.addEventListener("scroll", syncViewport, { passive: true });
        }
    }
    /* ================= BAŞLAT ================= */
    onReady(function () {
        var ctx = document.getElementById("chatWindow") || document.querySelector(".message-compose");
        if (ctx && getComputedStyle(ctx).position === "static") ctx.style.position = "relative";
        var safeCtx = ctx || document.body;
        try { setupEmoji(safeCtx); } catch (e) { console.error("PiaChat emoji:", e); }
        try { setupVoice(); } catch (e) { console.error("PiaChat voice:", e); }
        try { setupSearch(safeCtx); } catch (e) { console.error("PiaChat search:", e); }
        try { setupScrollBottom(safeCtx); } catch (e) { console.error("PiaChat scroll:", e); }
        try { setupThemeAndWallpaper(); } catch (e) { console.error("PiaChat theme:", e); }
        try { setupMobileViewport(); } catch (e) { console.error("PiaChat mobile viewport:", e); }
    });
})();
