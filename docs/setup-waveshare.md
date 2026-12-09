# Touchscreen remote (Waveshare 5")

A dedicated remote: big START, big red STOP, speed +/−, and live speed, time and distance.

## What you need

- **Waveshare ESP32-S3-Touch-LCD-5B**. Get the **5B** (1024×600). The plain "5" (800×480) isn't supported yet.
- A **USB-C cable that carries data** (some cables only charge).
- A computer with **Chrome or Edge**, just for the one-time install.
- Afterwards: any USB phone charger or USB power bank to power it.

## Install (one time, about 2 minutes)

1. Download **[L400-Remote.zip](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest/download/L400-Remote.zip)**, unzip it, and double-click **Start L400 Remote** (see [the computer guide](setup-browser.md#steps) if Windows or the Mac warns you).
2. Plug the screen into your computer. On the start page, choose **Install on a touchscreen**.
3. Click **Install on Waveshare 5B**, pick the port that appears (it's usually called **USB JTAG/serial debug unit** or **USB Serial Device**), and confirm.
4. Wait until it says it's done. The screen restarts and shows the remote.

This replaces the demo that came on the screen.

Prefer another tool? `waveshare-5b.bin` is also attached to each [release](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest): flash it at address `0x0`, for example with Espressif's [web flasher](https://espressif.github.io/esptool-js/).

## First use

1. Turn the treadmill on. Close the **Sperax app** on your phone: the treadmill only talks to one device at a time.
2. Power the screen from any USB charger or power bank (or leave it on the computer).
3. Within a few seconds the top bar changes from **Searching for L400…** to **Connected**.
4. With nobody on the belt: tap **START** (3-second countdown, then 0.6 mph), then tap **STOP**.

## Using it

- **STOP** is the biggest button and reacts the instant you touch it.
- **START** needs a full tap, so it can't be started by brushing the screen.
- **− / +** change the target by 0.1 mph (hold to repeat). Set a target before START and the belt goes to it once it's moving.
- If Bluetooth drops while the belt is running, the readout turns red (**LINK LOST**). The remote reconnects and sends STOP. Use the treadmill's power switch if you need to stop right away.

## Troubleshooting

| Problem | Fix |
|---|---|
| No port appears when installing | Try another USB-C cable. Still nothing: if your board has a **BOOT** button, hold it while plugging the cable in, then try again. |
| Stuck on "Searching for L400…" | Treadmill switched on? Sperax app closed? Switch the treadmill off and on. |
| "Treadmill refused START (0x…)" | Please [report it](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml) with the code. |
| "Unusual speed range: shown as km/h" | Your treadmill reports a speed range the L400 doesn't. Compare the speeds with the treadmill's own display, and please [report your treadmill](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml). |
| Picture is shifted or garbled | You probably have the 800×480 "5" model, which isn't supported yet. |

## Building it yourself (developers)

```powershell
pip install platformio
cd firmware\waveshare-remote
pio run -t upload        # first build downloads the toolchain (a few minutes)
pio device monitor       # log at 115200
```

Details: [how-it-works.md](how-it-works.md).
