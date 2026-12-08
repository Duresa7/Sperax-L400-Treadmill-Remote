# Lysole L400 walking pad: replacement remote

The 433 MHz remote is lost and the treadmill has no speed/start buttons. This project drives it over **Bluetooth LE**: first from a laptop (Python + `bleak`), then from a Waveshare ESP32-S3 5" touchscreen.

Full background, device identity, RF analysis and plan: [docs/HANDOFF.md](docs/HANDOFF.md).
FCC reference material (FCC ID 2BLEJ-L400): [docs/fcc/](docs/fcc/).

## Setup (Windows)

```powershell
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
```

## Step 1: recon (read-only)

1. Close the Sperax app or turn off phone Bluetooth. The pad likely accepts only one connection and stops advertising while connected.
2. Power-cycle the treadmill with its switch. It sleeps after about 10 minutes idle.
3. Scan:
   ```powershell
   .venv\Scripts\python tools\recon_ble.py scan
   ```
   Likely treadmills are marked `**`. If nothing is marked, scan once with the treadmill off and once with it on, and compare the lists.
4. Dump the GATT tree and log notifications for 30 s:
   ```powershell
   .venv\Scripts\python tools\recon_ble.py dump <ADDRESS> --listen 30
   ```
   Results are saved to `recon/gatt_<addr>_<time>.json`. Commit that file, because it is what the controller gets built from.

## Step 1b: if FTMS (0x1826) is present

```powershell
.venv\Scripts\python tools\ftms_ctl.py -v      # finds SPERAX_L400_* by name
```

The controller clamps speed to 0.6–3.8 mph. An **empty Enter sends STOP**, `quit` and Ctrl+C send STOP before disconnecting, and if the connection drops while the belt was commanded to run, it reconnects and sends STOP.

**Nobody on the belt** until start and stop are verified. Keep the power switch within reach.

## Step 2: if it uses a custom service

Capture Sperax traffic with the Android HCI snoop log (see HANDOFF Step 2). Put raw captures in `captures/`, which is git-ignored because they can contain other devices and pairing keys.

## Status

- [x] Recon script (`tools/recon_ble.py`), tested scanning on the laptop
- [x] FTMS controller (`tools/ftms_ctl.py`), not yet tested against the treadmill
- [x] Treadmill found: `SPERAX_L400_70A60F`, advertises FTMS 0x1826 (see [recon/advertisement.md](recon/advertisement.md))
- [ ] Dump GATT (confirm control point 0x2AD9 and any vendor service)
- [ ] Verify start/stop/speed with nobody on the belt
- [ ] ESP32-S3 port (NimBLE-Arduino + LVGL)
