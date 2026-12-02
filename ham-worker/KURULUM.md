# Ham Short Arşivi Worker — kurulum

Toplam ~30 dakika. Node.js ya da terminal GEREKMEZ; her şey tarayıcıdan yapılır.

> **Ekran adları değişebilir.** Cloudflare, Google ve OpusClip panellerinin menü ve düğme
> adları sık değişiyor. Aşağıdaki adlar yazıldığı günkü belgelere göredir ve bu kurulum için
> tek tek ekranda doğrulanmadı. Adı bulamazsan sayfada arama yap (`Ctrl+F`).

**Ne kurulacak:** yeni bir R2 bucket, yeni bir D1 veritabanı, yeni bir Worker. Mevcut
Çerçeve Arşiv Worker'ına (`arsiv-worker`) **dokunulmaz**; iki Worker birbirini görmez.

**Üç ayrı ad var, karıştırma:**

| Ne | Değer | Nerede |
|---|---|---|
| R2 bucket adı | `opus-ham` | R2 sayfası |
| D1 veritabanı adı | `opus-ham` | D1 sayfası |
| Worker adı | `ham-` + **senin uydurduğun rastgele son ek** | Workers sayfası, **hiçbir yere yazılmaz** |
| Binding adları | `HAM` (R2) ve `DB` (D1), büyük harf, birebir | Worker → Bindings |

---

## 0. Bugün yapılabilecek ek: OpusClip auto-save

OpusClip **Pro** planda proje ayarlarında **auto-save** açılabiliyor (100 GB, ücretsiz ikinci
kopya). Yalnız açıldıktan **sonraki** projeleri kapsar. Bu arşivin yerine geçmez: plan düşerse
kayıtlı projeler de silinir. Yine de açmak ek güvence verir.

## 1. Bütçe uyarısı (3 dk)

Cloudflare → **Billing** → bütçe/kullanım uyarıları → **$5** ve **$10** eşikli iki uyarı.

- R2'de **harcama tavanı yok**; uyarı yalnız e-posta gönderir ve bir gün gecikebilir.
- Kartın son kullanma tarihini kontrol et: kart düşerse R2'ye erişim askıya alınır, 30 gün
  içinde düzeltilmezse veri silinebilir.
- Beklenen maliyet (klip 30–48 MB): günde 15 klip → 12. ayda ~$2,3–3,8/ay; 40 klip →
  ~$6,4–10,4/ay. Worker, D1 ve cron ücretsiz planda kalır.

## 2. R2 bucket (3 dk)

**Storage & databases → R2 object storage → Create bucket**

- Ad: `opus-ham`
- Location: `Automatic` / `None` · Jurisdiction: `Default` · Storage class: **Standard**
  (ilk ikisi sonradan **değiştirilemez**)
- **Public access / r2.dev KAPALI** kalsın. Dosyaları Worker imzalı linkle sunuyor.
- **Data Catalog** sihirbazına girme (analitik tablolar içindir).
- **Lifecycle ve bucket lock KURMA:** ikisi de telif ve çöp silmeyi bozar.

## 3. D1 veritabanı (2 dk)

**Storage & databases → D1 SQL database → Create**

- Ad: `opus-ham` → Create. **SQL yazma**; tabloları Worker ilk istekte kendisi kurar.

## 4. Worker (2 dk)

**Workers & Pages → Create → "Hello World" şablonu**

- Ad: `ham-` + rastgele 8–10 harf/rakam (ör. parola yöneticinin ürettiği bir dize).
- **Deploy**.

> Ad neden rastgele? Bu depo herkese açık. Adres tahmin edilebilirse herkes `/saglik` ve `/h/`
> isteğiyle hesabının günlük ücretsiz istek kotasını tüketebilir; kota bitince **çerçeve hattı da
> durur**. Adresi depoya, README'ye, ekran görüntüsüne yazma.
>
> "Import a repository" SEÇME (tarayıcı içi editör kapanır). Worker'ın **Preview URLs**
> seçeneği varsa kapat (ikinci bir herkese açık adres üretir; davranışını kurulumda doğrula).

