(() => {
    const BUILD_VERSION = "1.0.1";

    async function checkPiaChatVersion() {
        const element = document.getElementById("piaVersionStatus");
        if (!element) return;

        try {
            const response = await fetch("/api/version", {
                cache: "no-store",
                headers: { "Cache-Control": "no-cache" }
            });

            if (!response.ok) throw new Error("Sürüm bilgisi alınamadı.");

            const data = await response.json();
            if (!data.success || !data.version) {
                throw new Error("Geçersiz sürüm bilgisi.");
            }

            if (data.version !== BUILD_VERSION) {
                element.textContent =
                    `Sürüm v${BUILD_VERSION} · Güncelleme mevcut (canlı: v${data.version})`;
                element.style.color = "#dc2626";
                element.title = "Yeni sürümü kullanmak için sayfayı yenileyin.";
            } else {
                element.textContent = `PiaChat v${BUILD_VERSION} · Güncel`;
                element.style.color = "#16a34a";
            }
        } catch (error) {
            element.textContent = `PiaChat v${BUILD_VERSION} · Sürüm kontrol edilemedi`;
            element.style.color = "#b7791f";
            console.error("PiaChat sürüm kontrolü:", error);
        }
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", checkPiaChatVersion);
    } else {
        checkPiaChatVersion();
    }
})();