#!/usr/bin/env python3
"""
TELEMETRİ GÖNDERİCİ — bir uçağın gerçek ROS2 verisini mock yarışma sunucusuna POST eder.

Kullanım:
    python3 telemetri_gonderici.py --ns uav1 --takim 1
    python3 telemetri_gonderici.py --ns uav2 --takim 2 --hedef http://127.0.0.1:5000/api/telemetri_gonder

--ns          ROS2 ad alanı (ör. uav1 -> /uav1/global_position/global vb.)
--takim       takim_numarasi olarak gönderilecek değer
--hedef       mock sunucunun telemetri ucu
--hz          gönderim hızı (varsayılan 1, dokümanın izin verdiği aralık 1-2 Hz)

Alan eşlemesi (haberleşme dokümanı madde 7.1):
  iha_enlem/boylam      <- /{ns}/global_position/global (NavSatFix)
  iha_irtifa            <- /{ns}/global_position/rel_alt (yere göre, AGL)
  iha_yonelme           <- /{ns}/global_position/compass_hdg
  iha_dikilme/yatis     <- /{ns}/nav_controller_output/output (nav_pitch/nav_roll, derece)
  iha_hiz               <- /{ns}/vfr_hud (groundspeed, m/s - "yön belirtmemeli" diyor, zaten skaler)
  iha_batarya           <- /{ns}/battery (percentage, 0-1 -> yüzdeye çevrildi)
  iha_otonom            <- /{ns}/state (mode AUTO/GUIDED/RTL/LOITER kümesindeyse 1)

BİLİNEN BASİTLEŞTİRME: gps_saati için GPS'ten değil sistem saatinden üretiyoruz.
Doküman "gps_saati doğrudan hava aracından gelen saat bilgisi olmalı" diyor - bu script
o şartı KARŞILAMIYOR, sadece mekanizmayı (gönder/al) test ediyor. Gerçek entegrasyonda
düzeltilmesi gerekir.

iha_kilitlenme ve hedef_* alanları bu testte hep 0 - kilitlenme tarafı henüz yok.
"""

import argparse
import json
import time
import urllib.error
import urllib.request

import rclpy
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import NavSatFix, BatteryState
from std_msgs.msg import Float64
from mavros_msgs.msg import NavControllerOutput, VfrHud, State

OTONOM_MODLAR = {'AUTO', 'GUIDED', 'RTL', 'LOITER', 'CIRCLE'}


class TelemetriGonderici(Node):
    def __init__(self, ns, takim, hedef, hz):
        super().__init__(f'telemetri_gonderici_{takim}')
        self.ns = ns
        self.takim = takim
        self.hedef = hedef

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

        self.create_subscription(NavSatFix, f'/{ns}/global_position/global', self._on_global, qos_profile_sensor_data)
        self.create_subscription(Float64, f'/{ns}/global_position/rel_alt', self._on_rel_alt, qos_profile_sensor_data)
        self.create_subscription(Float64, f'/{ns}/global_position/compass_hdg', self._on_hdg, qos_profile_sensor_data)
        self.create_subscription(NavControllerOutput, f'/{ns}/nav_controller_output/output', self._on_nav, 10)
        self.create_subscription(VfrHud, f'/{ns}/vfr_hud', self._on_vfr, 10)
        self.create_subscription(BatteryState, f'/{ns}/battery', self._on_battery, qos_profile_sensor_data)
        self.create_subscription(State, f'/{ns}/state', self._on_state, 10)

        self.create_timer(1.0 / hz, self._gonder)
        self.get_logger().info(f'takım {takim} ({ns}) -> {hedef}  ({hz} Hz)')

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
        veri = json.dumps(govde).encode('utf-8')
        istek = urllib.request.Request(
            self.hedef, data=veri, headers={'Content-Type': 'application/json'}, method='POST',
        )
        try:
            with urllib.request.urlopen(istek, timeout=1.0) as cevap:
                sonuc = json.loads(cevap.read().decode('utf-8'))
                self._basarili += 1
                rakipler = sonuc.get('konumBilgileri', [])
                if self._gonderilen % 5 == 1:  # spam etmesin diye her 5 göndermede bir logla
                    self.get_logger().info(
                        f'[takım {self.takim}] gönderildi #{self._gonderilen} '
                        f'({govde["iha_enlem"]:.6f}, {govde["iha_boylam"]:.6f}) '
                        f'- cevapta {len(rakipler)} rakip var'
                    )
        except urllib.error.URLError as e:
            self._hatali += 1
            self.get_logger().error(f'[takım {self.takim}] sunucuya ulaşılamadı: {e}')

    @staticmethod
    def _gps_saati_yaklasik():
        t = time.gmtime()
        ms = int((time.time() % 1) * 1000)
        return {'saat': t.tm_hour, 'dakika': t.tm_min, 'saniye': t.tm_sec, 'milisaniye': ms}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ns', required=True, help='ROS2 ad alanı, ör. uav1')
    ap.add_argument('--takim', type=int, required=True)
    ap.add_argument('--hedef', default='http://127.0.0.1:5000/api/telemetri_gonder')
    ap.add_argument('--hz', type=float, default=1.0)
    args = ap.parse_args()

    rclpy.init()
    node = TelemetriGonderici(args.ns, args.takim, args.hedef, args.hz)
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
