# How it works (developers)

The L400 speaks the standard Bluetooth **Fitness Machine Service (FTMS, 0x1826)**. No pairing and no vendor handshake are needed. Full GATT dump and notes: [recon/gatt_notes.md](../recon/gatt_notes.md). Original research and background: [HANDOFF.md](HANDOFF.md).

## The protocol, as the L400 actually behaves

| Step | Write to Control Point `0x2AD9` | L400 reply (indication) |
|---|---|---|
| 1. Enable indications on `0x2AD9` (plus notifications on `0x2ACD` data and `0x2ADA` status) | | |
| 2. Request Control | `00` | `80 00 04` "failed", **but it's required**: without it, START is ignored |
| 3. Start | `07` | `80 07 01`, then status `04`, about 3.5 s countdown, belt at 0.6 mph |
| Set speed | `02 <u16 LE>` | `80 02 01` |
| Stop | `08 01` | `80 08 01`, status `02 01`, ramps down, then status `01` |

- **Speed units are 0.01 mph** on the L400 (the spec says 0.01 km/h). The Supported Speed Range reads 60–380, i.e. 0.6–3.8 mph, matching the manual.
- **Every remote reads Supported Speed Range (`0x2AD4`) on connect** (read only): three u16 LE values, min/max/step. 60–380 is taken as the L400's mph firmware. Any other range is taken as km/h, as the spec says, and the remote shows an "unusual speed range" warning asking the user to check the treadmill's display and send a treadmill report. A failed or nonsensical read (short, zero min, max ≤ min, zero step) keeps 60/380/10. Steps below 10 (0.1) are rounded up to 10.
- Connect **by name** (`SPERAX_L400_…`): the address is a non-resolvable private one.
- Treadmill Data (`0x2ACD`, flags `0x0486`) arrives about once a second: speed, average speed, 24-bit distance in metres, energy (unused), elapsed seconds.

## The remote logic (identical everywhere)

The same state machine runs in the two firmwares (`firmware/*/src/main.cpp`) and the browser ([web/ftms.js](../web/ftms.js)), where it's unit-tested:

- The belt counts as **running only after the treadmill confirms START** (`80 07 01` or status `04`).
- A target set before START (or during the countdown) is sent **once the belt is moving**.
- Every target and every speed write is **clamped to the reported range**; presses at its limits send nothing.
- Speed writes are coalesced to **one every 250 ms**.
- The treadmill's own target (status `05`) is adopted only when we're not mid-change.
- **Link lost while running:** show a warning, keep reconnecting, send STOP on reconnect.

## Repo layout

| Path | What |
|---|---|
| `web/` | Browser remote (`remote.html`, `remote.js`), shared logic + simulator (`ftms.js`), installer page, unit tests (`test/`), end-to-end test (`e2e/`) |
| `firmware/waveshare-remote/` | Waveshare ESP32-S3-Touch-LCD-5B (LVGL + ESP32_Display_Panel + NimBLE) |
| `firmware/esp32-remote/` | Freenove ESP32-WROVER button + LCD1602 remote (NimBLE) |
| `tools/ftms_ctl.py` | Command-line remote (Python + bleak) |
| `tools/recon_ble.py` | Read-only scanner / GATT dumper used for the original research |
| `tools/build_web_firmware.py` | Merges a PlatformIO build into one image + manifest for the browser installer |
| `tools/package_release.py` | Builds `L400-Remote.zip` (pages + launchers + firmware) for releases |
| `launcher/` | Double-click launchers that serve the pages on `localhost` (Windows: PowerShell, Mac/Linux: Python 3) |
| `recon/` | Captured advertisements, GATT dump and the first start/stop log |

## Run the checks locally

```powershell
npm ci; npm run lint; npm test; npm run e2e        # browser remote (e2e needs Chrome or Edge)
pip install -r requirements-dev.txt
ruff check .; pytest                                # Python tools
cd firmware\waveshare-remote; pio check; pio run    # firmware (same for esp32-remote)
```

Run the browser remote from the repo: double-click `launcher/Start L400 Remote.cmd` (or `.command`). It serves `web/` on `localhost`, because Web Bluetooth and Web Serial only work on `localhost` or `https`. The install page needs `web/firmware/` (run `tools/build_web_firmware.py` after a firmware build).

## CI

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on every push to `main`, every pull request and every `v*` tag. Changes that only touch Markdown, `docs/`, `recon/` or issue forms skip it, except `web/HEADERS.md`, which ships in the web bundle. Tags always run. To run it by hand: Actions → CI → Run workflow.

1. **Browser remote:** ESLint, unit tests (`node --test`), and an end-to-end run of the demo in headless Chrome: start, speed, link loss, auto-STOP, Space = STOP. The demo runs twice: from `web/`, and from the unzipped web bundle served under `/l400/` with the headers from `HEADERS.md` (`npm run e2e:bundle`), where any CSP violation fails it.
2. **Python tools:** ruff + pytest (real packets from the L400 log, and the web bundle's contents and headers).
3. **Firmware (both boards):** cppcheck (`pio check`, fails on medium/high), build, and package for the installer.
4. **Download bundle:** packs the pages, the launchers and both firmware images into `L400-Remote.zip` (`tools/package_release.py`), and the remote alone into `L400-Remote-web.zip` for hosting on a website (`tools/package_web.py`). Both are kept as run artifacts.
5. **On a `v*` tag:** creates a GitHub Release with both zips and the two `.bin` files attached.

To release: `git tag v0.2.0 && git push origin v0.2.0`. The firmware installer and the board-settings page only run locally from the zip. Only the remote is meant to be hosted online, from `L400-Remote-web.zip`: see [web/HEADERS.md](../web/HEADERS.md).

## Safety rules for changes

- STOP must stay the biggest, always-visible control and act on touch-down.
- Never send START, or any speed above the device range, without a user action.
- Keep the clamp to the range the treadmill reports, with 0.6–3.8 mph as the fallback.
- Demo mode simulates the L400 (`remote.html?demo`) and a 1.0–6.0 km/h treadmill (`remote.html?demo=kmh`, or **Simulate a km/h treadmill**). Test range handling there, never on the belt.
- Test with nobody on the belt and the power switch within reach.
