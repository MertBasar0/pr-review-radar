# PR Review Radar Windows HUD: tasarım devri (Aralık 2026)

Bu klasör Windows HUD için hazırlanan üç görsel yönü ve PR sonrası akış revizyonunu içerir. Burada kod değişikliği yoktur. Ekran taslakları ve uygulama notlarıyla, HUD'u geliştirecek kişiye ya da ajana bir devir notu olarak hazırlandı.

- **Tuval (asıl görsel kaynak):** https://claude.ai/artifact/BGyRqWaQeA9EnPk1eDCAec. Varsayılan olarak yalnızca sahibine açıktır; başka birinin görebilmesi için sahibin paylaşması gerekir.
- **`boards/`:** Tuvaldeki 30 panonun kaynağı (`*.dc.html`) ve yerleşim dizini (`canvas.json`). Dosyalar sıradan HTML gibi okunabilir. Kenarlara satır içi stil yazılmıştır; renk, boyut ve aralık değerleri doğrudan dosyada görünür. `./support.js` yalnızca tuval ortamında vardır, repoda yoktur.
- **`ref/`:** Mevcut sürümden alınmış referans ekran görüntüleri: `dark.png` ve `sticky.png` (4 Aralık kurulumu, aynı veri), `yerel-kart.png` (eski sürüm, dar pencere).

Bu klasördeki numaralar, kişiler ve kimlikler **örnektir**: PR #212040, @bakimci, yorum metni, commit kimlikleri (`9e41c27`, `3c8e1f0a…`, `4b07e1d`), çalışma yolu ve CI hata metni. #211874'ün başlığı da örnektir.

## 1. Mevcut sürümde gözlenen üç sorun

| # | Sorun | Karar |
|---|---|---|
| 1 | Uzun test komutları düğmeleri aşağı itiyor. #210068 kartı 11 komutun tamamını yazıyor; düğmeler pencerenin başından yaklaşık 1000 px aşağıda kalıyor. 456 genişlikte ilk kartın düğmesi ilk ekranda görünmüyor. Başarısız ve geçen komutlar aynı gri tonda. | Kart yalnızca özet ve son sonuç satırını taşır. Tam komutlar detayda, eş aralıklı yazıyla ve kopyalanabilir; başarısız olanlar üstte. |
| 2 | “PR açık” ile sıranın kimde olduğu ayırt edilmiyor. Başlık satırı `Issue · Robo · aşama · commit · PR açık` tek renkte. Kimin beklediği hiçbir yerde yazmıyor. | Kartın ilk öğesi **sıra rozeti**dir: Sende / Robo'da / Maintainer'da. “PR açık” ayrı bir bilgi olarak gösterilir. |
| 3 | En güçlü renk karara yardım etmiyor. En doygun öğeler gökkuşağı şerit, dört sayaç kutusu ve “#Issue Başlat”; en kalın çerçeve değeri 0 olan kutuda. Kartlardaki beş düğme eşit ağırlıkta. | Vurgu rengi yalnızca kartın tek baskın düğmesinde ve “Sende” rozetinde kullanılır. Sayaçlar tek satırlık bir özete iner. |

## 2. Üç tema

Üç temada içerik ve durumlar aynıdır. Liste yeniden eskiye sıralıdır ve açılış zamanı her kartta görünür.

| | A · Gece paneli | B · Açık araç | C · Tarama listesi |
|---|---|---|---|
| Karakter | Sakin, koyu çalışma paneli | Sade Windows/Fluent aracı | Satır ağırlıklı, çok işi tarar |
| Detay açma | Kart yerinde açılır, diğerleri tek satıra iner; Esc daraltır | Ayrı sayfaya geçilir (“← Liste”, ↑↓ önceki/sonraki iş) | Satır yerinde açılır; geniş pencerede tablo üstte, detay altta |
| Seçili iş | 2 px `#7FB2FF` çerçeve | `#EBF3FB` dolgu + 1 px `#005FB8` | `#E6F2F0` dolgu + 1 px `#0F766E` |
| Gövde yazısı | Segoe UI Variable Text 13 | Segoe UI Variable Text 14 | Segoe UI Variable Small 12, sabit genişlikte rakamlar |
| Düğme | 32 yükseklik, 6 köşe | 32 yükseklik, 4 köşe (Fluent Accent/Standard) | 28 yükseklik, 3 köşe |
| Klavye odağı | 2 px beyaz dış çizgi, 2 px boşluk | 2 px `#1B1B1B` + 1 px beyaz iç | 2 px `#1C1917` dış çizgi |

Renk, boşluk ve diğer değerlerin tam tablosu `boards/Tokenlar.dc.html` dosyasındadır.