## 5. Bağlamalar (3 dk)

Worker → **Bindings** → **Add binding**

1. **R2 bucket** → Variable name: `HAM` → bucket: `opus-ham`
2. **D1 database** → Variable name: `DB` → veritabanı: `opus-ham`

`ham` ya da `db` (küçük harf) çalışmaz.

## 6. Kod (3 dk)

1. Worker → **Edit code**
2. Editörde `Ctrl+A` → `Delete` (şablonun tamamı silinmeli; ikinci bir `export default` hata verir)
3. `ham-worker/worker.js` içeriğini yapıştır → **Deploy**

> **Deploy**'a bas, **Save**'e değil. Save yalnız taslak kaydeder, canlıya çıkmaz
> (Eylül 2026'da çerçeve Worker'ında iki kez yaşandı).
>
> Deploy `10021` hatası verirse dosya eksik yapıştırılmıştır; tümünü silip yeniden yapıştır.

## 7. Sırlar (6 dk)

Worker → **Settings** → **Variables and Secrets** → **Add** → tür: **Secret** (varsayılan `Text`
gelebilir, mutlaka değiştir). Hepsini girdikten sonra **Deploy**.

| Ad | Zorunlu | Nereden |
|---|---|---|
| `HAM_KEY` | evet | Panel → Takip → **Ham Klipler** → "Anahtar üret". Panel sayfası henüz yoksa parola yöneticinle **en az 32 karakterlik** rastgele dize üret. |
| `OPUS_API_1` | evet | OpusClip panosu (clip.opus.pro) → API anahtarı bölümü (genellikle sol altta / hesap menüsünde). **Panelde bugün kullandığın anahtarın aynısı** olabilir. |
| `OPUS_API_2` | hayır | İkinci OpusClip takımı varsa onun anahtarı. |
| `YT_KEY` | **evet** | Google Cloud Console → APIs & Services → Credentials → **yeni** API key. Kısıt: *API restrictions* → yalnız **YouTube Data API v3**; *Application restrictions* → None. |

- `YT_KEY` yoksa **hiçbir klip indirilmez**: kaynağın yayın hakkı sahibi olup olmadığı
  indirmeden önce denetlenemez. Panel ve `/durum` bunu `yt_key_yok` diye gösterir.
- `YT_KEY` için mevcut anahtarı paylaşma; yeni ve dar kısıtlı bir anahtar aç.
- İsteğe bağlı düz değişken `EK_KOKEN`: paneli başka bir adresten (ör. `http://localhost:8756`)
  kullanacaksan virgülle ayrılmış köken listesi.

## 8. Doğrula (2 dk)

Tarayıcıda `https://<WORKER-ADRESIN>/saglik` aç. Beklenen:

```json
{"ham":true,"ok":true,"surum":"h2026.12.02-3","r2":true,"d1":true,"hamKey":true,"opus1":true,"opus2":false,"ytKey":true,"sonCron":null}
```

- `ok:false` ise `false` görünen alanın adımı eksik. `hamKey:false` = anahtar 32 karakterden kısa.
- `surum` yoksa ya da farklıysa canlıdaki kod eski: Edit code → **Deploy**.
- `sonCron` cron kurulana kadar `null` kalır.

## 9. Panele gir (2 dk)

Panel → **Takip → Ham Klipler** → Worker adresi + `HAM_KEY` → **Kaydet** → **Sına**.

- Sına önce anahtarsız `/saglik` çağırır; `ham:true` görmezse anahtar **hiç gönderilmez**.
- Panel kaynak (ENGEL) listesini kendisi gönderir. Liste gelmeden **indirme başlamaz**
  (`kaynak_listesi_yok`).
- Hesap matrisinde eksik hesapları işaretle: `acilmadi` / `kisitli`.

## 10. Elle tarama (2 dk)

