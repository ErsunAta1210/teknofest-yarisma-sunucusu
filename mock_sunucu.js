'use strict';

// Minimal mock yarışma sunucusu — sunucu saati + telemetri (rakip konumu).
// Haberleşme dokümanı madde 6-7: sunucu saati formatı ve telemetri/konumBilgileri.

const http = require('http');

const PORT = 5000;

// Sabit test kullanıcısı. Haberleşme dokümanı madde 5: "Takımlara sisteme giriş
// yapabilecekleri kullanıcı adı ve şifre bilgileri yarışmadan önce verilecektir."
const TEST_KADI = 'takimkadi';
const TEST_SIFRE = 'takimsifresi';
const TEST_TAKIM_NUMARASI = 1;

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

const sunucu = http.createServer((istek, cevap) => {
    if (istek.method === 'GET' && istek.url === '/api/sunucusaati') {
        const govde = Buffer.from(JSON.stringify(sunucuSaati()), 'utf8');
        cevap.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': govde.length });
        return cevap.end(govde);
    }

    if (istek.method === 'GET' && istek.url === '/api/qr_koordinati') {
        // Kamikaze yer hedefinin konumu (madde 10). Gazebo dünyasındaki qr_target
        // modelinin GERÇEK konumu (vtail_runway.sdf: pist merkezinden 150m doğu, 400m
        // kuzey, spherical_coordinates kökenine göre hesaplanmış) - dive_node bu
        // noktaya dalarsa sahadaki QR levhasını gerçekten bulacak.
        const govde = Buffer.from(JSON.stringify({ qrEnlem: -35.3596647, qrBoylam: 149.1668912 }), 'utf8');
        cevap.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': govde.length });
        return cevap.end(govde);
    }

    if (istek.method === 'GET' && istek.url === '/api/hss_koordinatlari') {
        const govde = Buffer.from(JSON.stringify({
            sunucusaati: sunucuSaati(),
            hss_koordinat_bilgileri: hssAktif ? HSS_BOLGELERI : [],
        }), 'utf8');
        cevap.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': govde.length });
        return cevap.end(govde);
    }

    // --- GERÇEK API'NİN PARÇASI DEĞİL, SADECE BİZİM TEST KOLAYLIĞIMIZ İÇİN ---
    // Gerçek sunucuda HSS'yi hakemler açıyor/kapatıyor; biz bunu elle tetikliyoruz.
    if (istek.method === 'GET' && istek.url === '/mock/hss/ac') {
        hssAktif = true;
        console.log('[mock] HSS bölgeleri AÇILDI');
        cevap.writeHead(200, { 'Content-Type': 'application/json' });
        return cevap.end(JSON.stringify({ ok: true, aktif: true }));
    }
    if (istek.method === 'GET' && istek.url === '/mock/hss/kapat') {
        hssAktif = false;
        console.log('[mock] HSS bölgeleri kapatıldı');
        cevap.writeHead(200, { 'Content-Type': 'application/json' });
        return cevap.end(JSON.stringify({ ok: true, aktif: false }));
    }

    if (istek.method === 'POST' && istek.url === '/api/kamikaze_bilgisi') {
        return govdeOku(istek, (veri) => {
            // Dokümanın 9.1 örneğinde anahtar "qrMetni " (sonda boşlukla) yazılmış - muhtemelen
            // yazım hatası. Gerçek sunucunun hangisini beklediği belli olmadığı için ikisini
            // de kabul ediyoruz, hangisi geldiyse logluyoruz.
            const qrMetni = veri && (veri.qrMetni ?? veri['qrMetni ']);
            if (!veri || !veri.kamikazeBitisZamani || !qrMetni) {
                console.log(`[kamikaze] eksik/hatalı paket: ${JSON.stringify(veri)}`);
                cevap.writeHead(400, { 'Content-Type': 'application/json' });
                return cevap.end(JSON.stringify({ hata: 'kamikazeBitisZamani ve qrMetni zorunlu' }));
            }
            console.log(
                `[kamikaze] KABUL: QR metni = "${qrMetni}", ` +
                `başlangıç=${JSON.stringify(veri.kamikazeBaslangicZamani)}, ` +
                `bitiş=${JSON.stringify(veri.kamikazeBitisZamani)}`
            );
            cevap.writeHead(200, { 'Content-Type': 'application/json' });
            return cevap.end(JSON.stringify({ ok: true }));
        });
    }

    if (istek.method === 'POST' && istek.url === '/api/giris') {
        return govdeOku(istek, (veri) => {
            if (veri && veri.kadi === TEST_KADI && veri.sifre === TEST_SIFRE) {
                console.log(`[giriş] başarılı: ${veri.kadi}`);
                const govde = Buffer.from(JSON.stringify({ takim_numarasi: TEST_TAKIM_NUMARASI }), 'utf8');
                cevap.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': govde.length });
                return cevap.end(govde);
            }
            console.log(`[giriş] BAŞARISIZ: ${veri && veri.kadi}`);
            cevap.writeHead(400, { 'Content-Type': 'application/json' });
            return cevap.end(JSON.stringify({ hata: 'kullanıcı adı veya şifre geçersiz' }));
        });
    }

    if (istek.method === 'POST' && istek.url === '/api/telemetri_gonder') {
        return govdeOku(istek, (veri) => {
            if (!veri || veri.takim_numarasi === undefined) {
                cevap.writeHead(400, { 'Content-Type': 'application/json' });
                return cevap.end(JSON.stringify({ hata: 'takim_numarasi zorunlu' }));
            }

            const simdi = Date.now();
            sonTelemetri.set(veri.takim_numarasi, { veri, alinmaMs: simdi });

            console.log(
                `[telemetri] takım ${veri.takim_numarasi}: ` +
                `${veri.iha_enlem}, ${veri.iha_boylam}  irtifa=${veri.iha_irtifa}m`
            );

            // Dokümandaki örnek (7.3): göndereni HARİÇ tutarak diğer takımların son
            // bilinen verisini "konumBilgileri" olarak döndür. Alan adı farkı dokümana
            // göre: biz "iha_hiz" göndeririz, sunucu geri dönerken "iha_hizi" der.
            const konumBilgileri = [];
            for (const [takim, kayit] of sonTelemetri) {
                if (takim === veri.takim_numarasi) continue;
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

            const govde = Buffer.from(JSON.stringify({ sunucusaati: sunucuSaati(), konumBilgileri }), 'utf8');
            cevap.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': govde.length });
            return cevap.end(govde);
        });
    }

    cevap.writeHead(404, { 'Content-Type': 'application/json' });
    cevap.end(JSON.stringify({ hata: 'bilinmeyen uç' }));
});

sunucu.listen(PORT, () => {
    console.log(`Mock yarışma sunucusu: http://127.0.0.1:${PORT}`);
    console.log(`  GET  /api/sunucusaati`);
    console.log(`  GET  /api/qr_koordinati`);
    console.log(`  GET  /api/hss_koordinatlari`);
    console.log(`  POST /api/giris            (kadi: "${TEST_KADI}", sifre: "${TEST_SIFRE}")`);
    console.log(`  POST /api/telemetri_gonder`);
    console.log(`  POST /api/kamikaze_bilgisi`);
    console.log(`  (test) GET /mock/hss/ac , GET /mock/hss/kapat`);
});
