# How it works (developers)

The L400 speaks the standard Bluetooth **Fitness Machine Service (FTMS, 0x1826)**. No pairing and no vendor handshake are needed. Full GATT dump and notes: [recon/gatt_notes.md](../recon/gatt_notes.md). Original research and background: [HANDOFF.md](HANDOFF.md).

## The protocol, as the L400 actually behaves

| Step | Write to Control Point `0x2AD9` | L400 reply (indication) |
|---|---|---|
| 1. Enable indications on `0x2AD9` (plus notifications on `0x2ACD` data and `0x2ADA` status) | | |
| 2. Request Control | `00` | `80 00 04` "failed", **but it's required**: without it, START is ignored |
| 3. Start | `07` | `80 07 01`, then status `04`, about 3.5 s countdown, belt at 0.6 mph |
| Set speed | `02 <u16 LE>` | `80 02 01` |
| Stop | `08 01` | `80 08 01`, status `02 01`, ramps down, a last Treadmill Data at 0, then status `01` |
| Pause (browser remote) | `08 02` | **Not yet verified on the L400.** The spec says `80 08 01`, then status `02 02`. See *Pause* below for the fallback. |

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

## Firmware: scanning, serial port and USB identity

Both firmwares (`firmware/*/src/main.cpp`) work the same way here.

