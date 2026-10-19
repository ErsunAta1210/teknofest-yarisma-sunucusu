# yarisma-sunucusu

TEKNOFEST 2026 Savaşan İHA — yarışma (hakem) sunucusuyla haberleşme için test araçları.

**`mock_sunucu.js`** gerçek hakem sunucusunun yerine geçen sahte bir sunucu. Gerçek
yarışmada kullanılmayacak, sadece evde SITL ile test edebilmek için yazıldı. Haberleşme
dokümanındaki (SIHA_Haberleşme_Dokümanı_2026) uçları karşılıyor:

- `GET /api/sunucusaati`
- `GET /api/qr_koordinati`
- `GET /api/hss_koordinatlari`
- `POST /api/giris` (takım N: `takimN` / `sifreN`)
- `POST /api/telemetri_gonder` (oturum + en fazla 2 Hz)
- `POST /api/kilitlenme_bilgisi`
- `POST /api/kamikaze_bilgisi`

Çalıştırma: `node mock_sunucu.js` (port 5000). Ortam değişkenleri:

- `MOCK_PORT` — port (varsayılan 5000)
- `MOCK_GET_OTURUM=1` — GET uçlarında da giriş zorunlu (dive_node ve arayüz girişsiz çektiği için varsayılan kapalı)
- `MOCK_SENTETIK=36` — `sentetik_rakipler.js`'teki fiziksiz rakipleri `konumBilgileri`'ne ekler
  (40 uçaklı GPS puanlama ölçümü için). `MOCK_SENTETIK_TOHUM=42` aynı senaryoyu tekrarlar.
  Çalışırken `GET /mock/sentetik/<adet>` ile değiştirilebilir.

**`telemetri_gonderici.py`** bir ROS2/MAVROS uçağının gerçek GPS/attitude verisini
okuyup mock sunucuya POST eder (`python3 telemetri_gonderici.py --ns uav1 --takim 1`).

**`kamikaze_koprusu.py`** `dive_node`'un dalış durumunu (`~/dive_state`) ve okunan QR
metnini (`~/qr_data`) dinler, dalış bitince (`DIVING` → `LEVEL_OUT`) sonucu
`POST /api/kamikaze_bilgisi` ile mock sunucuya gönderir. `dive_node.py`'ye dokunmaz,
sadece zaten yayınladığı topic'lere abone olur.

Uçtan uca test edildi: gerçek SITL dalışı, gerçek QR okuma, mock sunucuya başarılı
teslim — iki ayrı dalışta da doğrulandı.

## İlgili depolar

- [`HURTURK-YKI-ARAYUZ`](https://github.com/ErsunAta1210/HURTURK-YKI-ARAYUZ) — web yer kontrol istasyonu
- [`kamikaze_dive`](https://github.com/ErsunAta1210/kamikaze_dive) — dalış/QR tespit ROS2 düğümleri

Üçü de bağımsız repo, kod seviyesinde gömülü değiller.