**Tercih: A.** HUD gün içinde birkaç saniyeliğine açılıyor ve listede çoğunlukla 3–8 iş oluyor. Bu kullanımda A, 456 genişlikte kaydırmadan sırayı, sahibi, numarayı ve tek baskın düğmeyi gösteriyor. Kartın yerinde açılması listeyi kaybettirmiyor. C'den iki parça alınması önerilir: “Mesaj 0/1” etki sütunu ve iş sayısı 10'u aşınca kullanılabilecek tablo görünümü.

## 3. Kartın sabit iskeleti

Yerel ajan ve Robo kartları aynı altı satırı kullanır. Dar HUD'da (370) ilk beş satır, detayı açmadan karar vermeye yeter.

1. **Sıra rozeti** · sahip · issue → PR · açılış zamanı
2. **Başlık** (tek satır; tam metin ipucunda)
3. **Olay:** son ne olduğu, simge ve metinle (✎ değişiklik isteği, ✓ hazır, ⏸ onay bekliyor, ✕ başarısız)
4. **Paralel durum:** aynı anda süren ikinci durum (tur doğrulaması, Robo yanıtı, PR/CI)
5. **Baskın düğme** ve etkisi (“göndermez”, “onay sorar”, “1 mesaj gönderir”)
6. **Sonra:** bu adım bitince hangi eylemin açılacağı

Kurallar:
- Kartta tek baskın düğme bulunur. Sıra başkasındayken bu düğme dolgusuz (çerçeveli) çizilir. İkincil komutlar “İşlemler ▾” menüsünde üç grupta toplanır: **Aç** (göndermez), **Gönder** (sohbete mesaj), **Kaldır**.
- **Arşivle** kartı listeden kaldırır, diskteki dosyalara dokunmaz. **Çalışmayı temizle…** çalışma klasörünü diskten siler, ayrı gruptadır ve onay ister.
- Durumlar renk olmadan da okunur: ● veya ◆ sende, ◷ başkasında, ✕ başarısız, ✓ geçti, ▲ veri eski olabilir, ? gönderim teyidi yok, ⏸ onay bekliyor.
- PR bilgisi her yerde “son kontrol zamanı · hangi commit için geçerli” bilgisiyle birlikte gösterilir.
- Kayıt açmak sohbete mesaj göndermez. Mesaj gönderen her eylem, gönderilecek metni önce gösterir.

## 4. Durumlar ve eylemler

### İlk teslim: üç durum

| Durum | Sıra | Baskın eylem | Etkisi |
|---|---|---|---|
| Yerel ajan Tur 1'i bitirdi, Git doğrulaması bekliyor, PR yok | Sende | Doğrulamayı başlat | Yerel kontroldür, hiçbir şey göndermez |
| Robo'ya görev hazır, gönderim teyidi yok | Sende | Kaydı incele | Sohbeti açar, mesaj göndermez |
| ↳ ikincil | | Bekleyen talimatı gönder… | Sohbete 1 mesaj gönderir; önce metni gösterir |
| ↳ ikincil | | Yanıt bekleyen turu takip et | Sohbeti okur, mesaj göndermez (öneri) |
| Robo PR'ı açık, son CI başarısız, bilgi eski olabilir | Sende | CI düzeltmesi iste | Aynı Robo sohbetine 1 mesaj gönderir |
| ↳ ayrı adım | | Dal güncellemesini onayla… | Ayrı onay ister, dalı gönderir |

### Revizyon: yerel ajanın PR açtıktan sonraki işi

| An | Sıra | Baskın eylem | Etkisi / not |
|---|---|---|---|
| 1 · Maintainer değişiklik istedi, ajanın Tur 2'si hâlâ doğrulanıyor | Sende | Takip işi olarak kaydet | Seçili yorum karta eklenir; ajana ve GitHub'a gitmez. “Yerel ajana düzelttir” doğrulama bitene kadar devre dışıdır, bitince baskın düğme olur. |
| 2 · Ajan düzeltmeyi hazırladı (fark + test görünür) | Sende | PR dalını güncelle… | Onay penceresinde commit, hedef dal, PR, force-push olmadığı ve sonrasında yeni CI koşusu yazar. Esc ile kapatınca hiçbir şey gönderilmez. |
| 3 · Yeni commit gönderildi, CI koşusu maintainer onayı bekliyor | Maintainer'da | Onay mesajı hazırla (dolgusuz) | Metni panoya kopyalar, göndermez. Kartta koşu bağlantısı ile “Harekete geçecek” ve “Sen” satırları bulunur. |
| ↳ CI bitince | | Koşullu | ✓ ve açık bulgu yok → Yeniden inceleme iste · ✓ ve bulgu var → Yerel ajana düzelttir · ✕ → Yerel ajana CI'ı düzelttir |
| Robo · PR açık, Robo'nun yanıtı bekleniyor | Robo'da | Son turu incele (0 mesaj) | Bekleyen talimatı gönder… (1 mesaj, önceden hazırlanmış metin) · Aynı sohbette takip görevi ver… (1 mesaj, yeni görevi sen yazarsın). Yanıt beklenirken iki gönder eylemi de önce sorar. |

