#!/usr/bin/env python3
"""
TELEMETRİ GÖNDERİCİ — bir uçağın gerçek ROS2 verisini mock yarışma sunucusuna POST eder.

Kullanım:
    python3 telemetri_gonderici.py --ns uav1 --takim 1
    python3 telemetri_gonderici.py --ns uav2 --takim 2 --hedef http://127.0.0.1:5000/api/telemetri_gonder

--ns              ROS2 ad alanı (ör. uav1 -> /uav1/global_position/global vb.)
--takim           takim_numarasi olarak gönderilecek değer
--hedef           mock sunucunun telemetri ucu
--hz              gönderim hızı (varsayılan 1, dokümanın izin verdiği aralık 1-2 Hz)
--gcs             hurturk-yki arayüzünün adresi, rakip konumlarını buraya iletir (bkz. aşağı)
--mavros-icinde   topic yolu /{ns}/global_position/... DEĞİL /{ns}/mavros/global_position/...
                  ise bunu ekle. Önce `ros2 topic list | grep global_position` ile kontrol et.
--kadi/--sifre    sunucuya giriş bilgisi (doküman madde 5). Verilmezse mock sunucunun
                  kuralı kullanılır: takim<N> / sifre<N>. Gerçek yarışmada hakemlerin
                  verdiği bilgilerle değiştirilmeli.

RAKİP KONUMLARININ ARAYÜZE TAŞINMASI: sunucu cevabındaki konumBilgileri (rakiplerin
konumu) burada sadece okunup haritaya TAŞINIYOR - server.js'in AYRICA kendi başına
hakem sunucusuna POST atmasına gerek yok (aynı takim_numarasi için çift gönderici
olurdu, yarışma günü gerçek sunucuda sorun çıkarabilirdi). Bu yüzden iletim fire-and-
forget: --gcs'e ulaşılamazsa (arayüz kapalı ya da başka makinede) sessizce atlanır,
ana telemetri döngüsünü ASLA etkilemez.

Alan eşlemesi (haberleşme dokümanı madde 7.1) - {onek} = /{ns} ya da /{ns}/mavros:
  iha_enlem/boylam      <- {onek}/global_position/global (NavSatFix)
  iha_irtifa            <- {onek}/global_position/rel_alt (yere göre, AGL)
  iha_yonelme           <- {onek}/global_position/compass_hdg
  iha_dikilme/yatis     <- {onek}/nav_controller_output/output (nav_pitch/nav_roll, derece)
  iha_hiz               <- {onek}/vfr_hud (groundspeed, m/s - "yön belirtmemeli" diyor, zaten skaler)
  iha_batarya           <- {onek}/battery (percentage, 0-1 -> yüzdeye çevrildi)
  iha_otonom            <- {onek}/state (mode AUTO/GUIDED/RTL/LOITER kümesindeyse 1)

BİLİNEN BASİTLEŞTİRME: gps_saati için GPS'ten değil sistem saatinden üretiyoruz.
Doküman "gps_saati doğrudan hava aracından gelen saat bilgisi olmalı" diyor - bu script
o şartı KARŞILAMIYOR, sadece mekanizmayı (gönder/al) test ediyor. Gerçek entegrasyonda
düzeltilmesi gerekir.

iha_kilitlenme ve hedef_* alanları bu testte hep 0 - kilitlenme tarafı henüz yok.
"""

import argparse
import http.cookiejar
import json
import time
import urllib.error
import urllib.parse
import urllib.request

import rclpy
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import NavSatFix, BatteryState
from std_msgs.msg import Float64, String
from mavros_msgs.msg import NavControllerOutput, VfrHud, State

OTONOM_MODLAR = {'AUTO', 'GUIDED', 'RTL', 'LOITER', 'CIRCLE'}


class OturumHatasi(Exception):
    pass


