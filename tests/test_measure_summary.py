"""Tests for tools/measure_summary.py, with MEASURE lines in the format both Waveshare builds print.

Run: python -m pytest
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import measure_summary  # noqa: E402


def status(build: str, boot: str, t_ms: int, *, first_frame: int, connected: int = 0, app_size: int = 0,
           internal_min: int = 150000, dma_min: int = 120000, poll: int = 30, refr: int = 30) -> str:
    return (f"MEASURE build={build} boot={boot} event=status t_ms={t_ms} first_frame_ms={first_frame} "
            f"display_ms={first_frame - 50} ble_ms={first_frame + 200} connected_ms={connected} app_size={app_size} "
            f"internal_free={internal_min + 10000} internal_min={internal_min} internal_largest={internal_min - 40000} "
            f"dma_free={dma_min + 10000} dma_min={dma_min} psram_free=4000000 touch_poll_ms={poll} "
            f"refr_period_ms={refr}")


def connect(build: str, boot: str, found: int, connected: int, count: int) -> str:
    return (f"MEASURE build={build} boot={boot} event=connect found_ms={found} connected_ms={connected} "
            f"connect_ms={connected - found} count={count}")


def touch(build: str, boot: str, us: int) -> str:
    return f"MEASURE build={build} boot={boot} event=touch touch_us={us}"


ARDUINO = "\n".join([
    "L400-REMOTE 0.2.0 waveshare-5b",
    status("arduino", "1a2b3c4d", 950, first_frame=950, app_size=1239718),
    "Found SPERAX_L400_70A60F (2b:80:03:70:a6:0f), connecting...",
    connect("arduino", "1a2b3c4d", 2000, 2600, 1),
    status("arduino", "1a2b3c4d", 2600, first_frame=950, connected=2600, app_size=1239718, internal_min=120000,
           dma_min=95000),
    touch("arduino", "1a2b3c4d", 40000),
    touch("arduino", "1a2b3c4d", 50000),
    touch("arduino", "1a2b3c4d", 45000),
    status("arduino", "1a2b3c4d", 10000, first_frame=950, connected=2600, app_size=1239718, internal_min=120000,
           dma_min=95000),
    connect("arduino", "1a2b3c4d", 30000, 30700, 2),
]) + "\n"

IDF = "\n".join([
    "I (25) boot: noise before the first MEASURE line is ignored",
    "MEASURE stage=display t_ms=900",  # no build, boot or event: skipped
    status("idf", "00c0ffee", 500, first_frame=500, app_size=1138624, internal_min=190000, dma_min=160000, poll=10,
           refr=15),
    touch("idf", "00c0ffee", 20000),
    # A second boot whose first status line never reached the terminal (the reset dropped the USB port).
    status("idf", "deadbeef", 10000, first_frame=520, connected=1900, app_size=1138624, poll=10, refr=15),
    connect("idf", "deadbeef", 1500, 1900, 1),
]) + "\n"


def test_parse_groups_by_build_and_boot():
    data = measure_summary.parse((ARDUINO + IDF).splitlines())
    assert set(data) == {"arduino", "idf"}
    assert data["arduino"]["first_frame_ms"] == [950]  # three status lines, one boot
    assert data["idf"]["first_frame_ms"] == [500, 520]  # two boots
    assert data["arduino"]["display_ms"] == [900]
    assert data["arduino"]["touch_ms"] == [40.0, 50.0, 45.0]
    assert data["arduino"]["connect_ms"] == [600, 700]
    assert data["arduino"]["boot_connected_ms"] == [2600]  # the first connect after a boot
    assert data["idf"]["boot_connected_ms"] == [1900]  # 0 means not connected yet: the first boot doesn't count
    assert min(data["arduino"]["internal_min"]) == 120000
    assert min(data["idf"]["dma_min"]) == 120000
    assert data["arduino"]["app_size"] == [1239718]
    assert data["idf"]["touch_est_ms"] == [25.0]  # 20 ms plus half the 10 ms poll


def test_a_repeated_connect_line_counts_once():
    line = connect("idf", "deadbeef", 1500, 1900, 1)
    data = measure_summary.parse([line, line, connect("idf", "deadbeef", 9000, 9300, 2)])
    assert data["idf"]["connect_ms"] == [400, 300]


def test_table_has_one_column_per_build_arduino_first():
    text = measure_summary.table(measure_summary.parse((IDF + ARDUINO).splitlines()))
    lines = text.splitlines()
    assert lines[0] == "| Metric | arduino | idf |"
    touch_row = next(line for line in lines if line.startswith("| Touch to display |"))
    assert "45.0 ms (40.0-50.0, n=3)" in touch_row
    assert "20.0 ms (n=1)" in touch_row
    est = next(line for line in lines if line.startswith("| Touch to display + half a poll"))
    assert "60.0 ms (55.0-65.0, n=3)" in est and "25.0 ms (n=1)" in est
    heap = next(line for line in lines if line.startswith("| Min free internal heap"))
    assert "120,000 B" in heap and "150,000 B" in heap


def test_missing_metric_is_a_dash():
    text = measure_summary.table(measure_summary.parse([status("idf", "1", 500, first_frame=500)]))
    row = next(line for line in text.splitlines() if line.startswith("| Found to connected"))
    assert row.endswith("| - |")
