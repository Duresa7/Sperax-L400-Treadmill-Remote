"""Tests for the laptop controller's packet parsing, using real L400 packets.

Run: python -m pytest
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import ftms_ctl  # noqa: E402


def b(s: str) -> bytes:
    return bytes.fromhex(s)


def test_real_l400_packet_while_running():
    # recon/test_start_stop_20261207.log, 4 s into a run at 0.6 mph
    d = ftms_ctl.parse_treadmill_data(b("86 04 3c 00 3c 00 00 00 00 00 00 ff ff ff 04 00"))
    assert d["speed_raw"] == 60
    assert d["avg_speed_raw"] == 60
    assert d["distance_m"] == 0
    assert d["elapsed_s"] == 4
    assert "truncated" not in d


def test_real_l400_packet_while_stopping():
    d = ftms_ctl.parse_treadmill_data(b("86 04 1e 00 3c 00 00 00 00 00 00 ff ff ff 05 00"))
    assert d["speed_raw"] == 30
    assert d["elapsed_s"] == 5


def test_distance_is_24_bit():
    d = ftms_ctl.parse_treadmill_data(b("04 00 64 00 01 02 03"))
    assert d["distance_m"] == 0x030201


def test_truncated_packet_is_flagged_not_crashing():
    d = ftms_ctl.parse_treadmill_data(b("86 04 3c 00"))
    assert d["speed_raw"] == 60
    assert d["truncated"] is True
    assert ftms_ctl.parse_treadmill_data(b("86")) == {}


def test_speed_units_and_limits():
    assert ftms_ctl.RAW_PER_MPH["mph"] == 100.0   # the L400 uses 0.01 mph
    assert (ftms_ctl.MPH_MIN, ftms_ctl.MPH_MAX) == (0.6, 3.8)
    assert ftms_ctl.OP_REQUEST_CONTROL == 0x00
    assert ftms_ctl.OP_START == 0x07