Panelde **Şimdi tara**. Yeni kurulumda ilk sonuç `temizlik` olabilir (bakım işi her şeyden önce koşar); **ikinci kez
bas**: sonuç `liste` olmalı, `gelen` proje sayısı görünür. (Düğme `zorla:true` gönderiyorsa ilk basışta da `liste` gelir.)

- `opus_401`: anahtar yanlış. `opus_engel`: OpusClip, Cloudflare çıkışını engelliyor (**hiç
  ölçülmedi**, ilk kabul maddesi budur). `opus_bicim`: liste ucu biçim değiştirmiş.
- Elle tarama **indirme yapmaz**; yalnız liste, proje ve temizlik koşar. İndirme cron'dadır.

## 11. Cron (2 dk)

Worker → **Settings** → **Triggers** → **Cron Triggers** → Add → `*/5 * * * *`

- Yayılım 15 dakikayı bulabilir. **30 dakika sonra** panelde "son cron" 10 dakikadan yeni olmalı.
- `/durum` içindeki günlük tur sayacı (`cron.tur`) tam bir günde 288'e yakın olmalı
  (kabul ölçütü 270). Cloudflare'in Cron Events ekranı yalnız son ~100 turu saklar.

---

## İlk gerçek klipte ölçülecekler

Bunlar ölçülmeden **"otomatik çalışıyor" denmez**. Üretim duruyorsa tek yol, senin onayınla
OpusClip'te kısa bir deneme projesi açmaktır (kredi harcar).

1. Worker'dan `api.opus.pro` yanıtı: 200 mü, 403 mü, HTML mi (`opus_engel`)?
2. `uriForExport` dolu mu — **liste** ucunda ve **tek klip** ucunda ayrı ayrı. İkisi de boşsa klip
   `hd_yok` olur: OpusClip web'de **Export**'a bas, sonraki yoklamada alınır. Aynı yanıtta `total` var mı,
   `pageSize=20` kabul ediliyor mu (gelen adet), son sayfadan sonrası boş dizi mi 404 mü?
3. `renderAsVideoFile.pending` değeri.
4. CDN host adı (`.opus.pro` dışındaysa klip `host:<ad>` ile bekler; panelden "bu host'a izin ver": yalnız
   kliplerde **görülmüş** host eklenebilir, serbest ad yazılamaz), Content-Length var mı, yönlendirme sayısı.
5. Boyut / süre, çözünürlük (`gen`×`yuk`), `moov_basta` (Instagram faststart ister; 0 ise IG'de sorun olabilir).
6. `storageExpireAt` gerçekten 30 gün mü (auto-save açıksa uzar).
7. CPU: Workers Logs → p95 < 8 ms. Aşarsa kodda `KLIP_BOY` 20 → 10; son çare Workers Paid ($5/ay).
8. Aynı klip ikinci kez denendiğinde R2'de yeni nesne oluşmamalı (klip başına 3 nesne: mp4, jpg, json).
9. 1 saatlik link süresi dolunca **403**; klip çöpe alınınca link **404**, geri alınınca **200**.
10. Panel 24 saat kapalıyken yeni klip arşivde mi?

## Anahtar döndürme

- **OpusClip / YouTube:** sağlayıcıda yeni anahtar → Worker'da secret'ı değiştir → **Deploy** →
  panelde "takımı yeniden aç" → eskisini iptal et.
- **HAM_KEY:** yeni dize üret → secret'ı değiştir → **Deploy** → panele yeni anahtarı yaz.
  Değişince **verilmiş bütün linkler ölür** (bilerek). Paneldeki "Anahtarları Sil" yalnız tarayıcıdaki anahtarı
  ve ekrandaki linkleri siler; verilmiş linkler süresi dolana kadar çalışır — hemen öldürmenin yolu bu döndürmedir.
- Secret değiştirmek **kodu** değiştirmez; kod için her seferinde Edit code → yapıştır → Deploy.

## Kod güncelleme

`SURUM` sabiti değişir; `/saglik`'ta yeni sürümü görmeden "güncellendi" deme. Veritabanı şeması
kendiliğinden göç eder (`ayar.sema`). Önce Worker'ı deploy et, sonra paneli yayınla.

## Yedek

D1 geri alma (Time Travel) panelden yapılamıyor. İnsan verisi (onay, not, hesap durumu, elle
yayın) `/disa-aktar` ile dışarı alınır; panel bunu haftalık Tam Yedek'e ekler. Videolar R2'de
tek kopyadır; istersen ayda bir rclone ile ikinci kopya al.

## Bilinen sınırlar

- Kaynak denetimi **kanal** bazındadır: izinli bir kanalın içine gömülü yayın görüntüsünü yakalamaz.
- YouTube dışı ya da bulunamayan kaynak `karantina` olur: arşivlenir, link ve indirme insan
  kaynak onayına kadar kapalıdır.
- Kaynak videoyu yalnız OpusClip belirler. Panelin URL-Takip'ten bildirdiği video yalnız **ipucudur**: OpusClip
  kaynağı bildirmiyorsa kanalı gösterir ve ENGEL'i uygulatır; karantinayı **açmaz** (yanlış eşleme ENGEL'i delemez).
