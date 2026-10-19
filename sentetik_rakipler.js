'use strict';

// Sentetik (fiziksiz) rakip uçaklar — mock_sunucu.js'in konumBilgileri'ne eklenir.
//
// NEDEN: Yarışmada havada ~40 uçak olacak, GPS puanlama ise 4 SITL uçağıyla test
// ediliyor; Gazebo 3+ uçakta zaten zorlanıyor. 40 uçaktaki asıl sorular (çok sayıda iyi
// aday arasından seçim, hedef zıplaması, yakalama süresi) 4 uçakla ölçülemiyor. Puanlama
// rakipleri SADECE sunucudan okuduğu için onları burada üretmek yeterli.
//
// Bu bir uçuş modeli DEĞİL: sadece koordineli dönüş kinematiği. Rüzgar, kayma, hız
// kaybı yok. Puanlamanın kullandığı ilişkiler tutarlı tutuldu:
//   - dönüş hızı = g * tan(yatış) / hız   (puanlama konum tahminini yatıştan yapıyor)
//   - dikilme = atan(tırmanma / hız)
//
// VERİ YAŞI: her uçak 1 Hz "rapor" ediyor, her birinin sabit rastgele bir fazı var.
// Cevapta son rapor anındaki görüntü + zaman_farki = şimdi - rapor anı dönüyor, yani
// zaman_farki 0-1000 ms'e yayılıyor (doküman örnekleri: 30/248/467). Anlık konumu
// göndermek veriyi gerçekte olmadığı kadar taze gösterirdi.

const G = 9.81;
const ADIM_MS = 100;                   // iç simülasyon 10 Hz
const RAPOR_ARALIK_MS = 1000;          // sunucuya 1 Hz rapor

// Uçuş alanı: gerçek SITL uçaklarının uçtuğu CMAC bölgesi, ~1.5 km kare.
const MERKEZ_ENLEM = -35.3595;
const MERKEZ_BOYLAM = 149.165;
const YARIM_KENAR_M = 750;
// Yumuşak geofence: merkezden bu mesafeden sonra merkeze doğru döner. Pay hesabı (en
// kötü durum, 32 m/s): ters yöne 45° yatıştan dönmek 80°/30°/s = 2.7 sn -> ~86 m, sonra
// 35° yatışta dönüş yarıçapı ~150 m kadar dışa savrulma: 480 + 86 + 150 ≈ 716 < 750.
// (600 ile denendi: 30 dakikada 808 m'ye kadar taştı.)
const GERI_DON_M = 480;
const GERI_DON_YATIS = 35;

const AZAMI_YATIS = 45;
const YATIS_DEGISIM_HIZI = 30;         // °/s
const AZAMI_TIRMANMA = 2;              // m/s

const M_PER_DEG_LAT = 111320;
const M_PER_DEG_LON = 111320 * Math.cos(MERKEZ_ENLEM * Math.PI / 180);