class HakemOturumu:
    """Hakem sunucusuyla oturumlu HTTP (doküman madde 5).

    Giriş yapılmadan atılan isteklere sunucu 401 döner. Oturum çerezle taşınıyor
    (doküman nasıl taşındığını söylemiyor - mock_sunucu.js'deki varsayım bu).
    kamikaze_koprusu.py de bu sınıfı buradan import ediyor; ayrı modüle konmadı ki
    bu dosya tek başına kopyalanıp başka makinede çalıştırılabilsin.
    """

    def __init__(self, taban, kadi, sifre):
        self.taban = taban.rstrip('/')
        self.kadi = kadi
        self.sifre = sifre
        self.takim = None
        self._acici = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def _istek(self, yol, govde, zaman_asimi):
        istek = urllib.request.Request(
            self.taban + yol, data=json.dumps(govde).encode('utf-8'),
            headers={'Content-Type': 'application/json'}, method='POST',
        )
        try:
            with self._acici.open(istek, timeout=zaman_asimi) as cevap:
                return cevap.status, cevap.read().decode('utf-8')
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode('utf-8', 'replace')

    def giris(self, zaman_asimi=2.0):
        durum, metin = self._istek('/api/giris', {'kadi': self.kadi, 'sifre': self.sifre}, zaman_asimi)
        if durum != 200:
            self.takim = None
            raise OturumHatasi(f'giriş reddedildi ({durum}): {metin}')
        self.takim = json.loads(metin).get('takim_numarasi')
        return self.takim

    def post(self, yol, govde, zaman_asimi=1.0):
        """(durum_kodu, cevap_metni) döner. Ağ hataları (URLError/OSError) yukarı çıkar."""
        if self.takim is None:
            self.giris()
        durum, metin = self._istek(yol, govde, zaman_asimi)
        if durum == 401:
            # Sunucu yeniden başlatıldıysa oturum kaybolur. Madde 5: "Bağlantı kopması
            # durumunda tekrardan oturum açılabilir." Bir kez yeniden girip tekrar dene.
            self.giris()
            durum, metin = self._istek(yol, govde, zaman_asimi)
        return durum, metin


