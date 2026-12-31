#!/usr/bin/env python3
"""
Flashes a real VTX through the web UI (local bridge) and verifies the chip content.

    python3 bridge/hdzero_bridge.py --backend libusb      # macOS / Linux
    python3 tests/hardware_vtx_test.py ~/Desktop/HDZERO_TX.bin [model] [id]

`model` defaults to hdzero_race_v1 and `id` (hex, no 0x) to 56.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
APP_PORT = 8800
REPORT_PORT = 8801
BRIDGE = "http://127.0.0.1:8765"
CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

firmware_path: Path | None = None
result: dict = {}
done = threading.Event()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type")

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):  # noqa: N802
        if self.path.split("?")[0] == "/firmware" and firmware_path:
            body = firmware_path.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(len(body)))
            self._cors()
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        try:
            result.update(json.loads(body.decode()))
        except Exception:  # noqa: BLE001
            result.update({"ok": False, "text": body.decode(errors="replace")})
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()
        done.set()


def main() -> int:
    global firmware_path
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    firmware_path = Path(sys.argv[1]).expanduser().resolve()
    model = sys.argv[2] if len(sys.argv) > 2 else "hdzero_race_v1"
    target_id = sys.argv[3] if len(sys.argv) > 3 else "56"
    if not firmware_path.exists():
        print(f"firmware not found: {firmware_path}")
        return 2

    try:
        with urllib.request.urlopen(f"{BRIDGE}/api/ping", timeout=2) as response:
            ping = json.loads(response.read())
        print(f"bridge: {ping.get('backend')} on {ping.get('platform')}")
    except Exception as exc:  # noqa: BLE001
        print(f"local bridge is not running at {BRIDGE}: {exc}")
        return 2

    server = ThreadingHTTPServer(("127.0.0.1", REPORT_PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    static = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(APP_PORT), "--bind", "127.0.0.1", "--directory", str(ROOT)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    profile = tempfile.mkdtemp()
    chrome = None
    try:
        time.sleep(0.8)
        url = (
            f"http://127.0.0.1:{APP_PORT}/tests/hardware-vtx.html"
            f"?report=http://127.0.0.1:{REPORT_PORT}/report&bridge={BRIDGE}"
            f"&target={model}&id={target_id}"
        )
        chrome = subprocess.Popen(
            [CHROME, "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-crash-reporter",
             "--no-first-run", "--no-default-browser-check", f"--user-data-dir={profile}", url],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if not done.wait(timeout=240):
            print("timed out waiting for the page")
            return 1
        print(result.get("text", "(no output)"))
        return 0 if result.get("ok") else 1
    finally:
        if chrome:
            chrome.terminate()
        static.terminate()
        server.shutdown()


if __name__ == "__main__":
    sys.exit(main())