## 5. Pano dizini (`boards/`)

| Dosya | İçerik |
|---|---|
| `Main.dc.html` | Gözlemler; referans ekran görüntüleri üzerinde numaralı işaretler |
| `A-Ana` · `B-Ana` · `C-Ana` | Ana ekran 456×650 |
| `A-Detay` · `B-Detay` · `C-Detay` | Genişletilmiş kart: Robo PR'ı, CI başarısız, bilgi eski olabilir |
| `A-Dar` · `B-Dar` · `C-Dar` | 370 dar pencere: Robo, gönderim teyidi yok |
| `A-Genis` · `B-Genis` · `C-Genis` | Geniş pencere (1180×720): yerel ajan, Git doğrulaması bekliyor |
| `Tokenlar.dc.html` | Tema başına renk, yazı, boşluk, düğme ve odak değerleri; ölçekleme ve Türkçe metin notları; tercih |
| `A2-Kapali` · `B2-Kapali` · `C2-Kapali` | Dar HUD'da kapalı kart: üç an ve Robo yan yana, her birinin altında “Tıklayınca” açıklaması |
| `A2-An1..3` · `B2-An1..3` · `C2-An1..3` | Revizyondaki üç anın 370 detayı |
| `A2-Robo` · `B2-Robo` · `C2-Robo` | Robo kartı aynı iskelette |
| `A2-Ozet.dc.html` | Değişen bileşenler, önceki teslimde çözülenler, diğer temalara uygulananlar |

`canvas.json` panoların tuvaldeki konumlarını ve başlıklarını tutar.

## 6. WPF'e aktarırken

- Ölçüler WPF birimi (DIP) cinsindendir. Varsayılan pencere 456×650, en küçük 370; bu değerler `pr-radar-hud.ps1` içindeki `Width/Height/MinWidth` ile aynıdır. %125 ölçeklemede 570×813, %150'de 684×975 piksel eder. 1 px çizgiler için `UseLayoutRounding` kullanılmalıdır.
- Düğmeler sabit genişlik almaz. En uzun etiket “Dal güncellemesini onayla…” (≈170 DIP). 370'te düğmeler tam genişliğe iner.
- Büyük harf yalnızca küçük etiketlerde ve `tr-TR` kültürüyle kullanılır (İŞLEMLER, SIRA). Düğmelerde cümle düzeni kullanılır.
- Kesilen başlıkta üç nokta ve tam metin ipucu gösterilir. Komutlar, yollar ve commit kimlikleri kesilmez, satır kırılır ve seçilebilir olur.
- Mesaj gönderen eylemler klavyeden tetiklense de önce onay penceresi açar. Enter detayı açar, ↑↓ iş seçer, Esc geri gider.

## 7. Varsayımlar ve açık noktalar

- **Görsel kontrol yapılmadı.** Panolar ölçüyle yerleştirildi; tuvalde taşan ya da kesilen yer kalmış olabilir.
- **Doğrulanmamış varsayımlar:**
  - Fork'tan gelen commit'in CI koşusunu maintainer onaylar; HUD yalnızca hatırlatma metni hazırlar.
  - “Yeniden inceleme iste” GitHub'a tek bir inceleme isteği gönderir, yorum yazmaz.
  - Tur sayısı yalnızca geçmiş bilgisidir; “kalan tur” gösterilmez.
- **Bilinen tutarsızlık:** CI başarısız iş için `A-Detay` ve `B-Detay` commit kimliğini kısa (12 karakter) gösteriyor. Uygulamada tam kimlik gösterilmeli ve kopyalanabilmelidir.
- **Kaynak taraması sınırlı:** Kaynaktan (`pr-radar-hud.ps1`, `scripts/companion-card.ps1`, `scripts/robo-work.ps1`) yalnızca düğme etiketleri ve pencere ölçüleri tarandı. Durum adlarının koddaki karşılıkları eşlenmedi.
- **Öneri işaretleri:** Bugünkü HUD'da olmayan etkileşimler panolarda “ÖNERİ” veya *Öneri* olarak işaretlidir: sıra rozeti, etki metinleri, tur takibi, iki adımlı CI akışı, bilgi eskiliği şeridi, İşlemler grupları, takip işi, dal güncelleme onayı, koşullu sonraki eylem.
