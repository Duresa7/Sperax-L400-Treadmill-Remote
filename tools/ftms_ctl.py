#!/usr/bin/env python3
"""Interactive FTMS (Fitness Machine Service 0x1826) treadmill controller.

Only useful if recon_ble.py showed the L400 exposes FTMS. If it exposes a
custom service instead, this will tell you and exit.

  python tools/ftms_ctl.py [NAME_PREFIX | ADDRESS] [-v]

Default target: first device whose name starts with SPERAX_L400. Connecting by
name is safer because the pad advertises a private BLE address (2B:80:...).

Commands (type and press Enter):
  <Enter> / s / stop   STOP the belt            (empty line = STOP, on purpose)
  start                start / resume
  p / pause            pause
  speed <mph>          set speed, clamped to 0.6-3.8 mph
  + / -                speed +/- 0.1 mph
  status               show latest telemetry
  q / quit             STOP, then disconnect

SAFETY: nobody on the belt until start/stop is verified; keep the power switch
in reach. On disconnect while running it reconnects and sends STOP.
"""
from __future__ import annotations

import argparse
import asyncio
import re
import struct
import sys
import threading
import time

from bleak import BleakClient, BleakScanner


# ---- FTMS UUIDs -------------------------------------------------------------
def u16(x: int) -> str:
    return f"0000{x:04x}-0000-1000-8000-00805f9b34fb"

FTMS_SERVICE = u16(0x1826)
FEATURE = u16(0x2ACC)
TREADMILL_DATA = u16(0x2ACD)
SPEED_RANGE = u16(0x2AD4)
CONTROL_POINT = u16(0x2AD9)
MACHINE_STATUS = u16(0x2ADA)

# ---- Control point -----------------------------------------------------------
OP_REQUEST_CONTROL = 0x00
OP_SET_SPEED = 0x02
OP_START = 0x07
OP_STOP_PAUSE = 0x08
STOP, PAUSE = 0x01, 0x02
RESULT = {1: "success", 2: "op not supported", 3: "invalid parameter",
          4: "operation failed", 5: "control not permitted"}

# ---- Safety limits (manual: 0.6-3.8 mph) ------------------------------------
MPH_MIN, MPH_MAX, MPH_STEP = 0.6, 3.8, 0.1
KMH_PER_MPH = 1.609344


# FTMS says speed fields are 0.01 km/h, but the L400 reports Supported Speed
# Range 0.60-3.80 (= the manual's mph range), so its firmware evidently uses
# 0.01 mph. --units kmh switches back to spec behaviour if that proves wrong.
RAW_PER_MPH = {"mph": 100.0, "kmh": 100.0 * KMH_PER_MPH}


def parse_treadmill_data(b: bytes) -> dict:
    """Parse FTMS Treadmill Data (0x2ACD). Tolerates truncated packets."""
    out: dict = {}
    if len(b) < 2:
        return out
    flags = struct.unpack_from("<H", b, 0)[0]
    i = 2

    def take(fmt: str):
        nonlocal i
        size = struct.calcsize(fmt)
        if i + size > len(b):
            raise IndexError
        v = struct.unpack_from(fmt, b, i)
        i += size
        return v if len(v) > 1 else v[0]

    try:
        if not flags & 0x0001:                       # bit0 clear => speed present
            out["speed_raw"] = take("<H")
        if flags & 0x0002:
            out["avg_speed_raw"] = take("<H")
        if flags & 0x0004:
            lo, hi = take("<HB")
            out["distance_m"] = lo | (hi << 16)
        if flags & 0x0008:
            incl, ramp = take("<hh")
            out["incline_pct"] = incl / 10
        if flags & 0x0010:
            take("<HH")                              # elevation gain +/-
        if flags & 0x0020:
            take("<B")                               # instantaneous pace
        if flags & 0x0040:
            take("<B")                               # average pace
        if flags & 0x0080:
            total, _per_h, _per_min = take("<HHB")
            out["kcal"] = total
        if flags & 0x0100:
            out["hr"] = take("<B")
        if flags & 0x0200:
            take("<B")                               # METs
        if flags & 0x0400:
            out["elapsed_s"] = take("<H")
        if flags & 0x0800:
            out["remaining_s"] = take("<H")
    except IndexError:
        out["truncated"] = True
    return out


