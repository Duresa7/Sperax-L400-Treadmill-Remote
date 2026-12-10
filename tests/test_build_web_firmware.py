"""Tests for the installer packaging's ESP-IDF path (tools/build_web_firmware.py).

Run: python -m pytest
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))

import build_web_firmware  # noqa: E402

# What `idf.py build` writes for firmware/waveshare-idf.
FLASH_FILES = {
    "0x0": "bootloader/bootloader.bin",
    "0x8000": "partition_table/partition-table.bin",
    "0x10000": "l400_remote_idf.bin",
}


def fake_build(tmp_path: Path, files: dict[str, str], name: str = "build") -> Path:
    build = tmp_path / name
    for path in files.values():
        (build / path).parent.mkdir(parents=True, exist_ok=True)
        (build / path).write_bytes(b"\xe9")
    (build / "flasher_args.json").write_text(json.dumps({"flash_files": files}), encoding="utf-8")
    return build


def test_idf_parts_in_offset_order(tmp_path):
    reordered = dict(reversed(list(FLASH_FILES.items())))
    build = fake_build(tmp_path, reordered)
    parts = build_web_firmware.idf_parts(build)
    assert [offset for offset, _ in parts] == [0x0, 0x8000, 0x10000]
    assert [Path(path) for _, path in parts] == [build / p for p in FLASH_FILES.values()]


def test_idf_parts_missing_image(tmp_path):
    build = fake_build(tmp_path, FLASH_FILES)
    (build / "l400_remote_idf.bin").unlink()
    with pytest.raises(SystemExit, match="l400_remote_idf.bin"):
        build_web_firmware.idf_parts(build)


def test_idf_parts_before_a_build(tmp_path):
    with pytest.raises(SystemExit, match="idf.py build"):
        build_web_firmware.idf_parts(tmp_path / "build")


def test_find_parts_takes_a_project_or_a_build_directory(tmp_path):
    project = tmp_path / "waveshare-idf"
    normal = fake_build(project, FLASH_FILES)
    measure = fake_build(project, FLASH_FILES, "build-measure")
    assert build_web_firmware.find_parts(project, "waveshare-idf", tmp_path) == build_web_firmware.idf_parts(normal)
    parts = build_web_firmware.find_parts(measure, "waveshare-idf-measure", tmp_path)
    assert parts[-1] == (0x10000, str(measure / "l400_remote_idf.bin"))