// Tekrarlanabilir ölçüm için tohumlu üreteç (mulberry32): aynı MOCK_SENTETIK_TOHUM
// aynı filoyu ve aynı manevraları üretir, iki puanlama sürümünü aynı senaryoda
// karşılaştırmak mümkün olur.
function uretec(tohum) {
    let a = tohum >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const der = (r) => r * 180 / Math.PI;
const rad = (d) => d * Math.PI / 180;
const sinirla = (x, alt, ust) => Math.max(alt, Math.min(ust, x));
const aciFarki = (a, b) => ((a - b + 540) % 360) - 180;   // -180..180

function yeniYatisHedefi(r) {
    // Çoğu düz ya da hafif, az bir kısmı sert dönüş.
    const z = r();
    const buyukluk = z < 0.5 ? r() * 5 : z < 0.85 ? 5 + r() * 20 : 25 + r() * 20;
    return (r() < 0.5 ? -1 : 1) * buyukluk;
}

class SentetikFilo {
    constructor(adet, tohum = Date.now()) {
        this.adet = adet;
        this.tohum = tohum;
        const r = uretec(tohum);
        this.r = r;
        this.ucaklar = [];

        // Takım numaraları: gerçeklerle çakışmayan aralıktan, SIRASIZ (puanlama
        // takımları dinamik keşfediyor, bunu da sınamış oluyoruz).
        const havuz = [];
        const ust = Math.max(199, 100 + adet);   // 99'dan fazla istenmedikçe 101-199
        for (let n = 101; n <= ust; n++) havuz.push(n);
        for (let i = havuz.length - 1; i > 0; i--) {
            const j = Math.floor(r() * (i + 1));
            [havuz[i], havuz[j]] = [havuz[j], havuz[i]];
        }

        // 10+ uçakta özel durumlar: 2 tanesi yerde ("havada mı" filtresi), 2-3 tanesi
        // bizim azami kovalama hızımız 28 m/s'nin üstünde ("YAKALANAMAZ" dalı).
        const yerde = adet >= 10 ? 2 : 0;
        const hizli = adet >= 10 ? (r() < 0.5 ? 2 : 3) : 0;

        const simdi = Date.now();
        for (let i = 0; i < adet; i++) {
            const tur = i < yerde ? 'yerde' : i < yerde + hizli ? 'hizli' : 'normal';
            const aci = r() * 2 * Math.PI;
            const uzak = Math.sqrt(r()) * GERI_DON_M * 0.9;
            const u = {
                takim: havuz[i],
                tur,
                x: uzak * Math.sin(aci),
                y: uzak * Math.cos(aci),
                yon: r() * 360,
                hiz: tur === 'yerde' ? 0 : tur === 'hizli' ? 29 + r() * 3 : 14 + r() * 14,
                yatis: 0,
                yatisHedef: 0,
                yatisDegisimMs: simdi + (5 + r() * 10) * 1000,
                irtifa: tur === 'yerde' ? 0 : 40 + r() * 80,
                irtifaHedef: 0,
                irtifaDegisimMs: simdi,
                tirmanma: 0,
                sonRaporMs: null,
                sonraRaporMs: simdi + r() * RAPOR_ARALIK_MS,   // sabit rastgele faz
                rapor: null,
            };
            u.irtifaHedef = u.irtifa;
            this.ucaklar.push(u);
        }
        // Yerdekiler listenin başında kalmasın.
        for (let i = this.ucaklar.length - 1; i > 0; i--) {
            const j = Math.floor(r() * (i + 1));
            [this.ucaklar[i], this.ucaklar[j]] = [this.ucaklar[j], this.ucaklar[i]];
        }

        this._sonAdimMs = simdi;
        this._zamanlayici = setInterval(() => this._adim(), ADIM_MS);
    }

    durdur() {
        clearInterval(this._zamanlayici);
    }

    _adim() {
        const simdi = Date.now();
        // Olay döngüsü takılırsa tek adımda dev bir sıçrama olmasın.
        const dt = Math.min((simdi - this._sonAdimMs) / 1000, 0.5);
        this._sonAdimMs = simdi;
        const r = this.r;

        for (const u of this.ucaklar) {
            if (u.tur !== 'yerde') {
                // --- yatış hedefi: geofence önce, yoksa rastgele ---
                const uzaklik = Math.hypot(u.x, u.y);
                const merkezeYon = (der(Math.atan2(-u.x, -u.y)) + 360) % 360;
                const hata = aciFarki(merkezeYon, u.yon);
                if (uzaklik > GERI_DON_M) {
                    // Dışarıdayken rastgele manevra yok; merkeze hizalandıkça yatış azalır.
                    u.yatisHedef = sinirla(hata, -GERI_DON_YATIS, GERI_DON_YATIS);
                    u.yatisDegisimMs = simdi + (5 + r() * 10) * 1000;
                } else if (simdi >= u.yatisDegisimMs) {
                    u.yatisHedef = yeniYatisHedefi(r);
                    u.yatisDegisimMs = simdi + (5 + r() * 10) * 1000;
                }

                // --- yatış, sınırlı değişim hızıyla ---
                const adimYatis = YATIS_DEGISIM_HIZI * dt;
                u.yatis = sinirla(u.yatisHedef, u.yatis - adimYatis, u.yatis + adimYatis);
                u.yatis = sinirla(u.yatis, -AZAMI_YATIS, AZAMI_YATIS);

                // --- koordineli dönüş: pozitif yatış (sağ kanat aşağı) -> sağa dönüş ---
                const donusHizi = der(G * Math.tan(rad(u.yatis)) / u.hiz);   // °/s
                u.yon = (u.yon + donusHizi * dt + 360) % 360;
                u.x += u.hiz * Math.sin(rad(u.yon)) * dt;
                u.y += u.hiz * Math.cos(rad(u.yon)) * dt;

                // --- irtifa: yavaş değişen hedef, sınırlı tırmanma ---
                if (simdi >= u.irtifaDegisimMs) {
                    u.irtifaHedef = 40 + r() * 80;
                    u.irtifaDegisimMs = simdi + (20 + r() * 20) * 1000;
                }
                const istenen = sinirla((u.irtifaHedef - u.irtifa) * 0.2, -AZAMI_TIRMANMA, AZAMI_TIRMANMA);
                u.tirmanma += sinirla(istenen - u.tirmanma, -0.5 * dt, 0.5 * dt);
                u.irtifa = sinirla(u.irtifa + u.tirmanma * dt, 40, 120);
            }

            // --- 1 Hz rapor: o anın görüntüsü dondurulur ---
            if (simdi >= u.sonraRaporMs) {
                u.sonRaporMs = simdi;
                u.sonraRaporMs += RAPOR_ARALIK_MS;
                if (u.sonraRaporMs <= simdi) u.sonraRaporMs = simdi + RAPOR_ARALIK_MS;   // takılma sonrası
                u.rapor = {
                    takim_numarasi: u.takim,
                    iha_enlem: +(MERKEZ_ENLEM + u.y / M_PER_DEG_LAT).toFixed(7),
                    iha_boylam: +(MERKEZ_BOYLAM + u.x / M_PER_DEG_LON).toFixed(7),
                    iha_irtifa: +u.irtifa.toFixed(1),
                    iha_dikilme: u.tur === 'yerde' ? 0 : +der(Math.atan2(u.tirmanma, u.hiz)).toFixed(1),
                    iha_yonelme: +u.yon.toFixed(1),
                    iha_yatis: +u.yatis.toFixed(1),
                    iha_hizi: +u.hiz.toFixed(1),
                };
            }
        }
    }

    /** konumBilgileri'ne eklenecek kayıtlar. haric(takim) true dönenler atlanır. */
    kayitlar(simdi, haric) {
        const sonuc = [];
        for (const u of this.ucaklar) {
            if (!u.rapor || haric(u.takim)) continue;
            sonuc.push({ ...u.rapor, zaman_farki: simdi - u.sonRaporMs });
        }
        return sonuc;
    }

    ozet() {
        const say = (t) => this.ucaklar.filter((u) => u.tur === t).length;
        return `${this.adet} uçak (yerde ${say('yerde')}, hızlı ${say('hizli')}), tohum ${this.tohum}`;
    }
}

module.exports = { SentetikFilo, MERKEZ_ENLEM, MERKEZ_BOYLAM, M_PER_DEG_LAT, M_PER_DEG_LON, YARIM_KENAR_M };
