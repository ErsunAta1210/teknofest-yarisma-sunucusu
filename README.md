# teknofest-yarisma-sunucusu

[![ROS 2 Jazzy](https://img.shields.io/badge/ROS_2-Jazzy-22314E?logo=ros&logoColor=white)](https://docs.ros.org/en/jazzy/)
[![ArduPlane / MAVROS](https://img.shields.io/badge/Autopilot-ArduPlane_%2B_MAVROS-0B6FA4)](https://ardupilot.org/plane/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18_Zero--Dep-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

**Zero-dependency Mock Competition Referee Server, Deterministic 40-Aircraft Kinematic Swarm Simulator, and ROS 2 / MAVROS Telemetry Bridges for Autonomous Fixed-Wing Fighter UAVs.**

---

## Why This Project Exists (Ecosystem Gap)

In multi-UAV fixed-wing aerial robotics competitions (such as the **TEKNOFEST Fighter UAV** challenge), autonomous pursuit, target-scoring, Air-Defense Zone (*HSS*) avoidance, and steep kamikaze dive nodes depend entirely on a central **Competition Referee Server** (`1–2 Hz` HTTP JSON telemetry exchange across ~40 simultaneous aircraft).

However, engineering teams face two major bottlenecks prior to flight day:
1. **No offline referee server:** Teams cannot test session authentication, strict `2 Hz` rate-limiting, packet staleness (`zaman_farki`), or dynamic Air-Defense Zone activation before arriving at the competition airfield.
2. **Gazebo SITL hardware limits:** Full physics simulation (`ArduPlane SITL + Gazebo Harmonic`) struggles beyond 3–4 fixed-wing aircraft on a standard workstation, making it impossible to benchmark target-selection hysteresis, pursuit-time estimation, and dogfight scoring under realistic **40-aircraft** traffic.

**`teknofest-yarisma-sunucusu`** solves both problems in a lightweight, reproducible toolkit:
* **`mock_sunucu.js`** — Spec-compliant HTTP referee server (`Node.js` stdlib only, zero `npm` dependencies) with session cookies, `500 ms` (`2 Hz`) per-team rate limiting, live Air-Defense Zone toggles, and per-team packet-drop fault injection.
* **`sentetik_rakipler.js`** — Seeded (`mulberry32` PRNG), repeatable **10 Hz coordinated-turn kinematic fixed-wing swarm generator** (`turn_rate = g * tan(roll) / v`, soft geofence, randomized `0–1000 ms` reporting phase offsets, plus edge-case grounded and high-speed aircraft) to benchmark 40-UAV dogfight algorithms deterministically.
* **`telemetri_gonderici.py`** — ROS 2 (`rclpy`) + MAVROS telemetry client that bridges live `ArduPlane` state to `/api/telemetri_gonder` and fans out rival fleet positions (`/sunucu/konum_bilgileri`) and latched Air-Defense Zones (`/sunucu/hss`).
* **`kamikaze_koprusu.py`** — Non-intrusive ROS 2 mission reporter that monitors autonomous dive state transitions (`DIVING -> LEVEL_OUT`) and `TRANSIENT_LOCAL` QR payloads to submit `/api/kamikaze_bilgisi` within the strict competition time window.

---

## Architecture

```mermaid
flowchart LR
    subgraph SITL["ArduPlane SITL / Real Pixhawk + MAVROS"]
        UAV1["Own UAV (/uav1/*)"]
        UAVN["Rival SITL UAVs (/uav2..N/*)"]
        DIVE["Autonomous Dive & QR Nodes\n(~/dive_state, ~/qr_data)"]
    end

    subgraph BRIDGES["ROS 2 Bridges (Python / rclpy)"]
        TG1["telemetri_gonderici.py\n(Own Team — Publishes Replies)"]
        TGN["telemetri_gonderici.py\n(--sadece-gonder)"]
        KK["kamikaze_koprusu.py"]
    end

    subgraph SERVER["Mock Referee Server (Node.js :5000)"]
        MS["mock_sunucu.js\nAuth + 2 Hz Rate Limit + Fault Injection"]
        SF["sentetik_rakipler.js\nSeeded 36+ Kinematic Fixed-Wing Swarm"]
        SF --> MS
    end

    subgraph AUTONOMY["Downstream ROS 2 Autonomy & GCS"]
        SCORE["Multi-UAV Target Scoring\n& Pursuit Controller"]
        GCS["Ground Control Station"]
    end

    UAV1 --> TG1
    UAVN --> TGN
    DIVE --> KK

    TG1 <-->|"POST /api/telemetri_gonder\nGET /api/hss_koordinatlari"| MS
    TGN -->|"POST /api/telemetri_gonder"| MS
    KK -->|"POST /api/kamikaze_bilgisi"| MS

    TG1 -->|"/sunucu/konum_bilgileri\n/sunucu/hss"| SCORE
    TG1 -.->|"Optional HTTP Forward"| GCS
```

---

## Quickstart

### 1. Start the Mock Referee Server (+ Deterministic 36-Aircraft Swarm)
Requires only `node >= 18` (no `npm install` needed):

```bash
# Standard mode (SITL aircraft only)
node mock_sunucu.js

# 40-UAV benchmark mode: 4 SITL aircraft + 36 deterministic synthetic rivals (seed = 42)
MOCK_SENTETIK=36 MOCK_SENTETIK_TOHUM=42 node mock_sunucu.js
```

### 2. Run the ROS 2 MAVROS Telemetry Sender
Requires **ROS 2 Jazzy** (or Humble) and `mavros_msgs`:

```bash
source /opt/ros/jazzy/setup.bash

# Own aircraft (sends telemetry AND publishes rival list + HSS zones to ROS 2)
python3 telemetri_gonderici.py --ns uav1 --takim 1 --hz 1

# Additional SITL rival aircraft (sends telemetry only, with random phase offset)
python3 telemetri_gonderici.py --ns uav2 --takim 2 --hz 1 --sadece-gonder
```

### 3. Run the Autonomous Dive / QR Reporter Bridge
```bash
source /opt/ros/jazzy/setup.bash
python3 kamikaze_koprusu.py
```

---

## API & Live Simulation Controls

### Specification Endpoints
| Method & Path | Description |
| :--- | :--- |
| `POST /api/giris` | Authenticates `{"kadi": "takimN", "sifre": "sifreN"}` and issues session cookie |
| `GET /api/sunucusaati` | Returns server clock (`gun, saat, dakika, saniye, milisaniye`) |
| `GET /api/qr_koordinati` | Returns target GPS coordinates (`qrEnlem, qrBoylam`) for autonomous dive |
| `GET /api/hss_koordinatlari` | Returns active Air-Defense / jamming zones (`hss_koordinat_bilgileri`) |
| `POST /api/telemetri_gonder` | Enforces `<= 2 Hz` (`500 ms`) per-team limit; returns server clock + all rival positions (`konumBilgileri`) with realistic `zaman_farki` age |
| `POST /api/kilitlenme_bilgisi` | Validates and records visual dogfight lock-on reports |
| `POST /api/kamikaze_bilgisi` | Validates and records autonomous QR dive completion reports |

### Live Fault-Injection & Scenario Endpoints
| Method & Path | Purpose in Testing |
| :--- | :--- |
| `GET /mock/durum` | Inspects active teams, synthetic fleet state, recorded locks, and HSS status |
| `GET /mock/sentetik/<count>` | Dynamically spawns or resizes the synthetic fixed-wing rival fleet (`0` disables) |
| `GET /mock/hss/ac` / `kapat` | Activates or clears Air-Defense Zones mid-flight to test dynamic path/scoring avoidance |
| `GET /mock/takim/<id>/dur` | Freezes a team's outgoing feed in `konumBilgileri` without killing its process (tests stale-telemetry rejection) |
| `GET /mock/takim/<id>/devam` | Restores a frozen team back into `konumBilgileri` |

---

## Türkçe Özet

TEKNOFEST Savaşan İHA haberleşme şartnamesindeki uçları birebir taklit eden **sıfır bağımlılıklı mock hakem sunucusu (`mock_sunucu.js`)**, 40 uçaklı yoğun it dalaşı senaryolarını tek bilgisayarda tekrarlanabilir tohumla (*seed*) sınamak için geliştirilmiş **koordineli dönüş kinematikli sentetik rakip filosu (`sentetik_rakipler.js`)** ve **ROS 2 / MAVROS köprü düğümleri (`telemetri_gonderici.py`, `kamikaze_koprusu.py`)**.

* **Çalıştırma:** `MOCK_SENTETIK=36 MOCK_SENTETIK_TOHUM=42 node mock_sunucu.js`
* **Canlı HSS Aç/Kapat:** `curl http://127.0.0.1:5000/mock/hss/ac`
* **Bayat Veri Testi:** `curl http://127.0.0.1:5000/mock/takim/2/dur`

---

## License

Released under the [MIT License](./LICENSE).
