#!/usr/bin/env python3
"""
KAMİKAZE KÖPRÜSÜ — dive_node'un dalış sonucunu yakalayıp mock sunucuya gönderir.

dive_node.py'ye DOKUNMUYOR, sadece onun zaten yayınladığı iki topic'e abone oluyor:
  /kamikaze_dive_node/dive_state  (String)               - faz durumu
  /kamikaze_dive_node/qr_data     (String, TRANSIENT_LOCAL) - okunan QR metni

"DALIŞ BİTİŞİ" NE ZAMAN? (henüz kesin karar yok, bilinen bir basitleştirme)
dive_node'da dalışın bittiği tek bir an yok - STATE_LEVEL_OUT'a geçiş (başlık
kilitlenir) ile toparlanmanın fiilen bitişi (DALIS_SONU) arasında 1.2-2.5 sn fark
var. Burada DIVING -> LEVEL_OUT geçişini "bitiş" sayıyoruz çünkü QR o anda hâlâ
kadrajda olma ihtimali en yüksek an. Bu dosyanın yazıldığı an itibariyle hakem
brifinginde teyit edilmemiş bir varsayım.

ZAMAN: Bu basit sürümde sunucu-saati senkronu YOK, doğrudan sistem saati kullanılıyor
(mock_sunucu.js da zaten kendi sistem saatini kullanıyor, SITL'de ikisi aynı makinede
olduğu için fark önemsiz - gerçek yarışmada bu kabul edilemez, ayrı bir konu).

Kullanım:
    python3 kamikaze_koprusu.py
"""

import argparse
import time

import rclpy
from rclpy.node import Node
from rclpy.qos import QoSDurabilityPolicy, QoSHistoryPolicy, QoSProfile, QoSReliabilityPolicy
from std_msgs.msg import String

from telemetri_gonderici import HakemOturumu, OturumHatasi

KAMIKAZE_YOLU = '/api/kamikaze_bilgisi'


def zaman_nesnesi(epoch_s):
    t = time.localtime(epoch_s)
    ms = int((epoch_s % 1) * 1000)
    return {'saat': t.tm_hour, 'dakika': t.tm_min, 'saniye': t.tm_sec, 'milisaniye': ms}


class KamikazeKoprusu(Node):
    def __init__(self, sunucu, kadi, sifre):
        super().__init__('kamikaze_koprusu')

        # Giriş AÇILIŞTA yapılıyor, dalış bitince değil: paket dalış bitiminden en geç
        # 2 sn sonra sunucuda olmalı (şartname 6.2), o pencereyi giriş isteğine harcamayalım.
        # Sunucu henüz ayakta değilse 3 sn'de bir tekrar deneniyor.
        self.oturum = HakemOturumu(sunucu, kadi, sifre)
        self._giris_zamanlayici = self.create_timer(3.0, self._giris_dene)
        self._giris_dene()

        self._son_durum = None
        self._dalis_baslangic_s = None
        self._qr_metni = None
        self._gonderildi_bu_dalista = False

        self.create_subscription(String, '/kamikaze_dive_node/dive_state', self._on_durum, 10)

        qr_qos = QoSProfile(
            reliability=QoSReliabilityPolicy.RELIABLE,
            durability=QoSDurabilityPolicy.TRANSIENT_LOCAL,
            history=QoSHistoryPolicy.KEEP_LAST,
            depth=1,
        )
        self.create_subscription(String, '/kamikaze_dive_node/qr_data', self._on_qr, qr_qos)

        self.get_logger().info(f'kamikaze köprüsü hazır, dinleniyor -> {self.oturum.taban}{KAMIKAZE_YOLU}')

    def _on_qr(self, msg):
        self._qr_metni = msg.data
        self.get_logger().info(f'[QR] yakalandı: "{msg.data}"')

    def _on_durum(self, msg):
        yeni, onceki = msg.data, self._son_durum
        self._son_durum = yeni
        if onceki == yeni:
            return
        self.get_logger().info(f'[durum] {onceki} -> {yeni}')

        if yeni == 'DIVING':
            self._dalis_baslangic_s = time.time()
            self._qr_metni = None
            self._gonderildi_bu_dalista = False

        elif yeni == 'LEVEL_OUT' and onceki == 'DIVING':
            self._dalis_bitti()

    def _dalis_bitti(self):
        if self._gonderildi_bu_dalista:
            return
        self._gonderildi_bu_dalista = True

        if not self._qr_metni:
            self.get_logger().warn('LEVEL_OUT oldu ama QR okunmamış - paket GÖNDERİLMİYOR')
            return

        bitis_s = time.time()
        baslangic_s = self._dalis_baslangic_s or bitis_s

        govde = {
            'kamikazeBaslangicZamani': zaman_nesnesi(baslangic_s),
            'kamikazeBitisZamani': zaman_nesnesi(bitis_s),
            'qrMetni': self._qr_metni,
        }
        self._postala(govde)

    def _giris_dene(self):
        if self.oturum.takim is not None:
            self._giris_zamanlayici.cancel()
            return
        try:
            takim = self.oturum.giris()
            self.get_logger().info(f'sunucuya giriş yapıldı: {self.oturum.kadi} -> takım {takim}')
            self._giris_zamanlayici.cancel()
        except (OturumHatasi, OSError) as e:
            self.get_logger().warn(f'giriş yapılamadı, 3 sn sonra tekrar: {e}')

    def _postala(self, govde):
        try:
            durum, metin = self.oturum.post(KAMIKAZE_YOLU, govde, zaman_asimi=2.0)
        except (OturumHatasi, OSError) as e:
            self.get_logger().error(f'kamikaze paketi gönderilemedi: {e}')
            return
        if durum == 200:
            self.get_logger().info(f'mock sunucuya gönderildi: {metin}')
        else:
            self.get_logger().error(f'sunucu {durum} döndü: {metin[:200]}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--sunucu', default='http://127.0.0.1:5000')
    ap.add_argument('--takim', type=int, default=1)
    ap.add_argument('--kadi', help='varsayılan: takim<takim>')
    ap.add_argument('--sifre', help='varsayılan: sifre<takim>')
    args = ap.parse_args()

    rclpy.init()
    node = KamikazeKoprusu(args.sunucu, args.kadi or f'takim{args.takim}',
                           args.sifre or f'sifre{args.takim}')
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        node.destroy_node()
        rclpy.shutdown()


if __name__ == '__main__':
    main()
