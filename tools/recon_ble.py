#!/usr/bin/env python3
"""BLE recon for the Lysole L400 walking pad (Step 1 of the plan).

Read-only: this script never writes to the treadmill.

  scan:  python tools/recon_ble.py scan [--time 15] [--all]
  dump:  python tools/recon_ble.py dump <ADDRESS> [--listen 30]

`scan` lists nearby BLE advertisers and flags likely treadmills (FTMS 0x1826
advertised, or a name that looks like a walking pad).
`dump` connects, prints the full GATT tree, reads every readable
characteristic, optionally subscribes to every notify/indicate characteristic
for --listen seconds, and saves everything to recon/gatt_<addr>_<time>.json.

Tips:
  * Power-cycle the treadmill right before scanning (it sleeps after ~10 min).
  * Close the Sperax app / turn phone Bluetooth off: these pads usually accept
    only one central at a time and stop advertising while connected.
"""
from __future__ import annotations

import argparse
import asyncio
import datetime as dt
import json
import pathlib
import sys

from bleak import BleakClient, BleakScanner
from bleak.uuids import uuidstr_to_str

FTMS_SERVICE = "00001826-0000-1000-8000-00805f9b34fb"
NAME_HINTS = (
    "walk", "pad", "tread", "run", "fit", "sperax", "l400", "dxd", "lysole",
    "zhanzhi", "hiapad", "fs-", "ks-", "ftms",
)
RECON_DIR = pathlib.Path(__file__).resolve().parent.parent / "recon"


def short_uuid(u: str) -> str:
    u = u.lower()
    if u.endswith("-0000-1000-8000-00805f9b34fb") and u.startswith("0000"):
        return "0x" + u[4:8].upper()
    return u


def describe_uuid(u: str) -> str:
    name = uuidstr_to_str(u)
    return f"{short_uuid(u)} ({name})" if name and name != "Unknown" else short_uuid(u)


def printable(b: bytes) -> str:
    return "".join(chr(c) if 32 <= c < 127 else "." for c in b)


def is_candidate(name: str | None, service_uuids: list[str]) -> bool:
    if FTMS_SERVICE in (s.lower() for s in service_uuids):
        return True
    n = (name or "").lower()
    return any(h in n for h in NAME_HINTS)


async def cmd_scan(args: argparse.Namespace) -> int:
    print(f"Scanning for {args.time:.0f} s ...")
    found = await BleakScanner.discover(timeout=args.time, return_adv=True)
    rows = []
    for dev, adv in found.values():
        name = adv.local_name or dev.name
        cand = is_candidate(name, adv.service_uuids)
        if not (args.all or cand or name):
            continue
        rows.append((cand, adv.rssi, dev.address, name, adv))
    rows.sort(key=lambda r: (not r[0], -r[1]))

    if not rows:
        print("Nothing found. Is Bluetooth on? Is the treadmill awake (power-cycle it)?")
        return 1
    for cand, rssi, addr, name, adv in rows:
        flag = "**" if cand else "  "
        print(f"{flag} {addr}  rssi={rssi:>4}  name={name!r}")
        for s in adv.service_uuids:
            print(f"      service  {describe_uuid(s)}")
        for cid, data in adv.manufacturer_data.items():
            print(f"      mfr 0x{cid:04X}  {data.hex(' ')}  |{printable(data)}|")
        for s, data in adv.service_data.items():
            print(f"      svcdata {short_uuid(s)}  {data.hex(' ')}")
    print("\n** = likely treadmill. Next: python tools/recon_ble.py dump <ADDRESS> --listen 30")
    return 0


async def cmd_dump(args: argparse.Namespace) -> int:
    report: dict = {
        "address": args.address,
        "time": dt.datetime.now().isoformat(timespec="seconds"),
        "services": [],
        "notifications": [],
    }
    print(f"Connecting to {args.address} ...")
    async with BleakClient(args.address, timeout=args.timeout) as client:
        print("Connected.\n")
        notifiable = []
        for svc in client.services:
            print(f"SERVICE {describe_uuid(svc.uuid)}  handle={svc.handle}")
            s_entry = {"uuid": svc.uuid, "handle": svc.handle, "characteristics": []}
            for ch in svc.characteristics:
                props = ",".join(ch.properties)
                line = f"  CHAR {describe_uuid(ch.uuid)}  handle={ch.handle}  [{props}]"
                c_entry = {"uuid": ch.uuid, "handle": ch.handle, "properties": ch.properties,
                           "descriptors": [d.uuid for d in ch.descriptors]}
                if "read" in ch.properties:
                    try:
                        val = bytes(await client.read_gatt_char(ch))
                        line += f"\n       value: {val.hex(' ')}  |{printable(val)}|"
                        c_entry["value"] = val.hex()
                    except Exception as e:  # noqa: BLE001 - recon, keep going
                        line += f"\n       read failed: {e}"
                        c_entry["read_error"] = str(e)
                print(line)
                for d in ch.descriptors:
                    print(f"       DESC {describe_uuid(d.uuid)}  handle={d.handle}")
                if "notify" in ch.properties or "indicate" in ch.properties:
                    notifiable.append(ch)
                s_entry["characteristics"].append(c_entry)
            report["services"].append(s_entry)

        if any(s["uuid"].lower() == FTMS_SERVICE for s in report["services"]):
            print("\n>>> FTMS (0x1826) present - try tools/ftms_ctl.py next.")
        else:
            print("\n>>> No FTMS service - custom protocol; capture Sperax traffic (Step 2).")

        if args.listen > 0 and notifiable:
            t0 = asyncio.get_running_loop().time()

            def make_cb(uuid: str):
                def cb(_ch, data: bytearray):
                    t = asyncio.get_running_loop().time() - t0
                    b = bytes(data)
                    print(f"[{t:7.2f}s] {short_uuid(uuid)}  {b.hex(' ')}  |{printable(b)}|")
                    report["notifications"].append({"t": round(t, 3), "uuid": uuid, "data": b.hex()})
                return cb

            for ch in notifiable:
                try:
                    await client.start_notify(ch, make_cb(ch.uuid))
                    print(f"subscribed {describe_uuid(ch.uuid)}")
                except Exception as e:  # noqa: BLE001
                    print(f"subscribe failed {short_uuid(ch.uuid)}: {e}")
            print(f"\nListening {args.listen:.0f} s (walk on/press remote/whatever is safe) ...")
            await asyncio.sleep(args.listen)

    RECON_DIR.mkdir(exist_ok=True)
    stamp = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    out = RECON_DIR / f"gatt_{args.address.replace(':', '')}_{stamp}.json"
    out.write_text(json.dumps(report, indent=2))
    print(f"\nSaved {out}")
    return 0


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("scan", help="list nearby BLE devices")
    s.add_argument("--time", type=float, default=15.0)
    s.add_argument("--all", action="store_true", help="include unnamed devices")
    d = sub.add_parser("dump", help="dump GATT tree of one device")
    d.add_argument("address")
    d.add_argument("--listen", type=float, default=0.0, help="seconds to log notifications")
    d.add_argument("--timeout", type=float, default=20.0)
    args = p.parse_args()
    try:
        return asyncio.run(cmd_scan(args) if args.cmd == "scan" else cmd_dump(args))
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
