/**
 * OPUS PRO — Ham Short Arşivi (Cloudflare Worker)
 *
 * NEDEN VAR: OpusClip projeleri ~30 gün sonra geri getirilemez biçimde siliyor. Bu Worker
 * yeni kliplerin OpusClip çıktısını (altyazılı, banner'sız) özel bir R2 bucket'ına kopyalar;
 * eksik IG/TikTok hesapları hazır olunca klipler buradan süreli linkle alınır.
 *
 * İLKELER
 *  - OpusClip'e YALNIZ GET atılır (secret'taki anahtar kredi harcayabilir).
 *  - Serbest URL alan uç YOK: istemci yalnız klip kimliği verir, linki Worker çözer.
 *  - ENGEL (yayın hakkı sahibi) denetimi indirmeden ÖNCE: kaynak listesi ya da YT_KEY yoksa
 *    hiçbir klip inmez (fail-closed).
 *  - "Önce yaz, sonra yap": deneme/sonraki/kira peşin yazılır; tur ölürse iş başa sarmaz.
 *  - Küresel kilit yok; satır bazlı koşullu UPDATE (meta.changes===1).
 *  - Kaynak URL, org/kullanıcı kimliği, anahtar hiçbir yanıta, olaya, D1'e, R2'ye yazılmaz.
 *  - Modül düzeyinde crypto/fetch/zamanlayıcı/rastgele YOK (deploy 10021 ile düşer).
 *  - Yalnız "export default" (adlandırılmış export workerd'de işleyici/sınıf sayılır).
 *
 * BAĞLAMALAR  HAM (R2), DB (D1). SECRET: HAM_KEY (>=32 krk), OPUS_API_1, OPUS_API_2 (isteğe
 * bağlı), YT_KEY (zorunlu). DEĞİŞKEN: EK_KOKEN (isteğe bağlı, virgüllü). CRON: 5 dakikada bir.
 */

const SURUM = 'h2026.12.02-3';          // kod her değiştiğinde artır: /saglik'ta görünür
const KOKEN = 'https://mehmetakar82-test.github.io';
const OPUS = 'https://api.opus.pro/api/';
const YT = 'https://www.googleapis.com/youtube/v3/videos';

const DK = 60000, SAAT = 3600000, GUN = 86400000;
const TR_KAYMA = 3 * SAAT;               // Europe/Istanbul sabit UTC+3 (Intl bağımlılığı yok)
const FUTBOL_BASLANGIC = Date.UTC(2026, 10, 23, 21);   // 24 Kas 2026 00:00 TR
const KIRA_MS = 20 * DK, INDIRME_MS = 8 * DK;          // kira > indirme tavanı + API süreleri
const OPUS_MS = 25000, OPUS_TAVAN = 4 * 1024 * 1024, GOVDE_TAVAN = 256 * 1024;
const ASGARI_BAYT = 100000, AZAMI_BAYT = 1024 * 1024 * 1024, POSTER_TAVAN = 2 * 1024 * 1024;
const PARCA = 10 * 1024 * 1024;          // R2: son parça hariç HEPSİ aynı boyda olmalı
const LISTE_BOY = 25, SAYFA_TAVAN = 8, KLIP_BOY = 20;
const COP_GUN = 14, SIL_TUR = 20, SIL_GUNLUK = 100;
const KANIT = 3, SAYFA_KLIP_TAVAN = 50;
// Bitişi geçmiş projede 404 tek başına kesindir; öteki hatalar ancak bitişten şu kadar gün SONRA kanıt sayılır.
const KANIT_GUN = { opus_5xx: 10, opus_ag: 10 }, KANIT_GUN_VARSAYILAN = 3;

const PLATFORMLAR = ['instagram', 'tiktok', 'youtube', 'facebook', 'x'];
const SINIFLAR = ['ENGEL', 'UYARI', 'KULUP', 'IZIN'];
const HESAP_DURUM = ['hazir', 'isinma', 'acilmadi', 'kisitli', 'belirsiz'];
const KULUPLER = ['galatasaray', 'fenerbahce', 'besiktas', 'trabzon', 'genel'];
const ONAY_ALAN = ['kulup', 'alt_kulup', 'kulup_onay', 'kaynak_onay', 'notu', 'onay', 'hesap'];
// Kısmi indeks yalnız BİREBİR aynı ifadeyle kullanılır: DDL ve sorgular bu sabitleri paylaşır.
const KLIP_IS = "durum IN ('bekliyor','hd_yok','hata','indiriliyor')";
const PROJE_IS = "durum IN ('yeni','taraniyor','tarandi','uretim_hata')";
const YAYIN_AKTIF = "durum IN ('rezerve','kabul','dogrulandi','taslak')";

const PID = '[A-Za-z0-9_-]{3,80}';
const CLIP_RE = new RegExp('^(' + PID + ')\\.(' + PID + ')$');
const PID_RE = new RegExp('^' + PID + '$');
const H_RE = new RegExp('^/h/(\\d{10})/([A-Za-z0-9_-]{43})/(' + PID + ')/(' + PID + ')\\.(mp4|jpg)$');
const KANAL_RE = /^UC[\w-]{22}$/, VIDEO_RE = /^[\w-]{11}$/, GUN_RE = /^\d{4}-\d\d-\d\d$/;

// İzole ömürlü önbellek. CryptoKey'ler ilk istekte (modül düzeyinde DEĞİL) doldurulur.
const ONB = { anahtar: '', giris: null, link: null, cron: null, cronT: 0 };
const KODLA = new TextEncoder();

class Hata extends Error {
  constructor(kod, http, metin, ek) { super(metin || kod); this.kod = kod; this.http = http || 500; this.ek = ek || null; }
}

// ── ŞEMA: sürüm adımlı göç (sürüm ayar.sema'da) ──────────────────────
// durum sütunlarında CHECK yok: SQLite'ta değiştirmek tabloyu yeniden kurmak demek; kodda doğrulanır.
const N0 = ' INTEGER NOT NULL DEFAULT 0', TB = " TEXT NOT NULL DEFAULT ''";
const GOC = [[
  'CREATE TABLE IF NOT EXISTS ayar (k TEXT PRIMARY KEY, v TEXT NOT NULL, ts INTEGER NOT NULL) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS proje (proje_id TEXT PRIMARY KEY, takim' + N0 + ', baslik' + TB + ', video_baslik' + TB +
  ', kaynak_platform' + TB + ', video_id' + TB + ', video_ipucu' + TB + ', kanal_id' + TB + ', kanal_ad' + TB + ', yt_kategori' + TB +
  ', kaynak_sinif' + TB + ", kaynak_durum TEXT NOT NULL DEFAULT 'bekliyor', kaynak_hata_ts" + N0 + ', olusturma' + N0 + ', bitis' + N0 +
  ', asama' + TB + ", durum TEXT NOT NULL DEFAULT 'yeni', oncelik" + N0 + ', imlec INTEGER NOT NULL DEFAULT 1, sayfa_ilk' + TB +
  ', sayac' + N0 + ', toplam' + N0 + ', gelen' + N0 + ', eksik_say' + N0 + ', hata_ilk' + N0 + ', hata_alarm' + N0 +
  ', api_klip' + N0 + ', tarama_no' + N0 + ', deneme' + N0 + ', sonraki' + N0 + ', yok_say' + N0 + ', yok_ts' + N0 +
  ', uretim_ilk' + N0 + ', karar' + TB + ', kategori' + TB + ', kulup_oneri' + TB + ', ilk_gorulme' + N0 + ', son_tarama' + N0 +
  ', son_hata' + TB + ", nereden TEXT NOT NULL DEFAULT 'liste')",
  'CREATE INDEX IF NOT EXISTS ix_proje_is ON proje(sonraki) WHERE ' + PROJE_IS,
  "CREATE INDEX IF NOT EXISTS ix_proje_kanal ON proje(kanal_id) WHERE kanal_id<>''",
  "CREATE INDEX IF NOT EXISTS ix_proje_video ON proje(video_id) WHERE video_id<>''",
  "CREATE TABLE IF NOT EXISTS klip (clip_id TEXT PRIMARY KEY, proje_id TEXT NOT NULL, kurasyon_id TEXT NOT NULL, durum TEXT NOT NULL DEFAULT 'bekliyor'" +
  ', neden' + TB + ', oncelik' + N0 + ', sayfa INTEGER NOT NULL DEFAULT 1, deneme' + N0 + ', sonraki' + N0 + ', kira' + TB + ', kira_bitis' + N0 +
  ', hd_ilk' + N0 + ', pend_ilk' + N0 + ', baslik' + TB + ', aciklama' + TB + ', hashtag' + TB + ', anahtar' + TB + ', metin' + TB + ', tur' + TB +
  ", zaman TEXT NOT NULL DEFAULT '[]', sure_ms" + N0 + ', skor REAL NOT NULL DEFAULT 0, bonus' + N0 +
  ', altyazi INTEGER NOT NULL DEFAULT -1, filigran INTEGER NOT NULL DEFAULT -1, oran' + TB + ', arama' + TB + ', api_boyut' + N0 +
  ', olusturma' + N0 + ', api_guncel' + N0 + ', guncellendi' + N0 + ', boyut' + N0 + ', etag' + TB + ', moov_basta INTEGER, fragmanli' + N0 +
  ', gen INTEGER, yuk INTEGER, dosya_ms INTEGER, sure_farki' + N0 + ', poster' + N0 + ', yan' + N0 + ', arsiv_ts' + N0 + ', karar' + TB +
  ', kulup_oneri' + TB + ', alt_oneri' + TB + ', sozluk' + TB + ', kulup' + TB + ', alt_kulup' + TB + ', kulup_onay' + N0 + ', kaynak_onay' + N0 +
  ', onay_ts' + N0 + ', kategori' + TB + ", uretim TEXT NOT NULL DEFAULT '[]', notu" + TB + ', ust_ts' + N0 + ', son_alma' + N0 + ', son_amac' + TB +
  ', cop_ts' + N0 + ', cop_bitis' + N0 + ', cop_neden' + TB + ', kacti_ts' + N0 + ', ilk_gorulme' + N0 + ')',
  'CREATE INDEX IF NOT EXISTS ix_klip_is ON klip(sonraki) WHERE ' + KLIP_IS,
  'CREATE INDEX IF NOT EXISTS ix_klip_liste ON klip(durum, olusturma DESC, clip_id DESC)',
  'CREATE INDEX IF NOT EXISTS ix_klip_proje ON klip(proje_id)',
  'CREATE TABLE IF NOT EXISTS hesap (profil TEXT NOT NULL, platform TEXT NOT NULL, durum TEXT NOT NULL, hesap_kimligi' + TB + ', ilk_gorulme' + N0 +
  ', notu' + TB + ', kaynak' + TB + ', t INTEGER NOT NULL, PRIMARY KEY (profil, platform)) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS yayin (id INTEGER PRIMARY KEY, clip_id TEXT NOT NULL, platform TEXT NOT NULL, profil TEXT NOT NULL, durum TEXT NOT NULL' +
  ', kaynak TEXT NOT NULL, external_id' + TB + ', job_id' + TB + ', post_url' + TB + ', hata' + TB + ', ts INTEGER NOT NULL, guncel INTEGER NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_yayin_tek ON yayin(clip_id, platform) WHERE ' + YAYIN_AKTIF,
  'CREATE TABLE IF NOT EXISTS gecmis (id INTEGER PRIMARY KEY, clip_id TEXT NOT NULL, profil TEXT NOT NULL, platform TEXT NOT NULL, ts' + N0 + ', kaynak' + TB + ')',
  'CREATE INDEX IF NOT EXISTS ix_gecmis_clip ON gecmis(clip_id, platform)',
  'CREATE TABLE IF NOT EXISTS olay (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, seviye TEXT NOT NULL, tur TEXT NOT NULL, ref' + TB + ', mesaj TEXT NOT NULL)',
]];

const q = (env, sql, ...p) => env.DB.prepare(sql).bind(...p);
const degisen = (r) => ((r && r.meta && r.meta.changes) || 0);
// Cloudflare yazmaları kendisi yeniden denemez; yalnız İDEMPOTENT yazma bir kez tekrarlanır.
const GECICI = /Network connection lost|reset because its code was updated/i;
async function yaz(deyim) {
  try { return await deyim.run(); } catch (e) { if (GECICI.test(e && e.message)) return deyim.run(); throw e; }
}

async function semaSurumu(env) {
  try { const r = await q(env, "SELECT v FROM ayar WHERE k='sema'").first(); return r ? Number(r.v) || 0 : 0; }
  catch (e) { if (/no such table/i.test(e.message)) return 0; throw e; }
}
async function gocUygula(env) {
  for (let v = await semaSurumu(env); v < GOC.length; v++) {
    try {
      await env.DB.batch(GOC[v].map((s) => env.DB.prepare(s)).concat([ayarDeyim(env, 'sema', v + 1, 0)]));
    } catch (e) {
      // Eşzamanlı ikinci göç aynı adımı uyguladıysa (batch = tek işlem) hata zararsızdır.
      if (await semaSurumu(env) <= v) throw e;
    }
  }
}
// DDL yalnız şema eksikse koşar; geçici D1 hatası göçü TETİKLEMEZ.
async function semali(env, is) {
  try { return await is(); } catch (e) {
    if (!/no such (table|column)/i.test(e && e.message)) throw e;
    await gocUygula(env);
    return is();
  }
}

// ── AYAR ─────────────────────────────────────────────────────────────
function ayarDeyim(env, k, v, ts) {
  return q(env, 'INSERT INTO ayar (k,v,ts) VALUES (?1,?2,?3) ON CONFLICT(k) DO UPDATE SET v=excluded.v, ts=excluded.ts', k, String(v), ts);
}
const ayarYaz = (env, k, v, simdi) => yaz(ayarDeyim(env, k, v, simdi));
const ayarSil = (env, k) => yaz(q(env, 'DELETE FROM ayar WHERE k=?1', k));
// Karşılaştır-ve-yaz: aynı işi iki tur birden alamaz.
async function ayarKapis(env, k, eski, yeni, simdi) {
  const d = eski == null
    ? q(env, 'INSERT OR IGNORE INTO ayar (k,v,ts) VALUES (?1,?2,?3)', k, yeni, simdi)
    : q(env, 'UPDATE ayar SET v=?2, ts=?3 WHERE k=?1 AND v=?4', k, yeni, simdi, eski);
  return degisen(await d.run()) === 1;
}
function jsonOku(s, yedek) { try { const j = JSON.parse(s); return j == null ? yedek : j; } catch (e) { return yedek; } }
async function ayarOku(env) {
  const r = await q(env, "SELECT k,v FROM ayar WHERE substr(k,1,4) NOT IN ('tur:','sil:')").all();
  const h = {};
  for (const s of r.results || []) h[s.k] = s.v;
  const kaynak = jsonOku(h.kaynak_liste, null);
  return {
    ham: h, sema: Number(h.sema || 0), durdur: h.durdur === '1', sonIs: h.son_is || '',
    baslangic: Number(h.futbol_baslangic) || FUTBOL_BASLANGIC,
    izinli: jsonOku(h.izinli_host, []), kaynak: kaynak && kaynak.m ? kaynak : null,
    temizlik: Number(h.temizlik_sonraki || 0),
  };
}
const anahtarliTakim = (env) => [1, 2].filter((n) => !!env['OPUS_API_' + n]);
const takimDur = (A, n) => jsonOku(A.ham['t' + n + '.dur'], null);
const kullanilabilir = (env, A, simdi) => anahtarliTakim(env).filter((n) => { const d = takimDur(A, n); return !(d && d.bitis > simdi); });
// Klip indirmenin fail-closed koşulları (boş = açık).
const klipKapali = (env, A) => !env.YT_KEY ? 'yt_key_yok' : !A.kaynak ? 'kaynak_listesi_yok' : '';

const olayDeyim = (env, seviye, tur, ref, mesaj) =>
  q(env, 'INSERT INTO olay (ts,seviye,tur,ref,mesaj) VALUES (?1,?2,?3,?4,?5)', Date.now(), seviye, tur, temiz(ref, 170), temiz(mesaj, 300));
async function olayYaz(env, seviye, tur, ref, mesaj) {
  try { await olayDeyim(env, seviye, tur, ref, mesaj).run(); } catch (e) { /* olay yazılamadı diye iş düşmesin */ }
}

// ── YARDIMCILAR ──────────────────────────────────────────────────────
const gunTR = (ms) => new Date(ms + TR_KAYMA).toISOString().slice(0, 10);
const enAz = (n, a, b) => Math.max(a, Math.min(b, n));
function parcala(id) { const m = CLIP_RE.exec(String(id == null ? '' : id)); return m ? { pid: m[1], cid: m[2] } : null; }
// Şemasız adres: "www.…" ya da bilinen uzantı + "/". "3.5/10" ve "ve/veya" metin olarak kalır.
const SEMASIZ = /\b(?:www\.\S+|(?:[\w-]{1,63}\.){1,6}(?:com|net|org|tv|be|io|pro|google|dev|app|co|me|tr)\/\S*)/gi;
// URL, org ve kullanıcı kimliği taşıyabilecek her metin buradan geçer (D1, olay, yan JSON, yanıt).
// Önce kaba kesim: 10 ms CPU sınırında uzun transkripte beş regex koşturma.
function temiz(s, n) {
  return String(s == null ? '' : s).slice(0, n * 2 + 200).replace(/https?:\/\/\S+/gi, '').replace(SEMASIZ, '').replace(/\borg_[A-Za-z0-9]+/g, '')
    .replace(/\b(?:google-oauth2|auth0)\S*/gi, '').replace(/\bBearer\s+\S+/gi, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim().slice(0, n);
}
// tr-TR küçük harf (İ, I, ı → i) + NFD ile ASCII katlama: SQLite LIKE yalnız ASCII katlar ve 50 bayt sınırlıdır.
function katla(s) {
  return String(s == null ? '' : s).replace(/[İIı]/g, 'i').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}
function tarih(x) {
  if (x == null || x === '') return 0;
  const n = typeof x === 'number' ? x : /^\d{9,14}$/.test(String(x).trim()) ? Number(x) : NaN;
  if (Number.isFinite(n)) return n > 1e11 ? Math.round(n) : n > 1e8 ? Math.round(n * 1000) : 0;
  const t = Date.parse(String(x));
  return Number.isFinite(t) && t > 0 ? t : 0;
}
const sayi = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : 0; };
const bayrak = (x) => (x === true ? 1 : x === false ? 0 : -1);
const duzNesne = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

// Sayaçlı okuma: Content-Length chunked/sıkıştırılmış gövdede ya yoktur ya yanıltır.
async function sayacliOku(govde, tavan) {
  if (!govde) return new Uint8Array(0);
  const rd = govde.getReader(), par = [];
  let n = 0;
  for (;;) {
    const { value, done } = await rd.read();
    if (done) break;
    n += value.byteLength;
    if (n > tavan) { try { await rd.cancel(); } catch (e) { /* önemsiz */ } throw new Hata('buyuk', 413, 'govde cok buyuk'); }
    par.push(value);
  }
  if (par.length === 1) return par[0];
  const t = new Uint8Array(n);
  let o = 0;
  for (const p of par) { t.set(p, o); o += p.byteLength; }
  return t;
}
const metneCevir = (b) => new TextDecoder().decode(b);
async function birak(y) { try { if (y && y.body) await y.body.cancel(); } catch (e) { /* önemsiz */ } }

