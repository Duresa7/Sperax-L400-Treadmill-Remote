# L400 Remote

**Lost the remote for your Lysole L400 (Sperax) walking pad?** Control it over Bluetooth instead: from your browser, or with a small touchscreen remote.

[![CI](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/actions/workflows/ci.yml/badge.svg)](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/actions/workflows/ci.yml)

## Pick what you have

| You have | What you get | Guide |
|---|---|---|
| **A computer** with Bluetooth (Windows, Mac or Linux) and Chrome or Edge | The remote in a browser window. Nothing to buy. | [Use your computer](docs/setup-browser.md) |
| **A Waveshare ESP32-S3-Touch-LCD-5B** (5" touchscreen) | A dedicated remote with big buttons. Installs from your browser in one click. | [Touchscreen remote](docs/setup-waveshare.md) |
| **A Freenove ESP32 kit (FNK0047)** and some patience | Four physical buttons and a small LCD on a breadboard. | [Button remote](docs/setup-freenove.md) |

**Fastest start:** download **[L400-Remote.zip](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest/download/L400-Remote.zip)**, unzip it, double-click **Start L400 Remote**, then press **Try demo** to see it without a treadmill. The same download installs the touchscreen firmware.

## Before your first walk

1. **Nobody on the belt** for the first test. Press START, wait for the belt to move (about 3 seconds), then press STOP.
2. Keep the treadmill's **power switch within reach**. It is always the emergency stop.
3. The treadmill talks to **one device at a time**. Close the Sperax app on your phone first.

Every remote here has a big STOP button, limits speed to the range the treadmill reports (0.6–3.8 mph on the L400), and if Bluetooth drops while the belt is running, it shows a warning, reconnects, and sends STOP.

## What it's been tested with

| | Status |
|---|---|
| Lysole L400, Bluetooth name `SPERAX_L400_xxxxxx` (firmware V356, hardware V1.0.8) | The only treadmill tested. Its speeds are in mph: the remote and the treadmill's display show the same number |
| Waveshare ESP32-S3-Touch-LCD-5B remote | ✅ Start, speed 0.7–3.8 mph, and stop verified on the belt |
| Laptop, Python script (Windows 11) | ✅ Start and stop verified on the belt |
| Browser remote (Edge, Windows 11) | ✅ Start, speed 2.0 mph, stop, and the automatic STOP after Bluetooth drops mid-walk verified on the belt. Android not tested yet |
| Freenove ESP32-WROVER button remote | Builds and installs; not yet run on the belt |

Other walking pads that use the standard Bluetooth fitness protocol (FTMS) may work, but speeds could be in km/h instead of mph: the remotes warn you when a treadmill's speed range doesn't look like the L400's. Tried it on your treadmill? [Tell us how it went](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml), good or bad.

## For developers

How it works, the Bluetooth protocol, building the firmware, and running the tests: [docs/how-it-works.md](docs/how-it-works.md).

To host the browser remote on your own website, use `L400-Remote-web.zip` from a [release](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest). It holds static files with no build step. [web/HEADERS.md](web/HEADERS.md) lists the headers and rules the site needs.

Not affiliated with Lysole or Sperax. Use at your own risk.