- **Scanning runs in the background.** NimBLE scans in its own task in 1.5 s windows (active scan, nothing stored). The result callback notes the first `SPERAX_L400_` name, and `loop()` stops the scan and connects at once, so the screen, buttons, LED and serial port never wait on a scan. Connecting and reading the treadmill's state still run in `loop()` (5 s connect timeout). A Waveshare STOP touched during it is sent as soon as the link is up; a Freenove STOP button still held then counts. There is no startup delay.
- **Serial commands** (115200): `g` start, `s` stop, `+` and `-`. Everything waiting is read every loop. While searching, the Freenove drops them and the Waveshare uses `+`/`-` for the target, so a `g` typed then never starts the belt on connect.
- **Identity line:** `L400-REMOTE <version> <board>`, e.g. `L400-REMOTE 0.2.0 waveshare-5b` or `L400-REMOTE 0.2.0 freenove-wrover`. It's printed at boot, and again when the line `id` arrives. Match `L400-REMOTE ` at the start of a line. Send `\nid\n` to be sure the line is on its own. `<version>` comes from [firmware/version.py](../firmware/version.py): a `v*` tag build in CI uses the tag without the `v`, other builds use `git describe --tags --always --dirty`, and a build without git says `dev`.
- **OpenTouchDeck probe:** [OpenTouchDeck](https://github.com/Duresa7/OpenTouchDeck) sends its link-v1 `hello` frame to every Espressif USB port, and the Waveshare 5B is one of its boards. The frame is SLIP (`C0 … C0`, `DB DC`/`DB DD` escapes) around `ver 1, type 1, seq, flags 0, u16le len, {"m":"hello"}, CRC-16/CCITT-FALSE`. The firmware answers on the same `seq` with flags 1 and this payload:

  ```json
  {"m":"hello","ok":true,"product":"l400-remote","proto":1,"version":"0.2.0","board":"waveshare-5b",
   "elf_sha256":"<64 hex>","running":"app0","sinks":[],"recovery":false,"layout":"none"}
  ```

  `product`, `version` and `board` identify the remote. The other fields are there because OpenTouchDeck's hello parser needs them: with them, even released versions parse the reply and report the board as other firmware with product `l400-remote`. [OpenTouchDeck#513](https://github.com/Duresa7/OpenTouchDeck/issues/513) changes what OpenTouchDeck then offers. `elf_sha256` and `running` describe the running build; `sinks`, `recovery` and `layout` are fixed. Other frames get no reply.
- **Binary never reaches the commands.** Nobody types `0xC0`, so after one, every byte is frame data until the line has been quiet for 500 ms. That includes bytes an OpenTouchDeck deck would read as text. A probe, or any other program's framing, can't send `g` or `s`.

## Pause (browser remote)

While the belt runs, START becomes **PAUSE**. `Remote.pause()` in [web/ftms.js](../web/ftms.js) handles it:

1. It sends `08 02`. The belt counts as paused once a "stopped/paused" status (`02 xx`) arrives or Treadmill Data shows it more than one step below the speed it had (or was heading for).
2. If the treadmill answers anything but `0x01`, or the belt hasn't slowed within 3 s (`PAUSE_CONFIRM_MS`), it sends **STOP `08 01` instead** and still keeps the walk open.
3. **RESUME** sends START `07` and the walk carries on. The time, distance and history record continue. Treadmills restart their counters after a STOP, so `walkS`/`walkM` add up what came before. The target is sent again once the belt moves.
4. The way that worked is remembered on the device (`pausePath` setting, by Bluetooth name). A treadmill that needs STOP gets it at once next time, with no 3 s wait.

STOP always ends the walk, paused or not. While paused or pausing, speed changes wait for RESUME. Replies to `08 xx` are matched to what they answer, so a refused PAUSE is never read as "STOP: already stopped". Losing the link during a PAUSE still sends STOP on reconnect, and disconnecting STOPs a paused belt. The demo can model a treadmill that pauses and one that ignores `08 02` (**Simulate: pause ignored**, or `remote.html?demo&pause=ignored`). Unit tests also cover one that rejects it (`&pause=rejected`). **The real L400's answer to `08 02` still has to be checked on the belt, with the maintainer present.**

## Presets and the walk timer (browser remote)

[web/walk.js](../web/walk.js) holds the logic, with no DOM or storage, unit-tested in `web/test/walk.test.mjs`. Both only act through the Remote's `setTarget()` and `stop()`, so the range clamp always applies.

- **Presets:** three speeds plus the unit they were typed in, default 1.5 / 2.5 / 3.0 mph. A preset is converted to the treadmill's unit, snapped to its step and clamped to its range (`presetRaw()`), and its button shows the speed it will actually set. A tap works like + / −: sent once the belt moves, or kept for START.
- **Walk timer:** stops after N minutes (2–600) or N miles/km of belt time or distance, counted from when it's set (from START if it's set before the walk).
  1. **Warning:** 30 s before the cool-down it shows a banner over the presets and stats and beeps (Web Audio, if allowed). The speed doesn't change. The user can extend (+5 min, or +0.5 mi/km) or cancel.
  2. **Cool-down:** for the last 60 s (or the distance 60 s takes at the minimum speed), the target drops to the treadmill's minimum. Cancelling or extending now puts the earlier speed back.
  3. **STOP:** then the normal STOP.

  Distance goals are estimated at the current speed. Phases never go back. A pause holds the timer, and a walk that ends any other way (STOP, link loss) turns it off.

## Keyboard and units (browser remote)

- **Keys:** a capture listener on `window` handles them before any control. Space and Esc always STOP (keydown and keyup are both cancelled, so a focused button is never "clicked"). ↑ / ↓ step the target, except in an `input`, `select` or `textarea`, which keep them. **S** starts the belt. The first S of a visit only shows a prompt over the presets, and a second S within 10 s (or its Start button) starts. After that, S starts at once until the page is reloaded. Ctrl/Cmd/Alt+S, key repeat and S typed in a field are ignored.
- **Units:** the treadmill keeps its own unit and steps. Only the display converts (`fmtSpeed()`, `fmtDistance()`): speed, target, presets, distance, the timer's distance unit and the Past walks list. The choice is saved as the `units` setting. Until it's set, the treadmill's own unit is shown. Speeds in their own unit are cut to 0.1 like the firmware. Converted ones are rounded.

## Calorie estimate (browser remote)

Off by default. Ticking **Show calories (estimate)** in Settings asks for the user's weight once, in lb or kg (55–660 lb, 25–300 kg). It's kept in the settings on the device only, and turning calories off deletes it. `estimateKcal()` in [web/walk.js](../web/walk.js) uses the ACSM walking equation, with no incline:

