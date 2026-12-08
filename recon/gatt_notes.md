# L400 GATT notes (PC dump, 2026-12-07)

Raw dump: `gatt_2B800370A60F_20261207-192924.json`

## Device Information (0x180A)
| | |
|---|---|
| Manufacturer | `SPERAX` |
| Model | `L400` |
| Serial | `RML402492B800370A60F` (ends with the BLE address) |
| Firmware | `V356` |
| Hardware | `V1.0.8_240822` |
| Software | `V0.1.17_20240820` |

## FTMS (0x1826)
| Char | Props | Value / meaning |
|---|---|---|
| 0x2ACC Feature | read | `05 12 00 00` = avg speed, total distance, expended energy, elapsed time. `01 00 00 00` = **speed target supported** (incline is not) |
| 0x2ACD Treadmill Data | notify | Nothing seen while idle |
| 0x2AD3 Training Status | read/notify | `01 01` = Idle |
| 0x2AD4 Speed Range | read | `3c 00 7c 01 0a 00` = 60–380 step 10. **This matches 0.6–3.8 mph, so the speed unit is likely 0.01 mph, not km/h** |
| 0x2AD5 Incline Range | read | all zeros (no incline) |
| 0x2AD9 Control Point | write/indicate | Request Control `00` returns **`80 00 04` = Operation Failed** |
| 0x2ADA Machine Status | notify | |
| `d18d2c10-c44c-11e8-a355-529269fb1459` | write | Non-standard characteristic inside FTMS, purpose unknown |

## Vendor services
- **0xFFF0**: FFF1 read (`0f`), FFF2 write, FFF3 notify, FFF4 notify, FFF5 read (`00 00 00 00 00`)
- **0xFAB0**: FAB1 and FAB2 write-without-response, FAB3 notify

## Verified control (2026-12-07, belt clear, log: test_start_stop_20261207.log)
- Request Control `00` returns `80 00 04` (failed), but it **is required**: without it the L400 does not act on START
  (seen on the ESP32 remote, 2026-12-07). Send it once after subscribing, ignore the result, then START works.
- Start `07` returns `80 07 01`. Status `04`, then Training Status `0x0E` Pre-Workout (about 3.5 s countdown), then `0x0D` Manual mode. The belt starts at raw speed 60.
- Stop `08 01` returns `80 08 01`. Status `02 01`; speed ramps 60, 30, 0; Training Status returns to Idle. Stop while already stopped returns `04`.
- Treadmill Data flags `0x0486`: inst speed, avg speed, distance (u24), energy (`ffff`/`ff` = n/a), elapsed s. About 1 Hz.
- Not yet tested: Set Target Speed (`02` + u16) and confirming the unit is mph on the display.

## Open questions (older)
- Why does Request Control fail? Possibilities: the firmware doesn't implement it (some pads still accept Start/Speed), it needs a vendor handshake (FFF2, FAB1 or d18d2c10) first, or it needs bonding.
- The answer is in a Sperax HCI snoop capture: look for writes before the first 0x2AD9 write.