// ── SIR VE İMZA ──────────────────────────────────────────────────────
// timingSafeEqual standart dışı; her karşılaştırma subtle.verify('HMAC') ile sabit süreli.
const hmacAnahtar = (ham) => crypto.subtle.importKey('raw', ham, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
async function anahtarlar(env) {
  if (ONB.anahtar !== env.HAM_KEY || !ONB.link) {
    const giris = await hmacAnahtar(KODLA.encode(env.HAM_KEY));
    const kok = await crypto.subtle.sign('HMAC', giris, KODLA.encode('ham-link-v1'));
    ONB.giris = giris; ONB.link = await hmacAnahtar(kok); ONB.anahtar = env.HAM_KEY;
  }
  return ONB;
}
async function anahtarDogru(env, gelen) {
  const { giris } = await anahtarlar(env);
  const beklenen = await crypto.subtle.sign('HMAC', giris, KODLA.encode('giris\n' + env.HAM_KEY));
  return crypto.subtle.verify('HMAC', giris, beklenen, KODLA.encode('giris\n' + gelen));
}
function b64u(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uCoz(s) {
  const h = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(h, (c) => c.charCodeAt(0));
}
// Amaç imzanın içinde: 'd' dağıtım (link/indir), 'o' önizleme. Önizleme linkine eklenen ?indir=1 dosya indirtmez
// (son_alma yazılmadan dosya çıkmasın). Yol biçimi aynı; amaç doğrulamada sınanarak bulunur.
const imzaMetni = (bitis, pid, cid, uz, amac) => KODLA.encode('v1\n' + amac + '\n' + bitis + '\n' + pid + '/' + cid + '.' + uz);
async function imzaliYol(env, pid, cid, uz, bitis, amac) {
  const { link } = await anahtarlar(env);
  return '/h/' + bitis + '/' + b64u(await crypto.subtle.sign('HMAC', link, imzaMetni(bitis, pid, cid, uz, amac || 'd'))) + '/' + pid + '/' + cid + '.' + uz;
}
// Dönen: 'd' | 'o' | '' (geçersiz)
async function imzaDogru(env, bitis, imza, pid, cid, uz) {
  const ham = b64uCoz(imza), { link } = await anahtarlar(env);
  // 43 karakterin son ikisinde kullanılmayan bitler var: tek kurallı yazım dışında kabul etme.
  if (b64u(ham) !== imza) return '';
  for (const amac of ['d', 'o']) if (await crypto.subtle.verify('HMAC', link, ham, imzaMetni(bitis, pid, cid, uz, amac))) return amac;
  return '';
}

// ── OPUSCLIP İSTEMCİSİ (yalnız GET) ──────────────────────────────────
async function opusIstek(env, no, yol) {
  const url = OPUS + yol;
  if (!url.startsWith('https://api.opus.pro/api/')) throw new Hata('opus_bicim', 502);
  let y;
  try {
    // redirect:'manual' → 3xx izlenmez; anahtar yabancı kaynağa gitmez.
    y = await fetch(url, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(OPUS_MS),
      headers: { Authorization: 'Bearer ' + env['OPUS_API_' + no], accept: 'application/json' },
    });
  } catch (e) { throw new Hata('opus_ag', 502); }
  if (y.type === 'opaqueredirect' || (y.status >= 300 && y.status < 400)) { await birak(y); throw new Hata('opus_yonlendirme', 502); }
  if (y.status === 401) { await birak(y); throw new Hata('opus_401', 502); }
  if (y.status === 404) { await birak(y); throw new Hata('opus_404', 502); }
  if (y.status === 429) { const ra = y.headers.get('retry-after'); await birak(y); throw new Hata('opus_429', 502, '', { bekle: geriSure(ra) }); }
  if (y.status >= 500) { await birak(y); throw new Hata('opus_5xx', 502); }
  let b;
  try { b = await sayacliOku(y.body, OPUS_TAVAN); } catch (e) { throw new Hata(e.kod === 'buyuk' ? 'opus_buyuk' : 'opus_ag', 502); }
  const metin = metneCevir(b);
  let j = null;
  try { j = JSON.parse(metin); } catch (e) { /* aşağıda */ }
  if (y.status === 403) {
    if (j === null || typeof j !== 'object') throw new Hata('opus_engel', 502);   // HTML 403 = bot engeli
    if (metin.indexOf('API_MONTHLY_CAP_REACHED') >= 0) {
      const d = duzNesne(j.error) ? j.error : duzNesne(j.data) ? j.data : j;
      throw new Hata('opus_kota', 502, '', { reset: tarih(d.reset_at || d.resetAt || j.reset_at) });
    }
    throw new Hata('opus_403', 502);
  }
  if (!y.ok) throw new Hata('opus_4xx', 502);
  if (j === null || typeof j !== 'object') throw new Hata('opus_bicim', 502);
  return j;
}
// Retry-After: saniye ya da HTTP tarihi.
function geriSure(s) {
  if (!s) return 0;
  if (/^\d+$/.test(s.trim())) return Number(s) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : 0;
}
// Hiç dizi yoksa null → çağıran 'opus_bicim' der; asla "0 kayıt" sayılmaz.
function listeCikar(j) {
  const ad = ['data', 'list', 'items', 'clips', 'projects'];
  const bul = (n) => { for (const a of ad) if (Array.isArray(n[a])) return n[a]; return null; };
  let dizi = Array.isArray(j) ? j : duzNesne(j) ? bul(j) || (duzNesne(j.data) ? bul(j.data) : null) : null;
  if (!dizi) return null;
  const t = duzNesne(j) ? (j.total != null ? j.total : duzNesne(j.data) ? j.data.total : 0) : 0;
  return { dizi, toplam: sayi(t) };
}
const tekil = (j) => (duzNesne(j) ? (duzNesne(j.data) ? j.data : j) : null);

const YT_ADRES = /^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtu\.be\/|youtube\.com\/(?:(?:shorts|live|embed|v)\/|watch\?(?:[^#]*&)?v=))([\w-]{11})(?![\w-])/i;
const BEKLEYEN_ASAMA = ['PENDING', 'QUEUED', 'IMPORT', 'CURATE', 'REFINE', 'RENDER', 'UPLOAD', 'STALLED'];
function projeOku(p) {
  if (!duzNesne(p)) return null;
  const id = String(p.projectId || p.id || ''), si = duzNesne(p.sourceInfo) ? p.sourceInfo : {};
  if (!PID_RE.test(id)) return null;
  const platform = String(p.sourcePlatform || si.type || '').toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 30);
  const sid = String(p.sourceId || '').slice(0, 500);
  // sourceId bir YouTube adresiyse yalnız 11 karakterlik kimlik alınır; adres hiçbir yere yazılmaz.
  const m = /^YT_([\w-]{11})$/.exec(sid) || YT_ADRES.exec(sid) || /(?:ytimg\.com|youtube\.com)\/(?:vi|vi_webp)\/([\w-]{11})\//.exec(String(si.thumbnailUrl || ''));
  return {
    id, platform, silindi: p.isDeleted === true || p.isPurged === true,
    baslik: temiz(p.title || p.name || p.videoTitle || p.sourceVideoTitle || si.title, 300),
    videoId: m ? m[1] : platform.indexOf('YOUTUBE') === 0 && VIDEO_RE.test(sid) ? sid : '',
    olusturma: tarih(p.createdAt || p.created_at), bitis: tarih(p.storageExpireAt),
    asama: String(p.stage || p.status || '').toUpperCase().replace(/[^A-Z_]/g, '').slice(0, 30),
  };
}
function tekilProje(j, id) {
  const p = tekil(j);
  if (!p || (p.projectId == null && p.id == null && p.stage == null && p.createdAt == null)) throw new Hata('opus_bicim', 502);
  const o = projeOku(Object.assign({ projectId: id }, p));
  if (!o || o.id !== id) throw new Hata('opus_bicim', 502);
  return o;
}
// Yalnız uriForExport|exportUrl. url / uriForExport4K / uriForPreview HD yerine ASLA kullanılmaz.
function hdLink(c) {
  const ham = [c.uriForExport, c.exportUrl].find((x) => typeof x === 'string' && /^https:\/\//i.test(x.trim()));
  const yolu = (s) => String(s || '').trim().split(/[?#]/)[0];
  if (!ham) return { hd: '', onizleme: false };
  if (c.uriForPreview && yolu(ham) === yolu(c.uriForPreview)) return { hd: '', onizleme: true };
  return { hd: ham.trim(), onizleme: false };
}
const bekliyorMu = (c) => !!(duzNesne(c.renderAsVideoFile) && c.renderAsVideoFile.pending === true);
function klipKimlik(c, pid) {
  let id = String(c.id || c.clipId || '');
  if (id.indexOf('.') < 0) id = String(c.projectId || pid) + '.' + String(c.curationId || id);
  const k = parcala(id);
  return k && (!pid || k.pid === pid) ? { id, pid: k.pid, cid: k.cid } : null;
}
function zamanOku(z) {
  if (!Array.isArray(z)) return '[]';
  return JSON.stringify(z.slice(0, 30).filter(Array.isArray).map((a) => a.slice(0, 2).map((x) => Number(x) || 0)));
}
const yaziya = (x, n) => temiz(Array.isArray(x) ? x.join(' ') : x, n);
function klipOku(c, pid, ekArama) {
  if (!duzNesne(c)) return null;
  const k = klipKimlik(c, pid);
  if (!k) return null;
  const r = duzNesne(c.renderPref) ? c.renderPref : {};
  const o = {
    clip_id: k.id, kurasyon_id: k.cid, baslik: temiz(c.title || c.headline, 300), aciklama: temiz(c.description || c.summary || c.caption, 1000),
    hashtag: yaziya(c.hashtags, 500), anahtar: yaziya(c.keywords, 500), metin: temiz(c.text, 1500),
    tur: temiz([c.genre, c.subgenre].filter(Boolean).join(' / '), 120), zaman: zamanOku(c.timeRanges), sure_ms: Math.round(sayi(c.durationMs)),
    skor: sayi(c.score || c.viralScore || c.virality_score), bonus: c.isBonusClip === true ? 1 : 0, altyazi: bayrak(r.enableCaption),
    filigran: bayrak(r.enableWatermark), oran: temiz(r.layoutAspectRatio, 20), api_boyut: Math.round(sayi(c.storageUsed)),
    olusturma: tarih(c.createdAt || c.created_at), api_guncel: tarih(c.updatedAt),
  };
  o.arama = katla([o.baslik, o.hashtag, ekArama || '', o.aciklama, o.metin].join(' ').slice(0, 3000));
  o.hd = bekliyorMu(c) ? 2 : hdLink(c).hd ? 1 : 0;
  return o;
}

// Takım yalnız: 401, aylık kota, 429 ya da 3 AYRI projede 403 ile durur. Dönen: durBitis|0
// Liste ucunun 403'ü yalnız LİSTEYİ erteler (isListe): uç belgesiz; kapanırsa bilinen projelerin sağlam klip/proje
// uçları ve /ust ile keşif sürmeli. Bitişi geçmiş projenin 403'ü ('gecmis') beklenen bir yanıttır, takımı durdurmaz.
async function takimHata(env, A, no, e, yer, pid) {
  const simdi = Date.now();
  let bitis = 0;
  if (e.kod === 'opus_401' || e.kod === 'opus_kota') bitis = simdi + 6 * SAAT;   // kotada da 6 saatte bir yoklanır
  else if (e.kod === 'opus_429') bitis = simdi + Math.max(15 * DK, Math.min((e.ek && e.ek.bekle) || 0, 6 * SAAT));
  else if ((e.kod === 'opus_403' || e.kod === 'opus_engel') && yer !== 'liste' && yer !== 'gecmis') {
    const u = jsonOku(A.ham['t' + no + '.u403'], {});
    for (const k of Object.keys(u)) if (simdi - u[k] > GUN) delete u[k];
    u[pid] = simdi;
    if (Object.keys(u).length >= 3) { bitis = simdi + 6 * SAAT; await ayarSil(env, 't' + no + '.u403'); }
    else await ayarYaz(env, 't' + no + '.u403', JSON.stringify(u), simdi);
  }
  if (!bitis) return 0;
  await ayarYaz(env, 't' + no + '.dur', JSON.stringify({ kod: e.kod, bitis, ts: simdi, reset: (e.ek && e.ek.reset) || 0 }), simdi);
  await olayYaz(env, 'hata', 'takim', String(no), no + '. takim durdu: ' + e.kod);
  return bitis;
}
async function takimBasari(env, A, no) {
  for (const k of ['t' + no + '.dur', 't' + no + '.u403']) if (A.ham[k] != null) { await ayarSil(env, k); delete A.ham[k]; }
}

// ── KAYNAK SINIFI ────────────────────────────────────────────────────
// liste.m = {UC..: [{s:sinif, a:ad, b:baslangic, e:bitis}]}. Geçerli ENGEL satırı her zaman önce gelir.
function sinifBul(liste, cid, gun) {
  const satir = cid && liste && liste.m ? liste.m[cid] : null;
  if (!Array.isArray(satir)) return '';
  const g = satir.filter((r) => (!r.b || gun >= r.b) && (!r.e || gun <= r.e));
  const en = g.find((r) => r.s === 'ENGEL') || g[0];
  return en ? en.s : '';
}
const engelListesi = (liste, gun) => Object.keys((liste && liste.m) || {}).filter((c) => sinifBul(liste, c, gun) === 'ENGEL');
// Tarihle başlayan/biten ENGEL'in CANLI hali: link veren her yol (imza, önizleme, poster, /h, geri alma) saatlik
// temizliği beklemeden bunu sorar. 'p' takma adlı proje satırı ister; gun = bağlı parametre (ör. '?2').
const engelCanli = (gun) => "(p.kanal_id<>'' AND EXISTS (SELECT 1 FROM ayar a, json_each(a.v,'$.m.\"'||p.kanal_id||'\"') r WHERE a.k='kaynak_liste' AND json_extract(r.value,'$.s')='ENGEL'" +
  " AND (COALESCE(json_extract(r.value,'$.b'),'')='' OR json_extract(r.value,'$.b')<=" + gun + ") AND (COALESCE(json_extract(r.value,'$.e'),'')='' OR json_extract(r.value,'$.e')>=" + gun + ')))';
// Bir ENGEL aralığı yeni satırlarca gün gün kapsanıyor mu? (bitişik satırlar birleşir)
const ertesiGun = (g) => new Date(Date.parse(g + 'T00:00:00Z') + GUN).toISOString().slice(0, 10), SON_GUN = '9999-12-30';
function engelKapsar(satirlar, b, e) {
  let c = b;
  for (const r of satirlar.filter((x) => x.s === 'ENGEL').sort((x, y) => (x.b < y.b ? -1 : x.b > y.b ? 1 : 0))) {
    if (r.b && r.b > c) break;
    if ((r.e || SON_GUN) >= c) c = ertesiGun(r.e || SON_GUN);
  }
  return c > e;
}

async function kanalCoz(env, A, videoId) {
  if (!videoId) return { durum: 'karantina', neden: 'youtube_disi' };
  if (!env.YT_KEY) return { durum: 'bekle', neden: 'yt_key_yok' };
  if (!A.kaynak) return { durum: 'bekle', neden: 'kaynak_listesi_yok' };
  let j;
  try {
    const y = await fetch(YT + '?part=snippet&id=' + videoId, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(OPUS_MS), headers: { 'X-Goog-Api-Key': env.YT_KEY, accept: 'application/json' },
    });
    if (!y.ok) { await birak(y); return { durum: 'bekle', neden: 'yt_' + y.status }; }
    j = JSON.parse(metneCevir(await sayacliOku(y.body, GOVDE_TAVAN)));
  } catch (e) { return { durum: 'bekle', neden: 'yt_ag' }; }
  if (!duzNesne(j) || !Array.isArray(j.items)) return { durum: 'bekle', neden: 'yt_bicim' };
  if (!j.items.length) return { durum: 'karantina', neden: 'video_bulunamadi' };
  const s = (j.items[0] && j.items[0].snippet) || {};
  if (!KANAL_RE.test(String(s.channelId || ''))) return { durum: 'bekle', neden: 'yt_bicim' };
  return { durum: 'tamam', kanalId: s.channelId, kanalAd: temiz(s.channelTitle, 120), videoBaslik: temiz(s.title, 300), kategori: temiz(s.categoryId, 10) };
}
// Panelin /ust ipucu (URL-Takip eşlemesi, yanlış olabilir) yalnız SIKILAŞTIRIR: kanalı gösterir, ENGEL'i uygulatır;
// karantinayı asla açmaz (çıkış yalnız insanın kaynak_onay'ı) ve OpusClip'in kendi kaynağını asla ezmez.
const ipucuSonuc = (k) => (k.durum === 'tamam' ? Object.assign(k, { durum: 'karantina', neden: 'ipucu' }) : k);
const kaynakYaz = (env, pid, k) => yaz(q(env, "UPDATE proje SET kaynak_durum=?2, kanal_id=?3, kanal_ad=?4, video_baslik=?5, yt_kategori=?6, kaynak_hata_ts=0 WHERE proje_id=?1 AND durum<>'engel'",
  pid, k.durum, k.kanalId || '', k.kanalAd || '', k.videoBaslik || '', k.kategori || ''));
// Karantinadaki projeye SONRADAN gelen ipucu (temizlikte, turda en çok 2): proje durumundan bağımsız, OpusClip'siz.
async function ipucuCoz(env, A, simdi) {
  const l = await q(env, "SELECT proje_id, video_ipucu FROM proje WHERE video_ipucu<>'' AND substr(video_ipucu,1,1)<>'!' AND video_id='' AND kanal_id='' AND kaynak_durum='karantina' AND durum NOT IN ('engel','eski') LIMIT 2").all();
  for (const P of l.results || []) {
    const k = ipucuSonuc(await kanalCoz(env, A, P.video_ipucu));
    if (k.durum === 'bekle') return;
    if (!k.kanalId) { await yaz(q(env, "UPDATE proje SET video_ipucu='!'||?2 WHERE proje_id=?1 AND video_ipucu=?2", P.proje_id, P.video_ipucu)); continue; }   // '!' = denendi, bulunamadı
    await kaynakYaz(env, P.proje_id, k);
    if (sinifBul(A.kaynak, k.kanalId, gunTR(simdi)) === 'ENGEL') { await engelUygula(env, [k.kanalId], simdi); await olayYaz(env, 'bilgi', 'engel', P.proje_id, 'ipucuna gore yayin hakki sahibi kaynak'); }
  }
}
// ENGEL: link ANINDA ölür (durum cop), dosya 14 gün durur. İndirilmekte olan klibin kirası düşer.
async function engelUygula(env, cids, simdi) {
  if (!cids.length) return { klip: 0, proje: 0 };
  const alt = "(SELECT proje_id FROM proje WHERE kanal_id<>'' AND kanal_id IN (SELECT value FROM json_each(?1)))";
  const r = await env.DB.batch([
    q(env, "UPDATE klip SET durum='cop', cop_neden='engel', cop_ts=?2, cop_bitis=?3, kira='', kira_bitis=0 WHERE durum IN ('hazir','bekliyor','hd_yok','hata','indiriliyor') AND proje_id IN " + alt,
      JSON.stringify(cids), simdi, simdi + COP_GUN * GUN),
    q(env, "UPDATE proje SET durum='engel', kaynak_durum='engel', kaynak_sinif='ENGEL' WHERE durum<>'engel' AND kanal_id<>'' AND kanal_id IN (SELECT value FROM json_each(?1))", JSON.stringify(cids)),
  ]);
  return { klip: degisen(r[0]), proje: degisen(r[1]) };
}
async function engelKaldir(env, liste, simdi) {
  const cids = JSON.stringify(engelListesi(liste, gunTR(simdi)));
  const alt = "(SELECT proje_id FROM proje WHERE durum='engel' AND kanal_id<>'' AND kanal_id NOT IN (SELECT value FROM json_each(?1)))";
  const r = await env.DB.batch([
    q(env, "UPDATE klip SET durum=CASE WHEN durum='cop' AND boyut>0 THEN 'hazir' ELSE 'bekliyor' END, neden='', sonraki=?2, deneme=0, cop_neden='', cop_ts=0, cop_bitis=0" +
      " WHERE cop_neden='engel' AND (durum='cop' OR (durum='silindi' AND proje_id IN (SELECT proje_id FROM proje WHERE bitis>?2))) AND proje_id IN " + alt, cids, simdi),
    // Kanalı yalnız /ust ipucundan bilinen proje (video_id boş) ENGEL kalkınca 'tamam' DEĞİL, yine karantinadır.
    q(env, "UPDATE proje SET durum='yeni', kaynak_durum=CASE WHEN video_id='' THEN 'karantina' ELSE 'tamam' END, kaynak_sinif='', sonraki=?2, deneme=0, tarama_no=0, imlec=1, sayac=0, sayfa_ilk='' WHERE proje_id IN " + alt, cids, simdi),
  ]);
  return { klip: degisen(r[0]), proje: degisen(r[1]) };
}

// ── R2'YE YAZMA (arsiv-worker'dan kopya; ARSIV→HAM, kurallar AYNEN) ──
// put(akış) yalnız uzunluk biliniyorsa çalışır (CL var + gövde çalışma zamanınca açılmıyor);
// aksi hâlde BYOB readAtLeast ile tam 10 MiB'lik eşit parçalar (multipart).
async function dogrudan(env, key, yanit, meta) {
  const yazilan = await env.HAM.put(key, yanit.body, meta);
  return (yazilan && typeof yazilan.size === 'number') ? yazilan.size : 0;
}
const MP4_KUTU = ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'];
function mp4Mu(b) {
  if (!b || b.byteLength < 8) return false;
  return MP4_KUTU.indexOf(String.fromCharCode(b[4], b[5], b[6], b[7])) >= 0;
}
async function parcali(env, key, yanit, meta) {
  const rd = yanit.body.getReader({ mode: 'byob' });
  let mp = null, n = 0, toplam = 0, kisa = null, ilk = true, tampon = new ArrayBuffer(PARCA);
  const parcalar = [];
  const yukle = async (v) => {
    if (!mp) mp = await env.HAM.createMultipartUpload(key, meta);
    parcalar.push(await mp.uploadPart(++n, v));
    toplam += v.byteLength;
    if (toplam > AZAMI_BAYT) throw new Error('dosya cok buyuk');
  };
  try {
    for (;;) {
      // min, tampon boyunu ASLA aşmamalı (workerd/WHATWG TypeError). Kısa son parçadan
      // sonraki EOF doğrulama okuması bu yüzden min=1.
      const { value, done } = await rd.readAtLeast(kisa ? 1 : PARCA, new Uint8Array(tampon));
      if (value && value.byteLength) {
        if (ilk) {
          ilk = false;
          if (!mp4Mu(value)) { const e = new Error('mp4 imzasi yok'); e.imza = true; throw e; }
        }
        if (kisa) throw new Error('parca boyu tutarsiz');   // kısa okuma yalnız EOF'ta olur
        if (value.byteLength === PARCA) { await yukle(value); tampon = value.buffer; }
        else kisa = value;
      }
      if (done) break;
      if (kisa) tampon = new ArrayBuffer(4096);   // workerd: done:true bir SONRAKİ okumada gelir
    }
    if (!mp) {
      const yazilan = await env.HAM.put(key, kisa || new Uint8Array(0), meta);
      return (yazilan && typeof yazilan.size === 'number') ? yazilan.size : (kisa ? kisa.byteLength : 0);
    }
    if (kisa) await yukle(kisa);
    const nesne = await mp.complete(parcalar);
    return (nesne && typeof nesne.size === 'number') ? nesne.size : toplam;
  } catch (e) {
    if (mp) { try { await mp.abort(); } catch (e2) { /* yarım yükleme kalmasın */ } }
    try { await rd.cancel(); } catch (e3) { /* zaten kapanmış olabilir */ }
    throw e;
  }
}
// Tip + kodlama kapısı. workerd yalnız TAM 'gzip'/'br' açar; başkası çöp bayt verir → baştan ret.
async function kapidanGecir(yanit) {
  const ctype = yanit.headers.get('content-type') || '';
  if (!/^(video\/|application\/(octet-stream|mp4)|binary\/octet-stream)/i.test(ctype)) {
    await birak(yanit);
    return 'video degil: content-type=' + temiz(ctype, 60);
  }
  const kodlama = (yanit.headers.get('content-encoding') || '').trim();
  if (kodlama && kodlama !== 'identity' && kodlama !== 'gzip' && kodlama !== 'br') {
    await birak(yanit);
    return 'desteklenmeyen kodlama: ' + temiz(kodlama, 30);
  }
  return '';
}

// ── CDN'DEN İNDİRME: hiçbir kimlik başlığı yok, her adımda host kapısı ─
// İzin listesinde olsa bile kapalı: iç ağ adları, IP'ye çözülen joker alanlar, harf olmayan uzantı.
const hostYasak = (h) => !/\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(h) || /(?:^|\.)(?:workers\.dev|nip\.io|sslip\.io|xip\.io|localtest\.me)$/.test(h) ||
  /\.(?:internal|local|localhost|localdomain|lan|home|corp|intranet|arpa|onion|test|invalid)$/.test(h);
function hostKapisi(ham, izinli) {
  let u;
  try { u = new URL(String(ham).replace(/\|/g, '%7C')); } catch (e) { throw new Hata('host', 502, 'gecersiz adres', { host: '?' }); }
  const h = u.hostname.toLowerCase();
  const iyi = h === 'opus.pro' || h.endsWith('.opus.pro') || (izinli || []).indexOf(h) >= 0;
  if (u.protocol !== 'https:' || u.port || u.username || u.password || hostYasak(h) || !iyi)
    throw new Hata('host', 502, 'host reddedildi', { host: (u.protocol !== 'https:' ? u.protocol : '') + h });
  return u.toString();
}
async function adimliGetir(adres, izinli, sinyal) {
  let hedef = hostKapisi(adres, izinli);
  for (let atlama = 0; ; atlama++) {
    let y;
    try { y = await fetch(hedef, { method: 'GET', redirect: 'manual', signal: sinyal }); } catch (e) { throw new Hata('indirme', 502, 'ag'); }
    const konum = y.headers.get('location');
    if (!(y.status >= 300 && y.status < 400)) return y;
    await birak(y);
    if (!konum || atlama >= 3) throw new Hata('indirme', 502, 'yonlendirme');
    let sonraki;
    try { sonraki = new URL(konum.replace(/\|/g, '%7C'), hedef).toString(); } catch (e) { throw new Hata('indirme', 502, 'gecersiz Location'); }
    hedef = hostKapisi(sonraki, izinli);
  }
}
async function videoIndir(env, A, hd, key, sinyal) {
  const ac = async () => {
    const y = await adimliGetir(hd, A.izinli, sinyal);
    if (!y.ok || !y.body) { await birak(y); throw new Hata('indirme', 502, 'http ' + y.status); }
    const red = await kapidanGecir(y);
    if (red) throw new Hata('butunluk', 502, red);
    const kod = (y.headers.get('content-encoding') || '').trim();
    const duz = !kod || kod === 'identity';
    const cl = Number(y.headers.get('content-length') || 0);
    const bilinen = duz && Number.isSafeInteger(cl) && cl > 0 ? cl : 0;   // gzip'te CL sıkıştırılmış boyuttur
    if (bilinen && (bilinen < ASGARI_BAYT || bilinen > AZAMI_BAYT)) { await birak(y); throw new Hata('butunluk', 502, 'boyut disi: ' + bilinen); }
    return { y, cl: bilinen, meta: { httpMetadata: { contentType: 'video/mp4', cacheControl: 'private, no-store' }, customMetadata: bilinen ? { cl: String(bilinen) } : {} } };
  };
  const hataya = (e) => (e instanceof Hata ? e : new Hata(e && e.imza ? 'butunluk' : 'indirme', 502, 'r2: ' + temiz(e && e.message, 120)));
  let a = await ac();
  if (!a.cl) { try { await parcali(env, key, a.y, a.meta); } catch (e) { throw hataya(e); } return a.cl; }
  try { await dogrudan(env, key, a.y, a.meta); return a.cl; } catch (e1) {
    // Uzunluk bilinmez sayıldıysa gövde okunmuş olabilir: BİR KEZ yeniden indir, parçalı yaz.
    await birak(a.y);
    a = await ac();
    try { await parcali(env, key, a.y, a.meta); } catch (e2) { throw hataya(e2); }
    return a.cl;
  }
}

// ── MP4 DENETİMİ: ilk 64 KB tek okuma + en çok 10 kutu atlaması ──────
async function r2Oku(env, key, o, n) {
  const g = await env.HAM.get(key, { range: { offset: o, length: n } });
  return g ? new Uint8Array(await g.arrayBuffer()) : new Uint8Array(0);
}
async function mp4Denet(env, key, boyut) {
  const bas = await r2Oku(env, key, 0, Math.min(65536, boyut));
  const ret = (neden) => ({ ok: false, neden });
  const al = async (o, n) => (o + n <= bas.byteLength ? bas.subarray(o, o + n) : r2Oku(env, key, o, Math.min(n, boyut - o)));
  const u32 = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  const ad = (b, i) => String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);
  let o = 0, n = 0, atla = 0, moov = -1, moovIc = 0, moovUz = 0, mdat = -1, moof = -1, belirsiz = false;
  while (o < boyut) {
    const gerek = Math.min(16, boyut - o);
    if (o + gerek > bas.byteLength && ++atla > 10) { belirsiz = true; break; }
    const b = await al(o, gerek);
    if (b.byteLength < 8) return ret('kesik baslik');
    let uz = u32(b, 0), hd = 8;
    const tip = ad(b, 4);
    if (uz === 1) { if (b.byteLength < 16) return ret('kesik baslik'); uz = u32(b, 8) * 4294967296 + u32(b, 12); hd = 16; }
    else if (uz === 0) uz = boyut - o;
    if (!/^[\x20-\x7e]{4}$/.test(tip) || uz < hd || (n === 0 && tip !== 'ftyp')) return ret('kutu bozuk');
    if (o + uz > boyut) return ret('kesik: ' + tip);
    if (tip === 'moov' && moov < 0) { moov = o; moovIc = o + hd; moovUz = uz; }
    if (tip === 'mdat' && mdat < 0) mdat = o;
    if (tip === 'moof' && moof < 0) moof = o;
    o += uz; n++;
  }
  if (!belirsiz && o !== boyut) return ret('zincir oturmadi');
  if (moov < 0) return ret('moov yok');
  if (mdat < 0 && moof < 0) return ret('veri yok');
  const s = { ok: true, belirsiz, fragmanli: moof >= 0 || belirsiz ? 1 : 0, moovBasta: mdat < 0 || moov < mdat ? 1 : 0, gen: 0, yuk: 0, ms: 0 };
  // moov içi: mvhd → süre, görüntü izinin tkhd'si → gen/yuk (16.16). En çok 8 çocuk, büyük iz atlanır.
  let p = moovIc;
  for (let i = 0; i < 8 && p + 8 <= moov + moovUz; i++) {
    const k = await al(p, Math.min(160, boyut - p));
    if (k.byteLength < 8) break;
    const uz = u32(k, 0), tip = ad(k, 4);
    if (uz < 8) break;
    if (tip === 'mvhd' && k.byteLength >= 40) {
      const v1 = k[8] === 1, olcek = u32(k, v1 ? 28 : 20), sure = v1 ? u32(k, 32) * 4294967296 + u32(k, 36) : u32(k, 24);
      if (olcek && sure && sure !== 4294967295) s.ms = Math.round(sure / olcek * 1000);
    } else if (tip === 'trak' && k.byteLength >= 112 && ad(k, 12) === 'tkhd') {
      const w = 8 + (k[16] === 1 ? 96 : 84);          // tkhd, trak başlığından 8 bayt sonra başlar
      const g = u32(k, w) / 65536, y = u32(k, w + 4) / 65536;
      if (g >= 1 && y >= 1) { s.gen = Math.round(g); s.yuk = Math.round(y); break; }
    }
    p += uz;
  }
  return s;
}
// Bütünlük kapıları. Dönen: {ok, ...ölçüm} | {ok:false, kod:'butunluk'|'cozunurluk', neden}
async function kapilar(env, key, boyut, cl, sureMs) {
  const ret = (kod, neden) => ({ ok: false, kod, neden });
  if (boyut < ASGARI_BAYT) return ret('butunluk', 'cok kucuk');
  if (cl && cl !== boyut) return ret('butunluk', 'boyut != content-length');
  const d = await mp4Denet(env, key, boyut);
  if (!d.ok) return ret('butunluk', 'mp4: ' + d.neden);
  if (d.belirsiz && !cl) return ret('butunluk', 'mp4: zincir dogrulanamadi');
  const kisa = d.gen && d.yuk ? Math.min(d.gen, d.yuk) : 0, sure = d.ms || sureMs;
  if (kisa ? kisa < 720 : (sure > 0 && boyut * 8 / sure < 800)) return ret('cozunurluk', kisa ? d.gen + 'x' + d.yuk : 'dusuk bit hizi');
  // Giriş/çıkış kartı süreyi değiştirebilir: fark yalnız bayrak; yarıdan kısa dosya ret.
  if (d.ms && sureMs && d.ms < sureMs / 2) return ret('butunluk', 'sure yaridan kisa');
  return Object.assign(d, { sureFarki: d.ms && sureMs && Math.abs(d.ms - sureMs) > 3000 ? 1 : 0 });
}
async function posterAl(env, A, c, key) {
  try {
    const p = typeof c.uriForThumbnail === 'string' && c.uriForThumbnail ? c.uriForThumbnail
      : typeof c.uriForPreview === 'string' ? c.uriForPreview.replace(/\.mp4(?=$|[?#])/i, '.jpg') : '';
    if (!/^https:\/\//i.test(p) || /\.mp4(?:$|[?#])/i.test(p)) return 0;
    const y = await adimliGetir(p, A.izinli, AbortSignal.timeout(OPUS_MS));
    if (!y.ok || !/^image\/(?!svg)/i.test(y.headers.get('content-type') || '')) { await birak(y); return 0; }
    const b = await sayacliOku(y.body, POSTER_TAVAN);
    if (!b.byteLength) return 0;
    await env.HAM.put(key, b, { httpMetadata: { contentType: 'image/jpeg', cacheControl: 'private, no-store' } });
    return 1;
  } catch (e) { return 0; }   // poster arşivi engellemez
}

// ── İŞLER ────────────────────────────────────────────────────────────
const geri = (n) => [10 * DK, SAAT, 6 * SAAT, GUN][Math.min(n, 3)];
const geriB = (n) => [SAAT, 6 * SAAT, GUN][Math.min(n, 2)];
// hd_yok yoklaması: ilk+24s, ilk+72s, bitiş-5g, bitiş-2g (sonra temizlik karar verir).
function hdSonraki(ilk, bitis, simdi) {
  const t = [ilk + GUN, ilk + 3 * GUN].concat(bitis ? [bitis - 5 * GUN, bitis - 2 * GUN] : []).filter((x) => x > simdi);
  return t.length ? Math.min(...t) : Math.max(bitis, simdi) + GUN;
}

// Listede yeniden görülen 'dustu' proje geri döner (kuruluş/anahtar değişimi ya da API arızası). Süresi dolmuş ya da
// silinmiş (isPurged) proje dönmez: yoksa liste her 6 saatte bir bütün ölü projeleri yeniden taratırdı. ?3 = şimdi.
const DIRILT = "(proje.durum='dustu' AND proje.son_hata<>'silinmis' AND CASE WHEN excluded.bitis>0 THEN excluded.bitis WHEN proje.bitis>0 THEN proje.bitis" +
  ' WHEN excluded.olusturma>0 THEN excluded.olusturma+' + 29 * GUN + ' ELSE ?3+1 END>?3)';
async function isListe(env, A, no, simdi) {
  const kA = 't' + no + '.liste', eski = A.ham[kA] == null ? null : A.ham[kA];
  const L = Object.assign({ p: 0, ilk: '', sonraki: 0, tavan: 0, hata: '' }, jsonOku(eski, {}));
  if (!await ayarKapis(env, kA, eski, JSON.stringify(Object.assign({}, L, { sonraki: simdi + 30 * DK })), simdi)) return { is: 'mesgul', ayrinti: 'liste' };
  let s, hepsi;
  try {
    s = listeCikar(await opusIstek(env, no, 'clip-projects?page=' + L.p + '&pageSize=' + LISTE_BOY));
    if (!s) throw new Hata('opus_bicim', 502);
    hepsi = s.dizi.map(projeOku).filter(Boolean);
    if (s.dizi.length && !hepsi.length) throw new Hata('opus_bicim', 502);
  } catch (e) {
    if (!(e instanceof Hata)) throw e;
    const dur = await takimHata(env, A, no, e, 'liste', '');
    // 403'te yalnız liste işi bekler: uyanınca yine ilk iş liste olup klip/proje uçlarını aç bırakmasın.
    const ara = e.kod === 'opus_403' || e.kod === 'opus_engel' ? 6 * SAAT : 30 * DK;
    await ayarYaz(env, kA, JSON.stringify(Object.assign({}, L, { sonraki: simdi + ara, hata: e.kod })), simdi);
    if (!dur && L.hata !== e.kod) await olayYaz(env, 'hata', 'liste', String(no), no + '. takim proje listesi okunamadi: ' + e.kod);
    return { is: 'liste', takim: no, hata: e.kod };
  }
  await takimBasari(env, A, no);
  const ilk = hepsi.length ? hepsi[0].id : '';
  const tekrar = L.p > 0 && ilk !== '' && ilk === L.ilk;           // page parametresi yok sayılıyor
  // Tarihi çözülemeyen proje ELENMEZ (yoksa biçim değişince her şey sessizce "eski" olurdu).
  const yeni = hepsi.filter((p) => !p.silindi && (!p.olusturma || p.olusturma >= A.baslangic));
  const tarihsiz = yeni.filter((p) => !p.olusturma).length;
  if (yeni.length) await yaz(q(env,
    'INSERT INTO proje (proje_id,takim,baslik,kaynak_platform,video_id,olusturma,bitis,asama,ilk_gorulme)' +
    " SELECT json_extract(value,'$.id'), ?2, COALESCE(json_extract(value,'$.baslik'),''), COALESCE(json_extract(value,'$.platform'),'')," +
    " COALESCE(json_extract(value,'$.videoId'),''), COALESCE(json_extract(value,'$.olusturma'),0), COALESCE(json_extract(value,'$.bitis'),0), COALESCE(json_extract(value,'$.asama'),''), ?3" +
    ' FROM json_each(?1) WHERE true ON CONFLICT(proje_id) DO UPDATE SET takim=CASE WHEN proje.takim=0 THEN excluded.takim ELSE proje.takim END,' +
    " baslik=CASE WHEN excluded.baslik<>'' THEN excluded.baslik ELSE proje.baslik END, video_id=CASE WHEN proje.video_id='' THEN excluded.video_id ELSE proje.video_id END," +
    // Geçmiş bir bitiş, temizliğin canlı görüp ileri aldığı bitişi geri sarmaz.
    ' olusturma=CASE WHEN proje.olusturma=0 THEN excluded.olusturma ELSE proje.olusturma END, bitis=CASE WHEN excluded.bitis>?3 OR excluded.bitis>proje.bitis THEN excluded.bitis ELSE proje.bitis END,' +
    ' yok_say=CASE WHEN ' + DIRILT + ' THEN 0 ELSE proje.yok_say END, sonraki=CASE WHEN ' + DIRILT + ' THEN ?3 ELSE proje.sonraki END, durum=CASE WHEN ' + DIRILT + " THEN 'yeni' ELSE proje.durum END",
    JSON.stringify(yeni), no, simdi));
  if (tarihsiz) await olayYaz(env, 'uyari', 'tarih', String(no), tarihsiz + ' projenin olusturma tarihi cozulemedi (elenmedi)');
  const dolu = s.dizi.length >= LISTE_BOY, devam = !tekrar && dolu && yeni.length > 0;
  let N;
  if (devam && L.p + 1 < SAYFA_TAVAN) N = { p: L.p + 1, ilk, sonraki: simdi, tavan: L.tavan, hata: '' };
  else N = { p: 0, ilk: '', sonraki: simdi + 6 * SAAT, tavan: tekrar || devam ? 1 : 0, hata: '' };
  await env.DB.batch([ayarDeyim(env, kA, JSON.stringify(N), simdi), ayarDeyim(env, 't' + no + '.son', simdi, simdi)]);
  return { is: 'liste', takim: no, sayfa: L.p, gelen: s.dizi.length, yeni: yeni.length, bitti: N.p === 0, tavan: N.tavan };
}

async function projeDustu(env, P, simdi, neden) {
  const r = await env.DB.batch([
    q(env, "UPDATE proje SET durum='dustu', son_hata=?2, son_tarama=?3, hata_ilk=0, hata_alarm=0 WHERE proje_id=?1 AND durum<>'engel'", P.proje_id, neden, simdi),
    q(env, "UPDATE klip SET durum='kacti', neden=?2, kacti_ts=?3, kira='', kira_bitis=0 WHERE proje_id=?1 AND " + KLIP_IS + ' AND kira_bitis<=?3', P.proje_id, neden, simdi),
    q(env, 'SELECT COUNT(*) AS n FROM klip WHERE proje_id=?1', P.proje_id),
  ]);
  const n = degisen(r[1]);
  if (n) await olayYaz(env, 'alarm', 'kacti', P.proje_id, n + ' klip arsivlenemeden dustu (' + neden + ')');
  // Klip satırı hiç açılmadıysa kacti sayısı 0'dır: kayıp ancak bununla görünür. takim=0 = hiçbir takımda hiç görülmemiş kimlik.
  if (P.takim && !r[2].results[0].n) await olayYaz(env, 'alarm', 'taranmadi', P.proje_id, 'proje hic klibi taranamadan dustu (' + neden + ')');
  return { is: 'proje', ref: P.proje_id, sonuc: 'dustu', kacti: n };
}
// KAYIP KANITI. 404 tek başına kayıp yazmaz: 24 saat arayla 3 kez ya da bitiş geçmişse kesin. Öteki kalıcı hatalar
// (403, 410, biçim) ancak bitiş+3 günden, 5xx/ağ bitiş+10 günden sonra aynı 3 teyitle sayılır: yoksa süresi dolmuş
// projede 403 dönen bir API'de klipler sonsuza dek 'hata' kalır, kacti alarmı hiç çıkmaz. Kanıt değilse null.
async function projeKanit(env, P, simdi, kod) {
  const gecmis = P.bitis > 0 && P.bitis < simdi, yok = kod === 'opus_404';
  if (yok && gecmis) return projeDustu(env, P, simdi, 'sure_doldu');
  if (!yok && !(gecmis && simdi > P.bitis + (KANIT_GUN[kod] || KANIT_GUN_VARSAYILAN) * GUN)) return null;
  let say = P.yok_say, ts = P.yok_ts;
  if (!ts || simdi - ts >= GUN) { say++; ts = simdi; }
  if (say >= KANIT) return projeDustu(env, P, simdi, kod.replace('opus_', '') + 'x' + say);
  await yaz(q(env, 'UPDATE proje SET yok_say=?2, yok_ts=?3, sonraki=?4, deneme=0, son_hata=?6, son_tarama=?5, hata_ilk=CASE WHEN hata_ilk=0 THEN ?5 ELSE hata_ilk END WHERE proje_id=?1', P.proje_id, say, ts, ts + GUN + DK, simdi, kod));
  return { is: 'proje', ref: P.proje_id, sonuc: kod.replace('opus_', ''), kacinci: say };
}
// Proje/klip sayfası okunamadı: peşin yazılan geri çekilme korunur. Kalıcı hata sessiz kalmasın: seri 24 saati aşınca
// BİR KEZ alarm. hata_ilk yalnız başarılı taramada sıfırlanır; takım durduysa sayılmaz (o, takım satırında görünür).
async function projeHata(env, A, P, no, e, simdi, durum) {
  const gecmis = P.bitis > 0 && P.bitis < simdi, dur = await takimHata(env, A, no, e, gecmis ? 'gecmis' : 'proje', P.proje_id);
  if (!dur && !durum) { const k = await projeKanit(env, P, simdi, e.kod); if (k) return k; }      // sayfa hatası (durum verili) kayıp kanıtı değildir
  const ilk = dur ? P.hata_ilk : P.hata_ilk || simdi, gec = !dur && simdi - ilk > GUN && !P.hata_alarm;
  await yaz(q(env, "UPDATE proje SET durum=COALESCE(?6,durum), son_hata=?2, sonraki=MAX(sonraki,?3), hata_ilk=?4, hata_alarm=MAX(hata_alarm,?5) WHERE proje_id=?1 AND durum<>'engel'",
    P.proje_id, e.kod, dur, ilk, gec ? 1 : 0, durum || null));
  if (gec) await olayYaz(env, 'alarm', 'proje', P.proje_id, 'proje 24 saattir okunamiyor: ' + e.kod);
  return { is: 'proje', ref: P.proje_id, sonuc: 'hata', hata: e.kod, durdu: !!dur };
}

const METIN_K = ['baslik', 'aciklama', 'hashtag', 'anahtar', 'metin', 'tur', 'oran', 'arama'];
const SAYI_K = ['sure_ms', 'skor', 'bonus', 'api_boyut', 'olusturma'], BAYRAK_K = ['altyazi', 'filigran'];
const jx = (k, y) => "COALESCE(json_extract(value,'$." + k + "')," + y + ')';
// durum çakışmada ASLA güncellenmez (cop/silindi/kacti mezar taşıdır). Alan eksikse COALESCE.
const KLIP_UPSERT = 'INSERT INTO klip (clip_id,proje_id,kurasyon_id,sayfa,sonraki,oncelik,ilk_gorulme,api_guncel,zaman,' + METIN_K.concat(SAYI_K, BAYRAK_K).join(',') + ')' +
  " SELECT json_extract(value,'$.clip_id'), ?2, json_extract(value,'$.kurasyon_id'), ?3, ?4, ?5, ?4, " + jx('api_guncel', '0') + ', ' + jx('zaman', "'[]'") + ', ' +
  METIN_K.map((k) => jx(k, "''")).concat(SAYI_K.map((k) => jx(k, '0')), BAYRAK_K.map((k) => jx(k, '-1'))).join(', ') +
  ' FROM json_each(?1) WHERE true ON CONFLICT(clip_id) DO UPDATE SET sayfa=excluded.sayfa,' +
  METIN_K.map((k) => k + "=CASE WHEN excluded." + k + "<>'' THEN excluded." + k + ' ELSE klip.' + k + ' END').join(',') + ',' +
  SAYI_K.map((k) => k + '=CASE WHEN excluded.' + k + '>0 THEN excluded.' + k + ' ELSE klip.' + k + ' END').join(',') + ',' +
  BAYRAK_K.map((k) => k + '=CASE WHEN excluded.' + k + '>=0 THEN excluded.' + k + ' ELSE klip.' + k + ' END').join(',') + ',' +
  " guncellendi=CASE WHEN klip.durum='hazir' AND excluded.api_guncel>klip.api_guncel AND klip.api_guncel>0 THEN 1 ELSE klip.guncellendi END," +
  " api_guncel=CASE WHEN klip.durum='hazir' AND klip.api_guncel>0 THEN klip.api_guncel ELSE MAX(excluded.api_guncel,klip.api_guncel) END";
// Sayfadaki kliplerin HD durumu tek seferde: hd 0 boş, 1 dolu, 2 render sürüyor. Çözünürlükten reddedilen klibin linki
// zaten doludur: o ancak api_guncel (g) ilerleyince çevrilir, yoksa aynı dosya her taramada yeniden inerdi.
const HD_DOLU = "UPDATE klip SET durum='bekliyor', neden='', sonraki=?2, deneme=0 WHERE durum='hd_yok' AND clip_id IN (SELECT json_extract(value,'$.clip_id') FROM json_each(?1) WHERE json_extract(value,'$.hd')=1" +
  " AND (substr(klip.neden,1,16)<>'dusuk_cozunurluk' OR COALESCE(json_extract(value,'$.g'),0)>klip.api_guncel))";

async function isProje(env, A, P, T, simdi) {
  const kap = await q(env, 'UPDATE proje SET deneme=deneme+1, sonraki=?2 WHERE proje_id=?1 AND sonraki=?3 AND deneme=?4',
    P.proje_id, simdi + Math.min(10 * DK * Math.pow(2, Math.min(P.deneme, 6)), 6 * SAAT), P.sonraki, P.deneme).run();
  if (degisen(kap) !== 1) return { is: 'mesgul', ayrinti: 'proje' };
  // durum<>'engel': API beklerken gelen ENGEL kararını bu tur EZMESİN.
  const sonra = (durum, sonraki, hata) => yaz(q(env, "UPDATE proje SET durum=?2, sonraki=?3, son_hata=?4, deneme=0, hata_ilk=0, hata_alarm=0 WHERE proje_id=?1 AND durum<>'engel'", P.proje_id, durum, sonraki, hata || ''));
  const R = (sonuc, ek) => Object.assign({ is: 'proje', ref: P.proje_id, sonuc }, ek || {});
  let no = P.takim;
  if (P.durum !== 'taraniyor') {
    const dene = no ? [no] : T;
    let D = null, son = null;
    for (const n of dene) {
      try { D = tekilProje(await opusIstek(env, n, 'clip-projects/' + P.proje_id), P.proje_id); no = n; break; }
      catch (e) {
        if (!(e instanceof Hata)) throw e;
        son = e;
        if (P.takim || ['opus_403', 'opus_404', 'opus_engel'].indexOf(e.kod) < 0) { no = n; break; }
      }
    }
    if (!D) {
      const yabanci = !P.takim && ['opus_403', 'opus_404', 'opus_engel'].indexOf(son.kod) >= 0;
      // Takımı bilinmeyen projede 403/404 takımı durdurmaz; bütün takımlar denenmeden "yok" sayılmaz.
      if (son.kod === 'opus_404' || yabanci) {
        if (P.takim || dene.length === anahtarliTakim(env).length) return projeKanit(env, P, simdi, 'opus_404');
        return R('bekle', { hata: son.kod });
      }
      return projeHata(env, A, P, no, son, simdi);
    }
    await takimBasari(env, A, no);
    if (D.silindi) return projeDustu(env, P, simdi, 'silinmis');
    const olusturma = D.olusturma || P.olusturma;
    // Bitiş her taramada tazelenir; ama CANLI görülen projede geçmiş bir tarih, temizliğin ileri aldığını geri sarmaz.
    const bitis = D.bitis > simdi ? D.bitis : Math.max(P.bitis, D.bitis) || (olusturma || P.ilk_gorulme || simdi) + 29 * GUN;
    // Kaynak videoyu YALNIZ OpusClip belirler (/ust ipucu ayrı sütunda). Video değiştiyse kanal yeniden çözülür.
    if (D.videoId && P.video_id && D.videoId !== P.video_id) P.kaynak_durum = 'bekliyor';
    P.video_id = D.videoId || P.video_id; P.bitis = bitis; P.baslik = D.baslik || P.baslik; P.yok_say = 0; P.yok_ts = 0;
    if (D.asama && D.asama !== 'COMPLETE' && BEKLEYEN_ASAMA.indexOf(D.asama) < 0 && D.asama !== P.asama) await olayYaz(env, 'uyari', 'asama', P.proje_id, 'bilinmeyen asama: ' + D.asama);
    await yaz(q(env, 'UPDATE proje SET takim=?2, baslik=?3, kaynak_platform=?4, kaynak_durum=?5, video_id=?6, olusturma=?7, bitis=?8, asama=?9, yok_say=0, yok_ts=0, son_tarama=?10 WHERE proje_id=?1 AND durum<>\'engel\'',
      P.proje_id, no, P.baslik, D.platform || P.kaynak_platform, P.kaynak_durum, P.video_id, olusturma, bitis, D.asama, simdi));
    if (olusturma && olusturma < A.baslangic) { await sonra('eski', 0, ''); return R('eski'); }
    if (!olusturma && !P.asama) await olayYaz(env, 'uyari', 'tarih', P.proje_id, 'olusturma tarihi cozulemedi (elenmedi)');
    if (BEKLEYEN_ASAMA.indexOf(D.asama) >= 0) {
      const ilk = P.uretim_ilk || simdi, gec = simdi - ilk > GUN;
      await yaz(q(env, 'UPDATE proje SET uretim_ilk=?2 WHERE proje_id=?1', P.proje_id, ilk));
      await sonra(gec ? 'uretim_hata' : P.durum === 'uretim_hata' ? 'uretim_hata' : 'yeni', simdi + (gec ? GUN : 20 * DK), 'asama_' + D.asama);
      if (gec && P.durum !== 'uretim_hata') await olayYaz(env, 'alarm', 'uretim', P.proje_id, 'proje 24 saattir ' + D.asama + ' asamasinda');
      return R('uretimde', { asama: D.asama });
    }
    if (P.kaynak_durum === 'bekliyor') {
      let k = await kanalCoz(env, A, P.video_id);
      if (k.durum === 'karantina' && !P.video_id && VIDEO_RE.test(P.video_ipucu)) k = ipucuSonuc(await kanalCoz(env, A, P.video_ipucu));
      if (k.durum === 'bekle') {
        const ts = P.kaynak_hata_ts || simdi, gec = simdi - ts > GUN;
        await yaz(q(env, 'UPDATE proje SET kaynak_hata_ts=?2 WHERE proje_id=?1', P.proje_id, ts));
        await sonra('yeni', simdi + 30 * DK, gec ? 'kaynak_gec' : k.neden);
        if (gec && P.son_hata !== 'kaynak_gec') await olayYaz(env, 'alarm', 'kaynak', P.proje_id, 'kaynak 24 saattir cozulemedi: ' + k.neden);
        return R('kaynak_bekle', { neden: k.neden });
      }
      P.kaynak_durum = k.durum; P.kanal_id = k.kanalId || ''; P.kanal_ad = k.kanalAd || '';
      await kaynakYaz(env, P.proje_id, k);
      if (k.durum === 'karantina') await olayYaz(env, 'bilgi', 'karantina', P.proje_id, k.neden);
    }
    const sinif = sinifBul(A.kaynak, P.kanal_id, gunTR(simdi));      // tarih aralıklı satırlar için her taramada
    if (sinif === 'ENGEL') {
      await engelUygula(env, [P.kanal_id], simdi);
      await olayYaz(env, 'bilgi', 'engel', P.proje_id, 'yayin hakki sahibi kaynak: klip acilmadi');
      return R('engel');
    }
    await env.DB.batch([
      q(env, 'UPDATE proje SET kaynak_sinif=?2 WHERE proje_id=?1 AND kaynak_sinif<>?2', P.proje_id, sinif),
      // kacti → bekliyor yalnız proje YENİDEN CANLI görülünce.
      q(env, "UPDATE klip SET durum='bekliyor', neden='', kacti_ts=0, deneme=0, sonraki=?2 WHERE proje_id=?1 AND durum='kacti'", P.proje_id, simdi),
    ]);
    P.imlec = 1; P.sayac = 0; P.toplam = 0; P.sayfa_ilk = '';
  }
  // Klip sayfası (1 tabanlı pageNum)
  let s, ham, klipler;
  const ek = [P.baslik, P.kanal_ad].join(' ');
  try {
    s = listeCikar(await opusIstek(env, no, 'exportable-clips?q=findByProjectId&projectId=' + P.proje_id + '&pageNum=' + P.imlec + '&pageSize=' + KLIP_BOY));
    if (!s) throw new Hata('opus_bicim', 502);
    ham = s.dizi.filter(duzNesne); klipler = ham.map((c) => klipOku(c, P.proje_id, ek)).filter(Boolean);
    if (ham.length && !klipler.length) throw new Hata('opus_bicim', 502);      // hiçbir kimlik çözülemedi: "0 klip" değil
  } catch (e) {
    if (!(e instanceof Hata)) throw e;
    // Taşan sayfada 404/400 dönen API: API "daha var" demediyse bu sayfa sonudur.
    if (!(P.imlec > 1 && (e.kod === 'opus_404' || e.kod === 'opus_4xx') && P.toplam <= P.sayac)) {
      // Sonraki sayfa düşerse AYNI sayfada üstel beklenir; 4 denemeden sonra proje baştan okunur (belki süresi dolmuştur).
      return projeHata(env, A, P, no, e, simdi, P.imlec > 1 && P.deneme < 4 ? 'taraniyor' : 'yeni');
    }
    s = { dizi: [], toplam: 0 }; ham = []; klipler = [];
    if (P.tarama_no === 0 && P.sayac % KLIP_BOY === 0) await olayYaz(env, 'uyari', 'sayfa', P.proje_id, P.imlec + '. sayfa ' + e.kod + ': bitti sayildi (' + P.sayac + ' klip)');
  }
  if (ham.length > klipler.length && P.tarama_no === 0) await olayYaz(env, 'uyari', 'kimlik', P.proje_id, (ham.length - klipler.length) + ' klip kimligi cozulemedi');
  const ilk = klipler.length ? klipler[0].clip_id : '';
  const tekrar = P.imlec > 1 && ilk !== '' && ilk === P.sayfa_ilk;      // pageNum yok sayılıyor → sonsuz döngü olmasın
  if (klipler.length && !tekrar) {
    // HD_DOLU upsert'ten ÖNCE: api_guncel'in ilerlediğini ancak eski değerle görebilir.
    const deyim = [q(env, HD_DOLU, JSON.stringify(klipler.map((k) => ({ clip_id: k.clip_id, hd: k.hd, g: k.api_guncel }))), simdi)];
    for (let i = 0; i < klipler.length; i += 25) deyim.push(q(env, KLIP_UPSERT, JSON.stringify(klipler.slice(i, i + 25)), P.proje_id, P.imlec, simdi, P.oncelik));
    await env.DB.batch(deyim);
  }
  // sayac = API'nin VERDİĞİ klip (çözülemeyen kimlik dahil): mutabakat kaybı buradan görür.
  const sayac = P.sayac + (tekrar ? 0 : ham.length), toplam = Math.max(P.toplam, s.toplam);
  // Sayfa sonu uzunluktan ANLAŞILMAZ (sunucu pageSize'ı kırpabilir). total tutuyorsa orada, tutmuyorsa (yok ya da gelenden
  // küçük) boş sayfada ya da ilk kimlik tekrarında biter.
  if (!tekrar && klipler.length > 0 && toplam !== sayac && P.imlec < SAYFA_KLIP_TAVAN) {
    // deneme sıfırlanmaz (tur öncesi değerine döner): sonraki sayfa hep düşüyorsa geri çekilme büyüsün.
    await yaz(q(env, "UPDATE proje SET durum='taraniyor', imlec=?2, sayfa_ilk=?3, sayac=?4, sonraki=?5, toplam=?6, deneme=?7 WHERE proje_id=?1 AND durum<>'engel'", P.proje_id, P.imlec + 1, ilk, sayac, simdi, toplam, P.deneme));
    return R('taraniyor', { sayfa: P.imlec, sayac });
  }
  const sifirla = "imlec=1, sayac=0, toplam=0, sayfa_ilk='', api_klip=?2, gelen=?3, deneme=0, oncelik=0, hata_ilk=0, hata_alarm=0", apiKlip = Math.max(toplam, sayac);
  let eksikSay = 0;
  if (toplam > sayac) {       // API daha fazla klip olduğunu söylüyor: "tarandi" DEĞİL (sayı 3 tur değişmezse kabul, mutabakatta kalır)
    const ayni = P.api_klip === toplam && P.gelen === sayac;
    eksikSay = ayni ? P.eksik_say + 1 : 1;
    if (!ayni) await olayYaz(env, 'uyari', 'sayfa', P.proje_id, 'API ' + toplam + ' klip diyor, ' + sayac + ' geldi');
    if (eksikSay < 3) {
      await yaz(q(env, 'UPDATE proje SET ' + sifirla + ", durum='yeni', sonraki=?4, son_hata='sayfa_eksik', eksik_say=?5 WHERE proje_id=?1 AND durum<>'engel'", P.proje_id, apiKlip, sayac, simdi + SAAT, eksikSay));
      return R('sayfa_eksik', { sayac, toplam });
    }
  }
  if (!sayac && P.tarama_no === 1) await olayYaz(env, 'uyari', 'bos', P.proje_id, 'proje tamamlanmis gorunuyor ama klip donmuyor');
  let durum = 'tarandi', sonraki;
  if (P.tarama_no < 4) sonraki = simdi + [2, 12, 48, 168][P.tarama_no] * SAAT;
  else if (P.bitis - 5 * GUN > simdi) sonraki = P.bitis - 5 * GUN;       // hepsi yerleşse de bir kez daha: sonradan eklenen klip kaçmasın
  else {
    const acik = await q(env, 'SELECT COUNT(*) AS n FROM klip WHERE proje_id=?1 AND ' + KLIP_IS, P.proje_id).first();
    if (!acik || !acik.n) { durum = 'tamam'; sonraki = 0; }
    else sonraki = P.bitis - 2 * GUN > simdi ? P.bitis - 2 * GUN : Math.max(P.bitis, simdi) + SAAT;
  }
  await yaz(q(env, 'UPDATE proje SET ' + sifirla + ", durum=?4, sonraki=?5, tarama_no=tarama_no+1, son_hata=?6, eksik_say=?7, uretim_ilk=0 WHERE proje_id=?1 AND durum<>'engel'",
    P.proje_id, apiKlip, sayac, durum, sonraki, eksikSay ? 'sayfa_eksik' : '', eksikSay));
  return R(durum, { klip: sayac });
}

// Arkaya atılanlar yeni klibi aç bırakmasın: 2 = projesinin bitişi geçmiş (büyük olasılıkla ölü), 1 = art arda düşen
// ya da render bekleyen (bitişi yakın render bekleyeni öne alınır). ?1 = şimdi.
const ARKA = "CASE WHEN p.bitis>0 AND p.bitis<?1 THEN 2 WHEN k.deneme>=4 OR (k.neden='render' AND p.bitis>?1+" + 3 * GUN + ') THEN 1 ELSE 0 END';
// Render bekleyeni 24 saat boyunca 72 kez yoklamak bütün klip turlarını yerdi: 20 dk → 1 s → 3 s.
const renderAra = (gecen) => (gecen < SAAT ? 20 * DK : gecen < 6 * SAAT ? SAAT : 3 * SAAT);
function klipSec(env, T, simdi) {
  // INDEXED BY + CROSS JOIN planı sabitler: vadesi gelmemiş binlerce hd_yok satırı her turda okunmasın.
  return q(env, 'SELECT k.clip_id,k.proje_id,k.kurasyon_id,k.durum,k.neden,k.sayfa,k.deneme,k.hd_ilk,k.pend_ilk,k.sure_ms,k.baslik,k.aciklama,k.hashtag,k.anahtar,k.metin,k.zaman,k.skor,' +
    'k.altyazi,k.filigran,k.oran,k.tur,k.olusturma,k.oncelik,k.poster,k.guncellendi,p.takim,p.bitis,p.kaynak_durum,p.kaynak_sinif,p.kanal_id,p.kanal_ad,p.video_id,p.video_baslik,p.baslik AS p_baslik' +
    ' FROM klip k INDEXED BY ix_klip_is CROSS JOIN proje p ON p.proje_id=k.proje_id WHERE k.' + KLIP_IS + ' AND k.sonraki<=?1 AND k.kira_bitis<=?1 AND p.takim IN (?2,?3)' +
    " AND p.kaynak_durum IN ('tamam','karantina') AND p.durum NOT IN ('engel','eski','dustu') ORDER BY k.oncelik DESC, " + ARKA + ', p.bitis ASC, k.sonraki ASC LIMIT 1',
  simdi, T[0] || -1, T[1] || -1).first();
}
function projeSec(env, T, simdi) {
  return q(env, 'SELECT * FROM proje WHERE ' + PROJE_IS + ' AND sonraki<=?1 AND takim IN (0,?2,?3) ORDER BY oncelik DESC, sonraki ASC LIMIT 1', simdi, T[0] || -1, T[1] || -1).first();
}
async function kiraBende(env, K, kira) {
  return !!(await q(env, "SELECT 1 AS v FROM klip WHERE clip_id=?1 AND kira=?2 AND durum='indiriliyor' AND kira_bitis>?3", K.clip_id, kira, Date.now()).first());
}
// Sonuç yalnız kira hâlâ bizdeyse yazılır (ENGEL/çöp/devralma kirayı düşürür).
function klipSon(env, K, kira, x) {
  return q(env, "UPDATE klip SET durum=?3, neden=?4, sonraki=?5, deneme=?6, hd_ilk=?7, pend_ilk=?8, kira='', kira_bitis=0 WHERE clip_id=?1 AND kira=?2 AND durum='indiriliyor'",
    K.clip_id, kira, x.durum, temiz(x.neden || '', 120), x.sonraki, x.deneme == null ? K.deneme + 1 : x.deneme, x.hdIlk == null ? K.hd_ilk : x.hdIlk, x.pendIlk == null ? K.pend_ilk : x.pendIlk).run();
}
// Klip nesnesini bul: ÖNCE tek klip ucu (HD linki resmî CLI'de oradan gelir), boşsa/düşerse belgeli sayfa.
// tekYok: tek uç bu klibi KESİN vermiyor (404/biçim) → sayfanın boşluğu kesindir. Geçici hata (5xx/403/…) kesin değildir.
async function klipCoz(env, A, K) {
  const uygun = (c) => { const k = duzNesne(c) ? klipKimlik(c, K.proje_id) : null; return k && k.id === K.clip_id ? c : null; };
  let tek = null, tekHata = '';
  try {
    const j = await opusIstek(env, K.takim, 'exportable-clips/' + K.clip_id);
    const l = listeCikar(j);
    tek = uygun(tekil(j)) || (l && l.dizi.map(uygun).find(Boolean)) || null;
    if (!tek) tekHata = 'opus_bicim';
  } catch (e) {
    if (!(e instanceof Hata) || ['opus_401', 'opus_429', 'opus_kota', 'opus_ag'].indexOf(e.kod) >= 0) throw e;
    tekHata = e.kod;
  }
  const tekYok = ['opus_404', 'opus_bicim', 'opus_buyuk'].indexOf(tekHata) >= 0, gecici = tekHata !== '' && !tekYok;
  if (tek && (bekliyorMu(tek) || hdLink(tek).hd)) return { c: tek, sayfa: null };
  const sira = [K.sayfa, 1, 2, 3].filter((x, i, d) => d.indexOf(x) === i).slice(0, 3);
  let bos = Infinity;
  for (const no of sira) {
    if (no >= bos) continue;
    const s = listeCikar(await opusIstek(env, K.takim, 'exportable-clips?q=findByProjectId&projectId=' + K.proje_id + '&pageNum=' + no + '&pageSize=' + KLIP_BOY));
    if (!s) throw new Hata('opus_bicim', 502);
    const c = s.dizi.map(uygun).find(Boolean);
    if (c && gecici && !hdLink(c).hd && !bekliyorMu(c)) throw new Hata('tek_uc', 502, tekHata);   // HD yalnız tek uçta olabilir: hd_yok YAZMA, 10 dk sonra yeniden
    if (c) return { c: hdLink(c).hd || bekliyorMu(c) || !tek ? c : tek, sayfa: s.dizi, tekYok };
    if (!s.dizi.length) bos = no;                    // bu ve sonraki sayfalar boş; öncekiler yine denenir
  }
  if (tek) return { c: tek, sayfa: null };
  throw new Hata(gecici ? 'tek_uc' : 'klip_yok', gecici ? 502 : 404, gecici ? tekHata : '');
}
async function isKlip(env, A, K, simdi) {
  const kira = crypto.randomUUID();
  const r = await q(env, "UPDATE klip SET durum='indiriliyor', kira=?2, kira_bitis=?3, deneme=deneme+1, sonraki=?4 WHERE clip_id=?1 AND " + KLIP_IS + ' AND kira_bitis<=?5',
    K.clip_id, kira, simdi + KIRA_MS, simdi + Math.max(KIRA_MS, geri(K.deneme)), simdi).run();
  if (degisen(r) !== 1) return { is: 'mesgul', ayrinti: 'klip' };
  const R = (sonuc, ek) => Object.assign({ is: 'klip', ref: K.clip_id, sonuc }, ek || {});
  const son = async (x, ek) => R(degisen(await klipSon(env, K, kira, x)) === 1 ? x.durum : 'devredildi', Object.assign({ neden: x.neden || '' }, ek || {}));
  try {
    return await klipIsle(env, A, K, kira, simdi, R, son);
  } catch (e) {
    if (!(e instanceof Hata)) {
      try { await klipSon(env, K, kira, { durum: 'hata', neden: 'beklenmeyen', sonraki: simdi + geri(K.deneme) }); } catch (e2) { /* peşin yazım korur */ }
      throw e;
    }
    const dur = /^opus_/.test(e.kod) ? await takimHata(env, A, K.takim, e, K.bitis > 0 && K.bitis < simdi ? 'gecmis' : 'klip', K.proje_id) : 0;
    if (dur) return son({ durum: 'bekliyor', neden: e.kod, sonraki: dur, deneme: K.deneme });
    if (e.kod === 'cozunurluk') return son({ durum: 'hd_yok', neden: 'dusuk_cozunurluk ' + e.message, sonraki: hdSonraki(K.hd_ilk || simdi, K.bitis, simdi), deneme: 0, hdIlk: K.hd_ilk || simdi });
    const neden = e.kod === 'host' ? 'host:' + (e.ek && e.ek.host) : e.kod + (e.message && e.message !== e.kod ? ': ' + e.message : '');
    if (K.neden !== temiz(neden, 120)) await olayYaz(env, e.kod === 'butunluk' ? 'alarm' : 'hata', 'klip', K.clip_id, neden);
    return son({ durum: 'hata', neden, sonraki: simdi + (e.kod === 'host' ? GUN : e.kod === 'butunluk' ? geriB(K.deneme) : geri(K.deneme)) });
  }
}
async function klipIsle(env, A, K, kira, simdi, R, son) {
  if (sinifBul(A.kaynak, K.kanal_id, gunTR(simdi)) === 'ENGEL') { await engelUygula(env, [K.kanal_id], simdi); return R('engel'); }
  const kok = 'ham/' + K.proje_id + '/' + K.kurasyon_id, key = kok + '.mp4';
  // Sahiplenme: önceki tur put'tan sonra öldüyse dosya BÜTÜN kapılardan (CL customMetadata'dan) yeniden geçer.
  let nesne = await env.HAM.head(key), den = null;
  if (nesne) {
    den = await kapilar(env, key, nesne.size, Number((nesne.customMetadata || {}).cl || 0), K.sure_ms);
    if (!den.ok) {
      if (!await kiraBende(env, K, kira)) return R('devredildi');
      await env.HAM.delete(key); nesne = null; den = null;
    }
  }
  let c, pend = K.pend_ilk, bayat = 0;
  try {
    const b = await klipCoz(env, A, K);
    c = b.c;
    await takimBasari(env, A, K.takim);
    // pending ÖNCE okunur: yeniden render sürerken eldeki link bayattır.
    if (!den && bekliyorMu(c)) {
      pend = K.pend_ilk || simdi;
      if (simdi - pend < GUN) return son({ durum: 'bekliyor', neden: 'render', sonraki: Math.min(simdi + renderAra(simdi - pend), pend + GUN), deneme: 0, pendIlk: pend });
      bayat = 1;                                    // 24 saati aştı: eldeki linki al, "güncellenmiş olabilir" işaretle
    }
    if (!den && !hdLink(c).hd) {
      const ilk = K.hd_ilk || simdi, sonraki = hdSonraki(ilk, K.bitis, simdi);
      const kardes = (b.sayfa || []).map((x) => klipOku(x, K.proje_id)).filter((x) => x && x.clip_id !== K.clip_id).map((x) => ({ clip_id: x.clip_id, hd: x.hd }));
      if (kardes.length) {
        const j = JSON.stringify(kardes), deyim = [q(env, HD_DOLU, j, simdi)];
        // Listenin boşluğu ancak liste HD TAŞIYORSA (sayfada dolu klip var) ya da tek uç bu klibi vermiyorsa kanıttır; aksi
        // hâlde HD yalnız tek uçtadır ve kardeşler hazır olabilir. Yalnız hiç bakılmamış ('bekliyor') kardeş çevrilir ve
        // KENDİ 24 saatini alır: hep önce gelen hazır olmayan bir klip ötekilerin vadesini itemesin.
        if (b.tekYok || kardes.some((x) => x.hd === 1)) deyim.push(q(env, "UPDATE klip SET durum='hd_yok', neden='', hd_ilk=?2, sonraki=?3 WHERE durum='bekliyor' AND hd_ilk=0 AND pend_ilk=0 AND oncelik=0" +
          " AND clip_id IN (SELECT json_extract(value,'$.clip_id') FROM json_each(?1) WHERE json_extract(value,'$.hd')=0)", j, simdi, hdSonraki(simdi, K.bitis, simdi)));
        await env.DB.batch(deyim);
      }
      return son({ durum: 'hd_yok', neden: hdLink(c).onizleme ? 'onizleme' : '', sonraki, deneme: 0, hdIlk: ilk });
    }
  } catch (e) {
    if (!den || !(e instanceof Hata) || ['opus_401', 'opus_429', 'opus_kota'].indexOf(e.kod) >= 0) throw e;
    c = {};                                          // dosya zaten geçerli; üst veri D1'den
  }
  if (!den) {
    const cl = await videoIndir(env, A, hdLink(c).hd, key, AbortSignal.timeout(INDIRME_MS));
    nesne = await env.HAM.head(key);
    den = nesne ? await kapilar(env, key, nesne.size, cl, K.sure_ms) : { ok: false, kod: 'butunluk', neden: 'nesne yok' };
    if (!den.ok) {
      if (!await kiraBende(env, K, kira)) return R('devredildi');      // yeni turun dosyasını silme
      await env.HAM.delete(key);
      throw new Hata(den.kod, 502, den.neden);
    }
  }
  if (!await kiraBende(env, K, kira)) return R('devredildi');
  const poster = K.poster || await posterAl(env, A, c, kok + '.jpg');
  const tam = temiz(c.text, 200000);
  await env.HAM.put(kok + '.json', JSON.stringify({
    surum: SURUM, clipId: K.clip_id, projeId: K.proje_id, baslik: K.baslik, aciklama: temiz(c.description || K.aciklama, 5000), hashtag: yaziya(c.hashtags || K.hashtag, 1000),
    anahtar: K.anahtar, tur: K.tur, metin: tam || K.metin, metinTam: !!tam, zaman: jsonOku(c.timeRanges ? zamanOku(c.timeRanges) : K.zaman, []), skor: K.skor, sureMs: K.sure_ms,
    altyazi: K.altyazi, filigran: K.filigran, oran: K.oran, olusturma: K.olusturma, videoId: K.video_id, videoBaslik: K.video_baslik, kanalId: K.kanal_id, kanalAd: K.kanal_ad,
    projeBaslik: K.p_baslik, boyut: nesne.size, gen: den.gen, yuk: den.yuk, dosyaMs: den.ms, moovBasta: den.moovBasta, arsiv: simdi,
  }), { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
  const y = await q(env, "UPDATE klip SET durum='hazir', neden='', kira='', kira_bitis=0, sonraki=0, deneme=0, oncelik=0, boyut=?3, etag=?4, moov_basta=?5, fragmanli=?6, gen=?7, yuk=?8, dosya_ms=?9," +
    " sure_farki=?10, poster=?11, yan=1, arsiv_ts=?12, pend_ilk=?13, guncellendi=MAX(guncellendi,?14) WHERE clip_id=?1 AND kira=?2 AND durum='indiriliyor' AND kira_bitis>?15",
  K.clip_id, kira, nesne.size, String(nesne.etag || ''), den.moovBasta, den.fragmanli, den.gen || null, den.yuk || null, den.ms || null, den.sureFarki, poster ? 1 : 0, simdi, pend, bayat, Date.now()).run();
  return degisen(y) === 1 ? R('hazir', { boyut: nesne.size, moovBasta: den.moovBasta, gen: den.gen, yuk: den.yuk }) : R('devredildi');
}

async function isTemizlik(env, A, T, simdi) {
  if (!await ayarKapis(env, 'temizlik_sonraki', A.ham.temizlik_sonraki == null ? null : A.ham.temizlik_sonraki, String(simdi + SAAT), simdi)) return { is: 'mesgul', ayrinti: 'temizlik' };
  const rap = { is: 'temizlik', kacti: 0, uzayan: 0, silinen: 0, engel: 0 };
  // a) tarih aralıklı ENGEL satırları (başlayan / biten)
  if (A.kaynak) {
    const e = await engelUygula(env, engelListesi(A.kaynak, gunTR(simdi)), simdi);
    const k = Object.values(A.kaynak.m).some((s) => s.some((r) => r.s === 'ENGEL')) ? await engelKaldir(env, A.kaynak, simdi) : { klip: 0 };
    rap.engel = e.klip; rap.geri = k.klip;
  }
  if (!klipKapali(env, A)) await ipucuCoz(env, A, simdi);
  // b) bitişi geçmiş projeler: kacti yazmadan ÖNCE proje bir kez yeniden okunur (auto-save süreyi uzatmış olabilir).
  // Anahtarı kaldırılmış takımda okuma yapılamaz: bitişle birlikte kacti + alarm. 'durdur'da OpusClip'e istek yok.
  const an = anahtarliTakim(env);
  const dolan = A.durdur ? {} : await q(env, "SELECT * FROM proje WHERE bitis>0 AND bitis<?1 AND durum NOT IN ('dustu','engel','eski') AND (takim IN (?2,?3) OR takim NOT IN (0,?4,?5)) AND EXISTS (SELECT 1 FROM klip WHERE klip.proje_id=proje.proje_id AND klip." +
    KLIP_IS + ' AND klip.kira_bitis<=?1) ORDER BY son_tarama ASC LIMIT 3', simdi, T[0] || -1, T[1] || -1, an[0] || -1, an[1] || -1).all();
  for (const P of dolan.results || []) {
    if (an.indexOf(P.takim) < 0) { rap.kacti += (await projeDustu(env, P, simdi, 'anahtar_yok')).kacti; continue; }
    let D = null;
    try { D = tekilProje(await opusIstek(env, P.takim, 'clip-projects/' + P.proje_id), P.proje_id); }
    catch (e) {
      if (!(e instanceof Hata)) throw e;
      if (await takimHata(env, A, P.takim, e, 'gecmis', P.proje_id)) break;
      const k = await projeKanit(env, P, simdi, e.kod);
      if (k) rap.kacti += k.kacti || 0;
      else await yaz(q(env, 'UPDATE proje SET son_tarama=?2 WHERE proje_id=?1', P.proje_id, simdi));
      continue;
    }
    if (D.silindi) rap.kacti += (await projeDustu(env, P, simdi, 'sure_doldu')).kacti;
    else { await yaz(q(env, "UPDATE proje SET bitis=?2, son_tarama=?3, durum='yeni', sonraki=?3, yok_say=0, yok_ts=0 WHERE proje_id=?1 AND durum<>'engel'", P.proje_id, Math.max(D.bitis, simdi + 3 * GUN), simdi)); rap.uzayan++; }
  }
  // b2) düşmüş projede açık kalan klip (proje düşerken iniyordu, sonra başarısız oldu) hiçbir iş tarafından seçilmez
  const olu = degisen(await q(env, "UPDATE klip SET durum='kacti', neden='proje_dustu', kacti_ts=?1, kira='', kira_bitis=0 WHERE " + KLIP_IS + " AND kira_bitis<=?1 AND proje_id IN (SELECT proje_id FROM proje WHERE durum='dustu')", simdi).run());
  if (olu) { rap.kacti += olu; await olayYaz(env, 'alarm', 'kacti', '', olu + ' klip dusmus projede acik kalmisti'); }
  // c) çöp: önce koşullu 'siliniyor' (geri alma yarışı), sonra R2, sonra 'silindi'
  const sk = 'sil:' + gunTR(simdi), say = await q(env, 'SELECT v FROM ayar WHERE k=?1', sk).first();
  const kalan = Math.min(SIL_TUR, SIL_GUNLUK - Number((say && say.v) || 0));
  if (kalan > 0) {
    await q(env, "UPDATE klip SET durum='siliniyor' WHERE durum='cop' AND clip_id IN (SELECT clip_id FROM klip WHERE durum='cop' AND cop_bitis>0 AND cop_bitis<?1 ORDER BY cop_bitis LIMIT ?2)", simdi, kalan).run();
    const sil = ((await q(env, "SELECT clip_id, proje_id, kurasyon_id FROM klip WHERE durum='siliniyor' LIMIT ?1", kalan).all()).results) || [];
    if (sil.length) {
      const ank = [];
      for (const s of sil) for (const uz of ['.mp4', '.jpg', '.json']) ank.push('ham/' + s.proje_id + '/' + s.kurasyon_id + uz);
      await env.HAM.delete(ank);
      await env.DB.batch([
        q(env, "UPDATE klip SET durum='silindi', boyut=0, poster=0, yan=0, etag='' WHERE durum='siliniyor' AND clip_id IN (SELECT value FROM json_each(?1))", JSON.stringify(sil.map((s) => s.clip_id))),
        ayarDeyim(env, sk, Number((say && say.v) || 0) + sil.length, simdi),
        olayDeyim(env, 'bilgi', 'silme', '', sil.length + ' klip copten kalici silindi'),
      ]);
      rap.silinen = sil.length;
    }
  }
  // d) budama
  await env.DB.batch([
    q(env, 'DELETE FROM olay WHERE id <= (SELECT COALESCE(MAX(id),0)-2000 FROM olay)'),
    q(env, "DELETE FROM ayar WHERE substr(k,1,4) IN ('tur:','sil:') AND ts<?1", simdi - 35 * GUN),
  ]);
  return rap;
}

// Sıra: vadesi gelen temizlik → öncelikli klip → proje listesi → proje/klip dönüşümlü. Tur başına TEK iş.
async function birTur(env, kim, sec) {
  sec = sec || {};
  const simdi = Date.now();
  let A = await ayarOku(env);
  if (A.sema < GOC.length) { await gocUygula(env); A = await ayarOku(env); }
  if (kim === 'cron') {
    const tk = 'tur:' + gunTR(simdi);
    await env.DB.batch([ayarDeyim(env, 'cron_son', simdi, simdi),
      q(env, "INSERT INTO ayar (k,v,ts) VALUES (?1,'1',?2) ON CONFLICT(k) DO UPDATE SET v=CAST(CAST(ayar.v AS INTEGER)+1 AS TEXT), ts=excluded.ts", tk, simdi)]);
  }
  const T = kullanilabilir(env, A, simdi);
  const basla = (is) => (A.sonIs === is ? null : ayarYaz(env, 'son_is', is, simdi));      // peşin: iş patlasa da dönüşüm sürer
  if (A.temizlik <= simdi && !sec.zorla) { await basla('temizlik'); return isTemizlik(env, A, T, simdi); }
  // Temizlikten SONRA: 'durdur' arşivlemeyi durdurur, ENGEL uygulamasını ve kalıcı silmeyi durdurmaz.
  if (A.durdur) return { is: 'bos', ayrinti: 'durduruldu' };
  if (!T.length) return { is: 'bos', ayrinti: anahtarliTakim(env).length ? 'takimlar_durdu' : 'opus_anahtari_yok' };
  const K = sec.klipYok || klipKapali(env, A) ? null : await klipSec(env, T, simdi);
  // Öncelikli klip art arda koşmaz: araya vadesi gelen liste/proje girer (öncelikli render bekleyenler ötekileri aç bırakmasın).
  if (K && K.oncelik > 0 && A.sonIs !== 'klip') { await basla('klip'); return isKlip(env, A, K, simdi); }
  const vade = T.map((n) => ({ n, t: Number(jsonOku(A.ham['t' + n + '.liste'], {}).sonraki || 0) })).sort((a, b) => a.t - b.t)[0];
  if (vade.t <= simdi || sec.zorla) { await basla('liste'); return isListe(env, A, vade.n, simdi); }
  const P = await projeSec(env, T, simdi);
  const klipte = K && (A.sonIs === 'proje' || !P);
  if (klipte) { await basla('klip'); return isKlip(env, A, K, simdi); }
  if (P) { await basla('proje'); return isProje(env, A, P, T, simdi); }
  return { is: 'bos', ayrinti: sec.klipYok ? 'indirme_cronda' : klipKapali(env, A) };
}

// ── UÇLAR ────────────────────────────────────────────────────────────
async function saglik(env) {
  const simdi = Date.now();
  if (env.DB && simdi - ONB.cronT > 60000) {       // 60 sn bellekte: herkese açık uç D1 kotasını yemesin
    ONB.cronT = simdi;
    try { const r = await q(env, "SELECT v FROM ayar WHERE k='cron_son'").first(); ONB.cron = r ? Number(r.v) : null; } catch (e) { ONB.cron = null; }
  }
  const b = { r2: !!env.HAM, d1: !!env.DB, hamKey: String(env.HAM_KEY || '').length >= 32, opus1: !!env.OPUS_API_1, opus2: !!env.OPUS_API_2, ytKey: !!env.YT_KEY };
  return Object.assign({ ham: true, ok: b.r2 && b.d1 && b.hamKey && b.opus1 && b.ytKey, surum: SURUM }, b, { sonCron: ONB.cron });
}

async function durum(env, c) {
  const s = c.simdi, b = await env.DB.batch([
    q(env, "SELECT k,v FROM ayar WHERE substr(k,1,4)<>'sil:'"),
    q(env, 'SELECT durum, COUNT(*) AS adet, SUM(boyut) AS bayt FROM klip GROUP BY durum'),
    q(env, 'SELECT k.clip_id,k.proje_id,k.baslik,k.durum,k.neden,k.sonraki,p.bitis FROM klip k CROSS JOIN proje p ON p.proje_id=k.proje_id WHERE k.' + KLIP_IS + ' AND p.bitis>0 AND p.bitis<?1 ORDER BY p.bitis LIMIT 10', s + 7 * GUN),
    q(env, 'SELECT COUNT(*) AS n FROM klip k CROSS JOIN proje p ON p.proje_id=k.proje_id WHERE k.' + KLIP_IS + ' AND p.bitis>0 AND p.bitis<?1', s + 7 * GUN),
    q(env, 'SELECT SUM(kaynak_durum=\'bekliyor\' AND ' + PROJE_IS + ") AS bekleyen, SUM(kaynak_hata_ts>0 AND kaynak_hata_ts<?1 AND kaynak_durum='bekliyor') AS gec, SUM(durum='engel') AS engel," +
      " SUM(durum='eski') AS eski, SUM(olusturma=0) AS tarihsiz, SUM(durum='uretim_hata') AS uretim, SUM(durum='dustu') AS dustu, COUNT(*) AS toplam," +
      " SUM(durum='dustu' AND takim>0 AND NOT EXISTS (SELECT 1 FROM klip k WHERE k.proje_id=proje.proje_id)) AS taranmadan FROM proje", s - GUN),
    q(env, "SELECT COUNT(*) AS proje, SUM(api_klip>(SELECT COUNT(*) FROM klip k WHERE k.proje_id=proje.proje_id)) AS eksik FROM proje WHERE durum IN ('tarandi','tamam')"),
    q(env, "SELECT SUM(durum='indiriliyor' AND kira_bitis<?1) AS yarida, SUM(durum='kacti' AND kacti_ts>?2) AS kacti30, SUM(durum='hazir' AND arsiv_ts>?2) AS son30, SUM(CASE WHEN durum='hazir' AND arsiv_ts>?2 THEN boyut ELSE 0 END) AS son30Bayt," +
      " SUM(durum='hazir' AND kulup_onay=0) AS onaysiz, SUM(durum='hazir' AND sure_farki=1) AS sureFarki, SUM(durum='hazir' AND moov_basta=0) AS moovSonda FROM klip", s, s - 30 * GUN),
    q(env, "SELECT COUNT(*) AS n FROM klip k CROSS JOIN proje p ON p.proje_id=k.proje_id WHERE k.durum='hazir' AND k.kaynak_onay=0 AND p.kaynak_durum='karantina'"),
    q(env, "SELECT DISTINCT neden FROM klip WHERE durum='hata' AND substr(neden,1,5)='host:' LIMIT 5"),
    q(env, 'SELECT * FROM hesap ORDER BY profil, platform'),
    q(env, 'SELECT ts,seviye,tur,ref,mesaj FROM olay ORDER BY id DESC LIMIT 20'),
    q(env, 'SELECT takim, son_hata AS kod, COUNT(*) AS adet, SUM(hata_ilk<?1) AS gec FROM proje WHERE hata_ilk>0 AND takim>0 AND ' + PROJE_IS + ' GROUP BY takim, son_hata ORDER BY 3 DESC, 1, 2 LIMIT 20', s - GUN),
    q(env, 'SELECT p.takim, COUNT(*) AS n FROM klip k CROSS JOIN proje p ON p.proje_id=k.proje_id WHERE k.' + KLIP_IS + " AND p.takim>0 AND p.durum NOT IN ('engel','eski','dustu') GROUP BY p.takim"),
  ]);
  const r = b.map((x) => x.results || []), h = {}, tur = {};
  for (const x of r[0]) if (x.k.indexOf('tur:') === 0) tur[x.k.slice(4)] = Number(x.v); else h[x.k] = x.v;
  const A = { ham: h, kaynak: jsonOku(h.kaynak_liste, null) };
  const say = {};
  for (const x of r[1]) say[x.durum] = { adet: x.adet, bayt: x.bayt || 0 };
  const engeller = [], kapali = klipKapali(env, A);
  if (kapali === 'yt_key_yok') engeller.push({ kod: kapali, mesaj: 'YT_KEY tanimli degil: kaynak denetlenemedigi icin klip indirilmiyor' });
  if (kapali === 'kaynak_listesi_yok') engeller.push({ kod: kapali, mesaj: 'Kaynak (ENGEL) listesi panelden gelmedi: klip indirilmiyor' });
  if (!anahtarliTakim(env).length) engeller.push({ kod: 'opus_anahtari_yok', mesaj: 'OPUS_API_1 tanimli degil' });
  if (h.durdur === '1') engeller.push({ kod: 'durduruldu', mesaj: 'Arsivleme elle durduruldu' });
  for (const x of r[12]) if (anahtarliTakim(env).indexOf(x.takim) < 0) engeller.push({ kod: 'takim_anahtarsiz', takim: x.takim, mesaj: x.takim + '. takimin anahtari yok: ' + x.n + ' klip bekliyor' });
  const oku = r[11], okuTakim = (no) => oku.filter((x) => x.takim === no);
  const p = r[4][0] || {}, k = r[6][0] || {}, n = (x) => x || 0;
  return {
    ayar: { futbolBaslangic: Number(h.futbol_baslangic) || FUTBOL_BASLANGIC, durdur: h.durdur === '1', izinliHost: jsonOku(h.izinli_host, []), sema: Number(h.sema || 0) },
    cron: { son: Number(h.cron_son || 0), sonIs: h.son_is || '', yarida: n(k.yarida), tur: Object.fromEntries(Object.entries(tur).sort().slice(-8)) }, engeller,
    takim: [1, 2].map((no) => { const l = jsonOku(h['t' + no + '.liste'], {}), d = jsonOku(h['t' + no + '.dur'], null) || {}; return { no, anahtar: !!env['OPUS_API_' + no], sonBasari: Number(h['t' + no + '.son'] || 0), kod: d.kod || l.hata || '', durBitis: d.bitis > s ? d.bitis : 0, reset: d.reset || 0, tavan: l.tavan || 0,
      listeKod: l.hata || '', taranamayan: okuTakim(no).reduce((t, x) => t + x.adet, 0), taranamayanKod: (okuTakim(no)[0] || {}).kod || '' }; }),
    say, dusecek: r[2], dusecekAdet: n((r[3][0] || {}).n), kacti: n((say.kacti || {}).adet), kacti30: n(k.kacti30),
    kaynakBekleyen: n(p.bekleyen), kaynakGec: n(p.gec), engelProje: n(p.engel), eskiProje: n(p.eski), tarihsizProje: n(p.tarihsiz), uretimHata: n(p.uretim), dustuProje: n(p.dustu), projeToplam: n(p.toplam), taranmadanDustu: n(p.taranmadan),
    taranamayan: { adet: oku.reduce((t, x) => t + x.adet, 0), gec: oku.reduce((t, x) => t + x.gec, 0), kodlar: oku.map((x) => ({ takim: x.takim, kod: x.kod, adet: x.adet })) },
    mutabakat: { proje: n((r[5][0] || {}).proje), eksik: n((r[5][0] || {}).eksik) }, karantina: n((r[7][0] || {}).n), onaysiz: n(k.onaysiz), sureFarki: n(k.sureFarki), moovSonda: n(k.moovSonda),
    son30: { adet: n(k.son30), bayt: n(k.son30Bayt) }, hostRed: r[8].map((x) => x.neden.slice(5)),
    kaynakListe: A.kaynak ? { surum: A.kaynak.surum, ts: A.kaynak.ts, adet: Object.keys(A.kaynak.m || {}).length } : null, hesap: r[9].map(hesapCikti), olay: r[10],
  };
}
async function durumYaz(env, c) {
  const g = c.g, d = [], s = c.simdi;
  if (g.durdur !== undefined) d.push(ayarDeyim(env, 'durdur', g.durdur ? '1' : '', s));
  if (g.takimAc !== undefined) {
    if (g.takimAc !== 1 && g.takimAc !== 2) throw new Hata('parametre', 400, 'takimAc 1 ya da 2');
    d.push(q(env, 'DELETE FROM ayar WHERE k IN (?1,?2,?3)', 't' + g.takimAc + '.dur', 't' + g.takimAc + '.u403', 't' + g.takimAc + '.liste'));
  }
  if (g.futbolBaslangic !== undefined) {
    const t = tarih(g.futbolBaslangic);
    if (!t || t < Date.UTC(2026, 0, 1) || t > s + 366 * GUN) throw new Hata('parametre', 400, 'futbolBaslangic gecersiz');
    // Elenen projeler yeniden değerlendirilir; listeler baştan okunur.
    d.push(ayarDeyim(env, 'futbol_baslangic', t, s), q(env, "UPDATE proje SET durum='yeni', sonraki=?1, deneme=0 WHERE durum='eski' AND (olusturma=0 OR olusturma>=?2)", s, t),
      q(env, "DELETE FROM ayar WHERE k IN ('t1.liste','t2.liste')"));
  }
  if (g.izinliHostEkle !== undefined || g.izinliHostSil !== undefined) {
    let l = (await ayarOku(env)).izinli;
    if (g.izinliHostEkle !== undefined) {
      const h = String(g.izinliHostEkle).toLowerCase();
      if (!/^(?=.{4,100}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) || hostYasak(h)) throw new Hata('parametre', 400, 'host gecersiz');
      // Serbest değer yok: yalnız OpusClip'in gerçekten verdiği (klipte reddedilmiş) host eklenebilir.
      if (!await q(env, "SELECT 1 AS v FROM klip WHERE durum='hata' AND neden=?1", 'host:' + h).first()) throw new Hata('parametre', 400, 'bu host hicbir klipte gorulmedi');
      if (l.indexOf(h) < 0) l = l.concat([h]).slice(-10);
      d.push(q(env, "UPDATE klip SET sonraki=?1 WHERE durum='hata' AND neden=?2", s, 'host:' + h));
    }
    if (g.izinliHostSil !== undefined) l = l.filter((x) => x !== String(g.izinliHostSil).toLowerCase());
    d.push(ayarDeyim(env, 'izinli_host', JSON.stringify(l), s));
  }
  if (!d.length) throw new Hata('parametre', 400, 'degisecek ayar yok');
  await env.DB.batch(d);
  const A = await ayarOku(env);
  return { ayar: { futbolBaslangic: A.baslangic, durdur: A.durdur, izinliHost: A.izinli, sema: A.sema } };
}

function kimlikler(dizi, azami) {
  if (!Array.isArray(dizi) || !dizi.length) throw new Hata('parametre', 400, 'clipIdler bos');
  if (dizi.length > azami) throw new Hata('cok_fazla', 400, 'en cok ' + azami);
  for (const x of dizi) if (typeof x !== 'string' || !parcala(x)) throw new Hata('kimlik', 400, 'klip kimligi gecersiz');
  return dizi.filter((x, i) => dizi.indexOf(x) === i);
}
const IN_JSON = '(SELECT value FROM json_each(?1))';

async function arsivle(env, c) {
  const idler = kimlikler(c.g.clipIdler, 50), s = c.simdi, j = JSON.stringify(idler);
  const pj = idler.map((x) => parcala(x).pid).filter((x, i, d) => d.indexOf(x) === i);
  const [k, p] = await env.DB.batch([
    q(env, 'SELECT clip_id, durum FROM klip WHERE clip_id IN ' + IN_JSON, j),
    q(env, 'SELECT proje_id, durum FROM proje WHERE proje_id IN ' + IN_JSON, JSON.stringify(pj)),
  ]);
  const kd = Object.fromEntries(k.results.map((x) => [x.clip_id, x.durum])), pd = Object.fromEntries(p.results.map((x) => [x.proje_id, x.durum]));
  const kuyruk = [], proje = [];
  const sonuc = idler.map((id) => {
    const pid = parcala(id).pid, d = kd[id], pr = pd[pid];
    if (pr === 'engel') return { clipId: id, durum: d || '', neden: 'engel' };
    if (pr === 'eski') return { clipId: id, durum: d || '', neden: 'futbol_oncesi' };
    if (d === 'cop' || d === 'siliniyor') return { clipId: id, durum: d, neden: 'copte' };
    if (d === 'hazir' || d === 'silindi' || d === 'indiriliyor') return { clipId: id, durum: d, neden: '' };
    if (d && d !== 'kacti' && pr !== 'dustu') { kuyruk.push(id); return { clipId: id, durum: 'kuyrukta', neden: '' }; }      // düşmüş projede klip seçilmez: önce proje
    proje.push(pid);                 // klip satırı kaynak denetiminden ÖNCE açılmaz; önce proje taranır
    return { clipId: id, durum: d || 'proje_kuyrukta', neden: d ? 'proje_yeniden_bakilacak' : 'klip_henuz_taranmadi' };
  });
  const d = [];
  if (kuyruk.length) d.push(q(env, "UPDATE klip SET oncelik=1, sonraki=?2 WHERE clip_id IN " + IN_JSON + " AND durum IN ('bekliyor','hd_yok','hata')", JSON.stringify(kuyruk), s));
  if (proje.length) d.push(q(env, "INSERT INTO proje (proje_id,takim,durum,oncelik,sonraki,ilk_gorulme,nereden) SELECT value,0,'yeni',1,?2,?2,'arsivle' FROM json_each(?1) WHERE true" +
    " ON CONFLICT(proje_id) DO UPDATE SET durum=CASE WHEN proje.durum='taraniyor' THEN 'taraniyor' ELSE 'yeni' END, oncelik=1, sonraki=excluded.sonraki, deneme=0 WHERE proje.durum NOT IN ('engel','eski')", JSON.stringify(proje), s));
  if (d.length) await env.DB.batch(d);
  return { sonuc };
}

const LISTE_K = 'k.clip_id AS clipId,k.proje_id AS projeId,k.durum,k.neden,k.oncelik,k.deneme,k.sonraki,k.baslik,k.hashtag,k.sure_ms,k.skor,k.bonus,k.altyazi,k.filigran,k.oran,k.olusturma,k.arsiv_ts,k.boyut,k.gen,k.yuk,' +
  'k.moov_basta,k.fragmanli,k.sure_farki,k.guncellendi,k.poster,k.karar,k.kulup_oneri,k.alt_oneri,k.kulup,k.alt_kulup,k.kulup_onay,k.kaynak_onay,k.kategori,k.notu,k.son_alma,k.son_amac,k.cop_bitis,k.cop_neden,' +
  "p.baslik AS projeBaslik,p.video_baslik AS videoBaslik,p.video_id AS videoId,ltrim(p.video_ipucu,'!') AS videoIpucu,p.kanal_id AS kanalId,p.kanal_ad AS kanalAd,p.kaynak_sinif AS kaynakSinif,p.kaynak_durum AS kaynakDurum,p.durum AS projeDurum,p.bitis AS projeBitis," +
  'p.takim,p.karar AS projeKarar,p.kategori AS projeKategori,p.kulup_oneri AS projeKulup';
// Link veren HER yol bunu sorar; x.canli = engelCanli sütunu (tarihle başlayan ENGEL).
const linkAcik = (x, uz) => x.durum === 'hazir' && !x.canli && x.pdurum !== 'engel' && x.kaynak_durum !== 'engel' && (uz === 'jpg' || x.kaynak_durum === 'tamam' || x.kaynak_onay === 1);
const PROJE_K = "proje_id,takim,baslik,video_baslik,kaynak_platform,video_id,ltrim(video_ipucu,'!') AS video_ipucu,kanal_id,kanal_ad,yt_kategori,kaynak_sinif,kaynak_durum,olusturma,bitis,asama,durum,oncelik,api_klip,karar,kategori,kulup_oneri,ilk_gorulme,son_tarama,son_hata,nereden";
const sonSaniye = (simdi, saat) => Math.floor((simdi + saat * SAAT) / 1000);

async function yayinlar(env, idler) {
  const j = JSON.stringify(idler);
  const [y, g] = await env.DB.batch([
    q(env, 'SELECT clip_id,platform,profil,kaynak,ts FROM yayin WHERE clip_id IN ' + IN_JSON + ' AND ' + YAYIN_AKTIF, j),
    q(env, 'SELECT clip_id,platform,profil,kaynak,ts FROM gecmis WHERE clip_id IN ' + IN_JSON + ' LIMIT 2000', j),
  ]);
  const grup = (d) => { const o = {}; for (const x of d) { (o[x.clip_id] = o[x.clip_id] || []).push({ platform: x.platform, profil: x.profil, kaynak: x.kaynak, ts: x.ts }); } return o; };
  return { y: grup(y.results || []), g: grup(g.results || []) };
}
// eksik= süzgeci ile say=1 sayımı AYNI parçayı kullanır: ayrışırlarsa matristeki sayı listeyi tutmaz. pl: '?' ya da sabit dize.
const eksikKos = (pl) => 'NOT EXISTS (SELECT 1 FROM yayin y WHERE y.clip_id=k.clip_id AND y.platform=' + pl + ' AND y.' + YAYIN_AKTIF + ')' +
  ' AND NOT EXISTS (SELECT 1 FROM gecmis g WHERE g.clip_id=k.clip_id AND g.platform=' + pl + ')';
// Onaylı klipte insanın kulübü, onaysızda öneri (kulup seçilmiş ama onaylanmamışsa da öneri).
const SAY_KULUP = 'CASE WHEN k.kulup_onay=1 THEN k.kulup ELSE k.kulup_oneri END';
// Koşul = linkAcik(x,'mp4'): linki alınamayan klip "bekliyor" sayılmaz. ENGEL proje başına BİR kez sorulur (MATERIALIZED):
// klip başına sorulsa kaynak listesi her klipte yeniden ayrıştırılırdı. ?1 = gün, ?2 = kulüp ('' = hepsi).
const SAY_SQL = "WITH acik AS MATERIALIZED (SELECT p.proje_id,p.kaynak_durum FROM proje p WHERE p.durum<>'engel' AND p.kaynak_durum<>'engel' AND NOT " + engelCanli('?1') + ')' +
  ' SELECT ' + SAY_KULUP + ' AS kulup,k.kulup_onay AS onayli,COUNT(*) AS adet,' + PLATFORMLAR.map((x) => 'SUM(' + eksikKos("'" + x + "'") + ') AS ' + x).join(',') +
  " FROM klip k CROSS JOIN acik ON acik.proje_id=k.proje_id WHERE k.durum='hazir' AND (acik.kaynak_durum='tamam' OR k.kaynak_onay=1) AND (?2='' OR " + SAY_KULUP + '=?2) GROUP BY 1,2 ORDER BY 1,2 DESC';
// GET /liste?say=1[&kulup=]: hazır kliplerin kulüp × platform eksik sayımı (tek okuma, yazma yok). kulup burada çıktıdaki kulüptür.
async function listeSay(env, c) {
  const sp = c.u.searchParams;
  // Uygulanmayan süzgeç sessizce yutulsa panel yanlış anlamda sayı gösterirdi.
  if (sp.get('say') !== '1' || [...sp.keys()].some((k) => k !== 'say' && k !== 'kulup')) throw new Hata('parametre', 400, 'say=1 yalniz kulup ile birlikte');
  const r = await q(env, SAY_SQL, gunTR(c.simdi), (sp.get('kulup') || '').slice(0, 120)).all();
  const toplam = { adet: 0, eksik: Object.fromEntries(PLATFORMLAR.map((x) => [x, 0])) };
  const say = (r.results || []).map((s) => {
    const eksik = {};
    for (const x of PLATFORMLAR) { eksik[x] = s[x]; toplam.eksik[x] += s[x]; }
    toplam.adet += s.adet;
    return { kulup: s.kulup, onayli: s.onayli, adet: s.adet, eksik };
  });
  return { say, toplam };
}
async function liste(env, c) {
  const sp = c.u.searchParams, al = (k) => (sp.get(k) || '').slice(0, 120);
  if (sp.has('say')) return listeSay(env, c);
  if (sp.get('id')) return tekKayit(env, c, sp.get('id'));
  const kos = [], p = [], ekle = (sql, ...v) => { kos.push(sql); p.push(...v); };
  const d = al('durum') || 'hazir';
  if (d === 'acik') ekle('k.' + KLIP_IS);
  else if (d !== 'hepsi') ekle('k.durum=?', d);
  if (al('kulup')) ekle('k.kulup=?', al('kulup'));
  if (al('onay')) ekle('k.kulup_onay=?', al('onay') === '1' ? 1 : 0);
  if (al('karar')) ekle('k.karar=?', al('karar'));
  if (al('takim')) ekle('p.takim=?', Number(al('takim')) || 0);
  if (al('proje')) ekle('k.proje_id=?', al('proje'));
  if (al('video')) ekle('p.video_id=?', al('video'));
  if (al('kaynak')) ekle('p.kaynak_durum=?', al('kaynak'));
  if (al('eksik')) {
    if (PLATFORMLAR.indexOf(al('eksik')) < 0) throw new Hata('parametre', 400, 'eksik: platform gecersiz');
    ekle(eksikKos('?'), al('eksik'), al('eksik'));
  }
  // instr: LIKE'ın 50 bayt sınırı ve ASCII-yalnız katlaması yok; %, _ ve tırnak sıradan karakter.
  for (const w of katla(al('ara')).split(/\s+/).filter(Boolean).slice(0, 5)) ekle('instr(k.arama,?)>0', w);
  if (sp.get('imlec')) {
    const m = /^(\d{1,15})~([A-Za-z0-9_.-]{1,170})$/.exec(sp.get('imlec'));
    if (!m) throw new Hata('parametre', 400, 'imlec gecersiz');
    ekle('(k.olusturma,k.clip_id)<(?,?)', Number(m[1]), m[2]);
  }
  const adet = enAz(Number(sp.get('adet')) || 24, 1, 50);
  const r = await q(env, 'SELECT ' + LISTE_K + ' FROM klip k CROSS JOIN proje p ON p.proje_id=k.proje_id' + (kos.length ? ' WHERE ' + kos.join(' AND ') : '') +
    ' ORDER BY k.olusturma DESC, k.clip_id DESC LIMIT ?', ...p, adet + 1).all();
  const tum = r.results || [], k = tum.slice(0, adet);
  if (k.length) {
    const y = await yayinlar(env, k.map((x) => x.clipId)), bitis = sonSaniye(c.simdi, 6);
    // Ana sorguda değil: sıralama gereken listede ifade BÜTÜN satırlar için hesaplanırdı.
    const en = new Set(((await q(env, 'SELECT p.proje_id FROM proje p WHERE p.proje_id IN ' + IN_JSON + ' AND ' + engelCanli('?2'), JSON.stringify(k.map((x) => x.projeId)), gunTR(c.simdi)).all()).results || []).map((x) => x.proje_id));
    for (const x of k) {
      x.yayin = y.y[x.clipId] || []; x.gecmis = y.g[x.clipId] || []; x.engelCanli = en.has(x.projeId) ? 1 : 0;
      const a = parcala(x.clipId);
      if (sp.get('poster') === '1' && x.poster && a && linkAcik({ durum: x.durum, pdurum: x.projeDurum, kaynak_durum: x.kaynakDurum, canli: x.engelCanli }, 'jpg')) x.posterUrl = c.u.origin + await imzaliYol(env, a.pid, a.cid, 'jpg', bitis, 'o');
    }
  }
  const son = k[k.length - 1], cikti = { klipler: k, imlec: tum.length > adet ? son.olusturma + '~' + son.clipId : null };
  // Proje süzgecinde (Galeri rozeti) projenin kendi durumu da: ENGEL ve futbol öncesi projede klip satırı hiç açılmaz,
  // panel yoksa "arşivde yok — Ham Arşivle ile eklenebilir" derdi. Yalnız ilk sayfada (tek satır, birincil anahtar).
  if (al('proje') && !sp.get('imlec')) cikti.proje = (await q(env, 'SELECT p.durum, p.kaynak_durum AS kaynakDurum, ' + engelCanli('?2') + ' AS engelCanli FROM proje p WHERE p.proje_id=?1', al('proje'), gunTR(c.simdi)).first()) || null;
  return cikti;
}
async function tekKayit(env, c, id) {
  const a = parcala(id);
  if (!a) throw new Hata('kimlik', 400, 'klip kimligi gecersiz');
  const x = await q(env, 'SELECT k.*, p.durum AS pdurum, p.kaynak_durum, ' + engelCanli('?2') + ' AS canli FROM klip k JOIN proje p ON p.proje_id=k.proje_id WHERE k.clip_id=?1', id, gunTR(c.simdi)).first();
  if (!x) throw new Hata('yok', 404, 'klip yok');
  const acik = linkAcik(x, 'mp4'), poster = x.poster && linkAcik(x, 'jpg'), bitis = sonSaniye(c.simdi, 6);
  const [p, y] = [await q(env, 'SELECT ' + PROJE_K + ' FROM proje WHERE proje_id=?1', a.pid).first(), await yayinlar(env, [id])];
  const klip = Object.assign({}, x, { clipId: id, projeId: a.pid });
  for (const k of ['arama', 'kira', 'kira_bitis', 'pdurum', 'canli']) delete klip[k];
  if (x.yan) { try { const n = await env.HAM.get('ham/' + a.pid + '/' + a.cid + '.json'); if (n) klip.tamMetin = jsonOku(await n.text(), {}).metin || ''; } catch (e) { /* D1'deki kısaltılmış metin yeter */ } }
  return { klip, proje: p, yayin: y.y[id] || [], gecmis: y.g[id] || [], onizleme: acik ? c.u.origin + await imzaliYol(env, a.pid, a.cid, 'mp4', bitis, 'o') : null, posterUrl: poster ? c.u.origin + await imzaliYol(env, a.pid, a.cid, 'jpg', bitis, 'o') : null };
}

// Otomatik üst veri (panel turu). İnsan onayı alanları BU UÇTAN YAZILAMAZ.
async function ust(env, c) {
  const g = c.g, klip = g.klipler || [], prj = g.projeler || [], gec = g.gecmis || [];
  for (const d of [klip, prj, gec]) { if (!Array.isArray(d)) throw new Hata('parametre', 400, 'dizi bekleniyor'); if (d.length > (d === gec ? 200 : 100)) throw new Hata('cok_fazla', 400); }
  for (const o of [g].concat(klip, prj)) for (const a of ONAY_ALAN) if (duzNesne(o) && o[a] !== undefined) throw new Hata('parametre', 400, 'onay alani /ust ile yazilamaz: ' + a);
  const s = c.simdi, d = [], bk = [], bp = [];
  for (const k of klip) {
    if (!duzNesne(k) || !parcala(k.clipId)) throw new Hata('kimlik', 400, 'klip kimligi gecersiz');
    const ur = Array.isArray(k.uretim) ? JSON.stringify(k.uretim.slice(0, 20).map((u) => ({ profil: temiz(u && u.profil, 60), kategori: temiz(u && u.kategori, 30), ts: sayi(u && u.ts) }))) : null;
    const t = (x, n) => (x === undefined || x === null ? null : temiz(x, n));
    bk.push(k.clipId);
    d.push(q(env, 'UPDATE klip SET karar=COALESCE(?2,karar), kulup_oneri=COALESCE(?3,kulup_oneri), alt_oneri=COALESCE(?4,alt_oneri), sozluk=COALESCE(?5,sozluk), kategori=COALESCE(?6,kategori), uretim=COALESCE(?7,uretim), ust_ts=?8 WHERE clip_id=?1',
      k.clipId, t(k.karar, 20), t(k.kulup_oneri, 20), t(k.alt_oneri, 60), t(k.sozluk, 30), t(k.kategori, 30), ur, s));
  }
  for (const p of prj) {
    if (!duzNesne(p) || !PID_RE.test(String(p.projeId || ''))) throw new Hata('kimlik', 400, 'proje kimligi gecersiz');
    bp.push(p.projeId);
    // Liste ucu kapanırsa yedek keşif: URL-Takip proje-id. Kaynağı OpusClip belirler; videoId yalnız İPUCUDUR (ipucuSonuc).
    // İpucu değişirse (yanlış eşleme düzeltildi) karantinadaki kanal yeniden çözülür.
    const yeniIpucu = "excluded.video_ipucu<>'' AND excluded.video_ipucu<>ltrim(proje.video_ipucu,'!')", coz = ' WHEN ' + yeniIpucu + " AND proje.video_id='' AND proje.kaynak_durum='karantina' AND proje.durum<>'engel' THEN '' ELSE ";
    d.push(q(env, "INSERT INTO proje (proje_id,takim,sonraki,ilk_gorulme,nereden,video_ipucu,karar,kategori,kulup_oneri) VALUES (?1,0,?2,?2,'ust',?3,?4,?5,?6) ON CONFLICT(proje_id) DO UPDATE SET" +
      ' kanal_id=CASE' + coz + 'proje.kanal_id END, kanal_ad=CASE' + coz + 'proje.kanal_ad END, video_ipucu=CASE WHEN ' + yeniIpucu + ' THEN excluded.video_ipucu ELSE proje.video_ipucu END,' +
      " karar=CASE WHEN excluded.karar<>'' THEN excluded.karar ELSE proje.karar END," +
      " kategori=CASE WHEN excluded.kategori<>'' THEN excluded.kategori ELSE proje.kategori END, kulup_oneri=CASE WHEN excluded.kulup_oneri<>'' THEN excluded.kulup_oneri ELSE proje.kulup_oneri END",
    p.projeId, s, VIDEO_RE.test(String(p.videoId || '')) ? p.videoId : '', temiz(p.karar, 20), temiz(p.kategori, 30), temiz(p.kulup_oneri, 20)));
  }
  for (const h of gec) {
    if (!duzNesne(h) || !parcala(h.clipId) || PLATFORMLAR.indexOf(h.platform) < 0 || !temiz(h.profil, 60)) throw new Hata('parametre', 400, 'gecmis kaydi gecersiz');
    d.push(q(env, 'INSERT INTO gecmis (clip_id,profil,platform,ts,kaynak) SELECT ?1,?2,?3,?4,?5 WHERE NOT EXISTS (SELECT 1 FROM gecmis WHERE clip_id=?1 AND profil=?2 AND platform=?3 AND ts=?4 AND kaynak=?5)',
      h.clipId, temiz(h.profil, 60), h.platform, Math.round(sayi(h.ts)), temiz(h.kaynak, 30)));
  }
  if (!d.length) throw new Hata('parametre', 400, 'kayit yok');
  const r = await env.DB.batch(d);
  return { yazilan: r.reduce((t, x) => t + degisen(x), 0), bilinmeyen: bk.filter((id, i) => degisen(r[i]) === 0) };
}
// YALNIZ insan onayı. Verilmeyen alan değişmez.
async function onay(env, c) {
  const l = c.g.kayitlar;
  if (!Array.isArray(l) || !l.length) throw new Hata('parametre', 400, 'kayitlar bos');
  kimlikler(l.map((x) => (duzNesne(x) ? x.clipId : null)), 100);
  const d = l.map((x) => {
    for (const a of ['kulup', 'alt_kulup']) if (x[a] !== undefined && x[a] !== '' && KULUPLER.indexOf(x[a]) < 0) throw new Hata('parametre', 400, a + ' gecersiz');
    // onceki: panelin gördüğü kulüp kararı. Verilirse YALNIZ D1 hâlâ bu karardaysa yazılır: bayat listeden toplu/tekil onay,
    // başka tarayıcıda o arada verilmiş insan kararını sessizce ezmesin. Eşleşmeyen 'degismis' döner.
    const o = x.onceki === undefined ? null : x.onceki;
    if (o !== null && (!duzNesne(o) || [o.kulup, o.alt_kulup].some((v) => typeof v !== 'string' || (v !== '' && KULUPLER.indexOf(v) < 0)) || typeof o.kulup_onay !== 'boolean')) throw new Hata('parametre', 400, 'onceki gecersiz');
    const t = (v) => (v === undefined ? null : v), bv = (v) => (v === undefined ? null : v === true || v === 1 ? 1 : 0);
    return q(env, "UPDATE klip SET kulup=COALESCE(?2,kulup), alt_kulup=COALESCE(?3,alt_kulup), kulup_onay=CASE WHEN COALESCE(?2,kulup)='' THEN 0 ELSE COALESCE(?4,kulup_onay) END," +
      ' kaynak_onay=COALESCE(?5,kaynak_onay), notu=COALESCE(?6,notu), onay_ts=?7 WHERE clip_id=?1' + (o ? ' AND kulup=?8 AND alt_kulup=?9 AND kulup_onay=?10' : ''),
    x.clipId, t(x.kulup), t(x.alt_kulup), bv(x.kulup_onay), bv(x.kaynak_onay), x.notu === undefined ? null : temiz(x.notu, 500), c.simdi, ...(o ? [o.kulup, o.alt_kulup, o.kulup_onay ? 1 : 0] : []));
  });
  const r = await env.DB.batch(d);
  return { yazilan: r.reduce((t, x) => t + degisen(x), 0), bilinmeyen: l.filter((x, i) => degisen(r[i]) === 0).map((x) => x.clipId),
    degismis: l.filter((x, i) => x.onceki !== undefined && degisen(r[i]) === 0).map((x) => x.clipId) };
}

async function kaynak(env, c) {
  const g = c.g, gun = gunTR(c.simdi), kuru = g.kuru === true;
  if (!/^[\w.-]{1,40}$/.test(String(g.surum || '')) || !Array.isArray(g.liste)) throw new Hata('parametre', 400, 'surum ve liste gerekli');
  if (g.liste.length > 500) throw new Hata('cok_fazla', 400, 'en cok 500');
  const kaldir = g.engelKaldir === undefined ? [] : g.engelKaldir;
  if (!Array.isArray(kaldir) || kaldir.some((x) => !KANAL_RE.test(String(x)))) throw new Hata('parametre', 400, 'engelKaldir gecersiz');
  const m = {};
  for (const x of g.liste) {
    if (!duzNesne(x) || !KANAL_RE.test(String(x.cid || '')) || !Array.isArray(x.satirlar) || !x.satirlar.length || x.satirlar.length > 20) throw new Hata('parametre', 400, 'liste satiri gecersiz');
    m[x.cid] = x.satirlar.map((r) => {
      if (!duzNesne(r) || SINIFLAR.indexOf(r.sinif) < 0 || [r.baslangic, r.bitis].some((t) => t && !GUN_RE.test(String(t)))) throw new Hata('parametre', 400, 'sinif/tarih gecersiz');
      return { s: r.sinif, a: temiz(r.ad, 100), b: r.baslangic || '', e: r.bitis || '' };
    });
  }
  if (!Object.values(m).some((s) => s.some((r) => r.s === 'ENGEL'))) throw new Hata('supheli_liste', 409, 'listede hic ENGEL satiri yok');
  // Gelen liste TAM listedir (birleşim değil) — tek istisna: ENGEL yalnız engelKaldir ile kalkar. Aralığı DARALTMAK da
  // (bitişi öne çekmek, başlangıcı ertelemek) kaldırmaktır: kapsanmayan eski satır aynen korunur.
  const eski = (await ayarOku(env)).kaynak, korunan = [], daralanEngel = [];
  for (const cid of Object.keys((eski && eski.m) || {})) {
    if (kaldir.indexOf(cid) >= 0) continue;
    const yeniler = m[cid] || [], tut = [];
    const en = eski.m[cid].filter((r) => r.s === 'ENGEL' && (!r.e || r.e >= gun)).sort((x, y) => (x.b < y.b ? -1 : x.b > y.b ? 1 : (y.e || SON_GUN) < (x.e || SON_GUN) ? -1 : 1));
    for (const r of en) if (!engelKapsar(tut.concat(yeniler), r.b > gun ? r.b : gun, r.e || SON_GUN)) tut.push(r);
    if (!tut.length) continue;
    m[cid] = tut.concat(yeniler); korunan.push(cid);
    if (yeniler.some((r) => r.s === 'ENGEL')) daralanEngel.push(cid);
  }
  const yeni = { surum: String(g.surum), ts: c.simdi, m };
  const once = engelListesi(eski, gun), sonra = engelListesi(yeni, gun);
  const yeniEngel = sonra.filter((x) => once.indexOf(x) < 0), kalkanEngel = once.filter((x) => sonra.indexOf(x) < 0);
  const say = async (sql, dizi) => (await q(env, sql, JSON.stringify(dizi)).first()) || {};
  const alt = "(SELECT proje_id FROM proje WHERE kanal_id<>'' AND kanal_id IN " + IN_JSON;
  const et = await say("SELECT COALESCE(SUM(durum='hazir'),0) AS hazir, COALESCE(SUM(" + KLIP_IS + '),0) AS diger FROM klip WHERE proje_id IN ' + alt + " AND durum<>'engel')", sonra);
  const gr = await say("SELECT COUNT(*) AS n FROM klip WHERE cop_neden='engel' AND durum='cop' AND proje_id IN (SELECT proje_id FROM proje WHERE durum='engel' AND kanal_id NOT IN " + IN_JSON + ')', sonra);
  const cikti = { adet: Object.keys(m).length, yeniEngel, kalkanEngel, korunan, daralanEngel, etki: { hazir: et.hazir || 0, diger: et.diger || 0, geri: gr.n || 0 } };
  if (kuru) return Object.assign({ kuru: true }, cikti);
  await ayarYaz(env, 'kaynak_liste', JSON.stringify(yeni), c.simdi);
  const u = await engelUygula(env, sonra, c.simdi), k = await engelKaldir(env, yeni, c.simdi);
  // Liste ilk kez geldiyse kaynağı bekleyen projeler hemen yeniden denenir.
  if (!eski) await yaz(q(env, "UPDATE proje SET sonraki=?1, deneme=0 WHERE kaynak_durum='bekliyor' AND " + PROJE_IS, c.simdi));
  if (u.klip || k.klip || yeniEngel.length || kalkanEngel.length) await olayYaz(env, 'bilgi', 'kaynak', yeni.surum, u.klip + ' klip engellendi, ' + k.klip + ' klip geri geldi');
  return Object.assign({ kuru: false, uygulanan: { klip: u.klip, proje: u.proje, geriKlip: k.klip, geriProje: k.proje } }, cikti);
}

const hesapCikti = (r) => ({ profil: r.profil, platform: r.platform, durum: r.durum, hesapKimligi: r.hesap_kimligi, ilkGorulme: r.ilk_gorulme, notu: r.notu, kaynak: r.kaynak, t: r.t });
// D1 TEK doğruluk kaynağı. t sunucuda damgalanır. tohum var olan satırı ASLA ezmez; kisitli/acilmadi yalnız insan kaydıyla
// değişir. Varsayılan kaynak 'oto' hücreyi yalnız KAPALI yöne taşır (hazir→belirsiz→isinma), 'hazir' yazamaz: unutulan bir
// bayrak bütün tarayıcılarda kilit açmasın.
const HESAP_SIRA = (k) => 'CASE ' + k + " WHEN 'hazir' THEN 0 WHEN 'belirsiz' THEN 1 WHEN 'isinma' THEN 2 ELSE 3 END";
async function hesap(env, c) {
  const l = c.g.kayitlar;
  if (!Array.isArray(l)) throw new Hata('parametre', 400, 'kayitlar gerekli');
  if (l.length > 500) throw new Hata('cok_fazla', 400, 'en cok 500');
  const tohum = c.g.tohum === true, atlanan = [];
  const k = l.map((x) => {
    const profil = temiz(x && x.profil, 80);
    if (!profil || PLATFORMLAR.indexOf(x.platform) < 0 || HESAP_DURUM.indexOf(x.durum) < 0) throw new Hata('parametre', 400, 'hesap kaydi gecersiz');
    return { p: profil, l: x.platform, d: x.durum, i: temiz(x.hesapKimligi, 120), g: Math.round(sayi(x.ilkGorulme)) || c.simdi, n: temiz(x.notu, 300), k: tohum ? 'tohum' : (x.kaynak || c.g.kaynak) === 'insan' ? 'insan' : 'oto' };
  });
  if (k.length) {
    await yaz(q(env, 'INSERT INTO hesap (profil,platform,durum,hesap_kimligi,ilk_gorulme,notu,kaynak,t)' +
      " SELECT json_extract(value,'$.p'),json_extract(value,'$.l'),json_extract(value,'$.d'),json_extract(value,'$.i'),json_extract(value,'$.g'),json_extract(value,'$.n'),json_extract(value,'$.k'),?2 FROM json_each(?1) WHERE (json_extract(value,'$.k')<>'oto' OR json_extract(value,'$.d')<>'hazir'" +
      " OR EXISTS (SELECT 1 FROM hesap h WHERE h.profil=json_extract(value,'$.p') AND h.platform=json_extract(value,'$.l')))" +
      ' ON CONFLICT(profil,platform) DO ' + (tohum ? 'NOTHING' : "UPDATE SET durum=excluded.durum, notu=CASE WHEN excluded.notu<>'' OR excluded.kaynak='insan' THEN excluded.notu ELSE hesap.notu END, kaynak=CASE WHEN excluded.kaynak='insan' OR excluded.durum<>hesap.durum THEN excluded.kaynak ELSE hesap.kaynak END, t=excluded.t," +
        " ilk_gorulme=CASE WHEN excluded.hesap_kimligi<>'' AND excluded.hesap_kimligi<>hesap.hesap_kimligi THEN excluded.ilk_gorulme ELSE hesap.ilk_gorulme END," +
        " hesap_kimligi=CASE WHEN excluded.hesap_kimligi<>'' THEN excluded.hesap_kimligi ELSE hesap.hesap_kimligi END WHERE excluded.kaynak='insan' OR (excluded.durum NOT IN ('kisitli','acilmadi') AND " +
        HESAP_SIRA('excluded.durum') + '>=' + HESAP_SIRA('hesap.durum') + ')'),
    JSON.stringify(k), c.simdi));
  }
  const tum = (await q(env, 'SELECT * FROM hesap ORDER BY profil, platform').all()).results || [];
  const ix = {};
  for (const r of tum) ix[r.profil + '|' + r.platform] = r;
  for (const x of k) { const r = ix[x.p + '|' + x.l]; if (!r || r.durum !== x.d) atlanan.push({ profil: x.p, platform: x.l, istenen: x.d, kalan: r ? r.durum : '', neden: tohum ? 'kayit_var' : 'insan_gerekir' }); }
  return { hesap: tum.map(hesapCikti), atlanan };
}

async function imza(env, c) {
  const g = c.g, idler = kimlikler(g.clipIdler, 50), saat = Number(g.saat === undefined ? 24 : g.saat), amac = g.amac === undefined ? 'link' : g.amac;
  if (!Number.isInteger(saat) || saat < 1 || saat > 168) throw new Hata('parametre', 400, 'saat 1..168');
  if (['onizleme', 'link', 'indir'].indexOf(amac) < 0) throw new Hata('parametre', 400, 'amac gecersiz');
  const r = await q(env, 'SELECT k.clip_id,k.durum,k.kaynak_onay,p.durum AS pdurum,p.kaynak_durum,' + engelCanli('?2') + ' AS canli FROM klip k JOIN proje p ON p.proje_id=k.proje_id WHERE k.clip_id IN ' + IN_JSON, JSON.stringify(idler), gunTR(c.simdi)).all();
  const ix = Object.fromEntries((r.results || []).map((x) => [x.clip_id, x])), linkler = [], yok = [];
  const bitis = sonSaniye(c.simdi, amac === 'onizleme' ? Math.min(saat, 6) : saat);   // önizleme linki dağıtım linki olmasın
  for (const id of idler) {
    const x = ix[id], a = parcala(id);
    if (!x) yok.push({ clipId: id, neden: 'bilinmiyor' });
    else if (x.pdurum === 'engel' || x.kaynak_durum === 'engel' || x.canli) yok.push({ clipId: id, neden: 'engel' });
    else if (x.durum !== 'hazir') yok.push({ clipId: id, neden: x.durum });
    else if (!linkAcik(x, 'mp4')) yok.push({ clipId: id, neden: 'kaynak_onayi_yok' });
    else linkler.push({ clipId: id, url: c.u.origin + await imzaliYol(env, a.pid, a.cid, 'mp4', bitis, amac === 'onizleme' ? 'o' : 'd') + (amac === 'indir' ? '?indir=1' : ''), bitis });
  }
  // "Alındı" izi: Faz D aynı klibi ikinci kez yayınlamasın. Önizleme yazmaz.
  if (linkler.length && amac !== 'onizleme') await yaz(q(env, 'UPDATE klip SET son_alma=?2, son_amac=?3 WHERE clip_id IN ' + IN_JSON, JSON.stringify(linkler.map((x) => x.clipId)), c.simdi, amac));
  return { linkler, yok };
}

async function cop(env, c) {
  const idler = kimlikler(c.g.clipIdler, 50), j = JSON.stringify(idler), s = c.simdi;
  // Hiç inmemiş klip düşmüş projede 'bekliyor' olursa kimse seçmez: dürüstçe 'kacti'.
  const dus = "EXISTS (SELECT 1 FROM proje d WHERE d.proje_id=klip.proje_id AND d.durum='dustu')";
  const r = c.g.geri === true
    ? await q(env, "UPDATE klip SET durum=CASE WHEN boyut>0 THEN 'hazir' WHEN " + dus + " THEN 'kacti' ELSE 'bekliyor' END, kacti_ts=CASE WHEN boyut=0 AND " + dus + " THEN ?2 ELSE kacti_ts END, neden='', sonraki=?2, deneme=0, cop_ts=0, cop_bitis=0, cop_neden=''" +
        " WHERE durum='cop' AND clip_id IN " + IN_JSON + " AND NOT EXISTS (SELECT 1 FROM proje p WHERE p.proje_id=klip.proje_id AND (p.durum='engel' OR " + engelCanli('?3') + '))', j, s, gunTR(s)).run()
    : await q(env, "UPDATE klip SET durum='cop', cop_ts=?2, cop_bitis=?3, cop_neden=?4, kira='', kira_bitis=0, oncelik=0 WHERE durum IN ('hazir','bekliyor','hd_yok','hata','indiriliyor') AND clip_id IN " + IN_JSON,
      j, s, s + COP_GUN * GUN, 'elle' + (c.g.neden ? ': ' + temiz(c.g.neden, 100) : '')).run();
  const son = (await q(env, 'SELECT k.clip_id,k.durum,k.kacti_ts,p.durum AS pdurum,' + engelCanli('?2') + ' AS canli FROM klip k JOIN proje p ON p.proje_id=k.proje_id WHERE k.clip_id IN ' + IN_JSON, j, gunTR(s)).all()).results || [];
  const ix = Object.fromEntries(son.map((x) => [x.clip_id, x])), yok = [];
  for (const id of idler) {
    const x = ix[id];
    if (!x) yok.push({ clipId: id, neden: 'bilinmiyor' });
    else if (c.g.geri === true ? ['cop', 'kacti', 'silindi', 'siliniyor'].indexOf(x.durum) >= 0 : x.durum !== 'cop') yok.push({ clipId: id, neden: x.durum !== 'kacti' && (x.pdurum === 'engel' || x.canli) ? 'engel' : x.durum });
  }
  const kacan = c.g.geri === true ? son.filter((x) => x.durum === 'kacti' && x.kacti_ts === s).length : 0;
  return { adet: degisen(r) - kacan, yok, copBitis: c.g.geri === true ? null : s + COP_GUN * GUN };
}

// "Elle kullandım": klip + platform = tek hesap.
async function yayin(env, c) {
  const g = c.g, id = String(g.clipId || ''), profil = temiz(g.profil, 80), s = c.simdi;
  if (!parcala(id)) throw new Hata('kimlik', 400, 'klip kimligi gecersiz');
  if (PLATFORMLAR.indexOf(g.platform) < 0 || !profil) throw new Hata('parametre', 400, 'platform/profil gecersiz');
  if (g.sil === true) {
    const r = await q(env, "UPDATE yayin SET durum='iptal', guncel=?4 WHERE clip_id=?1 AND platform=?2 AND profil=?3 AND kaynak='elle' AND " + YAYIN_AKTIF, id, g.platform, profil, s).run();
    return { silinen: degisen(r) };
  }
  if (!await q(env, 'SELECT 1 AS v FROM klip WHERE clip_id=?1', id).first()) throw new Hata('yok', 404, 'klip yok');
  try {
    await q(env, "INSERT INTO yayin (clip_id,platform,profil,durum,kaynak,ts,guncel) VALUES (?1,?2,?3,'dogrulandi','elle',?4,?4)", id, g.platform, profil, s).run();
  } catch (e) {
    if (!/UNIQUE constraint/i.test(e && e.message)) throw e;
    const v = await q(env, 'SELECT profil, ts FROM yayin WHERE clip_id=?1 AND platform=?2 AND ' + YAYIN_AKTIF, id, g.platform).first();
    throw new Hata('kopya', 409, 'bu klip bu platformda zaten kullanildi', { profil: (v && v.profil) || '', ts: (v && v.ts) || 0 });
  }
  return { clipId: id, platform: g.platform, profil, durum: 'dogrulandi' };
}

// İnsan verisi yedeği (D1 geri alma panelden yapılamıyor).
async function disaAktar(env, c) {
  const sp = c.u.searchParams, bolum = sp.get('bolum') || 'onay', adet = enAz(Number(sp.get('adet')) || 200, 1, 500), im = (sp.get('imlec') || '').slice(0, 200);
  let r, anahtar;
  if (bolum === 'onay') {
    r = await q(env, 'SELECT clip_id AS clipId,kulup,alt_kulup,kulup_onay,kaynak_onay,notu,onay_ts,son_alma,son_amac,durum,cop_neden FROM klip WHERE clip_id>?1 AND' +
      " (kulup<>'' OR alt_kulup<>'' OR kulup_onay=1 OR kaynak_onay=1 OR notu<>'' OR son_alma>0 OR substr(cop_neden,1,4)='elle') ORDER BY clip_id LIMIT ?2", im, adet + 1).all();
    anahtar = (x) => x.clipId;
  } else if (bolum === 'hesap') {
    r = await q(env, "SELECT * FROM hesap WHERE profil||'|'||platform>?1 ORDER BY profil||'|'||platform LIMIT ?2", im, adet + 1).all();
    anahtar = (x) => x.profil + '|' + x.platform;
  } else if (bolum === 'yayin') {
    r = await q(env, 'SELECT id,clip_id AS clipId,platform,profil,durum,kaynak,ts,guncel FROM yayin WHERE id>?1 ORDER BY id LIMIT ?2', Number(im) || 0, adet + 1).all();
    anahtar = (x) => String(x.id);
  } else throw new Hata('parametre', 400, 'bolum: onay|hesap|yayin');
  const tum = r.results || [], k = tum.slice(0, adet);
  return { bolum, kayitlar: bolum === 'hesap' ? k.map(hesapCikti) : k, imlec: tum.length > adet ? anahtar(k[k.length - 1]) : null };
}

// ── /h: SÜRELİ İMZALI SUNUM ──────────────────────────────────────────
// null: aralık yok sayılır · false: geçersiz (416) · [offset, uzunluk]
function aralik(s, boyut) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(s.trim());
  if (!m || (m[1] === '' && m[2] === '')) return false;
  if (m[1] === '') { const n = Math.min(Number(m[2]), boyut); return n > 0 ? [boyut - n, n] : false; }
  const a = Number(m[1]), b = m[2] === '' ? boyut - 1 : Math.min(Number(m[2]), boyut - 1);
  return b >= a ? [a, b - a + 1] : false;         // a >= boyut ise b (en çok boyut-1) zaten küçüktür
}
function dosyaAdi(x, cid, uz) {
  const t = (s, n) => katla(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, n).replace(/-+$/, '');
  return (x.kulup_onay ? '' : 'ONAYSIZ_') + [(x.kulup_onay ? t(x.kulup, 20) : t(x.kulup_oneri, 20)) || 'kulupsuz', gunTR(x.olusturma || x.arsiv_ts || 0), t(x.baslik, 50) || 'klip', cid].join('_') + '.' + uz;
}
async function sun(istek, env, u) {
  const red = () => new Response('link gecersiz ya da suresi dolmus', { status: 403, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } });
  const duz = (n, m) => new Response(m, { status: n, headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' } });
  if (!env.HAM || !env.DB || String(env.HAM_KEY || '').length < 32) return duz(503, 'yapilandirilmamis');
  const m = H_RE.exec(u.pathname);
  if (!m) return red();
  const [, b, im, pid, cid, uz] = m, bitis = Number(b), simdi = Math.floor(Date.now() / 1000);
  if (!(bitis > simdi && bitis <= simdi + 8 * 86400)) return red();
  const amac = await imzaDogru(env, b, im, pid, cid, uz);
  if (!amac) return red();
  let x;
  try {
    x = await q(env, 'SELECT k.durum,k.kulup,k.kulup_onay,k.kulup_oneri,k.kaynak_onay,k.olusturma,k.arsiv_ts,k.baslik,p.durum AS pdurum,p.kaynak_durum,' + engelCanli('?2') + ' AS canli FROM klip k JOIN proje p ON p.proje_id=k.proje_id WHERE k.clip_id=?1', pid + '.' + cid, gunTR(Date.now())).first();
  } catch (e) { return duz(503, 'gecici hata'); }
  if (!x || !linkAcik(x, uz)) return duz(404, 'yok');          // çöp/ENGEL: imza doğru olsa da link ölü (mp4 ve jpg)
  const key = 'ham/' + pid + '/' + cid + '.' + uz;
  const bas = istek.method === 'HEAD', mz = istek.headers.get('range');
  let n = bas || mz ? await env.HAM.head(key) : await env.HAM.get(key);
  if (!n) return duz(404, 'yok');
  const h = new Headers({
    'content-type': uz === 'mp4' ? 'video/mp4' : 'image/jpeg', 'accept-ranges': 'bytes', etag: n.httpEtag || '', 'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex', 'content-length': String(n.size),
    'content-disposition': amac === 'd' && u.searchParams.get('indir') === '1' ? 'attachment; filename="' + dosyaAdi(x, cid, uz) + '"' : 'inline',
  });
  if (bas) return new Response(null, { status: 200, headers: h });
  if (!mz) return new Response(n.body, { status: 200, headers: h });
  const a = aralik(mz, n.size), boy = n.size;                  // boyut R2'den: D1 ile ayrışırsa R2 10039 fırlatırdı
  const yok416 = () => new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + boy, 'cache-control': 'private, no-store' } });
  if (!a) return yok416();
  try { n = await env.HAM.get(key, { range: { offset: a[0], length: a[1] } }); } catch (e) { return yok416(); }
  if (!n) return duz(404, 'yok');
  h.set('content-length', String(a[1]));
  h.set('content-range', 'bytes ' + a[0] + '-' + (a[0] + a[1] - 1) + '/' + boy);
  return new Response(n.body, { status: 206, headers: h });
}

// ── YÖNLENDİRME ──────────────────────────────────────────────────────
function cors(istek, env) {
  const o = istek.headers.get('origin') || '', h = { vary: 'origin' };
  if (o && [KOKEN].concat(String(env.EK_KOKEN || '').split(',').map((s) => s.trim()).filter(Boolean)).indexOf(o) >= 0) {
    h['access-control-allow-origin'] = o;
    h['access-control-allow-methods'] = 'GET,POST,HEAD,OPTIONS';
    h['access-control-allow-headers'] = 'content-type,x-ham-key';
    h['access-control-max-age'] = '86400';      // ön uçuş her isteği ikiye katlamasın
  }
  return h;
}
const yanit = (g, durumK, c) => new Response(JSON.stringify(g), { status: durumK, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, c) });
async function govdeOku(istek) {
  const b = await sayacliOku(istek.body, GOVDE_TAVAN);
  let g = null;
  try { g = JSON.parse(metneCevir(b)); } catch (e) { /* aşağıda */ }
  if (!duzNesne(g)) throw new Hata('govde', 400, 'govde JSON nesnesi degil');
  return g;
}
const tara = (env, c) => birTur(env, 'tara', { klipYok: true, zorla: c.g.zorla === true });   // indirme yapmaz
const ROTA = {
  'GET /durum': durum, 'POST /durum': durumYaz, 'POST /tara': tara, 'POST /arsivle': arsivle, 'GET /liste': liste, 'POST /ust': ust, 'POST /onay': onay,
  'POST /kaynak': kaynak, 'POST /hesap': hesap, 'POST /imza': imza, 'POST /cop': cop, 'POST /yayin': yayin, 'GET /disa-aktar': disaAktar,
};

export default {
  async fetch(istek, env) {
    const c = cors(istek, env);
    try {
      const u = new URL(istek.url), y = istek.method;
      if (y === 'OPTIONS') return new Response(null, { status: 204, headers: c });
      if (u.pathname === '/saglik' && y === 'GET') return yanit(await saglik(env), 200, c);
      if (u.pathname.startsWith('/h/') && (y === 'GET' || y === 'HEAD')) return await sun(istek, env, u);
      if (!env.HAM_KEY) throw new Hata('anahtar_yok', 500, 'HAM_KEY tanimli degil');
      if (String(env.HAM_KEY).length < 32) throw new Hata('anahtar_kisa', 500, 'HAM_KEY en az 32 karakter olmali');
      if (!await anahtarDogru(env, istek.headers.get('x-ham-key') || '')) throw new Hata('yetkisiz', 401, 'X-HAM-KEY tutmuyor');
      const is = ROTA[y + ' ' + u.pathname];
      if (!is) throw new Hata('uc', 404, 'bilinmeyen uc');
      if (!env.DB) throw new Hata('d1_yok', 500, 'DB baglamasi yok');
      if (!env.HAM) throw new Hata('r2_yok', 500, 'HAM baglamasi yok');
      const g = y === 'POST' ? await govdeOku(istek) : null;
      return yanit(Object.assign({ ham: true, ok: true, surum: SURUM }, await semali(env, () => is(env, { u, g, simdi: Date.now() }))), 200, c);
    } catch (e) {
      const t = { ham: true, ok: false, surum: SURUM };
      if (e instanceof Hata) return yanit(Object.assign(t, { kod: e.kod, hata: temiz(e.message, 200) }, e.ek || {}), e.http, c);
      const msj = String((e && e.message) || e);
      if (/exceeded D1's free tier daily row (read|write) limit/i.test(msj)) return yanit(Object.assign(t, { kod: 'd1_kota', hata: 'D1 gunluk kotasi doldu (00:00 UTC sifirlanir)' }), 503, c);
      return yanit(Object.assign(t, { kod: 'beklenmeyen', hata: temiz(msj, 200) }), 500, c);
    }
  },
  async scheduled(olay, env) {
    try { await semali(env, () => birTur(env, 'cron')); } catch (e) {
      await olayYaz(env, 'hata', 'cron', '', 'tur dustu: ' + ((e && e.message) || e));
      throw e;                                    // Cron Events'te kırmızı görünsün
    }
  },
};