- Tarihle başlayan ENGEL bütün link yollarını (imza, önizleme, poster, verilmiş link) **o gün** kapatır; çöpe alma
  saatlik bakımdadır. ENGEL yalnız "ENGEL'i kaldır" isteğiyle kalkar; aralığı daraltmak (bitişi öne çekmek,
  başlangıcı ertelemek) da kaldırma sayılır ve kaldırma isteği yoksa eski aralık korunur.
- **Arşivlemeyi durdur** yalnız tarama ve indirmeyi durdurur: ENGEL uygulaması ve 14 günü dolan çöpün silinmesi sürer.
- Proje listeleme ucu belgesizdir. 403 dönerse yalnız **liste** 6 saatte bir yoklanır; bilinen projeler ve panelin
  URL-Takip kayıtlarından tanıttıkları taranmaya ve indirilmeye devam eder.
- Karantinadaki klibin videosu ve önizlemesi kapalıdır; yalnız **poster** (tek kare) açıktır ki kaynağı görüp onaylayabilesin.
- Önizleme linki en çok 6 saat yaşar ve `?indir=1` eklense de dosya indirtmez; dağıtım linki ayrı imzalanır.
  Paneldeki önizleme oynatıcısında indirme düğmesi ve sağ tık kapalıdır, ama tarayıcı araçlarıyla atlatılabilir.
- `son_alma` "link ya da indirme linki **üretildi**" demektir, dosyanın gerçekten indirildiği/kullanıldığı değil
  (panel indirme linklerini tıklanabilir liste olarak verir; tıklanmayan da sayılır). Arşivden yayın (Faz D) bunu
  yalnız ipucu sayar; asıl kayıt "Elle kullandım" (`yayin`) ve yayın kayıtlarıdır.
- `POST /onay` kayıtta `onceki:{kulup, alt_kulup, kulup_onay}` verilirse yalnız klip hâlâ o karardaysa yazar,
  değilse `degismis[]` döner (panel bayat ekrandan onay vermesin diye gönderir).
- `kisitli` işareti yalnız paneli bağlar: Worker yalnız saklar (hiçbir uçta hesap durumuna bakmaz), n8n bilmez.
  Otomatik kayıt bir hesabı ancak daha **kapalı** yöne taşıyabilir; `hazir` yalnız insan kaydıyla (ya da boş hücreye ilk tohumla) yazılır.
- Cloudflare hesabı tek noktadır: telif bildirimi iki hattı birlikte düşürebilir.

## Sorun giderme

