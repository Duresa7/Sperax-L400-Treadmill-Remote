# L400 BLE advertisement (nRF Connect, 2026-12-07)

Raw log: [nrfconnect_adv_2B800370A60F_20261207.txt](nrfconnect_adv_2B800370A60F_20261207.txt)

```
13 09 53504552 41585F4C 3430305F 37304136 3046   Complete Local Name "SPERAX_L400_70A60F"
03 02 2618                                       Incomplete 16-bit UUIDs: 0x1826 (Fitness Machine)
06 16 2618 01 0100                               Service Data 0x1826
```

| Field | Value | Meaning |
|---|---|---|
| Address | `2B:80:03:70:A6:0F` | Top bits `00` mean a non-resolvable private address, which may change. **Connect by name.** |
| Name suffix | `70A60F` | Last 3 bytes of the address |
| Service data `0x1826` | `01` | FTMS flags: bit0 = Fitness Machine Available |
| | `01 00` (uint16 LE = 0x0001) | Fitness Machine Type: bit0 = **Treadmill** supported |
| Connectable | yes, legacy advertising, about 75 ms interval | |
| RSSI | about -55 dBm at the user's position | |
| Flags AD | none | |

Conclusion: the treadmill uses standard FTMS, so the custom-protocol and HCI-snoop path (Step 2) is probably unnecessary. Still to confirm from a GATT dump: the Control Point (0x2AD9) is present and accepts Request Control (0x00) without a vendor unlock, and whether there is also a vendor service.
