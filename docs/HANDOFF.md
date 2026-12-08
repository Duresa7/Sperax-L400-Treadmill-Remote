# Handoff: Lysole L400 Walking Pad — Custom Remote Project

## Goal
Build a replacement controller for a Lysole walking pad whose 433 MHz remote was lost. The treadmill has **no physical speed/start buttons** — only a power switch. Plan: control it over **Bluetooth LE** from a laptop (prototype) and then an **ESP32-S3 touchscreen** (final remote).

## Device identity (confirmed from FCC filing)
| Field | Value |
|---|---|
| Brand / model | Lysole L400 "Treadmill Walk" |
| Amazon ASIN | B0DFLSXYQ2 (seller storefront "Lysole P1") |
| OEM | Jiangxi Zhanzhi Health Science & Technology Co., Ltd. |
| FCC ID | 2BLEJ-L400 (granted 2024-10-21, Part 15.231, class DSC) |
| Internal ref | DXD63A (manual title); docs authored by "HIAPAD" |
| Electrical | 110–120 V / 60 Hz / 6.0 A / 550 W; 0.6–3.8 mph |
| Companion app | **Sperax Fitness** (iOS/Android) — Bluetooth |
| BLE present? | Yes — manual describes Bluetooth app control. (Correction: the "2480 MHz max operating frequency" line in test report MTEB24090311-R is lab boilerplate; that report's EUT is the 3 V 433 MHz *remote*, so it is not evidence of BLE.) The treadmill's BLE module likely has its own FCC ID / module label on the controller board — reading it would identify the chip/vendor protocol. |

FCC docs: https://fccid.io/2BLEJ-L400 (manual, internal photos, test report MTEB24090311-R). Schematics / block diagram / operational description are confidential.

## Manual facts that matter
- **Remote pairing:** hold **+** on remote while switching treadmill power ON → beeps until display shows `0:00` = paired.
- **Unpair:** hold **−** while powering on → display shows `0`.
- Must be done **within 10 s of power-on**. Paired = only that remote works; unpaired = any compatible remote works.
- **Remote buttons:** `+` (speed up, 0.1 mph steps), `−`, `MODE` (time / distance / calorie countdown), `▷` START/STOP.
- **Sleep:** after 10 min idle, display off; manual says *press any remote button to wake*. Without a remote → power-cycle with the switch.
- **App:** phone Bluetooth on; in Sperax tap **"+"** (top-right of Home) to add device. Don't pair via phone OS Bluetooth settings. Only **one phone connected at a time**. App disconnects after 5–10 min inactivity.
- Error codes: E02 over-voltage, E03 over-current, E04 motor/controller voltage, E06 panel↔controller comms, E0C power transistor.

## Original remote RF analysis (from FCC internal photos + test report)
- 4 tactile buttons, 2×AAA.
- Unmarked SOP-8 MCU + unmarked SOT-23-6 RF TX + **13.560 MHz crystal** (×32 = 433.92 MHz) → classic cheap OOK transmitter design.
- Test report says "FSK" on cover but "ASK" in bandwidth/dwell tables and computes on/off pulse duty → **most likely OOK**.
- 20 dB bandwidth ≈ 68 kHz. Burst ≈ 0.22 s per press.
- Frame: **40 pulses** = 26 × 0.25 ms + 14 × 0.80 ms, period **54.6 ms**. Looks like PWM, ~1.05 ms/bit, 40 bits + sync gap.
- Custom MCU firmware (not stock EV1527 24-bit). Content (ID / key code / checksum) **unknown** — needs a capture from a real remote. **433 MHz path is parked** until a physical remote is obtained (then: RTL-SDR + URH/rtl_433 to capture, CC1101 on ESP32 to replay).

## User hardware
- **Waveshare ESP32-S3 5" capacitive touch display** (1024×600, Wi-Fi + BLE 5, onboard antenna) → target for the final touchscreen remote (NimBLE-Arduino + LVGL).
- **Freenove FNK0047B** ESP32-WROVER kit (camera, Wi-Fi + BT) → prototyping with physical buttons.
- Laptop (Python + `bleak`), phone. No SDR or 433 MHz module yet.
- User background: cybersecurity student; comfortable with tooling (Wireshark, adb, JADX/Ghidra if needed).

## Plan / status
- [ ] **Step 0 — Get Sperax working once:** power-cycle treadmill (switch off/on), connect immediately in Sperax via "+". (Earlier attempt failed — likely asleep, wrong pairing method, or another phone connected.)
- [ ] **Step 1 — Recon:** nRF Connect (phone) or `recon_ble.py` (laptop) → list GATT services.
  - If **FTMS 0x1826** present: use standard control point **0x2AD9** (enable indications first). Opcodes: `00` request control, `07` start/resume, `08 01` stop, `08 02` pause, `02 <uint16 LE, 0.01 km/h>` set speed. Telemetry: Treadmill Data **0x2ACD** notifications. Watch for a vendor unlock handshake (KingSmith Z1 gates FTMS this way).
  - If **custom service**: go to Step 2.
- [ ] **Step 2 — Capture app traffic (Android preferred):** Developer options → enable *Bluetooth HCI snoop log* → toggle BT → in Sperax do one action at a time (connect, start, speed+ ×3, speed−, stop), note order → `adb bugreport bug.zip` → extract `btsnoop_hci.log` → Wireshark filters: writes `btatt.opcode == 0x12 || btatt.opcode == 0x52`, notifications `btatt.opcode == 0x1b`. Diff the speed packets to find value/checksum fields. If stuck on checksum: **JADX** on Sperax APK (search UUIDs / packet builders); Ghidra only if logic is in native `.so`.
- [ ] **Step 3 — Prototype on laptop** with `bleak` (replay/compose packets).
- [ ] **Step 4 — Port to ESP32-S3:** NimBLE-Arduino central + LVGL UI (big STOP, Start, Speed ±, live speed/time/distance from notifications).
- [ ] Optional: smart plug via Home Assistant to power-cycle/wake the treadmill from sleep.

## Safety requirements for any controller code
- STOP must be the largest, always-visible control.
- On BLE disconnect while belt is running: attempt reconnect + send stop; warn loudly on screen.
- Never test with someone on the belt until start/stop is verified. Keep the power switch within reach.
- Treat speed limits as 0.6–3.8 mph (≈1.0–6.1 km/h); clamp all speed commands.

## Prior art
- ph4-walkingpad (KingSmith BLE protocol RE): https://github.com/ph4r05/ph4-walkingpad
- SupeRun walking pad BLE RE + Android app: https://github.com/hdxsfbr/walkingpad
- pyftms (Python FTMS client): https://github.com/dudanov/pyftms
- ESPHome treadmill FTMS on ESP32-S3: https://github.com/samsonovss/ESPHome-Treadmill-FTMS
- qdomyos-zwift / QZ app (supports many generic treadmills)

## Fallbacks
- Replacement remote from seller (Amazon order page → Contact seller; cite model L400 / DXD63A / FCC ID 2BLEJ-L400). Pair by holding + at power-on.
- Ask Sperax support (app vendor).
- Generic walking-pad remotes (Sperax Q1 / HomeFitnessCode etc.) are a gamble — different OEM.

## Immediate next action
Run Step 0, then Step 1. Paste the GATT service/characteristic list into the session so the controller can be written for FTMS or the custom protocol.
