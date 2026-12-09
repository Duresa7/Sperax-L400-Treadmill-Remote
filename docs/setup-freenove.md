# Button remote (Freenove ESP32 kit)

Four physical buttons (START/STOP, STOP, SPEED +, SPEED −) and an optional 16×2 LCD, all on one breadboard.

> **Status:** builds and installs, but hasn't been run on the treadmill yet. It shares its Bluetooth logic with the touchscreen remote, which has been. Test with nobody on the belt, and please [tell us how it went](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml).

## What you need (all in the Freenove FNK0047 kit)

- ESP32-WROVER board + GPIO extension board
- The large breadboard
- 4 small push buttons
- LCD1602 with the I2C backpack (optional), plus 4 female-to-male jumper wires
- About 8 male-to-male jumper wires
- The USB cable

Everything else in the kit isn't used. Unplug the **camera** from the ESP32: it shares pins with the buttons.

## Wiring

The extension board plugs into the breadboard across the middle gap. On the 830-hole board used here, its pins land in **columns 14–33**, with the **3.3V … 5V** pin row on the **a–e** side. Its corner pins plug into the power rails:

- **a-side rails:** + is **5V**, − is GND
- **j-side rails:** + is **3.3V**, − is GND
- **Never connect the two + rails together.**

Each button goes across the middle gap (legs in rows **e** and **f**). One wire runs from the ESP32 pin to the button, and one from the button to GND:

| Button | ESP32 pin | Button position | Wire from the pin's column (row a) to | GND wire |
|---|---|---|---|---|
| START / STOP | **GPIO32** | columns 36–38 | column 36, row a | column 38 row j → j-side − rail |
| STOP | **GPIO33** | columns 40–42 | column 40, row a | column 42 row j → j-side − rail |
| SPEED + | **GPIO27** | columns 44–46 | column 44, row a | column 46 row j → j-side − rail |
| SPEED − | **GPIO26** | columns 48–50 | column 48, row a | column 50 row j → j-side − rail |

LCD (stands behind the breadboard, on 4 female-to-male jumpers):

| LCD pin | Goes to |
|---|---|
| GND | j-side − rail |
| VCC | a-side + rail (**5V**) |
| SDA | **GPIO13** (its column, row a) |
| SCL | **GPIO14** (its column, row a) |

Tips: push every wire straight down until its plastic end touches the board, and the pin "clicks" in. A loose wire can make a button work only sometimes. Any hole in the same column half (a–e or f–j) is the same connection.

## Install

1. Plug the ESP32 into your computer (Windows may need the **CH340** USB driver).
2. Download **[L400-Remote.zip](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest/download/L400-Remote.zip)**, unzip it, double-click **Start L400 Remote**, and choose **Install on a touchscreen** (the Freenove board is on the same page).
3. Click **Install on Freenove ESP32** and pick the port. (Or flash `freenove-wrover.bin` from the [release](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/releases/latest) at `0x0` with any ESP flasher.)

Or build it yourself: `pip install platformio`, then `pio run -t upload` in `firmware/esp32-remote`.

## Using it

- **START/STOP** toggles; **STOP** always stops. Hold **+ / −** to change faster.
- The LED on the ESP32 board (GPIO2): fast blink = searching, solid = connected, slow blink = belt running.
- LCD: `READY set 2.4` or `RUN 2.1 >2.4 mph`, plus time and miles. `!! LINK LOST !!` means Bluetooth dropped mid-walk: it reconnects and sends STOP.
- `Odd range: km/h?` means the treadmill reports a speed range the L400 doesn't, so speeds are shown in km/h. Compare them with the treadmill's own display, and please [report your treadmill](https://github.com/Duresa7/Sperax-L400-Treadmill-Remote/issues/new?template=treadmill-report.yml).

## Power

Use the USB cable: from the computer, a phone charger, or a USB power bank. The kit's **2×AA holder can't power this** (too low a voltage). A 9V battery on the extension board's DC jack works, but only lasts a few hours.