> VO2 (ml/kg/min) = 0.1 × speed (m/min) + 3.5  ·  kcal/min = VO2 × kg / 200

Speed is linear in it, so over a whole walk it adds up exactly to kcal = kg / 200 × (0.1 × metres + 3.5 × minutes), from the belt's distance and belt time (pauses excluded). The readout shows it as a third stat, always labelled "estimate". While it's on, the recorder adds `calories` to each walk it saves. Unit tests check the formula against a worked example (70 kg, 3.0 mph for 30 min = 121.24 kcal).

## Settings (browser remote)

[web/settings.js](../web/settings.js) keeps the remote's preferences in one JSON object under the `localStorage` key `l400.settings.v1`: `presets`, `timer` (the last timer set), `units`, `pausePath` (how each treadmill pauses, by Bluetooth name), `calories` (on or off) and `weight` (`{ value, unit }` as typed). Like the history, every access is in try/catch and settings fall back to memory for the visit. A save re-reads storage first, so two tabs don't undo each other. Whoever reads a setting checks it and falls back to the default.

## Walk history (browser remote)

[web/history.js](../web/history.js) records one entry per walk and keeps it on the device only. It makes no network calls.

- **When a walk is saved:** a walk opens when the treadmill confirms START. It's saved when the belt stops while connected (STOP or timer end), when the link drops (and updated after the auto-STOP), when you leave the remote, and when the page is hidden. Every save reuses the walk's id, so you get one record per walk. Starts that never moved the belt aren't saved.
- **Pauses:** a walk stays open while `paused` is true, and treadmill counters that restart from 0 are added up, so a paused walk is one record.
- **Record (schema 1):** `{ id: uuid, schemaVersion: 1, startedAt, endedAt (ISO 8601), durationS (belt time), distance, avgSpeed, unit: "mi" | "km", source: "browser", programId?, calories? }`. With `unit: "mi"`, distance is in miles and avgSpeed in mph. `calories` (whole kcal, an estimate) is only there for walks saved while calories were on. Older readers ignore it, so the schema stays 1.
- **Storage:** `localStorage` key `l400.history.v1`, newest 1000 walks. Every access is in try/catch. If storage is blocked or full, walks are kept in memory for the visit and the panel says so. Entries with another `schemaVersion` are kept but not shown.
- **Origin:** storage belongs to the page's origin (`localhost:8338` from the launcher), so the history is per browser and per computer.
- **CSV:** RFC 4180, oldest walk first, one column per record field (`calories` is empty when a walk has none). Text that a spreadsheet would treat as a formula gets a leading `'`.
- **Demo:** walks from the demo are listed but kept in memory only.

## Repo layout

| Path | What |
|---|---|
| `web/` | Browser remote (`remote.html`, `remote.js`), shared logic + simulator (`ftms.js`), presets, walk timer and calorie estimate (`walk.js`), settings (`settings.js`), walk history (`history.js`), installer page, unit tests (`test/`), end-to-end test (`e2e/`) |
| `firmware/waveshare-remote/` | Waveshare ESP32-S3-Touch-LCD-5B (LVGL + ESP32_Display_Panel + NimBLE) |
| `firmware/esp32-remote/` | Freenove ESP32-WROVER button + LCD1602 remote (NimBLE) |
| `firmware/waveshare-idf/` | Prototype of the Waveshare remote on ESP-IDF 6.1 + LVGL 9 + NimBLE, with OpenTouchDeck's board code ([issue #11](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/11), [README](../firmware/waveshare-idf/README.md)). Not shipped |
| `firmware/version.py` | PlatformIO script both firmwares share: sets `L400_VERSION` for the identity line |
| `tools/ftms_ctl.py` | Command-line remote (Python + bleak) |
| `tools/recon_ble.py` | Read-only scanner / GATT dumper used for the original research |
| `tools/build_web_firmware.py` | Merges a PlatformIO or ESP-IDF build into one image + manifest for the browser installer |
| `tools/measure_summary.py` | Compares the Waveshare measurement logs ([firmware-measurements.md](firmware-measurements.md)) |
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