| Belirti | Neden | Yapılacak |
|---|---|---|
| `/saglik` eski sürüm | Save'e basıldı, Deploy'a değil | Edit code → Deploy |
| `401 yetkisiz` | Panel anahtarı ≠ `HAM_KEY` | İkisini aynı yap, Deploy |
| `500 anahtar_kisa` / `anahtar_yok` | `HAM_KEY` 32 karakterden kısa ya da yok | Uzun dize gir, Deploy |
| `500 d1_yok` / `r2_yok` | Binding adı yanlış | `DB` ve `HAM`, büyük harf |
| `503 d1_kota` | D1 günlük ücretsiz kota doldu | 00:00 UTC'de (03:00 TR) açılır |
| Panel "ulaşılamadı" | Adres yanlış, deploy yok ya da köken izinli değil | `/saglik`'ı tarayıcıda aç; farklı kökende `EK_KOKEN` |
| `yt_key_yok` / `kaynak_listesi_yok` | Fail-closed kapı | Secret'ı gir / paneli aç (listeyi gönderir) |
| Takım `opus_401` | OpusClip anahtarı reddedildi | Anahtarı yenile → "takımı yeniden aç" |
| Takım `opus_kota` | Aylık API kotası doldu | `reset` tarihine bak; 6 saatte bir kendisi yoklar |
| Takım `opus_429` | Dakikada 30 istek sınırı | En az 15 dk kendisi bekler; işlem gerekmez |
| Takım `opus_engel` | JSON olmayan 403 (bot engeli) | Ölçülmesi gereken risk; birkaç saat sonra dene, sürerse bildir |
| Takım `opus_403`, duruş süresi yok | Yalnız liste ucu reddediyor | Arşivleme sürer; yeni projeler URL-Takip'ten tanıtılır. `/durum` → `listeKod` |
| `taranamayan` > 0 | Proje ya da klip sayfası okunamıyor (`kodlar`) | 24 saati aşınca alarm yazılır; `opus_bicim` ise kod güncellemesi gerekir |
| Alarm `taranmadi` | Proje, klipleri hiç okunamadan düştü | O projenin klipleri kayıp; `taranamayan` uyarılarına zamanında bak |
| `takim_anahtarsiz` | Klibi bekleyen takımın anahtarı kaldırılmış | Anahtarı geri gir; bitişi geçen klipler `kacti` olur |
| `mutabakat.eksik` > 0 | API'nin verdiği klip sayısı satır sayısından büyük | `olay` listesinde `sayfa` / `kimlik` uyarısına bak |
| Takım `opus_bicim` | API biçimi değişti | Kod güncellemesi gerekir |
| Takım `tavan: 1` | Liste sayfalaması sınıra dayandı | Çok sayıda yeni proje var ya da `page` yok sayılıyor |
| Klip `hd_yok` | OpusClip HD'yi henüz üretmedi | OpusClip web → Export; sonraki yoklamada alınır |
| Klip `hd_yok` + `dusuk_cozunurluk` | Verilen dosya 720'den küçük | Klip OpusClip'te güncellenince yeniden alınır |
| Klip `tek_uc: …` | Tek klip ucu geçici hata verdi, listede HD yok | Kendisi 10 dk / 1 s / 6 s / 24 s arayla dener |
| Klip `host:<ad>` | CDN host'u beklenenden farklı | Adı tanıyorsan panelden izin ver |
| Klip `butunluk: …` | Yarım ya da bozuk dosya | Kendisi 1s / 6s / 24s arayla dener |
| Klip `kacti` | Arşivlenemeden OpusClip'te silindi (bitiş geçti + 404, ya da bitişten 3 gün sonra 3 gün üst üste 403/410) | Geri gelmez; proje yeniden görünürse kendisi dener |
| Link 403 | Süre dolmuş ya da imza bozuk | Panelden yeni link al |
| Link 404 | Klip çöpte, ENGEL ya da kaynak onayı yok | Panelde durumuna bak |
| Cron kırmızı | Tur istisnayla düştü | `/durum` → `olay` listesindeki `cron` kaydı |
