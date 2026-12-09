"""Tests for the hostable web bundle (tools/package_web.py) and its HEADERS.md.

The browser end of this (serving the bundle under the CSP) is web/e2e/demo.e2e.mjs --bundle.
Run: python -m pytest
"""

import re
import sys
import zipfile
from html.parser import HTMLParser
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "tools"))

import package_web  # noqa: E402

SITE = f"{package_web.TOP}/{package_web.SITE}/"


@pytest.fixture(scope="module")
def bundle(tmp_path_factory) -> dict[str, bytes]:
    out = tmp_path_factory.mktemp("web") / "L400-Remote-web.zip"
    package_web.build(out)
    with zipfile.ZipFile(out) as z:
        return {name: z.read(name) for name in z.namelist()}


def site_files(bundle: dict[str, bytes]) -> dict[str, str]:
    return {name[len(SITE) :]: data.decode("utf-8") for name, data in bundle.items() if name.startswith(SITE)}


def test_bundle_holds_only_the_remote_and_the_hosting_notes(bundle):
    assert sorted(bundle) == sorted([f"{package_web.TOP}/HEADERS.md"] + [SITE + name for name in package_web.FILES])
    # the firmware installer and the landing page stay zip-only
    assert not any(n.endswith(("install.html", "remote.html")) or "/firmware/" in n for n in bundle)


def test_index_is_the_remote(bundle):
    assert bundle[SITE + "index.html"] == (REPO / "web" / "remote.html").read_bytes()


class _Page(HTMLParser):
    """Collects what a strict CSP and a sub-path care about."""

    def __init__(self) -> None:
        super().__init__()
        self.urls: list[str] = []
        self.problems: list[str] = []
        self._in = ""

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        for name in a:
            if name.startswith("on"):
                self.problems.append(f"inline handler {name}= on <{tag}>")
        if "style" in a:
            self.problems.append(f"inline style= on <{tag}>")
        if tag == "style":
            self.problems.append("inline <style>")
        if tag == "script":
            if "src" not in a:
                self._in = "script"
            elif a.get("type") != "module":
                self.problems.append("classic <script>: the remote's scripts are modules")
        for attr in ("src", "href") if tag in ("script", "link", "img") else ():
            if a.get(attr):
                self.urls.append(a[attr])

    def handle_endtag(self, tag):
        self._in = ""

    def handle_data(self, data):
        if self._in == "script" and data.strip():
            self.problems.append("inline <script>")


def _is_relative(url: str) -> bool:
    return not re.match(r"^([a-z][a-z0-9+.-]*:|/)", url, re.I)


def test_pages_work_under_a_strict_csp_and_any_sub_path(bundle):
    for name, text in site_files(bundle).items():
        if not name.endswith(".html"):
            continue
        page = _Page()
        page.feed(text)
        assert page.problems == [], name
        assert page.urls, f"{name} loads nothing?"
        assert [u for u in page.urls if not _is_relative(u)] == [], f"{name}: absolute or data: URLs"


def test_scripts_and_styles_only_load_relative_files(bundle):
    for name, text in site_files(bundle).items():
        if name.endswith(".js"):
            specs = re.findall(r"""\bimport\b[^'"]*?['"]([^'"]+)['"]""", text)
            specs += re.findall(r"""\bimport\(\s*['"]([^'"]+)['"]""", text)
            assert all(s.startswith("./") for s in specs), f"{name} imports {specs}"
            assert not re.search(r"\b(eval|new Function)\s*\(", text), f"{name} needs 'unsafe-eval'"
            assert not re.search(r"\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon", text), (
                f"{name} makes network requests: connect-src is 'none'"
            )
        if name.endswith(".css"):
            urls = re.findall(r"""url\(\s*['"]?([^'")]+)""", text) + re.findall(r"""@import\s+['"]([^'"]+)""", text)
            assert all(_is_relative(u) for u in urls), f"{name} loads {urls}"


# --- HEADERS.md ---------------------------------------------------------------------------------

HEADERS_MD = (REPO / "web" / "HEADERS.md").read_text(encoding="utf-8")


def cloudflare_headers() -> dict[str, str]:
    """The header lines of the `_headers` snippet (the fenced block that starts with /l400/*)."""
    block = re.search(r"```\n/l400/\*\n(.*?)```", HEADERS_MD, re.S)
    assert block, "HEADERS.md lost its Cloudflare _headers snippet"
    lines = [line.strip() for line in block.group(1).splitlines() if line.strip()]
    return dict(line.split(": ", 1) for line in lines)


def nextjs_headers() -> dict[str, str]:
    block = re.search(r"```js\n(.*?)```", HEADERS_MD, re.S)
    assert block, "HEADERS.md lost its Next.js snippet"
    return dict(re.findall(r"""\{ key: '([^']+)', value: "([^"]+)" \}""", block.group(1)))


def test_both_snippets_set_the_same_headers():
    assert cloudflare_headers() == nextjs_headers()


def test_headers_are_strict():
    h = cloudflare_headers()
    csp = dict(d.strip().split(" ", 1) for d in h["Content-Security-Policy"].split(";"))
    assert csp["default-src"] == "'self'"
    for directive in ("script-src", "style-src", "img-src"):
        assert csp[directive] == "'self'", directive
    assert csp["connect-src"] == csp["object-src"] == csp["base-uri"] == csp["frame-ancestors"] == "'none'"
    assert "unsafe" not in h["Content-Security-Policy"]
    assert "bluetooth=(self)" in h["Permissions-Policy"].split(", ")
    assert h["Referrer-Policy"] == "no-referrer"
    assert h["X-Content-Type-Options"] == "nosniff"


def test_hosting_rules_are_documented():
    for rule in ("HttpOnly", "Secure", "SameSite=Lax", "third-party scripts"):
        assert rule in HEADERS_MD, rule
