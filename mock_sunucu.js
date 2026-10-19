'use strict';

// Mock yarışma sunucusu — TEKNOFEST 2026 Savaşan İHA Haberleşme Dokümanı'ndaki uçları
// taklit eder. Gerçek yarışmada kullanılmaz, sadece evde SITL ile test için.

const crypto = require('crypto');
const http = require('http');
const { SentetikFilo } = require('./sentetik_rakipler');

const PORT = parseInt(process.env.MOCK_PORT, 10) || 5000;

// --- GİRİŞ / OTURUM (doküman madde 5) ---
// "Takımlara sisteme giriş yapabilecekleri kullanıcı adı ve şifre bilgileri yarışmadan
// önce verilecektir." Testte birden fazla takım konuştuğu için kural şu:
//   takım N  ->  kadi "takimN", sifre "sifreN"
// Dokümandaki örnek çift (takimkadi / takimsifresi) takım 1 olarak kabul edilmeye devam
// ediyor, önceki curl testleri bozulmasın diye.
//
// VARSAYIM: Doküman oturumun nasıl taşındığını (çerez mi, token mı) söylemiyor. Burada
// çerez kullanılıyor; gerçek sunucu farklıysa göndericilerin giriş kısmı değişir.
const ORNEK_KADI = 'takimkadi';
const ORNEK_SIFRE = 'takimsifresi';

function kimlikDogrula(kadi, sifre) {
    if (kadi === ORNEK_KADI && sifre === ORNEK_SIFRE) return 1;
    const m = /^takim(\d+)$/.exec(kadi || '');
    if (m && sifre === `sifre${m[1]}`) return parseInt(m[1], 10);
    return null;
}

const oturumlar = new Map();   // çerez değeri -> takim_numarasi

function oturumTakimi(istek) {
    const cerez = istek.headers.cookie || '';
    const m = /(?:^|;\s*)oturum=([0-9a-f]+)/.exec(cerez);
    return m ? (oturumlar.get(m[1]) ?? null) : null;
}

// Doküman "oturum açmadan yapılan sorgulamalar 401" diyor - GET'ler dahil. Ama dive_node
// QR konumunu her tetiklemede, hurturk-yki/server.js de HSS'i GİRİŞ YAPMADAN çekiyor;
// GET'leri kilitlemek o ikisini kırar (dalış "hedef yok" diye reddedilir). Bu yüzden
// varsayılan olarak 401 sadece takıma ait POST uçlarında. Tam doküman davranışı için:
//     MOCK_GET_OTURUM=1 node mock_sunucu.js
const GET_OTURUM = process.env.MOCK_GET_OTURUM === '1';

// --- HIZ SINIRI (doküman madde 7) ---
// "2 Hz üzerinde gönderilen telemetri paketleri 400 durum kodu ile birlikte sayfa içeriği
// olarak 3 hata kodu ile cevaplanır." Ölçüt: aynı takımın son KABUL EDİLEN paketinden bu
// yana 500 ms geçmemişse reddet. Reddedilen paket sayaca yazılmıyor, yoksa 2 Hz'i hafif
// aşan bir gönderici her paketi reddettirip hiç geçemezdi.
const ASGARI_ARALIK_MS = 500;

function sunucuSaati() {
    const d = new Date();
    return {
        gun: d.getDate(),
        saat: d.getHours(),
        dakika: d.getMinutes(),
        saniye: d.getSeconds(),
        milisaniye: d.getMilliseconds(),
    };
}

// Takım numarasına göre en son gönderilen telemetri. Dokümanın "konumBilgileri"
// mekanizması bunu besliyor: biri POST attığında, DİĞER takımların burada son
// kayıtlı verisi geri dönüyor.
const sonTelemetri = new Map();   // takim_numarasi -> { veri, alinmaMs }

// /mock/takim/<no>/dur ile konumBilgileri'nden geçici çıkarılan takımlar. O takımın
// telemetrisi kabul edilmeye devam ediyor, sadece diğerlerine dönmüyor - bayat veri
// davranışını gönderici sürecini öldürmeden sınamak için.
const durdurulanTakimlar = new Set();