class Treadmill:
    def __init__(self, address: str, verbose: bool, units: str = "mph"):
        self.address = address
        self.verbose = verbose
        self.client: BleakClient | None = None
        self.telemetry: dict = {}
        self.target_mph = MPH_MIN
        self.belt_should_run = False
        self.disconnected = asyncio.Event()
        self.cp_reply: asyncio.Future | None = None
        self.raw_per_mph = RAW_PER_MPH[units]
        self.mph_min, self.mph_max = MPH_MIN, MPH_MAX
        self.closing = False

    # -- connection ----------------------------------------------------------
    def _on_disconnect(self, _c: BleakClient) -> None:
        if self.closing:
            return
        print("\n!!!!!!!!!!  BLE DISCONNECTED  !!!!!!!!!!", flush=True)
        if self.belt_should_run:
            print("!!! Belt may still be running - use the POWER SWITCH if needed !!!", flush=True)
        self.disconnected.set()

    async def _resolve(self):
        """MAC address -> use as-is; otherwise scan for a name prefix."""
        if re.fullmatch(r"([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}", self.address):
            return self.address
        print(f"Scanning for a device named {self.address}* ...")
        dev = await BleakScanner.find_device_by_filter(
            lambda d, a: (a.local_name or d.name or "").startswith(self.address), timeout=15)
        if dev is None:
            raise SystemExit("Not found. Power-cycle the treadmill and close Sperax/nRF Connect.")
        print(f"Found {dev.name} at {dev.address}")
        return dev

    async def connect(self) -> None:
        self.disconnected.clear()
        if not hasattr(self, "_target"):
            self._target = await self._resolve()
        self.client = BleakClient(self._target, disconnected_callback=self._on_disconnect, timeout=20)
        await self.client.connect()
        svc_uuids = {s.uuid.lower() for s in self.client.services}
        if FTMS_SERVICE not in svc_uuids:
            await self.client.disconnect()
            raise SystemExit("Device has no FTMS service - this tool can't drive it. "
                             "Use recon_ble.py dump and capture Sperax traffic instead.")
        chars = {c.uuid.lower() for s in self.client.services for c in s.characteristics}

        if SPEED_RANGE in chars:
            raw = bytes(await self.client.read_gatt_char(SPEED_RANGE))
            lo, hi, inc = struct.unpack_from("<HHH", raw)
            print(f"Device speed range (raw): {lo}-{hi} step {inc}")
            self.mph_min = max(self.mph_min, lo / self.raw_per_mph)
            self.mph_max = min(self.mph_max, hi / self.raw_per_mph)
        if FEATURE in chars:
            raw = bytes(await self.client.read_gatt_char(FEATURE))
            print(f"Feature bits: {raw.hex(' ')}")

        await self.client.start_notify(CONTROL_POINT, self._on_cp)
        if TREADMILL_DATA in chars:
            await self.client.start_notify(TREADMILL_DATA, self._on_data)
        if MACHINE_STATUS in chars:
            await self.client.start_notify(MACHINE_STATUS, self._on_status)

        res = await self._cp(bytes([OP_REQUEST_CONTROL]))
        if res != 1:
            # The L400 answers 0x04 here but still accepts Start/Stop (verified 2026-12-07).
            print(f"note: Request Control -> {RESULT.get(res, res)} (L400 does this; commands still work)")
        print(f"Connected. Clamping to {self.mph_min:.2f}-{self.mph_max:.2f} mph.")

    # -- notifications -------------------------------------------------------
    def _on_cp(self, _ch, data: bytearray) -> None:
        b = bytes(data)
        if self.verbose:
            print(f"  [cp] {b.hex(' ')}")
        if len(b) >= 3 and b[0] == 0x80 and self.cp_reply and not self.cp_reply.done():
            self.cp_reply.set_result(b[2])

    def _on_data(self, _ch, data: bytearray) -> None:
        b = bytes(data)
        self.telemetry.update(parse_treadmill_data(b))
        self.telemetry["at"] = time.monotonic()
        if self.verbose:
            print(f"  [data] {b.hex(' ')} -> {self.telemetry}")

    def _on_status(self, _ch, data: bytearray) -> None:
        b = bytes(data)
        names = {0x01: "reset", 0x02: "stopped/paused by user", 0x03: "stopped by SAFETY KEY",
                 0x04: "started by user", 0x05: "target speed changed", 0xFF: "CONTROL LOST"}
        print(f"  [status] {names.get(b[0], hex(b[0])) if b else '?'}  {b.hex(' ')}")
        if b and b[0] in (0x02, 0x03):
            self.belt_should_run = False

    # -- control point -------------------------------------------------------
    async def _cp(self, payload: bytes, timeout: float = 3.0) -> int | None:
        assert self.client
        self.cp_reply = asyncio.get_running_loop().create_future()
        await self.client.write_gatt_char(CONTROL_POINT, payload, response=True)
        try:
            return await asyncio.wait_for(self.cp_reply, timeout)
        except asyncio.TimeoutError:
            print("  (no control-point response)")
            return None

    async def stop(self) -> None:
        self.belt_should_run = False
        res = await self._cp(bytes([OP_STOP_PAUSE, STOP]))
        print(f"STOP -> {RESULT.get(res, res)}")

    async def pause(self) -> None:
        self.belt_should_run = False
        res = await self._cp(bytes([OP_STOP_PAUSE, PAUSE]))
        print(f"PAUSE -> {RESULT.get(res, res)}")

    async def start(self) -> None:
        res = await self._cp(bytes([OP_START]))
        self.belt_should_run = res == 1
        print(f"START -> {RESULT.get(res, res)}")

    async def set_speed(self, mph: float) -> None:
        mph = min(max(mph, self.mph_min), self.mph_max)
        self.target_mph = mph
        raw = round(mph * self.raw_per_mph)
        res = await self._cp(bytes([OP_SET_SPEED]) + struct.pack("<H", raw))
        print(f"SPEED {mph:.1f} mph (raw {raw}) -> {RESULT.get(res, res)}")

    async def emergency_reconnect_stop(self, attempts: int = 5) -> None:
        for n in range(1, attempts + 1):
            try:
                print(f"Reconnect attempt {n}/{attempts} to send STOP ...")
                await self.connect()
                await self.stop()
                return
            except SystemExit:
                raise
            except Exception as e:  # noqa: BLE001
                print(f"  failed: {e}")
                await asyncio.sleep(1)
        print("!!! COULD NOT RECONNECT - CUT POWER WITH THE SWITCH !!!")

    def status_line(self) -> str:
        t = self.telemetry
        if not t:
            return "no telemetry yet"
        parts = []
        if "speed_raw" in t:
            parts.append(f"{t['speed_raw'] / self.raw_per_mph:.1f} mph")
        if "distance_m" in t:
            parts.append(f"{t['distance_m'] / 1609.344:.2f} mi")
        if "elapsed_s" in t:
            parts.append(f"{t['elapsed_s'] // 60}:{t['elapsed_s'] % 60:02d}")
        if "kcal" in t:
            parts.append(f"{t['kcal']} kcal")
        age = time.monotonic() - t.get("at", 0)
        return "  ".join(parts) + f"   (updated {age:.0f}s ago)"


