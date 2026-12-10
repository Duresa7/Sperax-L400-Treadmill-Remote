# Measuring the Waveshare firmwares (Arduino vs ESP-IDF)

[Issue #11](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/11) asks whether the Waveshare remote should move from the Arduino build ([firmware/waveshare-remote](../firmware/waveshare-remote)) to the ESP-IDF prototype ([firmware/waveshare-idf](../firmware/waveshare-idf)). Its adoption bar: adopt only if the port is no worse on every metric below and clearly better on at least one (or shares the board code with OpenTouchDeck), **and** START, speed and STOP are re-verified on the belt by the maintainer. Otherwise the Arduino build stays. The numbers go in the issue either way.

Both builds have a measurement mode that prints `MEASURE` lines on the USB serial port. It is off in the normal builds, which the installer ships.

| Build | Arduino | ESP-IDF |
|---|---|---|
| Switch | `-DL400_MEASURE=1` (env `waveshare-5b-measure`) | `CONFIG_L400_MEASURE=y` (`sdkconfig.measure`) |
| Build it | `cd firmware\waveshare-remote; pio run -e waveshare-5b-measure` | `cd firmware\waveshare-idf; idf.py -B build-measure -DSDKCONFIG=build-measure/sdkconfig "-DSDKCONFIG_DEFAULTS=sdkconfig.defaults;sdkconfig.measure" build` |
| From CI (merged, flash at `0x0`) | `waveshare-5b-measure.bin` in the `measure-waveshare-5b` artifact | `waveshare-idf-measure.bin` in the `prototype-waveshare-idf` artifact |

## What is measured

All times are milliseconds on `esp_timer`, which both builds read (`millis()` in Arduino is the same clock). It starts during app startup, after the ROM bootloader, the second-stage bootloader and PSRAM init, so those are not in the boot times.

| Metric | `MEASURE` field | From | To |
|---|---|---|---|
| Boot to first frame | `first_frame_ms` | `esp_timer` start | The last area of the first frame that shows the main screen handed to the panel |
| Boot to connected | `connected_ms` | `esp_timer` start | The first connect sequence done (see the next row). Includes the scan, so it depends on when the treadmill advertises |
| Found to connected | `connect_ms` | The scan result noticed by the main loop | Connected, services found, notifications on, speed range read, Request Control sent, plus the 100 ms wait after it |
| Min free internal heap | `internal_min` | | Lowest since boot (`heap_caps_get_minimum_free_size`) |
| Min free DMA heap | `dma_min` | | Lowest since boot |
| Touch to display | `touch_us` | The touch poll that first sees a press on a button | The last area of the next frame handed to the panel, which shows the button pressed |
| App size | `app_size` | | Size of the running app image |

`display_ms` and `ble_ms` (when the display and touch, then Bluetooth, finished starting) and `internal_largest` (largest free internal block) are printed too, to help explain a difference.

Limits of these numbers:

- **Touch to display** misses the time from the finger landing to the poll that sees it: on average half a poll period. The builds poll at different rates (Arduino: LVGL 8's 30 ms; ESP-IDF: OpenTouchDeck's 10 ms), so the summary also shows the figure plus half a poll. It also misses the GT911's own scan and the panel's scan-out. Both are the same in both builds.
- **Boot times** miss the bootloaders, which differ between the builds. For the whole picture, film the screen with a phone from pressing RESET and compare the frame counts. That is optional.
- **App size** is the measurement build's. The normal builds are a few KB smaller. The build logs give their sizes (`idf.py size`, and `pio run`'s Flash line).

## The lines

Every line starts `MEASURE build=<arduino|idf> boot=<random id per boot> event=<kind>`. The full list of fields is in [firmware/waveshare-idf/main/measure.h](../firmware/waveshare-idf/main/measure.h).

- `event=status`: everything measured since boot, plus the heap. Printed after the first frame, after each connect and every 10 s. A 0 means "not yet". Pressing RESET drops the board's USB serial port, so the lines printed during boot often never reach the terminal. The status line repeats them, so wait for one after each boot.
- `event=connect`: each connect, with `found_ms`, `connected_ms`, `connect_ms` and `count`.
- `event=touch`: one per button press, `touch_us`.

## Procedure

For the supervised hardware session, by the maintainer. Do it on the same board, the same USB cable and the same computer port for both builds. The belt never moves during this procedure: it starts nothing, and the touch part runs with the treadmill switched off. START, speed and STOP on the belt are re-verified separately, under the usual rules: nobody on the belt, power switch within reach.

For each build, Arduino first:

1. **Flash** the measurement image, erasing first (the two builds have different partition tables):

   ```powershell
   python -m esptool --chip esp32s3 -p COM3 erase-flash
   python -m esptool --chip esp32s3 -p COM3 write-flash 0x0 waveshare-5b-measure.bin   # or waveshare-idf-measure.bin
   ```

2. **Log the serial port to a file** and leave it running for the whole session. It reconnects by itself after each reset:

   ```powershell
   pio device monitor -p COM3 -b 115200 -f log2file    # writes platformio-device-monitor-*.log here
   ```

   Rename the log to `arduino.log` or `idf.log` at the end.

3. **Boot**, treadmill switched off: press RESET 5 times. After each, wait until a status line with `t_ms` above 10000 appears.
4. **Touch**, treadmill still off: tap − and + 20 times each, one tap at a time, about a second apart. Use the middle of the button.
5. **Connect**, nobody on the belt: switch the treadmill on and wait for `Connected.` and an `event=connect` line. Then press RESET 3 times with the treadmill on, waiting for `Connected.` each time. Then switch the treadmill off and on once, for a reconnect.
6. **Idle**: leave it connected for 2 minutes, for the heap status lines.

Then compare the two logs:

```powershell
python tools/measure_summary.py arduino.log idf.log
```

It prints a Markdown table, one column per build: the median with the range and sample count, the lowest heap figures, and the app size and poll periods. Paste it into issue #11 with the normal builds' sizes from their build logs, and note anything that looked wrong on the screen.