// Sentetik rakipler (bkz. sentetik_rakipler.js) - 40 uçaklı ölçüm için. Varsayılan 0:
// davranış öncekiyle birebir aynı. Açmak için:
//     MOCK_SENTETIK=36 node mock_sunucu.js
//     MOCK_SENTETIK=36 MOCK_SENTETIK_TOHUM=42 node mock_sunucu.js   (tekrarlanabilir senaryo)
// Çalışırken: GET /mock/sentetik/<adet>  (0 = kapat)
let sentetik = null;
function sentetikKur(adet, tohum) {
    if (sentetik) sentetik.durdur();
    sentetik = adet > 0 ? new SentetikFilo(adet, tohum) : null;
    console.log(`[mock] sentetik rakipler: ${sentetik ? sentetik.ozet() : 'KAPALI'}`);
}
{
    const adet = parseInt(process.env.MOCK_SENTETIK, 10) || 0;
    const tohum = process.env.MOCK_SENTETIK_TOHUM ? parseInt(process.env.MOCK_SENTETIK_TOHUM, 10) : undefined;
    if (adet > 0) sentetikKur(adet, tohum);
}

// Hava savunma sistemi / sinyal karıştırma bölgeleri. Doküman madde 11: "Hakemlerin
// Hava Savunma Sistemi'nin aktif olması ile ilgili duyuru yapmadığı zamanlarda
// sunucuya gönderilecek sorgulara cevap olarak boş liste dönecektir." - o yüzden
// varsayılan KAPALI (boş liste).
let hssAktif = false;
const HSS_BOLGELERI = [
    // Uçakların uçtuğu alana (-35.358..-35.361, 149.162..149.168) yakın, sabit 2 bölge.
    { id: 0, hssEnlem: -35.3595, hssBoylam: 149.1645, hssYaricap: 60 },
    { id: 1, hssEnlem: -35.3605, hssBoylam: 149.1660, hssYaricap: 50 },
];

function govdeOku(istek, geri) {
    const parcalar = [];
    istek.on('data', (c) => parcalar.push(c));
    istek.on('end', () => {
        try { geri(JSON.parse(Buffer.concat(parcalar).toString('utf8') || '{}')); }
        catch { geri(null); }
    });
}

function json(cevap, kod, nesne, ekBaslik = {}) {
    const govde = Buffer.from(JSON.stringify(nesne), 'utf8');
    cevap.writeHead(kod, { 'Content-Type': 'application/json', 'Content-Length': govde.length, ...ekBaslik });
    cevap.end(govde);
}

function kimliksiz(cevap) {
    return json(cevap, 401, { hata: 'Kimliksiz Erişim Denemesi - önce /api/giris ile oturum açın' });
}

// Dokümandaki zaman nesnesi (madde 8.1 / 9.1): saat, dakika, saniye, milisaniye.
function zamanGecerli(z) {
    if (!z || typeof z !== 'object') return false;
    const aralik = { saat: 23, dakika: 59, saniye: 59, milisaniye: 999 };
    return Object.entries(aralik).every(([k, ust]) => Number.isInteger(z[k]) && z[k] >= 0 && z[k] <= ust);
}

