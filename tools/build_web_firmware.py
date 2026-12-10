#!/usr/bin/env python3
"""Package a built firmware for the browser installer (ESP Web Tools).

Merges bootloader + partitions (+ boot_app0) + app into one image flashed at 0x0,
and writes the manifest the install page points at.

  python tools/build_web_firmware.py <project_dir> <env> <chip_family> <name> <out_dir>
  e.g. python tools/build_web_firmware.py firmware/waveshare-remote waveshare-5b ESP32-S3 \
           "L400 Remote (Waveshare 5B)" web/firmware

A PlatformIO project (it has a platformio.ini): run `pio run -e <env>` in <project_dir> first.
An ESP-IDF project (firmware/waveshare-idf): run `idf.py build` there first; <env> then only
names the output files, and the images come from build/flasher_args.json. <project_dir> can
also be an ESP-IDF build directory (one with a flasher_args.json), e.g.
firmware/waveshare-idf/build-measure for the measurement build.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

APP_OFFSET = 0x10000  # default Arduino partition tables put the app here
CHIP_ARG = {"ESP32": "esp32", "ESP32-S3": "esp32s3"}


def pio_cmd() -> list[str]:
    exe = os.environ.get("PIO") or shutil.which("pio") or shutil.which("platformio")
    if not exe:
        sys.exit("pio not found (set PIO=path/to/pio)")
    return [str(Path(exe).resolve()) if Path(exe).exists() else exe]


def esptool_cmd() -> list[str]:
    try:
        import esptool  # noqa: F401  (pip install esptool)
        return [sys.executable, "-m", "esptool"]
    except ImportError:
        bundled = Path.home() / ".platformio/packages/tool-esptool" / ("esptool.exe" if os.name == "nt" else "esptool")
        if bundled.exists():
            return [str(bundled)]
        sys.exit("esptool not found: pip install esptool")


def pio_parts(project_dir: Path, env: str, out: Path) -> list[tuple[int, str]]:
    """(offset, path) of every image of a PlatformIO build, app included."""
    # Written to a file: pio can print other lines (e.g. "git version ...") on stdout.
    meta_path = out / f".{env}.metadata.json"
    subprocess.check_call(
        pio_cmd() + ["project", "metadata", "-e", env, "--json-output", "--json-output-path", str(meta_path)],
        cwd=project_dir, stdout=subprocess.DEVNULL)
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    meta_path.unlink()
    images = meta[env]["extra"]["flash_images"]
    app = project_dir / ".pio" / "build" / env / "firmware.bin"
    if not app.exists():
        sys.exit(f"{app} missing: run `pio run -e {env}` first")
    return sorted([(int(i["offset"], 16), i["path"]) for i in images] + [(APP_OFFSET, str(app))])


def idf_parts(build_dir: Path) -> list[tuple[int, str]]:
    """(offset, path) of every image of an ESP-IDF build, from the flasher_args.json `idf.py build` writes."""
    args_path = build_dir / "flasher_args.json"
    if not args_path.exists():
        sys.exit(f"{args_path} missing: run `idf.py build` first")
    files = json.loads(args_path.read_text(encoding="utf-8"))["flash_files"]
    parts = sorted((int(offset, 16), str(build_dir / path)) for offset, path in files.items())
    missing = [path for _, path in parts if not Path(path).exists()]
    if missing:
        sys.exit(f"missing images: {', '.join(missing)}")
    return parts


def find_parts(project_dir: Path, env: str, out: Path) -> list[tuple[int, str]]:
    """The images of a PlatformIO project, an ESP-IDF project, or an ESP-IDF build directory."""
    if (project_dir / "platformio.ini").exists():
        return pio_parts(project_dir, env, out)
    if (project_dir / "flasher_args.json").exists():
        return idf_parts(project_dir)
    return idf_parts(project_dir / "build")


def main() -> None:
    if len(sys.argv) != 6:
        sys.exit(__doc__)
    project, env, chip, name, out_dir = sys.argv[1:]
    if chip not in CHIP_ARG:
        sys.exit(f"chip_family must be one of {sorted(CHIP_ARG)}")
    project_dir, out = Path(project).resolve(), Path(out_dir).resolve()
    out.mkdir(parents=True, exist_ok=True)

    parts = find_parts(project_dir, env, out)
    bin_name = f"{env}.bin"
    args = esptool_cmd() + ["--chip", CHIP_ARG[chip], "merge-bin", "-o", str(out / bin_name)]
    for off, path in parts:
        args += [hex(off), path]
    subprocess.check_call(args)

    version = os.environ.get("GITHUB_SHA", "dev")[:7]
    manifest = {
        "name": name,
        "version": version,
        "new_install_prompt_erase": True,
        "builds": [{"chipFamily": chip, "parts": [{"path": bin_name, "offset": 0}]}],
    }
    (out / f"{env}.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {out / bin_name} and {out / (env + '.json')}")


if __name__ == "__main__":
    main()