def ainput(loop: asyncio.AbstractEventLoop, prompt: str) -> asyncio.Future:
    """input() on a daemon thread so Ctrl+C / exit never hangs on a blocked read."""
    fut = loop.create_future()

    def run() -> None:
        try:
            s = input(prompt)
        except EOFError:
            s = "q"
        loop.call_soon_threadsafe(lambda: fut.done() or fut.set_result(s))

    threading.Thread(target=run, daemon=True).start()
    return fut


async def repl(tm: Treadmill) -> None:
    loop = asyncio.get_running_loop()
    print(__doc__.split("Commands", 1)[1].split("SAFETY")[0])
    line_task: asyncio.Future | None = None
    while True:
        if line_task is None:
            line_task = ainput(loop, "> ")
        disc_task = asyncio.create_task(tm.disconnected.wait())
        done, _ = await asyncio.wait({line_task, disc_task}, return_when=asyncio.FIRST_COMPLETED)
        if disc_task in done:
            if tm.belt_should_run:
                await tm.emergency_reconnect_stop()
            else:
                print("Disconnected (belt was not commanded to run). Reconnecting ...")
                await tm.connect()
            continue
        disc_task.cancel()
        cmd = line_task.result().strip().lower()
        line_task = None
        try:
            if cmd in ("", "s", "stop"):
                await tm.stop()
            elif cmd == "start":
                await tm.start()
            elif cmd in ("p", "pause"):
                await tm.pause()
            elif cmd.startswith("speed"):
                await tm.set_speed(float(cmd.split()[1]))
            elif cmd == "+":
                await tm.set_speed(tm.target_mph + MPH_STEP)
            elif cmd == "-":
                await tm.set_speed(tm.target_mph - MPH_STEP)
            elif cmd == "status":
                print(tm.status_line())
            elif cmd in ("q", "quit", "exit"):
                return
            else:
                print("unknown command")
        except (IndexError, ValueError):
            print("usage: speed <mph>")


async def main_async(args: argparse.Namespace) -> None:
    tm = Treadmill(args.address, args.verbose, args.units)
    await tm.connect()
    try:
        await repl(tm)
    finally:
        if tm.client and tm.client.is_connected:
            try:
                await tm.stop()
            finally:
                tm.closing = True
                await tm.client.disconnect()


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("address", nargs="?", default="SPERAX_L400",
                   help="name prefix or MAC address (default: SPERAX_L400)")
    p.add_argument("-v", "--verbose", action="store_true", help="print raw packets")
    p.add_argument("--units", choices=("mph", "kmh"), default="mph",
                   help="unit of the device's 0.01 speed fields (L400 appears to use mph)")
    try:
        asyncio.run(main_async(p.parse_args()))
    except KeyboardInterrupt:
        print("\nInterrupted (STOP was sent if still connected).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
