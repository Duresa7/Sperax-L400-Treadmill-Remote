#!/usr/bin/env python3
"""Build L400-Remote-web.zip: the browser remote alone, for hosting on any site.

  python tools/package_web.py <out_zip>

Layout inside the zip (see web/HEADERS.md for how to host it):

  L400-Remote-web/
    HEADERS.md       headers and rules for the hosting site
    l400/            static files to upload to the sub-path
      index.html     the remote (web/remote.html)
      remote.css, remote.js, ftms.js, history.js, settings.js, walk.js, icon.svg

The firmware installer and the board-settings page stay in L400-Remote.zip only.
"""

from __future__ import annotations

import sys
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
WEB = REPO / "web"
TOP = "L400-Remote-web"
SITE = "l400"
# published name -> file in web/
FILES = {
    "index.html": "remote.html",
    "remote.css": "remote.css",
    "remote.js": "remote.js",
    "ftms.js": "ftms.js",
    "history.js": "history.js",
    "settings.js": "settings.js",
    "walk.js": "walk.js",
    "icon.svg": "icon.svg",
}


def add(z: zipfile.ZipFile, src: Path, dest: str) -> None:
    info = zipfile.ZipInfo(f"{TOP}/{dest}", date_time=(2026, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o100644 << 16
    z.writestr(info, src.read_bytes())


def build(out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w") as z:
        add(z, WEB / "HEADERS.md", "HEADERS.md")
        for dest, src in FILES.items():
            add(z, WEB / src, f"{SITE}/{dest}")


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    out = Path(sys.argv[1])
    build(out)
    print(f"wrote {out} ({out.stat().st_size // 1024} KB, {len(FILES) + 1} files)")


if __name__ == "__main__":
    main()
