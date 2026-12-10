# Waveshare remote on ESP-IDF (prototype)

A prototype for [issue #11](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/11). It is **not** the firmware the installer ships: that stays the Arduino build in [`../waveshare-remote`](../waveshare-remote), which is also the spec for this one. Whether to adopt it is decided after the hardware measurements in [docs/firmware-measurements.md](../../docs/firmware-measurements.md).

It is the same remote on a different stack: ESP-IDF 6.1, LVGL 9 and the native NimBLE host, with the board, display and touch bring-up from [OpenTouchDeck](https://github.com/Duresa7/OpenTouchDeck), which runs on the same board.

- **Same screen:** speed, target, − and + (hold to repeat), time, distance, START, STOP, status line.
- **Same behaviour:** connect by name (`SPERAX_L400_`), subscribe to FTMS, Request Control (`00`), START (`07`), set speed (`02` + u16), STOP (`08 01`), the speed range read on connect and the clamp to it, the 250 ms speed coalescing, STOP on reconnect after a dropped link, the background scan, the serial commands, the identity line and the OpenTouchDeck `hello` reply. [docs/how-it-works.md](../../docs/how-it-works.md) has the details. They apply here unchanged.
- **Nothing new:** no settings, no extra screens.

## Layout

| Path | What | Where it came from |
|---|---|---|
| `components/board/` | Board init and the CH422G I/O expander | OpenTouchDeck `firmware/components/board`, unchanged |
| `components/display/` | ST7262 RGB panel and LVGL (esp_lvgl_adapter) | OpenTouchDeck `firmware/components/display` (`display.c`, `panel_rgb.c`), trimmed |
| `components/touch/` | GT911 touch | OpenTouchDeck `firmware/components/touch/touch.c` and the held-press rule from `td_touch_core`, trimmed |
| `main/remote.c` | The remote's state machine | Port of the Arduino `main.cpp` |
| `main/central.c` | NimBLE central: scan, connect, discover, subscribe, read, write | New, same sequence as the Arduino build |
| `main/serial_link.c` | Serial commands, `id`, the link-v1 `hello` reply | Port of the Arduino `main.cpp` |
| `main/ui.c` | The main screen | Port of `buildUi()` / `updateUi()`, LVGL 8 to 9 |
| `main/measure.c` | Measurement mode (`CONFIG_L400_MEASURE`) | New. The Arduino build has the same code behind `-DL400_MEASURE=1` |
| `test/` | Host tests for `remote.c` and `serial_link.c` | New |

Each copied or adapted file starts with a comment naming its OpenTouchDeck source (commit `082fa040`) and what changed. OpenTouchDeck is under the Apache License 2.0. Its license text is in [LICENSE-OpenTouchDeck](LICENSE-OpenTouchDeck).

## Build

Install [ESP-IDF v6.1](https://docs.espressif.com/projects/esp-idf/en/v6.1/esp32s3/get-started/index.html) (the release OpenTouchDeck uses), open its terminal, then:

```powershell
cd firmware\waveshare-idf
idf.py build                       # first build downloads LVGL and the other managed components
```

The measurement build goes in its own folder, so the two never mix:

```powershell
idf.py -B build-measure -DSDKCONFIG=build-measure/sdkconfig "-DSDKCONFIG_DEFAULTS=sdkconfig.defaults;sdkconfig.measure" build
```

Host tests (any C compiler, no ESP-IDF; Windows: Git Bash):

```sh
firmware/waveshare-idf/test/run.sh
```

CI builds both images, runs the host tests with sanitizers and cppcheck, and keeps `waveshare-idf.bin` and `waveshare-idf-measure.bin` (merged, flashed at `0x0`) as the `prototype-waveshare-idf` run artifact. They are not in the download bundle or a release.

## Flash

Flashing replaces the Arduino firmware. Test with nobody on the belt and the power switch within reach, as always.

```powershell
idf.py -p COM3 flash monitor                             # from a build
python -m esptool --chip esp32s3 -p COM3 write-flash 0x0 waveshare-idf.bin   # a merged image from CI
```

The two firmwares use different partition tables. Erase the flash when you switch, in either direction: `python -m esptool --chip esp32s3 -p COM3 erase-flash` before writing, or let the browser installer erase when it asks.

To go back to the Arduino firmware, install it from the browser installer as usual (it erases first), or `pio run -t upload` in `firmware/waveshare-remote` after an erase.
