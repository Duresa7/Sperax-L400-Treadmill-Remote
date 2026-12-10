#!/usr/bin/env python3
"""Build the downloadable L400-Remote.zip for a GitHub Release.

  python tools/package_release.py <firmware_dir> <out_zip>

<firmware_dir> holds the merged images + manifests from build_web_firmware.py.
Layout inside the zip (users unzip it and double-click a launcher):

  L400-Remote/
    Start L400 Remote.cmd        Windows
    Start L400 Remote.command    Mac / Linux
    serve.ps1                    used by the Windows launcher
    README.txt
    app/                         the pages, the shared logic, and firmware/
"""
from __future__ import annotations

import sys
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
TOP = "L400-Remote"
LAUNCHER = ["Start L400 Remote.cmd", "Start L400 Remote.command", "serve.ps1", "README.txt"]
EXECUTABLE = {"Start L400 Remote.command"}
APP = [
    "index.html", "remote.html", "remote.css", "icon.svg", "install.html",
    "remote.js", "ftms.js", "history.js", "settings.js", "walk.js",
]


def add(z: zipfile.ZipFile, src: Path, dest: str, executable: bool = False) -> None:
    info = zipfile.ZipInfo(f"{TOP}/{dest}", date_time=(2026, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = (0o100755 if executable else 0o100644) << 16
    z.writestr(info, src.read_bytes())


def main() -> None:
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    fw_dir, out = Path(sys.argv[1]), Path(sys.argv[2])
    firmware = sorted(p for p in fw_dir.iterdir() if p.suffix in (".bin", ".json") and not p.name.startswith("."))
    if not any(p.suffix == ".bin" for p in firmware):
        sys.exit(f"no firmware images in {fw_dir}")
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w") as z:
        for name in LAUNCHER:
            add(z, REPO / "launcher" / name, name, executable=name in EXECUTABLE)
        for name in APP:
            add(z, REPO / "web" / name, f"app/{name}")
        for p in firmware:
            add(z, p, f"app/firmware/{p.name}")
    print(f"wrote {out} ({out.stat().st_size // 1024} KB, {len(LAUNCHER) + len(APP) + len(firmware)} files)")


if __name__ == "__main__":
    main()