const sunucu = http.createServer((istek, cevap) => {
    const getAcik = !GET_OTURUM || oturumTakimi(istek) !== null;

    if (istek.method === 'GET' && istek.url === '/api/sunucusaati') {
        if (!getAcik) return kimliksiz(cevap);
        return json(cevap, 200, sunucuSaati());
    }

    if (istek.method === 'GET' && istek.url === '/api/qr_koordinati') {
        if (!getAcik) return kimliksiz(cevap);
        // Kamikaze yer hedefinin konumu (madde 10). Gazebo dünyasındaki qr_target
        // modelinin GERÇEK konumu (vtail_runway.sdf: pist merkezinden 150m doğu, 400m
        // kuzey, spherical_coordinates kökenine göre hesaplanmış) - dive_node bu
        // noktaya dalarsa sahadaki QR levhasını gerçekten bulacak.
        return json(cevap, 200, { qrEnlem: -35.3596647, qrBoylam: 149.1668912 });
    }

    if (istek.method === 'GET' && istek.url === '/api/hss_koordinatlari') {
        if (!getAcik) return kimliksiz(cevap);
        return json(cevap, 200, {
            sunucusaati: sunucuSaati(),
            hss_koordinat_bilgileri: hssAktif ? HSS_BOLGELERI : [],
        });
    }

    // --- GERÇEK API'NİN PARÇASI DEĞİL, SADECE BİZİM TEST KOLAYLIĞIMIZ İÇİN ---
    // Gerçek sunucuda HSS'yi hakemler açıyor/kapatıyor; biz bunu elle tetikliyoruz.
    if (istek.method === 'GET' && istek.url === '/mock/hss/ac') {
        hssAktif = true;
        console.log('[mock] HSS bölgeleri AÇILDI');
        return json(cevap, 200, { ok: true, aktif: true });
    }
    if (istek.method === 'GET' && istek.url === '/mock/hss/kapat') {
        hssAktif = false;
        console.log('[mock] HSS bölgeleri kapatıldı');
        return json(cevap, 200, { ok: true, aktif: false });
    }
    const durDevam = istek.method === 'GET' && /^\/mock\/takim\/(\d+)\/(dur|devam)$/.exec(istek.url);
    if (durDevam) {
        const takim = parseInt(durDevam[1], 10);
        if (durDevam[2] === 'dur') durdurulanTakimlar.add(takim);
        else durdurulanTakimlar.delete(takim);
        console.log(`[mock] takım ${takim} konumBilgileri'nden ${durDevam[2] === 'dur' ? 'ÇIKARILDI' : 'geri eklendi'}`);
        return json(cevap, 200, { ok: true, takim, durduruldu: durdurulanTakimlar.has(takim) });
    }
    const sentetikUc = istek.method === 'GET' && /^\/mock\/sentetik\/(\d+)$/.exec(istek.url);
    if (sentetikUc) {
        sentetikKur(parseInt(sentetikUc[1], 10));
        return json(cevap, 200, {
            ok: true,
            adet: sentetik ? sentetik.adet : 0,
            takimlar: sentetik ? sentetik.ucaklar.map((u) => ({ takim: u.takim, tur: u.tur })) : [],
        });
    }

    if (istek.method === 'POST' && istek.url === '/api/giris') {
        return govdeOku(istek, (veri) => {
            const takim = veri ? kimlikDogrula(veri.kadi, veri.sifre) : null;
            if (takim === null) {
                console.log(`[giriş] BAŞARISIZ: ${veri && veri.kadi}`);
                return json(cevap, 400, { hata: 'kullanıcı adı veya şifre geçersiz' });
            }
            const anahtar = crypto.randomBytes(16).toString('hex');
            oturumlar.set(anahtar, takim);
            console.log(`[giriş] başarılı: ${veri.kadi} -> takım ${takim}`);
            return json(cevap, 200, { takim_numarasi: takim },
                { 'Set-Cookie': `oturum=${anahtar}; Path=/; HttpOnly` });
        });
    }

    if (istek.method === 'POST' && istek.url === '/api/kamikaze_bilgisi') {
        const takim = oturumTakimi(istek);
        if (takim === null) return kimliksiz(cevap);
        return govdeOku(istek, (veri) => {
            // Dokümanın 9.1 örneğinde anahtar "qrMetni " (sonda boşlukla) yazılmış - muhtemelen
            // yazım hatası. Gerçek sunucunun hangisini beklediği belli olmadığı için ikisini
            // de kabul ediyoruz, hangisi geldiyse logluyoruz.
            const qrMetni = veri && (veri.qrMetni ?? veri['qrMetni ']);
            if (!veri || !veri.kamikazeBitisZamani || !qrMetni) {
                console.log(`[kamikaze] takım ${takim} eksik/hatalı paket: ${JSON.stringify(veri)}`);
                return json(cevap, 400, { hata: 'kamikazeBitisZamani ve qrMetni zorunlu' });
            }
            console.log(
                `[kamikaze] takım ${takim} KABUL: QR metni = "${qrMetni}", ` +
                `başlangıç=${JSON.stringify(veri.kamikazeBaslangicZamani)}, ` +
                `bitiş=${JSON.stringify(veri.kamikazeBitisZamani)}`
            );
            return json(cevap, 200, { ok: true });
        });
    }

    if (istek.method === 'POST' && istek.url === '/api/kilitlenme_bilgisi') {
        // Doküman madde 8: kilitlenme bittikten sonra, her kilitlenme için tek paket.
        // Gövde (8.1) SADECE bitiş zamanı + otonom bayrağı - hedef takım numarası YOK,
        // kimin kilitlendiği oturumdan biliniyor.
        const takim = oturumTakimi(istek);
        if (takim === null) return kimliksiz(cevap);
        return govdeOku(istek, (veri) => {
            const otonom = veri && veri.otonom_kilitlenme;
            if (!veri || !zamanGecerli(veri.kilitlenmeBitisZamani) || (otonom !== 0 && otonom !== 1)) {
                console.log(`[kilitlenme] takım ${takim} eksik/hatalı paket: ${JSON.stringify(veri)}`);
                return json(cevap, 400, {
                    hata: 'kilitlenmeBitisZamani {saat,dakika,saniye,milisaniye} ve otonom_kilitlenme (0|1) zorunlu',
                });
            }
            const z = veri.kilitlenmeBitisZamani;
            console.log(
                `[kilitlenme] takım ${takim} KABUL: bitiş=${z.saat}:${z.dakika}:${z.saniye}.${z.milisaniye}, ` +
                `${otonom === 1 ? 'OTONOM' : 'manuel'}`
            );
            return json(cevap, 200, { ok: true });
        });
    }

    if (istek.method === 'POST' && istek.url === '/api/telemetri_gonder') {
        const oturumTakim = oturumTakimi(istek);
        if (oturumTakim === null) return kimliksiz(cevap);
        return govdeOku(istek, (veri) => {
            if (!veri || veri.takim_numarasi === undefined) {
                return json(cevap, 400, { hata: 'takim_numarasi zorunlu' });
            }
            // Oturum kime aitse paket de o takımın olmalı; aksi halde bir takım başka
            // takım adına konum basabilirdi. Gönderici yanlış kimlikle girdiyse burada yakalanır.
            if (veri.takim_numarasi !== oturumTakim) {
                console.log(`[telemetri] RED: takım ${oturumTakim} oturumuyla takım ${veri.takim_numarasi} paketi`);
                return json(cevap, 400, {
                    hata: `oturum takım ${oturumTakim}'e ait, paketteki takim_numarasi ${veri.takim_numarasi}`,
                });
            }

            const simdi = Date.now();
            const onceki = sonTelemetri.get(oturumTakim);
            if (onceki && simdi - onceki.alinmaMs < ASGARI_ARALIK_MS) {
                console.log(`[telemetri] RED (hız): takım ${oturumTakim}, ${simdi - onceki.alinmaMs} ms sonra`);
                cevap.writeHead(400, { 'Content-Type': 'text/plain' });
                return cevap.end('3');
            }
            sonTelemetri.set(oturumTakim, { veri, alinmaMs: simdi });

            console.log(
                `[telemetri] takım ${oturumTakim}: ` +
                `${veri.iha_enlem}, ${veri.iha_boylam}  irtifa=${veri.iha_irtifa}m`
            );

            // Dokümandaki örnek (7.3): göndereni HARİÇ tutarak diğer takımların son
            // bilinen verisini "konumBilgileri" olarak döndür. Alan adı farkı dokümana
            // göre: biz "iha_hiz" göndeririz, sunucu geri dönerken "iha_hizi" der.
            const konumBilgileri = [];
            for (const [takim, kayit] of sonTelemetri) {
                if (takim === oturumTakim || durdurulanTakimlar.has(takim)) continue;
                const v = kayit.veri;
                konumBilgileri.push({
                    takim_numarasi: takim,
                    iha_enlem: v.iha_enlem,
                    iha_boylam: v.iha_boylam,
                    iha_irtifa: v.iha_irtifa,
                    iha_dikilme: v.iha_dikilme,
                    iha_yonelme: v.iha_yonelme,
                    iha_yatis: v.iha_yatis,
                    iha_hizi: v.iha_hiz,
                    zaman_farki: simdi - kayit.alinmaMs,
                });
            }
            if (sentetik) {
                // Gerçek bir takım aynı numarayla telemetri basıyorsa gerçeği kazanır.
                konumBilgileri.push(...sentetik.kayitlar(simdi, (takim) =>
                    takim === oturumTakim || durdurulanTakimlar.has(takim) || sonTelemetri.has(takim)));
            }

            return json(cevap, 200, { sunucusaati: sunucuSaati(), konumBilgileri });
        });
    }

    json(cevap, 404, { hata: 'bilinmeyen uç' });
});

sunucu.listen(PORT, () => {
    console.log(`Mock yarışma sunucusu: http://127.0.0.1:${PORT}`);
    console.log(`  GET  /api/sunucusaati`);
    console.log(`  GET  /api/qr_koordinati`);
    console.log(`  GET  /api/hss_koordinatlari`);
    console.log(`  POST /api/giris            (takım N: kadi "takimN", sifre "sifreN")`);
    console.log(`  POST /api/telemetri_gonder (oturum + en fazla 2 Hz)`);
    console.log(`  POST /api/kilitlenme_bilgisi`);
    console.log(`  POST /api/kamikaze_bilgisi`);
    console.log(`  (test) GET /mock/hss/ac|kapat , GET /mock/takim/<no>/dur|devam , GET /mock/sentetik/<adet>`);
    console.log(`  GET uçlarında oturum: ${GET_OTURUM ? 'ZORUNLU' : 'kapalı (MOCK_GET_OTURUM=1 ile aç)'}`);
});
