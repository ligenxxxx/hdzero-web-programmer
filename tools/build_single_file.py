#!/usr/bin/env python3
"""
Bundles the modular web application into one self contained HTML file.

Why: `web/` uses ES modules, which browsers refuse to load from `file://`. The bundle
flattens the module graph into a classic script and inlines the CSS + images, so the
result can be opened with a double click.

The modular sources in web/ stay the canonical implementation; run this script after
changing them:

    python3 tools/build_single_file.py          # write HDZeroProgrammer.html
    python3 tools/build_single_file.py --check  # verify the file is up to date
"""

from __future__ import annotations

import base64
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
OUTPUT = ROOT / "HDZeroProgrammer.html"

# Dependency order: every module only uses declarations from the ones before it.
MODULES = [
    "src/transport/ch341-link.js",
    "src/transport/webusb.js",
    "src/transport/bridge.js",
    "src/transport/mock.js",
    "src/transport/access.js",
    "src/programmer.js",
    "src/monitor-probe.js",
    "src/flows.js",
    "src/catalog.js",
    "src/zip.js",
    "src/radio.js",
    "src/ui.js",
    "src/main.js",
]

TOP_LEVEL_DECL = re.compile(r"^(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)", re.M)
SCRIPT_TAG = '<script type="module" src="src/main.js"></script>'


def strip_module_syntax(source: str, name: str) -> str:
    """Remove import statements / export keywords, keeping the code order."""
    lines: list[str] = []
    skipping = False
    for line in source.splitlines():
        stripped = line.strip()
        if skipping:
            if stripped.endswith(";"):
                skipping = False
            continue
        if stripped.startswith("import "):
            if not stripped.endswith(";"):
                skipping = True
            continue
        if stripped.startswith("export default "):
            raise SystemExit(f"{name}: export default is not supported by the bundler")
        lines.append(re.sub(r"^export\s+", "", line))
    if skipping:
        raise SystemExit(f"{name}: unterminated import statement")
    return "\n".join(lines)


IMPORT_FROM = re.compile(r"""from\s+['"](\.[^'"]+)['"]""")


def check_module_list() -> None:
    # Every relative import must be listed in MODULES, otherwise the bundle silently
    # misses a module (this happened once with monitor-probe.js).
    included = {str((WEB / relative).resolve()) for relative in MODULES}
    missing = []
    for relative in MODULES:
        source = (WEB / relative).read_text()
        for specifier in IMPORT_FROM.findall(source):
            target = ((WEB / relative).parent / specifier).resolve()
            if not target.exists():
                raise SystemExit(f"{relative}: import {specifier} does not exist")
            if str(target) not in included:
                missing.append(f"{relative} imports {specifier}")
    if missing:
        raise SystemExit("modules missing from MODULES:\n  " + "\n  ".join(sorted(set(missing))))


def build_bundle() -> tuple[str, dict[str, str]]:
    check_module_list()
    chunks: list[str] = []
    owners: dict[str, str] = {}
    for relative in MODULES:
        source = (WEB / relative).read_text()
        stripped = strip_module_syntax(source, relative)
        for symbol in TOP_LEVEL_DECL.findall(stripped):
            if symbol in owners:
                raise SystemExit(
                    f"duplicate top level declaration '{symbol}' in {relative} (already in {owners[symbol]})"
                )
            owners[symbol] = relative
        chunks.append(f"// ---- {relative} " + "-" * max(0, 68 - len(relative)) + f"\n{stripped}\n")

    bundle = "\n".join(chunks)
    # A literal </script> would terminate the inline tag.
    bundle = bundle.replace("</script", "<\\/script")
    wrapped = (
        "(() => {\n'use strict';\n\n"
        + bundle
        + "\n})();\n"
    )
    return wrapped, owners


ESPTOOL_BUNDLE = WEB / "vendor" / "esptool-js.js"
ESPTOOL_EXPORT = re.compile(r"export\{([^}]*)\}\s*;?\s*$")


def vendor_esptool() -> str:
    # esptool-js ships as a self contained ES module; turn its export list into a global
    # so it can be used from the (classic script) bundle.
    src = ESPTOOL_BUNDLE.read_text()
    match = ESPTOOL_EXPORT.search(src)
    if not match:
        raise SystemExit("web/vendor/esptool-js.js: unexpected export layout")
    pairs = []
    for item in match.group(1).split(","):
        parts = [part.strip() for part in item.split(" as ")]
        local, exported = parts[0], parts[-1]
        pairs.append(f"{exported}:{local}")
    body = src[: match.start()]
    return body + "globalThis.__esptool={" + ",".join(pairs) + "};"


def data_url(path: Path) -> str:
    mime = {".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg"}.get(path.suffix, "application/octet-stream")
    return f"data:{mime};base64,{base64.b64encode(path.read_bytes()).decode('ascii')}"


def build_html() -> str:
    index = (WEB / "index.html").read_text()
    css = (WEB / "styles.css").read_text()
    bundle, _ = build_bundle()

    if '<link rel="stylesheet" href="styles.css" />' not in index:
        raise SystemExit("index.html no longer references styles.css as expected")
    index = index.replace(
        '<link rel="stylesheet" href="styles.css" />',
        "<style>\n" + css + "\n</style>",
    )

    asset_ref = re.compile(r'(src|href)="(assets/[^"]+)"')

    def inline(match: "re.Match[str]") -> str:
        return f'{match.group(1)}="{data_url(WEB / match.group(2))}"'

    index, count = asset_ref.subn(inline, index)
    if count == 0:
        raise SystemExit("no assets were inlined - did index.html change?")
    if 'assets/' in index:
        raise SystemExit("a reference to web/assets was not inlined")

    if SCRIPT_TAG not in index:
        raise SystemExit("index.html no longer contains the expected script tag")
    header = (
        "<!--\n"
        "  HDZero Programmer (web) - single file build.\n"
        "  Generated by tools/build_single_file.py from web/. Do not edit by hand.\n"
        "  Open this file directly in Chrome/Edge (WebUSB), or start bridge/hdzero_bridge.py\n"
        "  when the WCH driver owns the programmer.\n"
        "-->\n"
    )
    index = index.replace("<!doctype html>", "<!doctype html>\n" + header, 1)
    vendor = '<script type="module">\n' + vendor_esptool() + "\n</script>\n"
    return index.replace(SCRIPT_TAG, vendor + SCRIPT_TAG).replace(
        SCRIPT_TAG, "<script>\n" + bundle + "</script>"
    )


def main(argv: list[str]) -> int:
    check = "--check" in argv
    html = build_html()
    if check:
        if not OUTPUT.exists():
            print(f"{OUTPUT.name} is missing; run: python3 tools/build_single_file.py")
            return 1
        if OUTPUT.read_text() != html:
            print(f"{OUTPUT.name} is out of date; run: python3 tools/build_single_file.py")
            return 1
        print(f"{OUTPUT.name} is up to date ({OUTPUT.stat().st_size // 1024} KB)")
        return 0

    OUTPUT.write_text(html)
    print(f"wrote {OUTPUT} ({OUTPUT.stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
