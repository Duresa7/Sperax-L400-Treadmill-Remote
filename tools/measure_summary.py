#!/usr/bin/env python3
"""Compare the Waveshare firmwares' measurement logs (docs/firmware-measurements.md).

  python tools/measure_summary.py arduino.log idf.log

Each log is what one measurement build printed on its serial port, over one or more boots. Every
MEASURE line names its build (`build=arduino` or `build=idf`) and boot (`boot=<random id>`), so the
order of the files doesn't matter, one file may hold both builds, and a status line repeated every
10 s counts once per boot. Prints one row per metric and one column per build: the median, then the
range and the number of samples. Heap figures are the lowest the build reached.
"""
from __future__ import annotations

import re
import statistics
import sys
from collections import defaultdict
from pathlib import Path

LINE = re.compile(r"MEASURE (.*)$")
PAIR = re.compile(r"([a-z_]+)=(\S+)")

# Status fields that hold one value per boot (0 = not measured yet), and what they become.
PER_BOOT = {
    "first_frame_ms": "first_frame_ms",
    "display_ms": "display_ms",
    "ble_ms": "ble_ms",
    "connected_ms": "boot_connected_ms",
    "app_size": "app_size",
    "touch_poll_ms": "touch_poll_ms",
    "refr_period_ms": "refr_period_ms",
}
HEAP = ("internal_min", "dma_min", "internal_largest")

# (label, metric, how to sum it up, unit)
ROWS = [
    ("Boot to first frame", "first_frame_ms", "median", "ms"),
    ("Boot to display and touch started", "display_ms", "median", "ms"),
    ("Boot to Bluetooth started", "ble_ms", "median", "ms"),
    ("Boot to connected (first connect)", "boot_connected_ms", "median", "ms"),
    ("Found to connected", "connect_ms", "median", "ms"),
    ("Touch to display", "touch_ms", "median", "ms"),
    ("Touch to display + half a poll", "touch_est_ms", "median", "ms"),
    ("Min free internal heap", "internal_min", "lowest", "B"),
    ("Min free DMA heap", "dma_min", "lowest", "B"),
    ("Largest free internal block", "internal_largest", "lowest", "B"),
    ("App image size", "app_size", "last", "B"),
    ("Touch poll period", "touch_poll_ms", "last", "ms"),
    ("LVGL refresh period", "refr_period_ms", "last", "ms"),
]


def num(fields: dict[str, str], key: str) -> float | None:
    try:
        return float(fields[key])
    except (KeyError, ValueError):
        return None


def parse(lines) -> dict[str, dict[str, list[float]]]:
    """{build: {metric: [samples]}} from MEASURE lines. Lines without a build, boot and event are skipped."""
    out: dict[str, dict[str, list[float]]] = defaultdict(lambda: defaultdict(list))
    boots: dict[tuple[str, str], dict[str, float]] = {}  # (build, boot) -> latest non-zero per-boot values
    connects: set[tuple[str, str, float]] = set()
    for raw in lines:
        m = LINE.search(raw.strip())
        if not m:
            continue
        fields = dict(PAIR.findall(m.group(1)))
        build, boot, event = fields.get("build"), fields.get("boot"), fields.get("event")
        if not build or not boot or not event:
            continue
        samples = out[build]
        if event == "status":
            values = boots.setdefault((build, boot), {})
            for key in PER_BOOT:
                if (v := num(fields, key)):
                    values[key] = v
            for key in HEAP:
                if (v := num(fields, key)) is not None:
                    samples[key].append(v)
        elif event == "connect":
            count, v = num(fields, "count"), num(fields, "connect_ms")
            if count is not None and v is not None and (build, boot, count) not in connects:
                connects.add((build, boot, count))
                samples["connect_ms"].append(v)
        elif event == "touch":
            if (v := num(fields, "touch_us")) is not None:
                samples["touch_ms"].append(v / 1000)
    for (build, _), values in boots.items():
        for key, metric in PER_BOOT.items():
            if key in values:
                out[build][metric].append(values[key])
    for samples in out.values():
        if samples.get("touch_ms") and samples.get("touch_poll_ms"):
            half = samples["touch_poll_ms"][-1] / 2
            samples["touch_est_ms"] = [t + half for t in samples["touch_ms"]]
    return out


def cell(values: list[float], how: str, unit: str) -> str:
    if not values:
        return "-"

    def fmt(v: float) -> str:
        return f"{v:.1f}" if unit == "ms" and v < 100 else f"{v:,.0f}"

    if how == "lowest":
        return f"{fmt(min(values))} {unit}"
    if how == "last":
        return f"{fmt(values[-1])} {unit}"
    if len(values) == 1:
        return f"{fmt(values[0])} {unit} (n=1)"
    return f"{fmt(statistics.median(values))} {unit} ({fmt(min(values))}-{fmt(max(values))}, n={len(values)})"


def table(data: dict[str, dict[str, list[float]]]) -> str:
    builds = sorted(data, key=lambda b: (b != "arduino", b))
    head = ["Metric", *builds]
    rows = [[label, *(cell(data[b].get(metric, []), how, unit) for b in builds)] for label, metric, how, unit in ROWS]
    lines = ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    lines += ["| " + " | ".join(r) + " |" for r in rows]
    return "\n".join(lines)


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    lines: list[str] = []
    for name in sys.argv[1:]:
        lines += Path(name).read_text(encoding="utf-8", errors="replace").splitlines()
    data = parse(lines)
    if not data:
        sys.exit("no MEASURE lines found: were these logs from the measurement builds?")
    print(table(data))


if __name__ == "__main__":
    main()