class TelemetriGonderici(Node):
    def __init__(self, ns, takim, hedef, hz, gcs, mavros_icinde, kadi, sifre):
        super().__init__(f'telemetri_gonderici_{takim}')
        self.ns = ns
        self.takim = takim
        self.hedef = hedef
        self.gcs = gcs.rstrip('/')

        parca = urllib.parse.urlsplit(hedef)
        self.telemetri_yolu = parca.path
        self.oturum = HakemOturumu(f'{parca.scheme}://{parca.netloc}', kadi, sifre)
        # Üç farklı kurulum görüldü:
        #  1) /uav1/global_position/...        (bizim baslat.sh, çoklu araç)
        #  2) /uav1/mavros/global_position/...  (MAVROS'un kendi varsayılan namespace deseni)
        #  3) /mavros/global_position/...       (tek araçlı, namespace YOK - --ns verilmezse)
        if not ns:
            self.onek = '/mavros'
        elif mavros_icinde:
            self.onek = f'/{ns}/mavros'
        else:
            self.onek = f'/{ns}'

        # Sunucunun döndürdüğü rakip konumlarını ROS'a da çıkar. ABONESİ:
        # sunucu_rakip_koprusu (ros_calisma/q_py_pkg) -- bu listeyi takım
        # başına ayrı MAVROS biçimli topic'lere çevirip gpspuanlama ile
        # uav_takip_node'un okuyabileceği hale getiriyor.
        #
        # Burada SADECE ham liste çıkıyor, hiçbir yorumlama yok (irtifa
        # referansı, namespace düzeni, bayatlama eşiği hepsi köprüde).
        # Sebep: bu süreç yarışmada PUANLANAN telemetrimizi gönderiyor;
        # dönüşüm ayarları burada olsa her denemede bu sürecin yeniden
        # başlatılması gerekirdi - uçuş sırasında en son yeniden başlatmak
        # isteyeceğin süreç bu.
        self.rakip_pub = self.create_publisher(String, '/sunucu/konum_bilgileri', 10)

        self.enlem = None
        self.boylam = None
        self.irtifa = None
        self.yonelme = None
        self.dikilme = 0.0
        self.yatis = 0.0
        self.hiz = 0.0
        self.batarya = 0.0
        self.otonom = 0

        self._gonderilen = 0
        self._basarili = 0
        self._hatali = 0

        o = self.onek
        self.create_subscription(NavSatFix, f'{o}/global_position/global', self._on_global, qos_profile_sensor_data)
        self.create_subscription(Float64, f'{o}/global_position/rel_alt', self._on_rel_alt, qos_profile_sensor_data)
        self.create_subscription(Float64, f'{o}/global_position/compass_hdg', self._on_hdg, qos_profile_sensor_data)
        self.create_subscription(NavControllerOutput, f'{o}/nav_controller_output/output', self._on_nav, 10)
        self.create_subscription(VfrHud, f'{o}/vfr_hud', self._on_vfr, 10)
        self.create_subscription(BatteryState, f'{o}/battery', self._on_battery, qos_profile_sensor_data)
        self.create_subscription(State, f'{o}/state', self._on_state, 10)

        self.create_timer(1.0 / hz, self._gonder)
        self.get_logger().info(f'takım {takim} ({o}/...) -> {hedef}  ({hz} Hz)')

    def _on_global(self, msg):
        self.enlem = msg.latitude
        self.boylam = msg.longitude

    def _on_rel_alt(self, msg):
        self.irtifa = msg.data

    def _on_hdg(self, msg):
        self.yonelme = msg.data

    def _on_nav(self, msg):
        self.dikilme = msg.nav_pitch
        self.yatis = msg.nav_roll

    def _on_vfr(self, msg):
        self.hiz = msg.groundspeed

    def _on_battery(self, msg):
        if msg.percentage == msg.percentage:  # NaN kontrolü
            self.batarya = msg.percentage * 100.0

    def _on_state(self, msg):
        self.otonom = 1 if msg.mode in OTONOM_MODLAR else 0

    def _gonder(self):
        if self.enlem is None or self.irtifa is None or self.yonelme is None:
            self.get_logger().warn('henüz GPS/irtifa/yönelme verisi gelmedi, bekleniyor...')
            return

        govde = {
            'takim_numarasi': self.takim,
            'iha_enlem': round(self.enlem, 7),
            'iha_boylam': round(self.boylam, 7),
            'iha_irtifa': round(self.irtifa, 1),
            'iha_dikilme': round(max(-90, min(90, self.dikilme)), 1),
            'iha_yonelme': round(self.yonelme % 360, 1),
            'iha_yatis': round(max(-90, min(90, self.yatis)), 1),
            'iha_hiz': round(self.hiz, 1),
            'iha_batarya': round(self.batarya, 1),
            'iha_otonom': self.otonom,
            'iha_kilitlenme': 0,
            'hedef_merkez_X': 0, 'hedef_merkez_Y': 0, 'hedef_genislik': 0, 'hedef_yukseklik': 0,
            'gps_saati': self._gps_saati_yaklasik(),
        }

        self._gonderilen += 1
        try:
            if self.oturum.takim is None:
                gelen = self.oturum.giris()
                self.get_logger().info(f'[takım {self.takim}] giriş yapıldı ({self.oturum.kadi})')
                if gelen != self.takim:
                    # Sunucu oturumun takımıyla paketteki takim_numarasi'nı karşılaştırıyor;
                    # uyuşmazsa her paket 400 alır. Sessizce sürmesin diye burada bağırıyoruz.
                    self.get_logger().error(
                        f'giriş takım {gelen} olarak yapıldı ama --takim {self.takim} - '
                        f'paketler reddedilecek, --kadi/--sifre ya da --takim yanlış')
            durum, metin = self.oturum.post(self.telemetri_yolu, govde)
        except OturumHatasi as e:
            self._hatali += 1
            self.get_logger().error(f'[takım {self.takim}] {e}')
            return
        except OSError as e:  # URLError ve zaman aşımı dahil
            self._hatali += 1
            self.get_logger().error(f'[takım {self.takim}] sunucuya ulaşılamadı: {e}')
            return

        if durum != 200:
            self._hatali += 1
            if durum == 400 and metin.strip() == '3':
                # Doküman madde 7: 2 Hz üstü telemetri -> 400 + içerik "3".
                self.get_logger().warn(f'[takım {self.takim}] hız sınırı (2 Hz) aşıldı, paket reddedildi')
            else:
                self.get_logger().error(f'[takım {self.takim}] sunucu {durum} döndü: {metin[:200]}')
            return

        self._basarili += 1
        rakipler = json.loads(metin).get('konumBilgileri', [])
        self._gcs_ye_ilet(rakipler)
        self._rosa_yayinla(rakipler)
        if self._gonderilen % 5 == 1:  # spam etmesin diye her 5 göndermede bir logla
            self.get_logger().info(
                f'[takım {self.takim}] gönderildi #{self._gonderilen} '
                f'({govde["iha_enlem"]:.6f}, {govde["iha_boylam"]:.6f}) '
                f'- cevapta {len(rakipler)} rakip var'
            )

    def _rosa_yayinla(self, rakipler):
        """Rakip listesini /sunucu/konum_bilgileri topic'ine basar.

        BOŞ LİSTE DE YAYINLANIR (_gcs_ye_ilet'in aksine, o erken dönüyor):
        köprü tarafında "artık rakip görmüyorum" bilgisi anlamlı - sunucu
        listeyi boşaltmışsa bunu bilmesi gerekiyor. Boş listede köprü
        hiçbir topic'e yayın yapmaz, gpspuanlama da kendi bayatlama
        eşiğiyle hedefi doğal olarak düşürür.
        """
        self.rakip_pub.publish(String(data=json.dumps({'konumBilgileri': rakipler})))

    def _gcs_ye_ilet(self, rakipler):
        if not rakipler:
            return
        try:
            istek = urllib.request.Request(
                f'{self.gcs}/api/rakip_konumlari_bildir',
                data=json.dumps({'konumBilgileri': rakipler}).encode('utf-8'),
                headers={'Content-Type': 'application/json'}, method='POST',
            )
            urllib.request.urlopen(istek, timeout=0.5)
        except Exception:
            pass  # arayüz kapalı/başka makinede olabilir - ana gönderimi etkilemesin

    @staticmethod
    def _gps_saati_yaklasik():
        t = time.gmtime()
        ms = int((time.time() % 1) * 1000)
        return {'saat': t.tm_hour, 'dakika': t.tm_min, 'saniye': t.tm_sec, 'milisaniye': ms}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ns', default='', help='ROS2 ad alanı, ör. uav1 (boş bırakılırsa /mavros/... kullanılır)')
    ap.add_argument('--takim', type=int, required=True)
    ap.add_argument('--hedef', default='http://127.0.0.1:5000/api/telemetri_gonder')
    ap.add_argument('--hz', type=float, default=1.0)
    ap.add_argument('--gcs', default='http://127.0.0.1:3000', help='hurturk-yki arayüzünün adresi')
    ap.add_argument('--mavros-icinde', action='store_true',
                     help='topic yolu /{ns}/mavros/... ise bunu ekle (varsayılan: /{ns}/...)')
    ap.add_argument('--kadi', help='giriş kullanıcı adı (varsayılan: takim<takim>)')
    ap.add_argument('--sifre', help='giriş şifresi (varsayılan: sifre<takim>)')
    args = ap.parse_args()

    kadi = args.kadi or f'takim{args.takim}'
    sifre = args.sifre or f'sifre{args.takim}'

    rclpy.init()
    node = TelemetriGonderici(args.ns, args.takim, args.hedef, args.hz, args.gcs,
                              args.mavros_icinde, kadi, sifre)
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.get_logger().info(
            f'bitti: {node._gonderilen} gönderim, {node._basarili} başarılı, {node._hatali} hatalı'
        )
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