The ESP-IDF prototype needs ESP-IDF 6.1: see [its README](../firmware/waveshare-idf/README.md). Its host tests only need a C compiler: `firmware/waveshare-idf/test/run.sh`.

Run the browser remote from the repo: double-click `launcher/Start L400 Remote.cmd` (or `.command`). It serves `web/` on `localhost`, because Web Bluetooth and Web Serial only work on `localhost` or `https`. The install page needs `web/firmware/` (run `tools/build_web_firmware.py` after a firmware build).

## CI

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on every push to `main`, every pull request and every `v*` tag. Changes that only touch Markdown, `docs/`, `recon/` or issue forms skip it, except `web/HEADERS.md`, which ships in the web bundle. Tags always run. To run it by hand: Actions → CI → Run workflow.

1. **Browser remote:** ESLint, unit tests (`node --test`), and an end-to-end run of the demo in headless Chrome: start, speed, link loss, auto-STOP, the keyboard (real key presses with focus on other controls), presets, the units toggle, the walk timer, pause and resume (a treadmill that pauses and one that ignores PAUSE), the calorie estimate (off by default, the weight asked once, saved with the walk), walk history (list, CSV, Delete all), and blocked storage. Throughout, STOP must not move, must stay on screen, and nothing may cover it, at desktop size and at phone size (390×844), including with panels open and the page scrolled. The demo runs twice: from `web/`, and from the unzipped web bundle served under `/l400/` with the headers from `HEADERS.md` (`npm run e2e:bundle`), where any CSP violation fails it.
2. **Python tools:** ruff + pytest (real packets from the L400 log, and the web bundle's contents and headers).
3. **Firmware (both boards):** cppcheck (`pio check`, fails on medium/high), build, and package for the installer. The Waveshare job also builds the measurement build (`waveshare-5b-measure`, [firmware-measurements.md](firmware-measurements.md)) and keeps it as the `measure-waveshare-5b` artifact.
4. **ESP-IDF prototype:** host tests for its remote logic and serial link with sanitizers, cppcheck, then the normal and measurement builds in the `espressif/idf:v6.1` container, packaged as the `prototype-waveshare-idf` artifact. The prototype and measurement images stay out of the bundle and releases.
5. **Download bundle:** packs the pages, the launchers and both firmware images into `L400-Remote.zip` (`tools/package_release.py`), and the remote alone into `L400-Remote-web.zip` for hosting on a website (`tools/package_web.py`). Both are kept as run artifacts.
6. **On a `v*` tag:** creates a GitHub Release with both zips and the two `.bin` files attached.

To release: `git tag v0.2.0 && git push origin v0.2.0`. The firmware installer and the board-settings page only run locally from the zip. Only the remote is meant to be hosted online, from `L400-Remote-web.zip`: see [web/HEADERS.md](../web/HEADERS.md).

## Safety rules for changes

- STOP must stay the biggest, always-visible control and act on touch-down. Its size is fixed. On desktop its column sticks to the top of the screen. On phones it's pinned to the bottom of the screen. Anything new goes inside the readout card as an overlay (like the timer banner and LINK LOST) or below it, never above or on top of STOP.
- Never send START, or any speed above the device range, without a user action.
- Keep the clamp to the range the treadmill reports, with 0.6–3.8 mph as the fallback.
- Demo mode simulates the L400 (`remote.html?demo`) and a 1.0–6.0 km/h treadmill (`remote.html?demo=kmh`, or **Simulate: km/h treadmill**). Test range handling there, never on the belt. Add `&fast` to make the simulated time and distance count 10× faster (the countdown and speed ramps stay real-time), to see the walk timer to the end in seconds.
- Test with nobody on the belt and the power switch within reach.
