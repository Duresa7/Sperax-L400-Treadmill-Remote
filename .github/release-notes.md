## Download

**[L400-Remote.zip](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest/download/L400-Remote.zip)**: everything in one download. Unzip it, then double-click:

- **Windows:** `Start L400 Remote.cmd` (if Windows warns you: *More info*, then *Run anyway*)
- **Mac / Linux:** `Start L400 Remote.command` (Mac: right-click, *Open*)

A browser window opens where you can **use this computer as the remote** (Chrome or Edge with Bluetooth) or **install the remote on a Waveshare 5" touchscreen / Freenove kit** with one click.

Setup guides: see the [README](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote#pick-what-you-have).

### Firmware files (for other flashers)

| File | Board | Flash at |
|---|---|---|
| `waveshare-5b.bin` | Waveshare ESP32-S3-Touch-LCD-5B | `0x0` |
| `freenove-wrover.bin` | Freenove ESP32-WROVER (FNK0047) | `0x0` |

For example with Espressif's official web flasher: https://espressif.github.io/esptool-js/ (Connect, address `0x0`, choose the file, Program).

### Hosting the remote on a website

`L400-Remote-web.zip` holds only the browser remote, as static files that work under any sub-path of an `https://` site. Its `HEADERS.md` lists the security headers to set, with snippets for Cloudflare and Next.js. The firmware installer isn't included.

**Safety:** test START and STOP with nobody on the belt first. The treadmill's power switch is always the emergency stop.

Tried it on your treadmill? [Tell us how it went](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml), good or bad.
