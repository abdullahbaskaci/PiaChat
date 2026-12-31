PiaChat 1.1.1 - Düzeltme paketi

Bu paket yalnızca aşağıdaki dosyaları içerir; .env veya gizli anahtar içermez.

Dosyaları ZIP içindeki yolları koruyarak C:\PiaChat klasörüne kopyalayın ve mevcut dosyaların üzerine yazın.

Düzenlemeler:
- Arama başlatılırken çağrı push bildirimi kaldırıldı. Uygulama açık ve Socket.IO bağlantısı aktifse call_incoming olayı doğrudan gelen arama kabul ekranını açar.
- Mesaj push bildirimleri korunmuştur.
- Mobil klavye açıldığında VisualViewport yüksekliği izlenerek sohbet düzeni sabitlenir.
- Mobil mesaj alanı 16px yazı boyutuna alındı (iOS otomatik yakınlaştırmasını önlemek için).
- Gönder düğmesi sabit genişlikte tutulup mesaj alanının daralması sağlandı; yatay taşma önlendi.
- Sürüm 1.1.1'e yükseltildi ve güncellenen CSS/JS dosyalarına sürüm sorgusu eklendi.

Önemli:
- Arama push bildirimi kaldırıldığı için uygulama kapalıyken/Socket.IO bağlantısı yokken karşı tarafa arama ekranı açılamaz. Uygulama açıkken doğrudan gelen arama ekranı gösterilir.
- Yayına almak için GitHub'a commit/push yapılmalı; Render otomatik dağıtım yapar.
